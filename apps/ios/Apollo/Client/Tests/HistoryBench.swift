import Foundation
import Testing
@testable import Apollo

/// Before/after costs of opening, streaming into and reconnecting a long chat, on synthetic fixtures shaped like the
/// largest real chat (`HistoryFixture`). Off unless `APOLLO_HISTORY_BENCH` is set; prints one line per measurement.
/// Host timings (macOS headless or the simulator) show the ratios, not iPhone milliseconds.
@Suite(.serialized, .enabled(if: ProcessInfo.processInfo.environment["APOLLO_HISTORY_BENCH"] != nil)) @MainActor
struct HistoryBench {
    private static func ms(_ duration: Duration) -> String {
        let c = duration.components
        return String(format: "%.1f ms", Double(c.seconds) * 1000 + Double(c.attoseconds) / 1e15)
    }

    /// Median of `runs`.
    private static func time(_ runs: Int = 3, _ body: () throws -> Void) rethrows -> Duration {
        let clock = ContinuousClock()
        var all: [Duration] = []
        for _ in 0..<runs { all.append(try clock.measure(body)) }
        return all.sorted()[all.count / 2]
    }

    private static func report(_ label: String, _ before: String, _ after: String) {
        print("HISTORY-BENCH | \(label) | before: \(before) | after: \(after)")
    }

    /// The pre-change per-render cost: every view rebuilt sections, rows and file changes from all items.
    private static func uncachedRender(_ transcript: Transcript) -> Int {
        let sections = TurnSection.build(items: transcript.items, turns: transcript.turns, expired: transcript.expiredRequests, openQuestions: transcript.openQuestions)
        let rows = TrajectoryRow.rows(sections)
        var first: [String: String] = [:]
        var last: [String: String] = [:]
        for case .tool(let call) in transcript.items where call.status == .completed {
            for case .diff(let path, let old, let new) in call.content {
                if first[path] == nil { first[path] = old }
                last[path] = new
            }
        }
        let changed = first.filter { last[$0.key] != $0.value }.count
        let pending = transcript.items.filter { if case .question(let q) = $0 { q.answer == nil } else { false } }.count
        return rows.count + changed + pending
    }

    private static func cachedRender(_ transcript: Transcript) -> Int {
        transcript.rows.count + transcript.fileChanges.count + transcript.pendingRequests.count
    }

    @Test func longChatOpenStreamAndReconnect() throws {
        let chat = HistoryFixture.chat(.init(runningLast: true))
        let whole = HistoryFixture.snapshotData(chat, seq: 1)
        let page = HistoryFixture.snapshotData(chat, seq: 1, turnLimit: ApolloStore.historyPage)
        print("HISTORY-BENCH | fixture | \(chat.turns.count) turns, \(chat.items.count) items")
        Self.report("thread/get reply", "\(whole.count / 1024) KiB", "\(page.count / 1024) KiB (latest \(ApolloStore.historyPage) turns)")

        // RPCSocket parses each reply twice off the main actor: the frame header, then the typed result.
        let decodeWhole = try Self.time { for _ in 0..<2 { _ = try JSONDecoder().decode(ThreadSnapshot.self, from: whole) } }
        let decodePage = try Self.time { for _ in 0..<2 { _ = try JSONDecoder().decode(ThreadSnapshot.self, from: page) } }
        Self.report("decode (socket actor, x2)", Self.ms(decodeWhole), Self.ms(decodePage))

        let wholeSnapshot = try JSONDecoder().decode(ThreadSnapshot.self, from: whole)
        let pageSnapshot = try JSONDecoder().decode(ThreadSnapshot.self, from: page)
        func opened(_ snapshot: ThreadSnapshot) -> Transcript {
            let transcript = Transcript(threadId: chat.threadId)
            transcript.beginLoad()
            transcript.applySnapshot(snapshot)
            return transcript
        }
        let applyWhole = Self.time { _ = opened(wholeSnapshot) }
        let applyPage = Self.time { _ = opened(pageSnapshot) }
        Self.report("applySnapshot (main actor)", Self.ms(applyWhole), Self.ms(applyPage))

        let full = opened(wholeSnapshot)
        let paged = opened(pageSnapshot)
        let firstWhole = Self.time { _ = Self.uncachedRender(full) }
        let firstPage = Self.time { _ = Self.uncachedRender(paged) }
        Self.report("first render model: sections, rows, changes (main actor)", Self.ms(firstWhole), Self.ms(firstPage))

        // One streamed delta, then what the thread screen and its list evaluate for it (two readers of each list).
        let clock = ContinuousClock()
        var seq = 10
        let streamBefore = try clock.measure {
            for _ in 0..<100 {
                seq += 1
                full.apply(try HistoryFixture.textDelta(seq, item: "a\(chat.turns.count - 1)", " token"))
                _ = Self.uncachedRender(full) + Self.uncachedRender(full)
            }
        }
        let streamAfter = try clock.measure {
            for _ in 0..<100 {
                seq += 1
                paged.apply(try HistoryFixture.textDelta(seq, item: "a\(chat.turns.count - 1)", " token"))
                _ = Self.cachedRender(paged) + Self.cachedRender(paged)
            }
        }
        Self.report("per streamed delta (main actor)", Self.ms(streamBefore / 100), Self.ms(streamAfter / 100))

        // A render that changes no transcript data (a thread/updated event, a keyboard frame): cached lists are reused.
        let idleBefore = Self.time { _ = Self.uncachedRender(full) + Self.uncachedRender(full) }
        let idleAfter = Self.time { _ = Self.cachedRender(paged) + Self.cachedRender(paged) }
        Self.report("render without transcript change", Self.ms(idleBefore), Self.ms(idleAfter))

        // Paging back to the start, then the same render costs as the whole chat.
        let back = Transcript(threadId: chat.threadId)
        back.beginLoad()
        back.applySnapshot(pageSnapshot)
        let pageBack = try clock.measure {
            while let before = back.history.beforeTurnIndex, let generation = back.beginOlder() {
                let older = try JSONDecoder().decode(ThreadSnapshot.self, from: HistoryFixture.snapshotData(chat, seq: 1, turnLimit: ApolloStore.historyPage, before: before))
                back.applyOlder(older, generation: generation)
            }
        }
        print("HISTORY-BENCH | page back to the start (\(chat.turns.count / ApolloStore.historyPage) pages incl. decode) | \(Self.ms(pageBack)) | items equal: \(back.items.map(\.id) == chat.itemIds)")

        // Reconnect catch-up: 67 minutes of real core traffic was ~100k events, 90% of them item/*. Scaled to 20k frames.
        let items = 18_000, others = 2_000
        var frames: [Data] = []
        for n in 0..<items {
            frames.append(try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "method": "event", "params": [
                "seq": n, "threadId": "long", "at": HistoryFixture.at,
                "event": ["type": "item/delta", "threadId": "long", "itemId": "a1", "delta": ["type": "text", "text": "token \(n) "]] as [String: Any],
            ] as [String: Any]] as [String: Any]))
        }
        let thread = HistoryFixture.thread("long")
        var kept: [Data] = []
        for n in 0..<others {
            kept.append(try JSONSerialization.data(withJSONObject: ["jsonrpc": "2.0", "method": "event", "params": [
                "seq": items + n, "threadId": "long", "at": HistoryFixture.at, "event": ["type": "thread/updated", "thread": thread] as [String: Any],
            ] as [String: Any]] as [String: Any]))
        }
        struct Frame: Decodable { let params: EventEnvelope? }
        let replayAll = try Self.time(1) { for frame in frames + kept { _ = try JSONDecoder().decode(Frame.self, from: frame) } }
        let replayKept = try Self.time(1) { for frame in kept { _ = try JSONDecoder().decode(Frame.self, from: frame) } }
        let bytes = (frames + kept).reduce(0) { $0 + $1.count }, keptBytes = kept.reduce(0) { $0 + $1.count }
        Self.report("reconnect catch-up (\(items + others) events)", "\(Self.ms(replayAll)), \(bytes / 1024) KiB",
                    "\(Self.ms(replayKept)), \(keptBytes / 1024) KiB (omitItemReplay_v1)")
    }
}
