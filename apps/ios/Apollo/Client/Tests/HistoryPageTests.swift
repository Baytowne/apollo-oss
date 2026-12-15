import Foundation
import Testing
@testable import Apollo

private typealias F = HistoryFixture

@MainActor private func ids(_ transcript: Transcript) -> [String] { transcript.items.map(\.id) }

@MainActor private func text(_ transcript: Transcript, _ id: String) -> String? {
    for item in transcript.items where item.id == id {
        switch item {
        case .assistant(let message), .reasoning(let message): return message.text
        default: return nil
        }
    }
    return nil
}

/// Opens `chat` on its latest `page` turns at `seq`, as `ApolloStore.load(latestTurns:)` does.
@MainActor private func opened(_ chat: HistoryFixture.Chat, page: Int, seq: Int = 100) throws -> Transcript {
    let transcript = Transcript(threadId: chat.threadId)
    transcript.beginLoad()
    transcript.applySnapshot(try F.snapshot(chat, seq: seq, turnLimit: page))
    return transcript
}

/// Pages `transcript` back once with the core's reply for its cursor.
@MainActor private func pageBack(_ transcript: Transcript, _ chat: HistoryFixture.Chat, page: Int, seq: Int = 100) throws {
    let before = try #require(transcript.history.beforeTurnIndex)
    let generation = try #require(transcript.beginOlder())
    transcript.applyOlder(try F.snapshot(chat, seq: seq, turnLimit: page, before: before), generation: generation)
}

@Suite @MainActor
struct HistoryPageTranscriptTests {
    @Test func fixtureItemsAllDecode() throws {
        let chat = F.chat(.init(turns: 3, runningLast: true))
        let snapshot = try F.snapshot(chat, seq: 1)
        #expect(snapshot.items.count == chat.items.count)
        #expect(!snapshot.items.contains { if case .other = $0 { true } else { false } }, "every fixture item reads as its real kind")
    }

    @Test func aLongChatOpensOnItsLatestPageAndPagesBackToExactlyTheWholeChat() throws {
        let chat = F.chat(.small)
        let whole = Transcript(threadId: chat.threadId)
        whole.beginLoad()
        whole.applySnapshot(try F.snapshot(chat, seq: 100))
        let transcript = try opened(chat, page: 8)
        #expect(transcript.turns.map(\.index) == Array(22..<30))
        #expect(transcript.hasOlder && transcript.history.olderTurns == 22)
        #expect(ids(transcript) == Array(chat.itemIds.suffix(transcript.items.count)))
        var pages = 0
        while transcript.hasOlder {
            try pageBack(transcript, chat, page: 8)
            pages += 1
            #expect(pages < 10)
        }
        #expect(pages == 3)
        #expect(ids(transcript) == chat.itemIds)
        #expect(transcript.turns == whole.turns)
        // Settled history lays out exactly as the whole snapshot would.
        #expect(transcript.rows == whole.rows)
        #expect(transcript.foldedThrough == 100 && transcript.readThrough == 100)
    }

    @Test func aCoreWithoutPagesSendsTheWholeChat() throws {
        let chat = F.chat(.small)
        let transcript = Transcript(threadId: chat.threadId)
        transcript.beginLoad()
        transcript.applySnapshot(try F.snapshot(chat, seq: 5))
        #expect(transcript.history == .whole && !transcript.hasOlder)
        #expect(transcript.beginOlder() == nil)
        #expect(transcript.items.count == chat.items.count)
    }

    @Test func anIncompletePageWithoutACursorReadsAsComplete() throws {
        let history = try JSONDecoder().decode(SnapshotHistory.self, from: Data(#"{"complete":false,"beforeTurnIndex":null,"olderTurns":4,"latestPlanId":null}"#.utf8))
        #expect(history.complete && history.beforeTurnIndex == nil && history.olderTurns == 0)
    }

    @Test func anOlderPageThatCrossesAReconnectOrReloadIsDropped() throws {
        let chat = F.chat(.small)
        let transcript = try opened(chat, page: 8)
        let shown = ids(transcript)
        let generation = try #require(transcript.beginOlder())
        #expect(transcript.loadingOlder)
        transcript.prepareForReconnect()
        #expect(!transcript.loadingOlder)
        transcript.applyOlder(try F.snapshot(chat, seq: 100, turnLimit: 8, before: 22), generation: generation)
        #expect(ids(transcript) == shown)
        // The reload after reconnecting keeps what was shown; the old reply still cannot land.
        transcript.beginLoad()
        transcript.applySnapshot(try F.snapshot(chat, seq: 120, turnLimit: 8, from: transcript.oldestTurnIndex))
        transcript.applyOlder(try F.snapshot(chat, seq: 100, turnLimit: 8, before: 22), generation: generation)
        #expect(ids(transcript) == shown)
        #expect(transcript.history.beforeTurnIndex == 22)
    }

    @Test func aPageForAnotherCursorChangesNothing() throws {
        let chat = F.chat(.small)
        let transcript = try opened(chat, page: 8)
        let shown = ids(transcript)
        let generation = try #require(transcript.beginOlder())
        // Turns at or after the cursor are already shown.
        transcript.applyOlder(try F.snapshot(chat, seq: 100, turnLimit: 8, before: 25), generation: generation)
        #expect(ids(transcript) == shown && !transcript.loadingOlder && transcript.history.beforeTurnIndex == 22)
    }

    @Test func oneOlderPageAtATime() throws {
        let transcript = try opened(F.chat(.small), page: 8)
        #expect(transcript.beginOlder() != nil)
        #expect(transcript.beginOlder() == nil)
    }

    @Test func streamingAndOpenRequestsContinueWhileAnOlderPageLoads() throws {
        var shape = HistoryFixture.Shape.small
        shape.runningLast = true
        let chat = F.chat(shape)
        let transcript = try opened(chat, page: 8)
        #expect(transcript.pendingRequests.map(\.id) == ["q29"])
        let generation = try #require(transcript.beginOlder())
        transcript.apply(try F.textDelta(101, item: "a29", " and more"))
        transcript.apply(try F.textDelta(102, item: "a29", " text"))
        transcript.applyOlder(try F.snapshot(chat, seq: 100, turnLimit: 8, before: 22), generation: generation)
        #expect(text(transcript, "a29") == "Streaming answer so far and more text")
        transcript.apply(try F.textDelta(103, item: "a29", "!"))
        #expect(text(transcript, "a29") == "Streaming answer so far and more text!")
        #expect(transcript.pendingRequests.map(\.id) == ["q29"])
        #expect(transcript.openQuestions == ["question-29"])
        #expect(transcript.foldedThrough == 103)
    }

    @Test func aLiveChangeNewerThanThePageWinsAndAnEarlyArrivalReturnsToItsPlace() throws {
        let chat = F.chat(.small)
        let transcript = try opened(chat, page: 8, seq: 100)
        // A settled turn's answer is rewritten live after the page below was read (seq 101 > page seq 100).
        var edited = chat.items.first { $0.json["id"] as? String == "a5" }!.json
        edited["text"] = "Live rewrite"
        transcript.apply(try F.completed(101, edited))
        #expect(ids(transcript).last == "a5", "unknown until its page arrives, so it waits at the end")
        while transcript.hasOlder { try pageBack(transcript, chat, page: 8, seq: 100) }
        #expect(ids(transcript) == chat.itemIds, "back in its own turn")
        #expect(text(transcript, "a5") == "Live rewrite")

        // A page read after the live change carries it already and wins.
        let later = try opened(chat, page: 8, seq: 100)
        later.apply(try F.completed(101, edited))
        var newer = chat
        if let i = newer.items.firstIndex(where: { $0.json["id"] as? String == "a5" }) { newer.items[i].json["text"] = "Newer on the core" }
        while later.hasOlder { try pageBack(later, newer, page: 8, seq: 150) }
        #expect(text(later, "a5") == "Newer on the core")
        #expect(ids(later) == chat.itemIds)
    }

    @Test func unansweredApprovalsInOlderPagesAreClosed() throws {
        var chat = F.chat(.small)
        chat.items.insert((2, ["kind": "approval_request", "id": "ap2", "threadId": "long", "turnId": "turn2", "createdAt": F.at,
                               "requestId": "req2", "toolName": "bash", "tier": "exec", "title": "run", "content": [] as [Any],
                               "decision": NSNull(), "expiresAt": F.at]), at: 10)
        let transcript = try opened(chat, page: 8)
        while transcript.hasOlder { try pageBack(transcript, chat, page: 8) }
        #expect(transcript.expiredRequests.contains("req2"))
        #expect(transcript.pendingRequests.isEmpty)
    }

    @Test func derivedListsFollowEveryChangeButStreamedTextLeavesFileChangesAlone() throws {
        var shape = HistoryFixture.Shape.small
        shape.runningLast = true
        let chat = F.chat(shape)
        let transcript = try opened(chat, page: 8)
        let changes = transcript.fileChanges.map(\.path)
        let tools = transcript.toolRevision
        let rowsBefore = transcript.rows
        transcript.apply(try F.textDelta(101, item: "a29", " more"))
        #expect(transcript.toolRevision == tools)
        #expect(transcript.fileChanges.map(\.path) == changes)
        #expect(transcript.rows != rowsBefore, "rows are rebuilt for the new text")
        guard case .assistant(let message)? = transcript.items.first(where: { $0.id == "a29" }) else { Issue.record("answer"); return }
        #expect(message.text.hasSuffix(" more"))
        transcript.apply(try F.envelope(102, ["type": "item/delta", "threadId": "long", "itemId": "tool29-1",
                                               "delta": ["type": "tool_status", "status": "completed"]]))
        #expect(transcript.toolRevision != tools)
        // A closed request leaves the dock at once.
        transcript.markExpired("question-29")
        #expect(transcript.pendingRequests.isEmpty)
    }

    @Test func theNewestPlanNamedByTheCoreStaysTheNewestUntilItsPageLoads() throws {
        var chat = F.chat(.small)
        chat.items.insert((3, ["kind": "plan_proposal", "id": "plan3", "threadId": "long", "turnId": "turn3", "createdAt": F.at,
                               "title": "Plan", "text": "Steps", "decision": "approved"]), at: 12)
        var data = try JSONSerialization.jsonObject(with: F.snapshotData(chat, seq: 100, turnLimit: 8)) as! [String: Any]
        var history = data["history_v1"] as! [String: Any]
        history["latestPlanId"] = "plan3"
        data["history_v1"] = history
        let transcript = Transcript(threadId: "long")
        transcript.beginLoad()
        transcript.applySnapshot(try JSONDecoder().decode(ThreadSnapshot.self, from: JSONSerialization.data(withJSONObject: data)))
        #expect(transcript.latestPlanId == "plan3")
        while transcript.hasOlder { try pageBack(transcript, chat, page: 8) }
        #expect(transcript.latestPlanId == "plan3")
        let plan = transcript.sections.flatMap(\.parts).first { $0.id == "plan3" }
        #expect(plan == .plan(PlanProposal(id: "plan3", threadId: "long", turnId: "turn3", title: "Plan", text: "Steps", decision: .approved), latest: true))
    }

    @Test func aResyncForgetsPagesAndTheirCursor() throws {
        let transcript = try opened(F.chat(.small), page: 8)
        _ = transcript.beginOlder()
        transcript.reset()
        #expect(transcript.history == .whole && !transcript.loadingOlder && transcript.items.isEmpty && transcript.oldestTurnIndex == nil)
    }
}

// MARK: - Store

private struct HistoryTimeout: Error {}

@MainActor private func eventually(_ condition: () -> Bool) async throws {
    for _ in 0..<500 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    throw HistoryTimeout()
}

/// An in-memory core serving synthetic chats with the core's page rules. No network or owner state.
@MainActor private final class HistoryCore {
    var chats: [String: HistoryFixture.Chat] = [:]
    var seq = 100
    var held: Set<String> = []
    var failures: [String: RPCError] = [:]
    private(set) var log: [(method: String, params: [String: JSONValue])] = []
    private(set) var sockets: [HistorySocket] = []

    func open() -> HistorySocket {
        let socket = HistorySocket(core: self)
        sockets.append(socket)
        return socket
    }

    func calls(_ method: String) -> [[String: JSONValue]] { log.filter { $0.method == method }.map(\.params) }

    func threadGets(_ id: String) -> [[String: JSONValue]] { calls("thread/get").filter { $0["threadId"] == .string(id) } }

    func reply(_ method: String, _ params: [String: JSONValue]) async throws -> Data {
        log.append((method, params))
        let hold = method == "thread/get" ? "thread/get:\(params["threadId"]?.text ?? "")\(params["beforeTurnIndex_v1"] == nil ? "" : ":older")" : method
        try await eventually { !self.held.contains(hold) && !self.held.contains(method) }
        if let failure = failures[method] { throw failure }
        switch method {
        case "hello": return Data(#"{"serverVersion":"fixture","protocolVersion":1,"plugins":[],"seq":\#(seq)}"#.utf8)
        case "subscribe": return Data(#"{"seq":\#(seq)}"#.utf8)
        case "thread/list": return Data(#"{"threads":[]}"#.utf8)
        case "models/list": return Data(#"{"models":[]}"#.utf8)
        case "connections/list": return Data(#"{"connections":[]}"#.utf8)
        case "thread/get":
            guard let threadId = params["threadId"]?.text, let chat = chats[threadId] else { throw RPCError(code: .notFound, message: "no chat") }
            let int = { (key: String) -> Int? in if case .int(let value)? = params[key] { value } else { nil } }
            return HistoryFixture.snapshotData(chat, seq: seq, turnLimit: int("turnLimit_v1"), before: int("beforeTurnIndex_v1"), from: int("fromTurnIndex_v1"))
        default: return Data("{}".utf8)
        }
    }
}

private actor HistorySocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: HistoryCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: HistoryCore) {
        let (events, sink) = AsyncStream.makeStream(of: EventEnvelope.self)
        self.events = events
        self.sink = sink
        self.core = core
    }

    func start() {}
    func emit(_ envelope: EventEnvelope) { sink.yield(envelope) }

    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        guard !closed else { throw RPCError.disconnected }
        let data = try await core.reply(method, params)
        guard !closed else { throw RPCError.disconnected }
        return try JSONDecoder().decode(R.self, from: data)
    }

    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func close() {
        closed = true
        sink.finish()
        for waiter in waiters { waiter.resume() }
        waiters = []
    }
}

@MainActor private func historyOnline(_ chats: [HistoryFixture.Chat]) async throws -> (HistoryCore, ApolloStore, Task<Void, Never>) {
    let core = HistoryCore()
    for chat in chats { core.chats[chat.threadId] = chat }
    let store = ApolloStore(idToken: { "fixture-token" }, connect: { _ in core.open() })
    try store.setCoreURL("ws://127.0.0.1:1")
    let run = Task { await store.run() }
    try await eventually { store.link == .online }
    return (core, store, run)
}

/// Drops the live socket and waits for the store's next attach.
@MainActor private func reconnect(_ core: HistoryCore, _ store: ApolloStore) async throws {
    let attached = store.attachCount
    let sockets = core.sockets.count
    await core.sockets.last?.close()
    try await eventually { core.sockets.count > sockets && store.attachCount > attached && store.link == .online }
}

@Suite(.serialized, .timeLimit(.minutes(1))) @MainActor
struct HistoryPageStoreTests {
    @Test func aChatScreenOpensOnItsLatestPageAndPagesBackOnRequest() async throws {
        let chat = F.chat(.small)
        let (core, store, run) = try await historyOnline([chat]); defer { run.cancel() }
        await store.load("long", latestTurns: 8)
        #expect(core.threadGets("long").last == ["threadId": .string("long"), "turnLimit_v1": .int(8)])
        let transcript = store.transcript(for: "long")
        #expect(transcript.phase == .ready && transcript.history.beforeTurnIndex == 22)
        await store.loadOlder("long", turns: 8)
        #expect(core.threadGets("long").last == ["threadId": .string("long"), "turnLimit_v1": .int(8), "beforeTurnIndex_v1": .int(22)])
        #expect(transcript.history.beforeTurnIndex == 14 && transcript.turns.first?.index == 14)
        #expect(await store.loadAllHistory("long"))
        #expect(ids(transcript) == chat.itemIds && !transcript.hasOlder)
        // Nothing older remains, so nothing more is asked.
        let asked = core.threadGets("long").count
        await store.loadOlder("long")
        #expect(core.threadGets("long").count == asked)
    }

    @Test func aReconnectReloadsTheOpenChatAsWideAsItWasAndNothingElse() async throws {
        let open = F.chat(.small, threadId: "long")
        let other = F.chat(.small, threadId: "other")
        let (core, store, run) = try await historyOnline([open, other]); defer { run.cancel() }
        await store.load("other", latestTurns: 8)
        await store.load("long", latestTurns: 8)
        await store.loadOlder("long", turns: 8)
        store.open("long")
        try await reconnect(core, store)
        try await eventually { store.transcript(for: "long").phase == .ready && core.threadGets("long").count == 3 }
        #expect(core.threadGets("long").last == ["threadId": .string("long"), "turnLimit_v1": .int(8), "fromTurnIndex_v1": .int(14)])
        #expect(store.transcript(for: "long").turns.first?.index == 14, "pages the reader opened stay open")
        // The other cached chat waits, empty, until a view on screen asks for it again.
        #expect(core.threadGets("other").count == 1)
        #expect(store.transcript(for: "other").phase == .empty)
        // The catch-up replay leaves transcript items out; the transcripts reload by snapshot instead.
        #expect(core.calls("subscribe").last?["omitItemReplay_v1"] == .bool(true))
        await store.load("other")
        #expect(core.threadGets("other").last?["turnLimit_v1"] == .int(8), "a paged chat reloads as a page")
    }

    @Test func aSecondAskForOlderWaitsForTheFirst() async throws {
        let (core, store, run) = try await historyOnline([F.chat(.small)]); defer { run.cancel() }
        await store.load("long", latestTurns: 8)
        core.held.insert("thread/get:long:older")
        let first = Task { await store.loadOlder("long", turns: 8) }
        try await eventually { core.threadGets("long").count == 2 }
        let second = Task { await store.loadOlder("long", turns: 8) }
        try await Task.sleep(for: .milliseconds(50))
        core.held.remove("thread/get:long:older")
        await first.value
        await second.value
        #expect(core.threadGets("long").count == 2)
        #expect(store.transcript(for: "long").history.beforeTurnIndex == 14)
    }

    @Test func anOlderReplyCrossingAReconnectIsDropped() async throws {
        let chat = F.chat(.small)
        let (core, store, run) = try await historyOnline([chat]); defer { run.cancel() }
        await store.load("long", latestTurns: 8)
        store.open("long")
        core.held.insert("thread/get:long:older")
        let older = Task { await store.loadOlder("long", turns: 8) }
        try await eventually { core.threadGets("long").count == 2 }
        try await reconnect(core, store)
        // Released only after the reconnect: its reply comes back on a closed socket for an old generation.
        core.held.remove("thread/get:long:older")
        await older.value
        try await eventually { store.transcript(for: "long").phase == .ready && core.threadGets("long").count == 3 }
        let transcript = store.transcript(for: "long")
        #expect(transcript.turns.first?.index == 22 && !transcript.loadingOlder && transcript.olderError == nil)
        #expect(ids(transcript) == Array(chat.itemIds.suffix(transcript.items.count)))
    }

    @Test func switchingChatsQuicklyKeepsEachReplyInItsOwnChat() async throws {
        let a = F.chat(.small, threadId: "a")
        let b = F.chat(.init(turns: 3, reasoningPerTurn: 0, toolsPerTurn: 1, answersPerTurn: 1, requestsPerTurn: 0, outputBytes: 50), threadId: "b")
        let (core, store, run) = try await historyOnline([a, b]); defer { run.cancel() }
        core.held = ["thread/get:a", "thread/get:b"]
        store.open("a")
        let loadA = Task { await store.load("a", latestTurns: 8) }
        store.open("b")
        let loadB = Task { await store.load("b", latestTurns: 8) }
        store.open("a")
        let againA = Task { await store.load("a", latestTurns: 8) }
        try await eventually { core.threadGets("a").count == 1 && core.threadGets("b").count == 1 }
        core.held.remove("thread/get:b")
        await loadB.value
        core.held.remove("thread/get:a")
        await loadA.value
        await againA.value
        #expect(core.threadGets("a").count == 1, "a chat already loading is not asked for twice")
        #expect(ids(store.transcript(for: "b")) == b.itemIds)
        #expect(store.transcript(for: "a").turns.map(\.index) == Array(22..<30))
        #expect(store.transcript(for: "a").turns.allSatisfy { $0.threadId == "a" })
        #expect(store.transcript(for: "b").turns.allSatisfy { $0.threadId == "b" })
        #expect(store.selection == "a")
    }

    @Test func anAgentsOwnChatThatOpenedAsAPageLoadsWhole() async throws {
        let agent = F.chat(.small, threadId: "agent", subagent: true)
        let (core, store, run) = try await historyOnline([agent]); defer { run.cancel() }
        // Opened before its thread was listed, so the screen asked for a page.
        await store.load("agent", latestTurns: 8)
        let transcript = store.transcript(for: "agent")
        #expect(!transcript.hasOlder && ids(transcript) == agent.itemIds)
        #expect(core.threadGets("agent").count > 1)
    }

    @Test func pagingToTheStartStopsOnAFailure() async throws {
        let (core, store, run) = try await historyOnline([F.chat(.small)]); defer { run.cancel() }
        await store.load("long", latestTurns: 8)
        core.failures["thread/get"] = RPCError(code: .unknown, message: "core busy")
        #expect(await store.loadAllHistory("long") == false)
        let transcript = store.transcript(for: "long")
        #expect(transcript.olderError != nil && !transcript.loadingOlder && transcript.history.beforeTurnIndex == 22)
        #expect(core.threadGets("long").count == 2, "one failed page, no retry loop")
        core.failures = [:]
        #expect(await store.loadAllHistory("long"))
        #expect(transcript.olderError == nil)
    }
}
