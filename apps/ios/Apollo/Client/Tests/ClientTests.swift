import AVFoundation
import Foundation
import SwiftUI
import Testing
@testable import Apollo

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func envelope(_ seq: Int, _ event: String) throws -> EventEnvelope {
    try decode(EventEnvelope.self, #"{"seq":\#(seq),"threadId":"t1","at":"2026-10-10T10:00:00.000Z","event":\#(event)}"#)
}

private let at = "2026-10-10T10:00:00.000Z"

private func threadJSON(_ id: String, updatedAt: String = at, pinned: Bool? = nil) -> String {
    let pin = pinned.map { #","pinned":\#($0)"# } ?? ""
    return #"{"id":"\#(id)","title":"Chat \#(id)","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"\#(at)","updatedAt":"\#(updatedAt)","usage":null\#(pin)}"#
}

private func textDelta(_ text: String, item: String = "i1") -> String {
    #"{"type":"item/delta","threadId":"t1","itemId":"\#(item)","delta":{"type":"text","text":"\#(text)"}}"#
}

private func assistant(_ text: String, id: String = "i1", complete: Bool = false) -> String {
    #"{"kind":"assistant_message","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)","text":"\#(text)","complete":\#(complete)}"#
}

private func approval(_ requestId: String, id: String) -> String {
    #"{"kind":"approval_request","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)","requestId":"\#(requestId)","toolCallId":"tc-\#(requestId)","toolName":"bash","tier":"exec","title":"run tests","content":[{"type":"terminal","command":"npm test","output":"","exitCode":null}],"decision":null,"expiresAt":"2026-10-10T10:05:00.000Z"}"#
}

/// A question as the core sends it today: no deadline, so no `expiresAt`.
private func question(_ requestId: String, id: String) -> String {
    #"{"kind":"question_request","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)","requestId":"\#(requestId)","question":"Which database?","options":["Postgres","SQLite"],"answer":null}"#
}

private func answered(_ requestId: String, _ answer: String?, thread: String = "t1") -> String {
    let value = answer.map { "\"\($0)\"" } ?? "null"
    return #"{"type":"question/answered","threadId":"\#(thread)","requestId":"\#(requestId)","answer":\#(value)}"#
}

private func questionOf(_ item: Item?) -> QuestionRequest? {
    guard case .question(let question) = item else { return nil }
    return question
}

/// Without `pendingQuestions` the snapshot reads like one from a core older than questions.
private func snapshot(seq: Int, items: [String], pendingQuestions: [String]? = nil) throws -> ThreadSnapshot {
    let pending = pendingQuestions.map { #","pendingQuestions":[\#($0.joined(separator: ","))]"# } ?? ""
    return try decode(ThreadSnapshot.self, #"{"thread":\#(threadJSON("t1")),"turns":[],"items":[\#(items.joined(separator: ","))],"pendingApprovals":[]\#(pending),"seq":\#(seq)}"#)
}

private func text(of item: Item?) -> String? {
    guard case .assistant(let message) = item else { return nil }
    return message.text
}

@MainActor
struct TranscriptTests {
    @Test func liveEventsThatCrossTheSnapshotFoldExactlyOnce() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        // Arrive while thread/get is in flight: seq 5 is inside the snapshot, seq 7 is newer.
        transcript.apply(try envelope(5, textDelta("b")))
        transcript.apply(try envelope(7, textDelta("c")))
        transcript.applySnapshot(try snapshot(seq: 6, items: [assistant("ab")]))
        #expect(text(of: transcript.items.first) == "abc")
        // A late copy of an event the snapshot already holds changes nothing.
        transcript.apply(try envelope(6, textDelta("x")))
        transcript.apply(try envelope(8, textDelta("d")))
        #expect(text(of: transcript.items.first) == "abcd")
        #expect(transcript.foldedThrough == 8)
    }

    @Test func approvalResolutionMatchesTheExactRequestId() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, items: []))
        transcript.apply(try envelope(2, #"{"type":"approval/requested","request":\#(approval("r1", id: "a1"))}"#))
        transcript.apply(try envelope(3, #"{"type":"approval/requested","request":\#(approval("r2", id: "a2"))}"#))
        transcript.apply(try envelope(4, #"{"type":"approval/resolved","threadId":"t1","requestId":"r2","decision":"deny"}"#))
        #expect(transcript.pendingApprovals.map(\.requestId) == ["r1"])
        guard case .approval(let second) = transcript.items.last else { Issue.record("missing approval"); return }
        #expect(second.decision == .deny)
    }

    @Test func questionAnswersLandOnlyOnTheirExactRequest() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, items: []))
        #expect(transcript.openQuestions.isEmpty)
        transcript.apply(try envelope(2, #"{"type":"question/requested","request":\#(question("q1", id: "k1"))}"#))
        transcript.apply(try envelope(3, #"{"type":"question/requested","request":\#(question("q2", id: "k2"))}"#))
        transcript.apply(try envelope(4, answered("q2", "SQLite")))
        // A request never asked here changes nothing.
        transcript.apply(try envelope(5, answered("q9", "Postgres")))
        #expect(transcript.openQuestions == ["q1"])
        #expect(questionOf(transcript.items.first)?.answer == nil)
        #expect(questionOf(transcript.items.last)?.answer == "SQLite")
    }

    @Test func anExpiredOrAbortedQuestionClosesWithNoAnswer() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, items: [question("q1", id: "k1")], pendingQuestions: [question("q1", id: "k1")]))
        #expect(transcript.openQuestions == ["q1"])
        transcript.apply(try envelope(2, answered("q1", nil)))
        #expect(transcript.openQuestions.isEmpty)
        #expect(questionOf(transcript.items.first)?.answer == nil)
    }

    @Test func interruptedTurnCannotOfferApprovalOrQuestionAgainAfterReplay() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, items: [approval("r1", id: "a1"), question("q1", id: "k1")]))
        #expect(transcript.pendingApprovals.isEmpty)
        #expect(transcript.expiredRequests.contains("r1"))
        #expect(transcript.openQuestions.isEmpty)

        transcript.apply(try envelope(2, #"{"type":"approval/requested","request":\#(approval("r2", id: "a2"))}"#))
        transcript.apply(try envelope(3, #"{"type":"question/requested","request":\#(question("q2", id: "k2"))}"#))
        #expect(transcript.pendingApprovals.map(\.requestId) == ["r2"])
        #expect(transcript.openQuestions == ["q2"])
        let ended = #"{"type":"turn/ended","turn":{"id":"u1","threadId":"t1","index":0,"status":"aborted","startedAt":"\#(at)","endedAt":"\#(at)","error":"core restarted"}}"#
        transcript.apply(try envelope(4, ended))
        #expect(transcript.pendingApprovals.isEmpty)
        #expect(transcript.expiredRequests.contains("r2"))
        #expect(transcript.openQuestions.isEmpty)
    }

    @Test func aQuestionAnswerThatCrossedTheSnapshotFoldsExactlyOnce() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        let requested = #"{"type":"question/requested","request":\#(question("q1", id: "k1"))}"#
        transcript.apply(try envelope(5, requested))
        transcript.apply(try envelope(7, answered("q1", "Postgres")))
        // Taken at seq 6: q1 is still pending there, so the seq-7 answer must win over it.
        transcript.applySnapshot(try snapshot(seq: 6, items: [question("q1", id: "k1")], pendingQuestions: [question("q1", id: "k1")]))
        #expect(transcript.openQuestions.isEmpty)
        #expect(questionOf(transcript.items.first)?.answer == "Postgres")
        // A late copy of the request cannot reopen it.
        transcript.apply(try envelope(5, requested))
        #expect(transcript.openQuestions.isEmpty)
        #expect(transcript.items.count == 1)
    }

    @Test func terminalFramesReplaceTheirCommandAndKeepOtherContent() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        let tool = #"{"kind":"tool_call","id":"i1","threadId":"t1","turnId":"u1","createdAt":"\#(at)","toolCallId":"tc1","name":"bash","title":"npm test","tier":"exec","status":"in_progress","input":{"command":"npm test"},"content":[{"type":"text","text":"note"}],"locations":[],"output":null,"error":null,"startedAt":null,"endedAt":null}"#
        transcript.applySnapshot(try snapshot(seq: 1, items: [tool]))
        let frame = { (output: String) in #"{"type":"item/delta","threadId":"t1","itemId":"i1","delta":{"type":"tool_content","content":{"type":"terminal","command":"npm test","output":"\#(output)","exitCode":null}}}"# }
        transcript.apply(try envelope(2, frame("1 passing")))
        transcript.apply(try envelope(3, frame("2 passing")))
        transcript.apply(try envelope(4, #"{"type":"item/delta","threadId":"t1","itemId":"i1","delta":{"type":"tool_status","status":"completed"}}"#))
        guard case .tool(let call) = transcript.items.first else { Issue.record("missing tool call"); return }
        #expect(call.status == .completed)
        #expect(call.content == [.text("note"), .terminal(command: "npm test", output: "2 passing", exitCode: nil)])
    }

    @Test func netFileChangesSpanFirstAndLastEdit() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        let edit = { (id: String, old: String, new: String) in
            #"{"kind":"tool_call","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)","toolCallId":"\#(id)","name":"edit","title":"edit a.ts","tier":"write","status":"completed","input":null,"content":[{"type":"diff","path":"/p/a.ts","oldText":"\#(old)","newText":"\#(new)"}],"locations":["/p/a.ts"],"output":null,"error":null,"startedAt":null,"endedAt":null}"#
        }
        transcript.applySnapshot(try snapshot(seq: 1, items: [edit("e1", "a", "b"), edit("e2", "b", "c")]))
        let changes = transcript.fileChanges
        #expect(changes.count == 1)
        #expect(changes.first?.oldText == "a")
        #expect(changes.first?.newText == "c")
    }
}

@MainActor
struct StoreTests {
    @Test func duplicateEventsAreIgnoredAndPinnedThreadsLeaveRecent() throws {
        let store = ApolloStore()
        store.apply(try envelope(1, #"{"type":"thread/created","thread":\#(threadJSON("a"))}"#))
        store.apply(try envelope(2, #"{"type":"thread/created","thread":\#(threadJSON("b"))}"#))
        store.apply(try envelope(3, #"{"type":"thread/updated","thread":\#(threadJSON("a", updatedAt: "2026-10-10T10:01:00.000Z", pinned: true))}"#))
        // Replayed again after a reconnect: at or below the cursor, so ignored.
        store.apply(try envelope(2, #"{"type":"thread/updated","thread":\#(threadJSON("b", updatedAt: "2026-10-10T11:00:00.000Z", pinned: true))}"#))
        #expect(store.lastSeq == 3)
        #expect(store.pinnedThreads.map(\.id) == ["a"])
        #expect(store.recentThreads.map(\.id) == ["b"])
    }

    @Test func threadListRepliesThatCrossLiveEventsKeepTheNewerState() throws {
        let store = ApolloStore()
        store.apply(try envelope(1, #"{"type":"thread/created","thread":\#(threadJSON("a"))}"#))
        store.apply(try envelope(2, #"{"type":"thread/created","thread":\#(threadJSON("gone"))}"#))
        let requestedAt = store.lastSeq
        // Live events land before the reply that was computed earlier.
        store.apply(try envelope(3, #"{"type":"thread/updated","thread":\#(threadJSON("a", updatedAt: "2026-10-10T10:02:00.000Z", pinned: true))}"#))
        store.apply(try envelope(4, #"{"type":"thread/deleted","threadId":"gone"}"#))
        store.apply(try envelope(5, #"{"type":"thread/created","thread":\#(threadJSON("new"))}"#))
        let stale = try decode(ThreadList.self, #"{"threads":[\#(threadJSON("a")),\#(threadJSON("gone"))]}"#)
        store.applyThreadList(stale.threads, requestedAt: requestedAt)
        #expect(store.threads["a"]?.isPinned == true)
        #expect(store.threads["gone"] == nil)
        #expect(store.threads["new"] != nil)
    }
    @Test func remoteCoreRequiresTLSBeforeOwnerTokenIsUsed() throws {
        let old = UserDefaults.standard.string(forKey: ApolloStore.coreURLKey)
        defer {
            if let old { UserDefaults.standard.set(old, forKey: ApolloStore.coreURLKey) }
            else { UserDefaults.standard.removeObject(forKey: ApolloStore.coreURLKey) }
        }
        let store = ApolloStore(manualCore: { nil })
        #expect(throws: RPCError.self) { try store.setCoreURL("ws://example.com/rpc") }
        try store.setCoreURL("wss://example.com/rpc")
        #expect(store.coreURLString == "wss://example.com/rpc")
        try store.setCoreURL("ws://127.0.0.1:7345/rpc")
        #expect(store.coreURLString == "ws://127.0.0.1:7345/rpc")
    }

    @Test func anotherChatsAnswerNeverReachesThisOne() throws {
        let store = ApolloStore()
        let transcript = store.transcript(for: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, items: [question("q1", id: "k1")], pendingQuestions: [question("q1", id: "k1")]))
        store.apply(try envelope(2, answered("q1", "Postgres", thread: "t2")))
        #expect(transcript.openQuestions == ["q1"])
        #expect(questionOf(transcript.items.first)?.answer == nil)
    }

    @Test func aBlankAnswerIsRefusedBeforeAnyCall() async throws {
        let store = ApolloStore()
        let asked = try decode(QuestionRequest.self, question("q1", id: "k1"))
        await #expect(throws: RPCError(code: .invalidParams, message: "Write an answer of 1–8000 characters.")) {
            try await store.answer(asked, with: " \n ")
        }
    }
}

struct WireTests {
    @Test func unknownShapesDecodeWithoutDroppingTheCursor() throws {
        let unknown = try envelope(9, #"{"type":"thread/archived","threadId":"t1"}"#)
        #expect(unknown.seq == 9)
        guard case .unsupported(let type) = unknown.event else { Issue.record("expected unsupported"); return }
        #expect(type == "thread/archived")
        let broken = try envelope(10, #"{"type":"item/started","item":{"kind":"assistant_message"}}"#)
        #expect(broken.seq == 10)
        let item = try decode(Item.self, #"{"kind":"canvas","id":"x","threadId":"t1","turnId":"u1","createdAt":"\#(at)"}"#)
        #expect(item.id == "x")
        let thread = try decode(ChatThread.self, threadJSON("old"))
        #expect(thread.isPinned == false)
        #expect(try decode(ToolStatus.self, #""paused""#) == .pending)
    }

    @Test func anAnswerIsAnOptionOrTheOwnersOwnTextForThisExactRequest() throws {
        let asked = try decode(QuestionRequest.self, question("q1", id: "k1"))
        #expect(asked.options == ["Postgres", "SQLite"])
        #expect(asked.resolution("SQLite") == ["threadId": .string("t1"), "requestId": .string("q1"), "answer": .string("SQLite")])
        #expect(asked.resolution("  MySQL, we run it \n") == ["threadId": .string("t1"), "requestId": .string("q1"), "answer": .string("MySQL, we run it")])
        #expect(asked.resolution("") == nil)
        #expect(asked.resolution(String(repeating: "x", count: 8001)) == nil)
    }

    @Test func lineDiffCountsAndFoldsUnchangedRuns() {
        let old = (1...20).map { "line \($0)" }.joined(separator: "\n")
        let new = old.replacingOccurrences(of: "line 10", with: "line ten") + "\nline 21"
        let lines = LineDiff.diff(old: old, new: new)
        let counts = LineDiff.counts(lines)
        #expect(counts.added == 2)
        #expect(counts.removed == 1)
        let hunks = LineDiff.hunks(lines)
        #expect(hunks.first == DiffLine(op: .skipped, text: "6 unchanged lines"))
        #expect(hunks.contains(DiffLine(op: .removed, text: "line 10")))
        #expect(hunks.contains(DiffLine(op: .added, text: "line ten")))
        #expect(LineDiff.diff(old: "a\r\nb", new: "a\r\nc").map(\.op) == [.same, .removed, .added])
    }
}

@MainActor
struct WindowInputTests {
    @Test func aLetterboxTapCannotClickOutsideTheSelectedWindow() {
        let container = CGSize(width: 300, height: 300)
        let image = CGSize(width: 400, height: 200)
        #expect(normalizedWindowPoint(CGPoint(x: 150, y: 150), in: container, image: image) == CGPoint(x: 0.5, y: 0.5))
        #expect(normalizedWindowPoint(CGPoint(x: 150, y: 10), in: container, image: image) == nil)
        #expect(normalizedWindowPoint(CGPoint(x: 150, y: 290), in: container, image: image) == nil)
    }
}

@MainActor
struct ContextTests {
    @Test func aModelSwitchNeverTreatsThePreviousModelsTokensAsCurrent() throws {
        let source = threadJSON("t1").replacingOccurrences(of: "\"usage\":null", with: #""usage":{"inputTokens":900000,"modelId":"old","contextWindow":1000000,"costUsd":null}"#)
        let thread = try decode(ChatThread.self, source)
        let selected = try decode(ModelInfo.self, #"{"id":"m","contextWindow":272000,"thinkingLevels":["low","medium","high"]}"#)
        #expect(contextInfo(thread, model: selected) == ContextInfo(usedTokens: nil, limitTokens: 272000))
        let current = try decode(ChatThread.self, source.replacingOccurrences(of: "\"modelId\":\"old\"", with: "\"modelId\":\"m\""))
        #expect(contextInfo(current, model: selected) == ContextInfo(usedTokens: 900000, limitTokens: 1000000))
    }
}

struct ChatLayoutTests {
    private func item(_ json: String) throws -> Item { try decode(Item.self, json) }

    private func turn(_ status: String, error: String? = nil) throws -> Turn {
        let value = error.map { "\"\($0)\"" } ?? "null"
        return try decode(Turn.self, #"{"id":"u1","threadId":"t1","index":0,"status":"\#(status)","startedAt":"\#(at)","endedAt":"\#(at)","error":\#(value)}"#)
    }

    private func user(_ id: String, _ text: String) -> String {
        #"{"kind":"user_message","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)","text":"\#(text)"}"#
    }

    private func tool(_ id: String, name: String = "bash") -> String {
        #"{"kind":"tool_call","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)","toolCallId":"tc-\#(id)","name":"\#(name)","title":"\#(name) \#(id)","tier":"exec","status":"completed","input":{},"content":[],"locations":[],"output":"ok","error":null,"startedAt":"2026-10-10T10:00:00.000Z","endedAt":"2026-10-10T10:00:03.000Z"}"#
    }

    @Test func toolWorkFoldsBetweenVisibleMessagesAndTheAnswerEndsTheTurn() throws {
        let reasoning = #"{"kind":"reasoning","id":"r1","threadId":"t1","turnId":"u1","createdAt":"\#(at)","text":"plan","complete":true}"#
        let allowed = approval("q1", id: "a1").replacingOccurrences(of: #""decision":null"#, with: #""decision":"allow_once""#)
        let items = try [user("m1", "fix it"), reasoning, tool("c1"), allowed, assistant("Done.", id: "m2", complete: true)].map(item)
        let sections = TurnSection.build(items: items, turns: [try turn("completed")], expired: [], openQuestions: [])
        #expect(sections.map(\.parts).map { $0.map(\.id) } == [["m1", "run:r1", "m2"]])
        guard case .run(let run) = sections[0].parts[1] else { Issue.record("expected a run"); return }
        #expect(run.steps.count == 3 && run.waiting == nil && run.summary == "Ran a command" && run.duration == 3)
        #expect(sections[0].answer?.id == "m2" && !sections[0].isWorking)
    }

    @Test func aSteerSplitsRunsAWaitingRequestShowsAndAFailedTurnShowsItsErrorOnce() throws {
        let waiting = TurnSection.build(items: try [user("m1", "go"), tool("c1"), approval("q1", id: "a1")].map(item),
                                        turns: [try turn("running")], expired: [], openQuestions: [])
        guard case .run(let run) = waiting[0].parts.last else { Issue.record("expected a run"); return }
        #expect(run.waiting?.id == "a1" && !waiting[0].isWorking)

        let raw = "LiteLLM HTTP 503: upstream unavailable"
        let notice = #"{"kind":"notice","id":"n1","threadId":"t1","turnId":"u1","createdAt":"\#(at)","level":"error","text":"Provider error: \#(raw)"}"#
        let items = try [user("m1", "go"), tool("c1"), user("m2", "also this"), tool("c2", name: "read_file"), notice].map(item)
        let failed = TurnSection.build(items: items, turns: [try turn("error", error: raw)], expired: [], openQuestions: [])
        #expect(failed[0].parts.map(\.id) == ["m1", "run:c1", "m2", "run:c2"])
        let failure = try #require(failed[0].failure)
        #expect(failure.summary == raw && failure.details == raw)
        #expect(failed[0].answer == nil && failed[0].prompt?.id == "m1")
    }

    @Test func errorSummaryKeepsTheProvidersInnermostMessage() {
        let raw = #"Provider error: LiteLLM HTTP 429: {"error":{"message":"litellm.RateLimitError: RateLimitError: AnthropicException - {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\",\"message\":\"This request would exceed the rate limit for your organization. Please try again later.\"}}","type":"None","param":"None","code":"429"}}"#
        #expect(errorSummary(raw) == "HTTP 429 · This request would exceed the rate limit for your organization. Please try again later.")
        #expect(errorSummary("litellm.BadRequestError: Invalid model name") == "Invalid model name")
        #expect(errorSummary("LiteLLM request failed: fetch failed") == "LiteLLM request failed: fetch failed")
    }

    @Test func markdownKeepsListsTablesAndStreamingCode() {
        let blocks = MarkdownBlock.parse("## Plan\n1. First\n   still first\n- [x] done\n\n| a | b |\n|---|---|\n| 1 | 2 |\n```swift\nlet x = 1")
        guard blocks.count == 5, case .heading(2, _) = blocks[0], case .item(.number("1."), 0, let first) = blocks[1],
              case .item(.task(done: true), 0, _) = blocks[2], case .table(let header, let rows) = blocks[3],
              case .code("swift", "let x = 1") = blocks[4] else {
            Issue.record("unexpected blocks: \(blocks)")
            return
        }
        #expect(String(first.characters) == "First\nstill first")
        #expect(header.count == 2 && rows.count == 1 && String(rows[0][1].characters) == "2")
    }
}

// MARK: - Connection lifecycle and provider accounts, against an in-memory core

private func json(_ text: String) throws -> JSONValue {
    try decode(JSONValue.self, text)
}

private let signedOut = #"{"phase":"signed_out","account":null,"flow":null,"message":null}"#

private struct TimedOut: Error {}

/// Waits for a state the store reaches asynchronously, checking every 10 ms for at most 5 s.
@MainActor
private func until(_ condition: @MainActor () -> Bool) async throws {
    for _ in 0..<500 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    throw TimedOut()
}

/// An in-memory Apollo core behind `ApolloStore`'s `connect` seam. Like the real one it checks a socket's session
/// before running any method, so a refused call never ran; `executed` lists only the calls that did.
@MainActor
private final class FakeCore {
    struct Call {
        let socket: Int
        let method: String
        let params: [String: JSONValue]
    }

    /// What the app's sign-in `idToken()` hands out next, or throws instead.
    var idToken = "t1"
    var tokenError: (any Error)?
    /// Tokens `hello` refuses.
    var refusedTokens: Set<String> = []
    /// A careless core's refusal that repeats the token it refused.
    var refusalEchoesToken = false
    var head = 0
    var plugins: [JSONValue] = []
    var replies: [String: JSONValue] = [:]
    var failures: [String: RPCError] = [:]
    /// A method answers only once its condition holds.
    var hold: [String: @MainActor () -> Bool] = [:]
    /// The connection drops right after the core ran this method, so its reply is lost.
    var dropOn: String?

    private(set) var calls: [Call] = []
    private(set) var executed: [Call] = []
    private(set) var tokens: [String] = []
    private(set) var refusals = 0
    private(set) var sockets: [FakeSocket] = []
    /// The address each socket was opened for, in order.
    private(set) var urls: [URL] = []
    private var sessions: [Int: String] = [:]
    private var expired: Set<String> = []

    func issueToken() throws -> String {
        if let tokenError { throw tokenError }
        return idToken
    }

    func open(_ url: URL) -> any RPCChannel {
        let socket = FakeSocket(index: sockets.count, core: self)
        sockets.append(socket)
        urls.append(url)
        return socket
    }

    /// The session `token` opened is over: its socket must say hello again.
    func expire(_ token: String) {
        expired.insert(token)
    }

    func count(_ method: String) -> Int {
        executed.filter { $0.method == method }.count
    }

    func reply(socket: Int, method: String, params: [String: JSONValue]) async throws -> JSONValue {
        let call = Call(socket: socket, method: method, params: params)
        calls.append(call)
        if let condition = hold[method] { try await until(condition) }
        if method == "hello" {
            let token = params["token"]?.text ?? ""
            tokens.append(token)
            guard !refusedTokens.contains(token) else {
                throw RPCError(code: .unauthorized, message: refusalEchoesToken ? "invalid token \(token)" : "invalid token")
            }
            sessions[socket] = token
            return .object(["serverVersion": .string("test"), "protocolVersion": .int(1), "plugins": .array(plugins), "seq": .int(head)])
        }
        guard let token = sessions[socket], !expired.contains(token) else {
            refusals += 1
            throw RPCError(code: .unauthorized, message: "call hello with a valid token first")
        }
        executed.append(call)
        if method == dropOn {
            dropOn = nil
            await sockets[socket].close()
            throw RPCError.disconnected
        }
        if let failure = failures[method] { throw failure }
        if let reply = replies[method] { return reply }
        switch method {
        case "subscribe": return .object(["seq": .int(head)])
        case "thread/list": return .object(["threads": .array([])])
        case "models/list": return .object(["models": .array([]), "default": .null])
        case "connections/list": return .object(["connections": .array([])])
        default: return .object([:])
        }
    }
}

/// One socket of `FakeCore`. Like `RPCSocket`, a closed socket fails its calls and ends its event stream.
private actor FakeSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let index: Int
    private let core: FakeCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(index: Int, core: FakeCore) {
        let (stream, continuation) = AsyncStream.makeStream(of: EventEnvelope.self)
        events = stream
        sink = continuation
        self.index = index
        self.core = core
    }

    func start() {}

    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        guard !closed else { throw RPCError.disconnected }
        let reply = try await core.reply(socket: index, method: method, params: params)
        guard !closed else { throw RPCError.disconnected }
        return try JSONDecoder().decode(R.self, from: JSONEncoder().encode(reply))
    }

    func close() {
        guard !closed else { return }
        closed = true
        sink.finish()
        for waiter in waiters { waiter.resume() }
        waiters.removeAll()
    }

    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { waiters.append($0) }
    }
}

/// A store attached to `core` through its real connection loop with sign-in token "t1" (or `manual`'s pair when one is
/// saved), after its first refresh.
@MainActor
private func online(_ core: FakeCore = FakeCore(), manual: ManualConnection? = nil) async throws -> (FakeCore, ApolloStore, Task<Void, Never>) {
    let store = ApolloStore(idToken: { try core.issueToken() }, manualCore: { manual?.current }, connect: { core.open($0) })
    let run = Task { await store.run() }
    try await until { store.link == .online && ["thread/list", "models/list", "connections/list"].allSatisfy { core.count($0) > 0 } }
    return (core, store, run)
}

@Suite(.timeLimit(.minutes(1))) @MainActor
struct AuthLifecycleTests {
    @Test func aRefusedReHelloRejectsTheLinkStopsReconnectingAndSendsNothingMore() async throws {
        let (core, store, run) = try await online()
        core.expire("t1")
        core.idToken = "t2"
        core.refusedTokens = ["t2"]
        await #expect(throws: RPCError(code: .unauthorized, message: "invalid token")) {
            let _: Ack = try await store.call("thread/abort", ["threadId": .string("a")])
        }
        #expect(store.link == .rejected("invalid token"))
        // The loop ends instead of reconnecting with a token the core refused.
        await run.value
        #expect(store.link == .rejected("invalid token"))
        #expect(core.sockets.count == 1 && core.tokens == ["t1", "t2"])
        #expect(core.count("thread/abort") == 0)
        let sent = core.calls.count
        await #expect(throws: RPCError(code: .unauthorized, message: "invalid token")) {
            let _: Ack = try await store.call("thread/abort", ["threadId": .string("a")])
        }
        #expect(core.calls.count == sent && core.sockets.count == 1)
    }

    @Test func callsRefusedTogetherShareOneReHelloAndEachRunsOnce() async throws {
        let (core, store, run) = try await online()
        defer { run.cancel() }
        core.expire("t1")
        core.idToken = "t2"
        // The re-hello answers only after all three calls were refused, so all three must wait on that one.
        core.hold["hello"] = { core.refusals >= 3 }
        async let a: Ack = store.call("thread/abort", ["threadId": .string("a")])
        async let b: Ack = store.call("thread/abort", ["threadId": .string("b")])
        async let c: Ack = store.call("thread/abort", ["threadId": .string("c")])
        _ = try await (a, b, c)
        #expect(core.tokens == ["t1", "t2"] && core.refusals == 3)
        #expect(core.executed.filter { $0.method == "thread/abort" }.compactMap { $0.params["threadId"]?.text }.sorted() == ["a", "b", "c"])
        #expect(store.link == .online)
    }

    @Test func aTokenBayIDCannotRenewDropsTheLinkAndTheReconnectKeepsChatsCursorAndDraft() async throws {
        let core = FakeCore()
        core.replies["thread/list"] = try json(#"{"threads":[\#(threadJSON("t1"))]}"#)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        store.apply(try envelope(1, #"{"type":"thread/created","thread":\#(threadJSON("t1"))}"#))
        let transcript = store.transcript(for: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, items: [assistant("kept")]))
        store.draft.text = "half-written"

        core.expire("t1")
        core.tokenError = URLError(.notConnectedToInternet)
        await #expect(throws: URLError.self) {
            let _: Ack = try await store.call("thread/abort", ["threadId": .string("t1")])
        }
        #expect(store.link != .online)
        #expect(core.count("thread/abort") == 0)

        // sign-in answers again: the loop reconnects by itself and resumes from the same cursor.
        core.tokenError = nil
        core.idToken = "t2"
        core.head = 1
        try await until { store.link == .online && core.sockets.count == 2 }
        #expect(core.executed.last { $0.method == "subscribe" }?.params["after"] == .int(1))
        #expect(store.lastSeq == 1 && store.threads["t1"] != nil)
        #expect(text(of: transcript.items.first) == "kept")
        #expect(store.draft.text == "half-written")
    }

    @Test func aWriteWhoseReplyWasLostIsNeverSentAgain() async throws {
        let (core, store, run) = try await online()
        defer { run.cancel() }
        core.dropOn = "thread/prompt"
        await #expect(throws: RPCError.disconnected) {
            let _: TurnStarted = try await store.call("thread/prompt", ["threadId": .string("t1"), "text": .string("hi")])
        }
        try await until { store.link == .online && core.sockets.count == 2 }
        #expect(core.calls.filter { $0.method == "thread/prompt" }.count == 1)
    }

    @Test func anEndedBayIDSessionStopsTheLoopInsteadOfRetrying() async {
        let core = FakeCore()
        core.tokenError = BayIDAuthError.sessionEnded
        let store = ApolloStore(idToken: { try core.issueToken() }, connect: { core.open($0) })
        await store.run()
        #expect(store.link == .rejected(BayIDAuthError.sessionEnded.message))
        #expect(core.sockets.count == 1 && core.calls.isEmpty)
    }
}

// MARK: - Manual connection

/// A saved manual pair (core address and config token) says hello in the sign-in's place, and only at its own address.
@Suite(.timeLimit(.minutes(1))) @MainActor
struct ManualConnectionStoreTests {
    static let token = "manual-secret-0123456789abcdef"

    private func saved(_ url: String = "ws://10.1.2.3:7345/rpc") throws -> ManualConnection {
        let manual = ManualConnection(keychain: ManualTestKeychain())
        try manual.save(urlText: url, tokenText: Self.token)
        return manual
    }

    @Test func aSavedPairSaysHelloWithItsTokenAtItsAddressAndNeverAsksTheSignIn() async throws {
        let core = FakeCore()
        // A signed-in phone would hand out "t1"; failing here proves the manual pair never asks.
        core.tokenError = BayIDAuthError.notSignedIn
        let (_, store, run) = try await online(core, manual: try saved())
        defer { run.cancel() }
        #expect(core.tokens == [Self.token])
        #expect(core.urls.map(\.absoluteString) == ["ws://10.1.2.3:7345/rpc"])
        #expect(store.coreURLString == "ws://10.1.2.3:7345/rpc")
    }

    @Test func aCallWithNoLiveSocketUsesThePairOnItsShortLivedSocket() async throws {
        let core = FakeCore()
        core.tokenError = BayIDAuthError.notSignedIn
        let manual = try saved("wss://core.example/rpc")
        let store = ApolloStore(idToken: { try core.issueToken() }, manualCore: { manual.current }, connect: { core.open($0) })
        let _: Ack = try await store.call("thread/abort", ["threadId": .string("a")])
        #expect(core.tokens == [Self.token])
        #expect(core.urls.map(\.absoluteString) == ["wss://core.example/rpc"])
        #expect(core.count("thread/abort") == 1)
    }

    @Test func withoutASavedPairHelloUsesTheSignIn() async throws {
        let (core, _, run) = try await online(manual: ManualConnection(keychain: ManualTestKeychain()))
        defer { run.cancel() }
        #expect(core.tokens == ["t1"])
    }

    @Test func aRefusedTokenStopsTheLoopAndItsMessageNeverRepeatsTheToken() async throws {
        let core = FakeCore()
        core.refusedTokens = [Self.token]
        core.refusalEchoesToken = true
        let manual = try saved()
        let store = ApolloStore(idToken: { try core.issueToken() }, manualCore: { manual.current }, connect: { core.open($0) })
        await store.run()
        #expect(store.link == .rejected("invalid token <token>"))
        #expect(core.sockets.count == 1 && core.tokens == [Self.token])
        // Nothing more goes out with the refused token until the owner tries again or forgets it.
        await #expect(throws: RPCError.self) {
            let _: Ack = try await store.call("thread/abort", ["threadId": .string("a")])
        }
        #expect(core.sockets.count == 1 && core.calls.count == 1)
    }

    @Test func forgettingClosesTheSocketDropsTheCoresStateAndFallsBackToTheSignIn() async throws {
        let core = FakeCore()
        let keychain = ManualTestKeychain()
        let manual = ManualConnection(keychain: keychain)
        try manual.save(urlText: "ws://10.1.2.3:7345/rpc", tokenText: Self.token)
        let (_, store, run) = try await online(core, manual: manual)
        store.apply(try envelope(1, #"{"type":"thread/created","thread":\#(threadJSON("t1"))}"#))
        #expect(store.threads["t1"] != nil)
        let nonce = store.runNonce
        store.forgetManualConnection(manual)
        #expect(manual.saved == nil && keychain.data == nil)
        #expect(store.link == .offline && store.server == nil && store.threads.isEmpty && store.runNonce == nonce + 1)
        // The old loop ends with its socket; the next one says hello with the sign-in at the sign-in's core.
        await run.value
        let next = Task { await store.run() }
        defer { next.cancel() }
        try await until { store.link == .online && core.sockets.count == 2 }
        #expect(core.tokens == [Self.token, "t1"])
        #expect(core.urls.last?.absoluteString != "ws://10.1.2.3:7345/rpc")
    }
}

// MARK: - Core outage

struct CoreOutageTests {
    @Test func theRescuePageSitsBesideTheCoreOnItsOwnPort() {
        #expect(RescueLink.url(forCore: "wss://studio-mac.tailnet.example.com:8443/rpc")?.absoluteString
            == "https://studio-mac.tailnet.example.com:8444/")
        #expect(RescueLink.url(forCore: " WSS://Mini.tailnet.example.com/rpc ")?.absoluteString == "https://mini.tailnet.example.com:8444/")
        #expect(RescueLink.url(forCore: "https://mini.tailnet.example.com:8443/")?.absoluteString == "https://mini.tailnet.example.com:8444/")
        #expect(RescueLink.url(forCore: "ws://127.0.0.1:7345/rpc")?.absoluteString == "http://127.0.0.1:7346/")
        #expect(RescueLink.url(forCore: "ws://localhost:7345/rpc")?.absoluteString == "http://127.0.0.1:7346/")
        // No rescue page to offer for anything else.
        for core in ["ws://192.0.2.20:7345/rpc", "http://mini.tailnet.example.com/", "ftp://mini/", "", "not a url", "wss:///rpc"] {
            #expect(RescueLink.url(forCore: core) == nil, "\(core)")
        }
    }

    @Test func theCoreIsUnresponsiveAfterTenSecondsDownAndNeverWhenOpenOrRefused() {
        let since = Date(timeIntervalSince1970: 1_000)
        #expect(!CoreOutage.isUnresponsive(link: .connecting, since: since, now: since.addingTimeInterval(9.9)))
        #expect(CoreOutage.isUnresponsive(link: .connecting, since: since, now: since.addingTimeInterval(10)))
        #expect(CoreOutage.isUnresponsive(link: .offline, since: since, now: since.addingTimeInterval(540)))
        #expect(!CoreOutage.isUnresponsive(link: .online, since: since, now: since.addingTimeInterval(60)))
        #expect(!CoreOutage.isUnresponsive(link: .rejected("invalid token"), since: since, now: since.addingTimeInterval(60)))
        #expect(!CoreOutage.isUnresponsive(link: .connecting, since: nil, now: since.addingTimeInterval(60)))
        #expect(CoreOutage.label(since: since, now: since.addingTimeInterval(10.7)) == "No answer for 10 s")
        #expect(CoreOutage.label(since: since, now: since.addingTimeInterval(59)) == "No answer for 59 s")
        #expect(CoreOutage.label(since: since, now: since.addingTimeInterval(60)) == "No answer for 1 min")
        #expect(CoreOutage.label(since: since, now: since.addingTimeInterval(545)) == "No answer for 9 min")
        #expect(CoreOutage.label(since: since, now: since.addingTimeInterval(-3)) == "No answer for 0 s")
    }
}

/// Whether the in-memory core answers `hello` yet: a frozen core accepts the socket and never replies.
@MainActor
private final class HelloGate {
    var answering = false
}

@Suite(.timeLimit(.minutes(1))) @MainActor
struct CoreOutageStoreTests {
    @Test func aCoreThatNeverAnswersHelloIsTimedFromTheFirstConnectUntilTheLinkOpens() async throws {
        let core = FakeCore()
        let hello = HelloGate()
        core.hold["hello"] = { hello.answering }
        let store = ApolloStore(idToken: { try core.issueToken() }, connect: { core.open($0) })
        #expect(store.disconnectedSince == nil)
        let started = Date.now
        var run = Task { await store.run() }
        try await until { store.link == .connecting && core.sockets.count == 1 }
        let since = try #require(store.disconnectedSince)
        #expect(since >= started)
        #expect(CoreOutage.isUnresponsive(link: store.link, since: since, now: since.addingTimeInterval(10)))

        hello.answering = true
        try await until { store.link == .online }
        #expect(store.disconnectedSince == nil)

        // A drop starts the clock again; Retry restarts the loop but keeps counting from the drop.
        hello.answering = false
        await core.sockets[0].close()
        try await until { store.link == .connecting && core.sockets.count == 2 }
        let dropped = try #require(store.disconnectedSince)
        store.retry()
        run.cancel()
        await run.value
        run = Task { await store.run() }
        try await until { store.link == .connecting && core.sockets.count == 3 }
        #expect(store.disconnectedSince == dropped)

        // A fresh run (back from the background) starts over instead of counting time spent away.
        run.cancel()
        await run.value
        run = Task { await store.run() }
        try await until { store.link == .connecting && core.sockets.count == 4 }
        #expect(try #require(store.disconnectedSince) > dropped)

        hello.answering = true
        try await until { store.link == .online }
        #expect(store.disconnectedSince == nil)
        run.cancel()
        await run.value
    }

    @Test func aRefusalIsNotAnOutage() async {
        let core = FakeCore()
        core.tokenError = BayIDAuthError.sessionEnded
        let store = ApolloStore(idToken: { try core.issueToken() }, connect: { core.open($0) })
        await store.run()
        #expect(store.link == .rejected(BayIDAuthError.sessionEnded.message))
        #expect(store.disconnectedSince == nil)
    }
}

@Suite(.timeLimit(.minutes(1))) @MainActor
struct ProviderAccessTests {
    @Test func providerStateDecodesEveryPhaseAndKeepsNothingElse() throws {
        let pending = try decode(ProviderAuthState.self, #"{"phase":"pending","account":null,"flow":{"id":"f1","url":"https://claude.com/cai/oauth/authorize?code=true","mode":"code","userCode":null,"expiresAt":1800000600000},"message":null,"accessToken":"sk-ant-oat01-secret","refreshToken":"sk-ant-ort01-secret"}"#)
        let flow = try #require(pending.flow)
        #expect(pending.phase == .pending && flow.id == "f1" && flow.mode == .code && flow.userCode == nil)
        #expect(flow.expires == Date(timeIntervalSince1970: 1_800_000_600))
        #expect(!String(reflecting: pending).contains("secret"))

        let device = try decode(ProviderAuthState.self, #"{"phase":"pending","account":null,"flow":{"id":"g1","url":"https://auth.openai.com/codex/device","mode":"device","userCode":"ABCD-1234","expiresAt":1800000900000},"message":null}"#)
        #expect(device.flow?.mode == .device && device.flow?.userCode == "ABCD-1234")

        let connected = try decode(ProviderAuthState.self, #"{"phase":"connected","account":{"label":"alex@example.test","plan":"max"},"flow":null,"message":null}"#)
        #expect(connected.account == ProviderAuthState.Account(label: "alex@example.test", plan: "max"))

        // A phase from a newer core never reads as signed in.
        let phases: [(String, ProviderAuthState.Phase)] = [
            ("signed_out", .signedOut), ("needs_reauth", .needsReauth), ("unavailable", .unavailable), ("error", .error), ("suspended", .error),
        ]
        for (raw, phase) in phases {
            #expect(try decode(ProviderAuthState.self, #"{"phase":"\#(raw)","account":null,"flow":null,"message":"m"}"#).phase == phase, "\(raw)")
        }
    }

    @Test func onlyTheProvidersOwnHTTPSSignInPagesOpen() {
        #expect(ProviderAccount.claude.signInURL("https://claude.com/cai/oauth/authorize?code=true&client_id=c")?.host() == "claude.com")
        #expect(ProviderAccount.claude.signInURL("https://claude.ai/oauth/authorize?code=true") != nil)
        #expect(ProviderAccount.chatgpt.signInURL("https://auth.openai.com/codex/device") != nil)
        let refused = [
            "http://claude.com/cai/oauth/authorize", "https://claude.com.evil.example/cai/oauth/authorize",
            "https://evil.example/claude.com", "https://claude.com@evil.example/x", "https://user@claude.com/x",
            "https://claude.com:8443/x", "https://platform.claude.com/oauth/authorize", "https://auth.openai.com/codex/device",
            "javascript:alert(1)", "claude.com/cai/oauth/authorize", "",
        ]
        for text in refused { #expect(ProviderAccount.claude.signInURL(text) == nil, "\(text)") }
        #expect(ProviderAccount.chatgpt.signInURL("https://claude.com/cai/oauth/authorize") == nil)
        #expect(ProviderAccount.antigravity.signInURL("https://accounts.google.com/o/oauth2/v2/auth") != nil)
        #expect(ProviderAccount.antigravity.signInURL("https://accounts.google.com.evil.example/auth") == nil)
    }

    @Test func aFlowIsOfferedOnlyOnItsProvidersOwnPageAndOnlyUntilTheCoresExpiry() throws {
        let flow = try decode(ProviderAuthState.Flow.self, #"{"id":"f1","url":"https://claude.com/cai/oauth/authorize?code=true","mode":"code","userCode":null,"expiresAt":1800000600000}"#)
        let expiry = Date(timeIntervalSince1970: 1_800_000_600)
        let url = try #require(URL(string: flow.url))
        #expect(ProviderAccount.claude.signInLink(flow, at: expiry.addingTimeInterval(-0.001)) == .open(url))
        // From the core's expiresAt on, neither the link nor a code for it is offered, whatever the core last said.
        #expect(ProviderAccount.claude.signInLink(flow, at: expiry) == .expired)
        #expect(ProviderAccount.claude.signInLink(flow, at: expiry.addingTimeInterval(3600)) == .expired)
        // A link off the provider's own pages is never offered, even before it expires.
        #expect(ProviderAccount.chatgpt.signInLink(flow, at: expiry.addingTimeInterval(-600)) == .untrusted)
    }

    @Test func claudeSignInSendsThePastedCodeOnceAndItsConfirmationRefreshesModels() async throws {
        let core = FakeCore()
        core.replies["models/list"] = try json(#"{"models":[{"id":"claude/opus","provider":"claude","contextWindow":1000000}],"default":null}"#)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        core.replies["plugin/claude-agent/auth/status"] = try json(signedOut)
        try await store.auth(.claude, .status)
        #expect(store.providerAuth[.claude]?.phase == .signedOut)
        let listed = core.count("models/list")

        core.replies["plugin/claude-agent/auth/start"] = try json(#"{"phase":"pending","account":null,"flow":{"id":"f1","url":"https://claude.com/cai/oauth/authorize?code=true","mode":"code","userCode":null,"expiresAt":1800000600000},"message":null}"#)
        let started = try await store.auth(.claude, .start)
        let flow = try #require(started.flow)
        #expect(flow.mode == .code && ProviderAccount.claude.signInURL(flow.url) != nil)
        #expect(core.count("models/list") == listed)

        core.replies["plugin/claude-agent/auth/code"] = try json(#"{"phase":"connected","account":{"label":"alex@example.test","plan":"max"},"flow":null,"message":null,"accessToken":"sk-ant-oat01-secret"}"#)
        try await store.auth(.claude, .code(flowId: flow.id, code: "abc123#state456"))
        #expect(core.executed.filter { $0.method == "plugin/claude-agent/auth/code" }.map(\.params) == [["id": .string("f1"), "code": .string("abc123#state456")]])
        #expect(store.providerAuth[.claude]?.phase == .connected)
        #expect(core.count("models/list") == listed + 1 && store.models.map(\.id) == ["claude/opus"])
        #expect(!String(reflecting: store.providerAuth).contains("secret"))

        // Signing out drops the provider's models at once, without a core restart.
        core.replies["plugin/claude-agent/auth/logout"] = try json(signedOut)
        core.replies["models/list"] = try json(#"{"models":[],"default":null}"#)
        try await store.auth(.claude, .logout)
        #expect(store.providerAuth[.claude]?.phase == .signedOut)
        #expect(core.count("models/list") == listed + 2 && store.models.isEmpty)
    }

    @Test func chatGPTCancelsExactlyItsFlowAndAnOlderPollNeverRevivesIt() async throws {
        let (core, store, run) = try await online()
        defer { run.cancel() }
        let pending = try json(#"{"phase":"pending","account":null,"flow":{"id":"g1","url":"https://auth.openai.com/codex/device","mode":"device","userCode":"ABCD-1234","expiresAt":1800000900000},"message":null}"#)
        core.replies["plugin/codex-agent/auth/start"] = pending
        let started = try await store.auth(.chatgpt, .start)
        #expect(started.flow?.userCode == "ABCD-1234" && ProviderAccount.chatgpt.signInURL(started.flow?.url ?? "") != nil)

        // A status poll already sent answers only after the cancel: its older "pending" must not bring the flow back.
        let status = "plugin/codex-agent/auth/status", cancel = "plugin/codex-agent/auth/cancel"
        core.replies[status] = pending
        core.replies[cancel] = try json(signedOut)
        core.hold[status] = { core.count(cancel) > 0 }
        let poll = Task { try await store.auth(.chatgpt, .status) }
        try await until { core.calls.contains { $0.method == status } }
        try await store.auth(.chatgpt, .cancel(flowId: "g1"))
        let polled = try await poll.value
        #expect(polled.phase == .pending)
        #expect(core.executed.filter { $0.method == cancel }.map(\.params) == [["id": .string("g1")]])
        #expect(store.providerAuth[.chatgpt]?.phase == .signedOut)
    }

    @Test func aChatGPTWorkspacePlanKeepsItsAccountButNoModelsAndARunningRequestKeepsTheSignIn() async throws {
        let core = FakeCore()
        core.replies["models/list"] = try json(#"{"models":[{"id":"codex/test-model","provider":"codex","contextWindow":272000}],"default":null}"#)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        let status = "plugin/codex-agent/auth/status"
        core.replies[status] = try json(#"{"phase":"connected","account":{"label":"alex@example.test","plan":"plus"},"flow":null,"message":null}"#)
        try await store.auth(.chatgpt, .status)
        let listed = core.count("models/list")

        // While a ChatGPT request runs the core leaves the sign-in as it is and says why; nothing reads as signed out.
        let running = "A ChatGPT request is running; change the sign-in after it finishes."
        core.replies["plugin/codex-agent/auth/logout"] = try json(#"{"phase":"connected","account":{"label":"alex@example.test","plan":"plus"},"flow":null,"message":"\#(running)"}"#)
        try await store.auth(.chatgpt, .logout)
        #expect(store.providerAuth[.chatgpt]?.phase == .connected && store.providerAuth[.chatgpt]?.message == running)
        #expect(core.count("models/list") == listed && store.models.map(\.id) == ["codex/test-model"])

        // A workspace plan is a signed-in account Apollo cannot use: its account stays shown and its models leave at once.
        core.replies[status] = try json(#"{"phase":"error","account":{"label":"alex@work.example","plan":"team"},"flow":null,"message":"Apollo supports personal ChatGPT plans only."}"#)
        core.replies["models/list"] = try json(#"{"models":[],"default":null}"#)
        let workspace = try await store.auth(.chatgpt, .status)
        #expect(workspace.account == ProviderAuthState.Account(label: "alex@work.example", plan: "team"))
        #expect(core.count("models/list") == listed + 1 && store.models.isEmpty)
    }

    @Test func anOpenRouterKeyIsSentOnceKeptNowhereAndItsModelsSayOpenRouter() async throws {
        let core = FakeCore()
        core.replies["models/list"] = try json(#"{"models":[{"id":"openrouter/anthropic/claude-sonnet-4.5","provider":"openrouter","contextWindow":200000}],"default":null}"#)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        core.replies["plugin/model-openrouter/auth/status"] = try json(signedOut)
        try await store.auth(.openrouter, .status)
        #expect(providerSummary(store.providerAuth[.openrouter], plugin: nil, switchedOff: nil, link: .online, failed: false, keyed: true) == "No key")
        let listed = core.count("models/list")

        // A rejected key is the core's own words; nothing is kept or retried.
        let key = "sk-or-v1-" + String(repeating: "x", count: 32)
        core.failures["plugin/model-openrouter/auth/key"] = RPCError(code: .invalidParams, message: "OpenRouter rejected this key.")
        await #expect(throws: RPCError.self) { try await store.auth(.openrouter, .key(key)) }
        #expect(store.providerAuth[.openrouter]?.phase == .signedOut && core.count("models/list") == listed)

        core.failures["plugin/model-openrouter/auth/key"] = nil
        core.replies["plugin/model-openrouter/auth/key"] = try json(#"{"phase":"connected","account":null,"flow":null,"message":null}"#)
        try await store.auth(.openrouter, .key(key))
        // Each save sends the key exactly once: the rejected attempt and this one.
        #expect(core.executed.filter { $0.method == "plugin/model-openrouter/auth/key" }.map(\.params) == [["key": .string(key)], ["key": .string(key)]])
        #expect(providerSummary(store.providerAuth[.openrouter], plugin: nil, switchedOff: nil, link: .online, failed: false, keyed: true) == "Key saved")
        #expect(core.count("models/list") == listed + 1 && store.models.map { modelLabel($0.id) } == ["Claude Sonnet 4.5 via OpenRouter"])
        #expect(!String(reflecting: store.providerAuth).contains(key))

        // A saved key the provider later refuses reads as rejected, never as a sign-in; removing it drops its models.
        core.replies["plugin/model-openrouter/auth/status"] = try json(#"{"phase":"needs_reauth","account":null,"flow":null,"message":"OpenRouter refused the saved key."}"#)
        core.replies["models/list"] = try json(#"{"models":[],"default":null}"#)
        try await store.auth(.openrouter, .status)
        #expect(providerSummary(store.providerAuth[.openrouter], plugin: nil, switchedOff: nil, link: .online, failed: false, keyed: true) == "Key rejected")
        core.replies["plugin/model-openrouter/auth/logout"] = try json(signedOut)
        try await store.auth(.openrouter, .logout)
        #expect(store.providerAuth[.openrouter]?.phase == .signedOut && store.models.isEmpty)
    }

    @Test func keyProvidersOpenNoSignInPageAndOnlyModelAccountsListUnderModels() throws {
        #expect(ProviderAccount.openrouter.signInURL("https://openrouter.ai/settings/keys") == nil)
        #expect(ProviderAccount.fal.signInURL("https://fal.ai/dashboard/keys") == nil)
        // Subscription accounts keep their sign-in words.
        #expect(providerSummary(try decode(ProviderAuthState.self, signedOut), plugin: nil, switchedOff: nil, link: .online, failed: false) == "Not signed in")
    }

    @Test func openCodeAndGoShareOneKeyLoginAndNoOAuth() throws {
        let accounts: [ProviderAccount] = [.opencode, .opencodeGo]
        #expect(accounts.map(\.name) == ["OpenCode", "OpenCode Go"])
        #expect(accounts.map(\.modelProvider) == ["opencode", "opencode-go"])
        // One login row: Go is the same OpenCode key, so it is never asked for again.
        #expect(ProviderAccount.setupAccounts.contains(.opencode) && !ProviderAccount.setupAccounts.contains(.opencodeGo))
        for provider in accounts {
            #expect(provider.pluginId == "model-openrouter" && provider.usesKey)
            #expect(provider.authScope == ["provider": .string("opencode")])
            #expect(provider.keyPage?.absoluteString == "https://opencode.ai/auth")
            #expect(provider.signInURL("https://opencode.ai/auth") == nil)
        }
        #expect(ProviderAccount.opencode.blurb.contains("pay-as-you-go") && ProviderAccount.opencode.blurb.contains("Go"))
    }

    @Test func oneOpenCodeKeyBringsBothCatalogsAndNeverChoosesAModel() async throws {
        let core = FakeCore()
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        store.draft.model = "owner-chosen-model"
        let originalDraft = store.draft
        let auth = "plugin/model-openrouter/auth/"
        core.replies[auth + "status"] = try json(signedOut)
        core.replies[auth + "key"] = try json(#"{"phase":"connected","account":null,"flow":null,"message":null}"#)
        core.replies[auth + "logout"] = try json(signedOut)
        try await store.auth(.opencode, .status)
        core.replies["models/list"] = try json(#"{"models":[{"id":"opencode/muse-contributor-1.3","provider":"opencode","contextWindow":null},{"id":"opencode-go/test-model","provider":"opencode-go","contextWindow":null}],"default":null}"#)
        try await store.auth(.opencode, .key("payg-test-key"))
        #expect(store.providerAuth[.opencode]?.phase == .connected)
        #expect(store.models.map(\.id) == ["opencode/muse-contributor-1.3", "opencode-go/test-model"])
        core.replies["models/list"] = try json(#"{"models":[],"default":null}"#)
        try await store.auth(.opencode, .logout)
        #expect(store.providerAuth[.opencode]?.phase == .signedOut && store.models.isEmpty)
        #expect(core.executed.filter { $0.method.hasPrefix(auth) }.map(\.params) == [
            ["provider": .string("opencode")], ["provider": .string("opencode"), "key": .string("payg-test-key")], ["provider": .string("opencode")],
        ])
        #expect(!String(reflecting: store.providerAuth).contains("test-key"))
        #expect(store.draft == originalDraft && store.defaultModel == nil)
    }

    @Test func yourModelServerIsAddressedByProviderAndItsAddressIsCheckedBeforeSaving() async throws {
        let core = FakeCore()
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        core.replies["plugin/model-openrouter/auth/status"] = try json(signedOut)
        core.replies["plugin/model-openrouter/auth/key"] = try json(#"{"phase":"connected","account":null,"flow":null,"message":null}"#)
        try await store.auth(.openrouter, .status)
        try await store.auth(.compatible, .status)
        try await store.auth(.compatible, .key("local-key"))
        // Both accounts live in one plugin; only your server's calls name it, and each keeps its own state.
        #expect(core.executed.filter { $0.method.hasPrefix("plugin/model-openrouter/auth/") }.map(\.params) == [
            [:], ["provider": .string("openai-compatible")], ["provider": .string("openai-compatible"), "key": .string("local-key")],
        ])
        #expect(store.providerAuth[.openrouter]?.phase == .signedOut && store.providerAuth[.compatible]?.phase == .connected)

        for good in ["http://localhost:11434/v1", "http://127.0.0.1:1234/v1", "http://[::1]:8080/v1", "https://api.example.com/v1"] {
            #expect(modelServerAddressProblem(good) == nil, "\(good)")
        }
        for bad in ["http://192.0.2.5:11434/v1", "https://user:pw@api.example.com/v1", "https://api.example.com/v1?key=x", "ftp://localhost/v1", "localhost:11434"] {
            #expect(modelServerAddressProblem(bad) != nil, "\(bad)")
        }

        // The address is written into the plugin's current settings; everything else in them stays.
        core.replies["settings/get"] = try json(#"{"settings":{"pluginSettings":{"model-openrouter":{"compatName":"Ollama"}},"disabledPlugins":[]}}"#)
        core.replies["settings/update"] = try json(#"{"settings":{"pluginSettings":{"model-openrouter":{"compatName":"Ollama","compatBaseUrl":"http://localhost:11434/v1"}},"disabledPlugins":[]},"plugins":[]}"#)
        let saved = try await store.updatePluginSettings("model-openrouter") { $0.merging(["compatBaseUrl": .string("http://localhost:11434/v1")]) { $1 } }
        #expect(core.executed.last { $0.method == "settings/update" }?.params == ["patch": .object(["pluginSettings": .object(["model-openrouter": .object(["compatName": .string("Ollama"), "compatBaseUrl": .string("http://localhost:11434/v1")])])])])
        #expect(saved.settings.pluginSettings["model-openrouter"]?["compatBaseUrl"] == .string("http://localhost:11434/v1"))
        #expect(modelLabel("openai-compatible/qwen-3") == "Qwen 3 on Your Server")
    }

    @Test func pluginSecretsReadOnlyTheirStatusAndProviderKeysStayInTheirOwnScreens() throws {
        let status = try decode(PluginSecrets.self, #"{"secrets":[{"name":"A","configured":true,"source":"app"},{"name":"B","configured":true,"source":"env"},{"name":"C","configured":false,"source":null},{"name":"D","configured":true,"source":"vault","value":"leaked"}]}"#)
        // Only a value saved from an app is offered for removal; a source from a newer core never is.
        #expect(status.secrets.map { $0.source == .app } == [true, false, false, false])
        #expect(!String(reflecting: status).contains("leaked"))
        #expect(try decode(PluginSummary.self, #"{"id":"p","state":"active","error":null,"secretRefs":["A"]}"#).secretRefs == ["A"])
        #expect(try decode(PluginSummary.self, #"{"id":"p","state":"active","error":null}"#).secretRefs == nil)
        // The core refuses these here; their own screens keep setting them.
        #expect(Set(secretsSetElsewhere.keys) == ["APOLLO_ANTHROPIC_API_KEY", "APOLLO_IMAGE_API_KEY"])
    }

    @Test func pluginSettingsShowScalarFieldsAndSendTypedValues() throws {
        let schema = try json(#"{"type":"object","properties":{"model":{"type":"string","default":"fal-ai/flux/schnell","description":"Endpoint"},"timeoutMs":{"type":"integer","default":120000},"ratio":{"type":"number"},"fast":{"type":"boolean"},"size":{"type":"string","enum":["square","portrait"]},"nested":{"type":"object"}}}"#)
        let fields = pluginSettingFields(schema)
        #expect(fields.map(\.key) == ["fast", "model", "ratio", "size", "timeoutMs"])
        #expect(fields.map(\.kind) == [.toggle, .text, .number, .choice(["square", "portrait"]), .integer])
        #expect(fields.first { $0.key == "timeoutMs" }?.fallback == "120000" && fields.first { $0.key == "model" }?.detail == "Endpoint")

        let current: [String: JSONValue] = ["model": .string("old"), "timeoutMs": .int(5000), "kept": .string("x")]
        let next = try pluginSettingsApplying(["model": "", "timeoutMs": " 9000 ", "ratio": "1.5", "fast": "true", "size": "portrait"], fields: fields, to: current)
        #expect(next == ["timeoutMs": .int(9000), "ratio": .number(1.5), "fast": .bool(true), "size": .string("portrait"), "kept": .string("x")])
        #expect(throws: RPCError.self) { try pluginSettingsApplying(["timeoutMs": "soon"], fields: fields, to: current) }
        #expect(pluginSettingFields(nil).isEmpty)
    }

    @Test func cursorAndGrokOpenOnlyTheirOwnSignInPagesAndCursorNeedsNoCode() throws {
        #expect(ProviderAccount.cursor.signInURL("https://cursor.com/loginDeepControl?challenge=c&uuid=u&mode=login") != nil)
        #expect(ProviderAccount.grok.signInURL("https://accounts.x.ai/oauth2/device") != nil)
        for text in ["https://cursor.com.evil.example/loginDeepControl", "http://cursor.com/loginDeepControl", "https://cursor.com:8443/loginDeepControl", "https://accounts.x.ai/oauth2/device"] {
            #expect(ProviderAccount.cursor.signInURL(text) == nil, "\(text)")
        }
        #expect(ProviderAccount.grok.signInURL("https://x.ai/oauth2/device") == nil)
        let cursor = try decode(ProviderAuthState.Flow.self, #"{"id":"c1","url":"https://cursor.com/loginDeepControl?challenge=c","mode":"device","userCode":null,"expiresAt":1800000600000}"#)
        let grok = try decode(ProviderAuthState.Flow.self, #"{"id":"x1","url":"https://accounts.x.ai/oauth2/device","mode":"device","userCode":"ABCD-1234","expiresAt":1800000600000}"#)
        #expect(!ProviderAccount.cursor.instructions(cursor).contains("code") && ProviderAccount.grok.instructions(grok).contains("enter this code"))
    }

    /// Real SwiftUI on the simulator: Settings lists every account in its own words, a key provider offers a write-only
    /// key field and no sign-in, and Cursor's codeless flow offers its page. Shots go to the test's temp folder.
    @Test func providerSurfacesRenderOnTheSimulator() async throws {
        let core = FakeCore()
        core.replies["models/list"] = try json(#"{"models":[{"id":"openrouter/anthropic/claude-sonnet-4.5","provider":"openrouter","contextWindow":200000},{"id":"openrouter/google/gemini-2.5-pro","provider":"openrouter","contextWindow":1048576},{"id":"openai-compatible/qwen3:8b","provider":"openai-compatible","contextWindow":null}],"default":null}"#)
        let falPlugin = #"{"id":"image-fal","version":"0.1.0","state":"active","error":null,"panels":[],"permissions":["network","secrets"],"settingsSchema":{"type":"object","properties":{"model":{"type":"string","default":"fal-ai/flux/schnell","description":"fal text-to-image endpoint id."},"timeoutMs":{"type":"integer","default":120000,"description":"Generation request timeout."}}}}"#
        core.plugins = try [json(#"{"id":"model-openrouter","version":"0.1.0","state":"active","error":null,"panels":[]}"#), json(falPlugin)]
        core.replies["settings/get"] = try json(#"{"settings":{"pluginSettings":{"model-openrouter":{"compatBaseUrl":"http://localhost:11434/v1"},"image-fal":{"timeoutMs":60000}},"disabledPlugins":[]},"plugins":[{"id":"model-openrouter","version":"0.1.0","state":"active","error":null,"panels":[]},\#(falPlugin)]}"#)
        core.replies["claude/key/status"] = try json(#"{"configured":false}"#)
        let connected = #"{"phase":"connected","account":null,"flow":null,"message":null}"#
        let replies = [
            "claude-agent": #"{"phase":"connected","account":{"label":"owner@example.test","plan":"max"},"flow":null,"message":null}"#,
            "codex-agent": signedOut,
            "cursor-agent": #"{"phase":"pending","account":null,"flow":{"id":"c1","url":"https://cursor.com/loginDeepControl?challenge=c","mode":"device","userCode":null,"expiresAt":1800000600000},"message":null}"#,
            "grok-agent": signedOut,
            "model-antigravity": signedOut,
            "model-openrouter": connected,
            "image-fal": signedOut,
        ]
        for (plugin, reply) in replies { core.replies["plugin/\(plugin)/auth/status"] = try json(reply) }
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        for provider in ProviderAccount.allCases { try await store.auth(provider, .status) }
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)

        /// Shows `view` in its own window, writes a shot and answers whether a secure text field is on screen.
        func shot(_ name: String, _ view: some View) async throws -> Bool {
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 402, height: 874)
            window.rootViewController = UIHostingController(rootView: view.environment(store).preferredColorScheme(.dark).tint(Palette.primary))
            window.isHidden = false
            defer { window.isHidden = true }
            try await Task.sleep(for: .seconds(1.5))
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("provider-\(name).png")
            try #require(image.pngData()).write(to: url)
            print("PROVIDER_SHOT \(url.path)")
            func secure(_ view: UIView) -> Bool {
                (view as? UITextField)?.isSecureTextEntry == true || view.subviews.contains(where: secure)
            }
            return secure(window)
        }

        #expect(try await !shot("settings", SettingsView()))
        #expect(try await shot("openrouter", NavigationStack { ProviderScreen(provider: .openrouter) }))
        #expect(try await shot("fal", NavigationStack { ProviderScreen(provider: .fal) }))
        #expect(try await !shot("cursor", NavigationStack { ProviderScreen(provider: .cursor) }))
        #expect(try await shot("model-server", NavigationStack { ProviderScreen(provider: .compatible) }))
        #expect(try await !shot("plugins", NavigationStack { PluginsScreen() }))
        let fal = try decode(PluginSummary.self, falPlugin)
        #expect(try await !shot("plugin-fal", NavigationStack { PluginScreen(plugin: fal, settings: ["timeoutMs": .int(60000)]) { _ in } }))
        core.replies["plugins/secrets/status"] = try json(#"{"secrets":[{"name":"HINDSIGHT_API_KEY","configured":true,"source":"app"},{"name":"APOLLO_ANTHROPIC_API_KEY","configured":true,"source":"env"}]}"#)
        let memory = try decode(PluginSummary.self, #"{"id":"hindsight-memory","version":"0.1.0","state":"active","error":null,"permissions":["network","secrets"],"secretRefs":["HINDSIGHT_API_KEY","APOLLO_ANTHROPIC_API_KEY"]}"#)
        #expect(try await shot("plugin-secrets", NavigationStack { PluginScreen(plugin: memory, settings: [:]) { _ in } }))
        // A plugin whose only secret is the Claude API key offers no field for it.
        let claudeOnly = try decode(PluginSummary.self, #"{"id":"model-anthropic","version":"0.1.0","state":"active","error":null,"permissions":["network","secrets"],"secretRefs":["APOLLO_ANTHROPIC_API_KEY"]}"#)
        #expect(try await !shot("plugin-claude-secret", NavigationStack { PluginScreen(plugin: claudeOnly, settings: [:]) { _ in } }))
        #expect(core.count("plugins/secrets/status") == 2 && core.count("plugins/secret/set") == 0)
        #expect(core.count("plugin/model-openrouter/auth/key") == 0)
    }

    @Test func missingDisabledOrOutdatedPluginsReadAsUnavailableWithARealFix() async throws {
        let core = FakeCore()
        core.plugins = try [json(#"{"id":"claude-agent","version":"0.1.0","state":"disabled","error":null,"panels":[]}"#)]
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        core.failures["plugin/codex-agent/auth/status"] = RPCError(code: .pluginUnavailable, message: "plugin not active: codex-agent")
        core.failures["plugin/claude-agent/auth/status"] = RPCError(code: .pluginUnavailable, message: "plugin not active: claude-agent")
        let chatgpt = try await store.auth(.chatgpt, .status)
        let claude = try await store.auth(.claude, .status)
        #expect(chatgpt.phase == .unavailable && claude.phase == .unavailable)

        // A plugin the core started turned off reads as turned off only once the core's settings say so.
        let started = store.server?.plugins.first
        let summary = { providerSummary(claude, plugin: started, switchedOff: store.disabledPlugins?.contains("claude-agent"), link: .online, failed: false) }
        let unknown = summary()
        core.replies["settings/get"] = try json(#"{"settings":{"disabledPlugins":["claude-agent","image-generate"]}}"#)
        await store.refreshPluginSwitches()
        let turnedOff = summary()
        #expect(store.disabledPlugins == ["claude-agent", "image-generate"] && unknown != turnedOff)

        // Turn On takes exactly that plugin off the core's disabled list. Until the core answers for it again, reopened
        // too, it reads as not running yet and never as turned off again.
        core.replies["settings/update"] = try json(#"{"settings":{"disabledPlugins":["image-generate"]},"requiresRestart":true}"#)
        try await store.enablePlugin("claude-agent")
        #expect(core.executed.last { $0.method == "settings/update" }?.params == ["patch": .object(["disabledPlugins": .array([.string("image-generate")])])])
        #expect(store.disabledPlugins == ["image-generate"] && started?.state == "disabled" && summary() != turnedOff)
        core.replies["settings/get"] = try json(#"{"settings":{"disabledPlugins":["image-generate"]}}"#)
        await store.refreshPluginSwitches()
        #expect(core.count("settings/get") == 3 && store.disabledPlugins == ["image-generate"] && summary() != turnedOff)

        // A plugin from before provider sign-in reads as outdated, never as an error to retry or a sign-in.
        core.failures["plugin/claude-agent/auth/status"] = RPCError(code: .internalError, message: "unknown rpc: auth/status")
        let outdated = try await store.auth(.claude, .status)
        #expect(outdated.phase == .unavailable && outdated.flow == nil)
        #expect(core.count("models/list") == 1)

        // Another server's settings are not this one's.
        store.reset()
        #expect(store.disabledPlugins == nil)
    }
}

// MARK: - The key-provider catalog

private let catalogReply = #"{"providers":[{"id":"zai","name":"Z.AI (GLM Coding Plan)","plan":true,"keyUrl":"https://z.ai/manage-apikey/apikey-list","hosts":["z.ai"],"models":18},{"id":"groq","name":"Groq","plan":false,"keyUrl":"https://console.groq.com/keys","hosts":["console.groq.com"],"models":12}]}"#

@Suite(.timeLimit(.minutes(1))) @MainActor
struct ProviderCatalogTests {
    @Test func catalogRowsAreCheckedLikeWebAndNeverTakeABuiltInId() throws {
        let long = String(repeating: "n", count: 100)
        let list = try decode(CatalogList.self, #"""
        {"providers":[
          {"id":"groq","name":"Groq","plan":false,"keyUrl":"https://console.groq.com/keys","hosts":["console.groq.com"],"models":12},
          {"id":"zai","name":"  Z.AI (GLM Coding Plan) ","plan":true,"keyUrl":"https://z.ai/manage-apikey/apikey-list","hosts":[],"models":18},
          {"id":"a","name":"\#(long)","plan":"true","keyUrl":"http://insecure.example/keys","models":-3},
          {"id":"\#(String(repeating: "x", count: 64))","name":"Longest","plan":1,"keyUrl":"javascript:alert(1)","models":"12"},
          {"id":"vercel-ai-gateway","name":"Vercel AI Gateway","plan":false,"keyUrl":"https://vercel.com/d?to=%2F%5Bteam%5D","models":3.5},
          {"id":"creds","name":"Creds","plan":false,"keyUrl":"https://user:pw@keys.example/new"},
          {"id":"no-key-page","name":"No Key Page","plan":false,"keyUrl":null},
          {"id":"groq","name":"Second Groq","plan":true},
          {"id":"\#(String(repeating: "x", count: 65))","name":"Too long"},
          {"id":"Bad_ID","name":"Bad"}, {"id":"-dash","name":"Dash"}, {"id":".dot","name":"Dot"}, {"id":"","name":"Empty"},
          {"id":"groq\n","name":"Newline"}, {"id":"gröq","name":"Umlaut"}, {"id":"a b","name":"Space"},
          {"id":"claude","name":"Fake Claude"}, {"id":"codex","name":"Fake ChatGPT"}, {"id":"chatgpt","name":"Fake"},
          {"id":"opencode-go","name":"Fake Go"}, {"id":"openrouter","name":"Fake"}, {"id":"openai-compatible","name":"Fake"},
          {"id":"compatible","name":"Fake"}, {"id":"fal","name":"Fake"}, {"id":"anthropic","name":"Fake"}, {"id":"litellm","name":"Fake"},
          {"id":"blank","name":"   "}, {"id":"no-name"}, {"id":7,"name":"Number"}, {"name":"No id"}, 5, null, "groq", []
        ]}
        """#)
        #expect(list.providers.map(\.id) == ["groq", "zai", "a", String(repeating: "x", count: 64), "vercel-ai-gateway", "creds", "no-key-page"])
        let byId = Dictionary(uniqueKeysWithValues: list.providers.map { ($0.id, $0) })
        #expect(byId["groq"]?.name == "Groq" && byId["groq"]?.plan == false && byId["groq"]?.models == 12)
        #expect(byId["groq"]?.keyPage?.absoluteString == "https://console.groq.com/keys")
        #expect(byId["zai"]?.name == "Z.AI (GLM Coding Plan)" && byId["zai"]?.plan == true)
        // Names are capped at 80 characters; only a JSON `true` makes a plan; a count must be a whole number.
        #expect(byId["a"]?.name.count == 80 && byId["a"]?.plan == false && byId["a"]?.models == nil)
        #expect(byId[String(repeating: "x", count: 64)]?.models == nil)
        // Only an https page with no credentials opens.
        #expect(byId["a"]?.keyPage == nil && byId[String(repeating: "x", count: 64)]?.keyPage == nil)
        #expect(byId["creds"]?.keyPage == nil && byId["no-key-page"]?.keyPage == nil)
        #expect(byId["vercel-ai-gateway"]?.keyPage?.host() == "vercel.com" && byId["vercel-ai-gateway"]?.models == nil)
        for provider in list.providers {
            #expect(provider.authScope == ["provider": .string(provider.id)])
            #expect(!CatalogProvider.reserved.contains(provider.id))
        }
        for id in ["claude", "codex", "cursor", "grok", "antigravity", "openrouter", "opencode", "opencode-go", "openai-compatible", "fal", "anthropic", "litellm"] {
            #expect(CatalogProvider(id: id, name: "Shadow", plan: false, keyUrl: nil, models: nil) == nil, "\(id)")
        }
        // A reply without a usable list reads as no providers, never as an error that keeps a stale one.
        #expect(try decode(CatalogList.self, #"{}"#).providers.isEmpty)
        #expect(try decode(CatalogList.self, #"{"providers":"groq"}"#).providers.isEmpty)
        #expect(try decode(CatalogList.self, #"{"providers":null}"#).providers.isEmpty)
    }

    @Test func openCodeGoListsWithOpenCodeInTheChooser() {
        #expect(ModelHeadings.group("opencode-go") == "opencode" && ModelHeadings.group("opencode") == "opencode")
        #expect(ModelHeadings.group("codex") == "codex" && ModelHeadings.group(nil) == nil)
        #expect(ModelHeadings.rowSources["opencode-go"] == "OpenCode Go plan" && ModelHeadings.rowSources["opencode"] == "OpenCode pay-as-you-go")
    }

    @Test func modelHeadingsNameCatalogProvidersAndSortPlansWithSubscriptions() throws {
        let catalog = try decode(CatalogList.self, catalogReply).providers
        let headings = ModelHeadings(catalog: catalog)
        #expect(headings.name("groq") == "Groq" && headings.name("zai") == "Z.AI (GLM Coding Plan)")
        #expect(headings.name("codex") == "ChatGPT subscription" && headings.name("opencode-go") == "OpenCode Go subscription")
        #expect(headings.name("custom-thing") == "custom-thing" && headings.name(nil) == "")
        #expect(headings.isSubscription("zai") && headings.isSubscription("codex") && headings.isSubscription("opencode-go"))
        #expect(!headings.isSubscription("groq") && !headings.isSubscription("opencode") && !headings.isSubscription(nil))
        #expect(!ModelHeadings(catalog: []).isSubscription("zai"))
        // Built-in headings first, then the catalog in its own order, then anything else by id.
        #expect(headings.ordered(["unknown-b", "groq", "openrouter", "unknown-a", "zai", "codex"]) == ["codex", "openrouter", "zai", "groq", "unknown-a", "unknown-b"])
        // The Settings and Model rows count only providers whose saved key brought models.
        #expect(catalogSummary(catalog, models: []) == "2 available")
        let groqModel = try decode(ModelInfo.self, #"{"id":"groq/llama-4","provider":"groq","contextWindow":null}"#)
        let builtIn = try decode(ModelInfo.self, #"{"id":"openrouter/x","provider":"openrouter","contextWindow":null}"#)
        #expect(catalogSummary(catalog, models: [groqModel, builtIn]) == "1 of 2 set up")
        let zai = try #require(catalog.first { $0.plan }), groq = try #require(catalog.first { !$0.plan })
        #expect(zai.blurb.contains("plan") && zai.blurb.contains("Up to 18 models"))
        #expect(groq.blurb.contains("isn't a subscription") && groq.blurb.contains("Up to 12 models"))
        #expect(zai.signOutWarning.contains("cancel your plan") && !groq.signOutWarning.contains("plan"))
        #expect(groq.signOutTitle == "Remove your Groq key?" && groq.signOutWarning.contains("Other providers' keys stay"))
    }

    @Test func catalogKeysStayScopedPerProviderAndNeverChooseAModel() async throws {
        let core = FakeCore()
        core.replies["plugin/model-openrouter/catalog/list"] = try json(catalogReply)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        // Read once the link is up, with no other call needed.
        try await until { store.catalogProviders.map(\.id) == ["zai", "groq"] }
        #expect(core.executed.first { $0.method == "plugin/model-openrouter/catalog/list" }?.params == [:])
        let zai = store.catalogProviders[0], groq = store.catalogProviders[1]
        store.draft.model = "owner-chosen-model"
        let originalDraft = store.draft
        let auth = "plugin/model-openrouter/auth/"
        let connected = try json(#"{"phase":"connected","account":null,"flow":null,"message":null}"#)
        core.replies[auth + "status"] = try json(signedOut)
        core.replies[auth + "key"] = connected
        core.replies[auth + "logout"] = try json(signedOut)
        try await store.auth(zai, .status)
        try await store.auth(groq, .status)
        #expect(store.catalogAuth["zai"]?.phase == .signedOut && store.catalogAuth["groq"]?.phase == .signedOut)
        #expect(providerSummary(store.catalogAuth["groq"], plugin: nil, switchedOff: nil, link: .online, failed: false, keyed: true) == "No key")

        core.replies["models/list"] = try json(#"{"models":[{"id":"groq/llama-4","provider":"groq","contextWindow":null}],"default":null}"#)
        try await store.auth(groq, .key("groq-test-key"))
        #expect(store.catalogAuth["groq"]?.phase == .connected && store.catalogAuth["zai"]?.phase == .signedOut)
        #expect(store.models.map(\.provider) == ["groq"])
        // A rejected key leaves the account as it was and lists nothing new.
        let listed = core.count("models/list")
        core.failures[auth + "key"] = RPCError(code: .invalidParams, message: "Z.AI rejected this key.")
        await #expect(throws: RPCError.self) { try await store.auth(zai, .key("rejected-zai-test-key")) }
        #expect(store.catalogAuth["zai"]?.phase == .signedOut && core.count("models/list") == listed)
        core.failures[auth + "key"] = nil
        core.replies["models/list"] = try json(#"{"models":[{"id":"groq/llama-4","provider":"groq","contextWindow":null},{"id":"zai/glm-5.3","provider":"zai","contextWindow":null}],"default":null}"#)
        try await store.auth(zai, .key("zai-test-key"))
        #expect(store.catalogAuth["groq"]?.phase == .connected && store.catalogAuth["zai"]?.phase == .connected)

        // Removing one provider's key leaves the other's key and models.
        core.replies["models/list"] = try json(#"{"models":[{"id":"zai/glm-5.3","provider":"zai","contextWindow":null}],"default":null}"#)
        try await store.auth(groq, .logout)
        #expect(store.catalogAuth["groq"]?.phase == .signedOut && store.catalogAuth["zai"]?.phase == .connected)
        #expect(store.models.map(\.id) == ["zai/glm-5.3"])
        #expect(core.executed.filter { $0.method.hasPrefix(auth) }.map(\.method) == [
            auth + "status", auth + "status", auth + "key", auth + "key", auth + "key", auth + "logout",
        ])
        #expect(core.executed.filter { $0.method.hasPrefix(auth) }.map(\.params) == [
            ["provider": .string("zai")], ["provider": .string("groq")],
            ["provider": .string("groq"), "key": .string("groq-test-key")],
            ["provider": .string("zai"), "key": .string("rejected-zai-test-key")],
            ["provider": .string("zai"), "key": .string("zai-test-key")],
            ["provider": .string("groq")],
        ])
        // Built-in accounts were never asked or changed, nothing else was written, and no key is kept.
        #expect(store.providerAuth.isEmpty)
        #expect(core.executed.allSatisfy { $0.method.hasPrefix(auth) || ["subscribe", "thread/list", "thread/activity", "models/list", "connections/list", "plugin/model-openrouter/catalog/list"].contains($0.method) })
        #expect(!String(reflecting: store.catalogAuth).contains("test-key") && !String(reflecting: store.catalogProviders).contains("test-key"))
        #expect(store.draft == originalDraft && store.defaultModel == nil)

        // A core without the catalog's key calls says so instead of passing for signed out.
        core.failures[auth + "status"] = RPCError(code: .unknown, message: "unknown rpc: plugin/model-openrouter/auth/status")
        let old = try await store.auth(zai, .status)
        #expect(old.phase == .unavailable && old.message?.contains("Z.AI (GLM Coding Plan)") == true)
        core.failures[auth + "status"] = RPCError(code: .pluginUnavailable, message: "off")
        #expect(try await store.auth(groq, .status).phase == .unavailable)

        // A failed catalog read keeps the list; a server change forgets it with every catalog account.
        core.failures["plugin/model-openrouter/catalog/list"] = RPCError(code: .unknown, message: "unknown rpc: plugin/model-openrouter/catalog/list")
        await store.refreshCatalog()
        #expect(store.catalogProviders.map(\.id) == ["zai", "groq"])
        store.reset()
        #expect(store.catalogProviders.isEmpty && store.catalogAuth.isEmpty)
    }
}

// MARK: - Questions

/// A question as the core sends it today (no deadline); `deadline` gives one as cores before Dec 8 2026 did.
private func askJSON(multiple: Bool? = nil, answer: String? = nil, answers: [String]? = nil, deadline: String? = nil) -> String {
    var extra = ""
    if let multiple { extra += #","multiple":\#(multiple)"# }
    if let answers { extra += #","answers":[\#(answers.map { "\"\($0)\"" }.joined(separator: ","))]"# }
    if let deadline { extra += #","expiresAt":"\#(deadline)""# }
    let value = answer.map { "\"\($0)\"" } ?? "null"
    return #"{"kind":"question_request","id":"k1","threadId":"t1","turnId":"u1","createdAt":"2026-10-10T10:00:00.000Z","requestId":"q1","question":"Which checks?","options":["Lint","Types","Tests"],"answer":\#(value)\#(extra)}"#
}

@Suite(.timeLimit(.minutes(1))) @MainActor
struct QuestionTests {
    @Test func decodesWithAndWithoutTheNewFields() throws {
        let old = try decode(QuestionRequest.self, askJSON())
        #expect(old.multiple == nil && old.answers == nil && !old.allowsMultiple)
        let many = try decode(QuestionRequest.self, askJSON(multiple: true, answer: "Docs", answers: ["Lint", "Tests"]))
        #expect(many.allowsMultiple && many.answers == ["Lint", "Tests"] && many.answer == "Docs")
        #expect(try decode(QuestionRequest.self, askJSON(multiple: false)).allowsMultiple == false)
        // The item and the answered event carry the same fields, and an older core's event still decodes.
        guard case .question(let item) = try decode(Item.self, askJSON(multiple: true)) else { Issue.record("item"); return }
        #expect(item.allowsMultiple)
        let event = try decode(ApolloEvent.self, #"{"type":"question/answered","threadId":"t1","requestId":"q1","answer":null,"answers":["Lint","Tests"]}"#)
        guard case .questionAnswered(_, "q1", nil, ["Lint", "Tests"]?) = event else { Issue.record("answers event: \(event)"); return }
        let older = try decode(ApolloEvent.self, #"{"type":"question/answered","threadId":"t1","requestId":"q1","answer":"Lint"}"#)
        guard case .questionAnswered(_, "q1", "Lint"?, nil) = older else { Issue.record("older event: \(older)"); return }
    }

    @Test func singleResolveSendsOneAnswer() throws {
        let asked = try decode(QuestionRequest.self, askJSON())
        let base: [String: JSONValue] = ["threadId": .string("t1"), "requestId": .string("q1")]
        #expect(asked.resolution("Types") == base.merging(["answer": .string("Types")]) { $1 })
        // Ticks never leak into a single-choice answer.
        #expect(asked.resolution("  Docs \n", choosing: ["Lint"]) == base.merging(["answer": .string("Docs")]) { $1 })
        #expect(asked.resolution("", choosing: ["Lint"]) == nil)
    }

    @Test func multipleResolveSendsTickedOptionsInOptionOrderPlusOptionalText() throws {
        let asked = try decode(QuestionRequest.self, askJSON(multiple: true))
        let base: [String: JSONValue] = ["threadId": .string("t1"), "requestId": .string("q1")]
        #expect(asked.resolution("", choosing: ["Tests", "Lint"]) == base.merging(["answers": .array([.string("Lint"), .string("Tests")])]) { $1 })
        #expect(asked.resolution(" Docs ", choosing: ["Types"]) == base.merging(["answers": .array([.string("Types")]), "answer": .string("Docs")]) { $1 })
        #expect(asked.resolution("Docs") == base.merging(["answer": .string("Docs")]) { $1 })
        // Something the agent never offered is never sent as a ticked option.
        #expect(asked.resolution("", choosing: ["Lint", "Bogus"]) == base.merging(["answers": .array([.string("Lint")])]) { $1 })
        #expect(asked.resolution("", choosing: ["Bogus"]) == nil)
    }

    @Test func submitNeedsAnOptionOrTextWithinTheBound() throws {
        let many = try decode(QuestionRequest.self, askJSON(multiple: true))
        #expect(!many.canSubmit("", choosing: []))
        #expect(!many.canSubmit(" \n ", choosing: []))
        #expect(many.canSubmit("", choosing: ["Lint"]))
        #expect(many.canSubmit("Docs", choosing: []))
        #expect(!many.canSubmit(String(repeating: "x", count: 8001), choosing: ["Lint"]))
        let one = try decode(QuestionRequest.self, askJSON())
        #expect(!one.canSubmit("", choosing: []))
        #expect(one.canSubmit("Docs", choosing: []))
    }

    @Test func summaryNamesEveryChosenAnswerOrSaysThereWasNone() throws {
        #expect(try decode(QuestionRequest.self, askJSON(answer: "Types")).summary(open: false) == "Answered “Types” · Which checks?")
        let many = try decode(QuestionRequest.self, askJSON(multiple: true, answer: "Docs", answers: ["Lint", "Tests"]))
        #expect(many.chosenAnswers == ["Lint", "Tests", "Docs"])
        #expect(many.summary(open: false) == "Answered “Lint”, “Tests”, “Docs” · Which checks?")
        #expect(try decode(QuestionRequest.self, askJSON()).summary(open: true) == "Waiting for your answer · Which checks?")
        #expect(try decode(QuestionRequest.self, askJSON()).summary(open: false) == "No answer · Which checks?")
    }

    /// Cores from Dec 8 2026 on send questions with no deadline. Requiring `expiresAt` turned every one into an
    /// unshown `.other` item, so the phone said "Needs your input" with no card to answer.
    @Test func aQuestionWithNoDeadlineDocksFromASnapshotAndLive() throws {
        guard case .question(let item) = try decode(Item.self, askJSON()) else { Issue.record("a current core's question became .other"); return }
        #expect(item.expiresAt == nil)
        let thread = #"{"id":"t1","title":"Chat","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"2026-10-10T10:00:00.000Z","updatedAt":"2026-10-10T10:00:00.000Z","usage":null}"#
        // Opened while the question waits: the snapshot's pending list docks it.
        let opened = Transcript(threadId: "t1")
        opened.beginLoad()
        opened.applySnapshot(try decode(ThreadSnapshot.self, #"{"thread":\#(thread),"turns":[],"items":[\#(askJSON())],"pendingApprovals":[],"pendingQuestions":[\#(askJSON())],"seq":1}"#))
        #expect(opened.pendingRequests.map(\.id) == ["k1"])
        // Open when it is asked: the live event docks it.
        let live = Transcript(threadId: "t1")
        live.beginLoad()
        live.applySnapshot(try decode(ThreadSnapshot.self, #"{"thread":\#(thread),"turns":[],"items":[],"pendingApprovals":[],"pendingQuestions":[],"seq":1}"#))
        live.apply(try decode(EventEnvelope.self, #"{"seq":2,"threadId":"t1","at":"2026-10-10T10:00:00.000Z","event":{"type":"question/requested","request":\#(askJSON())}}"#))
        #expect(live.pendingRequests.map(\.id) == ["k1"])
        // An older core's deadline still decodes.
        #expect(try decode(QuestionRequest.self, askJSON(deadline: "2026-10-10T10:30:00.000Z")).expiresAt == "2026-10-10T10:30:00.000Z")
    }

    @Test func storeSendsTheExactResolveParamsAndRefusesAnEmptySubmit() async throws {
        let core = FakeCore()
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        let one = try decode(QuestionRequest.self, askJSON())
        try await store.answer(one, with: "Types")
        #expect(core.executed.last { $0.method == "question/resolve" }?.params == ["threadId": .string("t1"), "requestId": .string("q1"), "answer": .string("Types")])
        let many = try decode(QuestionRequest.self, askJSON(multiple: true))
        try await store.answer(many, choosing: ["Tests", "Lint"], with: "Docs")
        #expect(core.executed.last { $0.method == "question/resolve" }?.params == [
            "threadId": .string("t1"), "requestId": .string("q1"), "answers": .array([.string("Lint"), .string("Tests")]), "answer": .string("Docs"),
        ])
        await #expect(throws: RPCError(code: .invalidParams, message: many.refusal)) {
            try await store.answer(many, choosing: [], with: "  ")
        }
        #expect(core.count("question/resolve") == 2)
    }

    @Test func anAnsweredEventStoresEveryChoiceOnTheTranscript() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        let snap = try decode(ThreadSnapshot.self, #"{"thread":{"id":"t1","title":"Chat","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"2026-10-10T10:00:00.000Z","updatedAt":"2026-10-10T10:00:00.000Z","usage":null},"turns":[],"items":[\#(askJSON(multiple: true))],"pendingApprovals":[],"pendingQuestions":[\#(askJSON(multiple: true))],"seq":1}"#)
        transcript.applySnapshot(snap)
        transcript.apply(try decode(EventEnvelope.self, #"{"seq":2,"threadId":"t1","at":"2026-10-10T10:00:00.000Z","event":{"type":"question/answered","threadId":"t1","requestId":"q1","answer":null,"answers":["Lint","Types"]}}"#))
        guard case .question(let answered)? = transcript.items.first else { Issue.record("question item"); return }
        #expect(answered.chosenAnswers == ["Lint", "Types"])
        #expect(transcript.openQuestions.isEmpty)
    }
}

// MARK: - Model roles

@Suite(.timeLimit(.minutes(1))) @MainActor
struct ModelRolesTests {
    private let models = [
        ModelInfo(id: "a/big", provider: "a", contextWindow: nil, thinkingLevels: [.auto, .low, .high], displayName: nil),
        ModelInfo(id: "a/plain", provider: "a", contextWindow: nil, thinkingLevels: nil, displayName: nil),
    ]

    @Test func fallbacksSurviveARoundTripAndFollowModelChanges() throws {
        let json = #"[{"name":"builder","description":"b","model":"a/big","thinking":"low","fallbacks":[{"model":"a/plain"},{"model":"a/other","thinking":"high"}]},{"name":"scout","description":"","model":null,"thinking":"auto"}]"#
        var roles = try JSONDecoder().decode([ModelRole].self, from: Data(json.utf8))
        #expect(roles[0].fallbacks == [ModelFallback(model: "a/plain", thinking: nil), ModelFallback(model: "a/other", thinking: .high)])
        #expect(roles[1].fallbacks.isEmpty)
        // Saving from the phone sends them back unchanged, and no empty key for a role without any.
        let patch = try ModelRoles.patch(roles)
        guard case .object(let body)? = patch["patch"], case .array(let sent)? = body["modelRoles_v1"],
              case .object(let first) = sent[0], case .object(let second) = sent[1] else { Issue.record("patch shape"); return }
        #expect(first["fallbacks"] == .array([.object(["model": .string("a/plain")]), .object(["model": .string("a/other"), "thinking": .string("high")])]))
        #expect(second["fallbacks"] == nil)
        roles[0].choose(model: "a/plain", models: models)
        #expect(roles[0].fallbacks.map(\.model) == ["a/other"], "the new model is not its own fallback")
        roles[0].choose(model: nil, models: models)
        #expect(roles[0].fallbacks.isEmpty)
    }

    @Test func decodesWithAndWithoutTheField() throws {
        let with = try decode(ModelRolesSnapshot.self, #"{"settings":{"modelRoles_v1":[{"name":"builder","description":"Builds","model":"a/big","thinking":"high"},{"name":"plan","description":"","model":null,"thinking":"auto"}]},"plugins":[]}"#)
        let roles = try #require(with.settings.modelRoles_v1)
        #expect(roles.count == 2 && roles[0].model == "a/big" && roles[0].thinking == .high && roles[1].model == nil)
        let without = try decode(ModelRolesSnapshot.self, #"{"settings":{"disabledPlugins":[]}}"#)
        #expect(without.settings.modelRoles_v1 == nil)
    }

    @Test func patchReplacesTheWholeListAndKeepsNullModels() throws {
        let params = try ModelRoles.patch([ModelRole(name: "builder", description: "d", model: "a/big", thinking: .low), ModelRole(name: "plan", description: "")])
        #expect(params == ["patch": .object(["modelRoles_v1": .array([
            .object(["name": .string("builder"), "description": .string("d"), "model": .string("a/big"), "thinking": .string("low")]),
            .object(["name": .string("plan"), "description": .string(""), "model": .null, "thinking": .string("auto")]),
        ])])])
    }

    @Test func changingModelResetsAnUnsupportedEffort() {
        var role = ModelRole(name: "builder", description: "", model: "a/big", thinking: .high)
        role.choose(model: "a/big", models: models)
        #expect(role.thinking == .high)
        role.choose(model: "a/plain", models: models)
        #expect(role.model == "a/plain" && role.thinking == .auto)
        role.thinking = .low
        role.choose(model: nil, models: models)
        #expect(role.model == nil && role.thinking == .auto)
    }

    @Test func validatesNamesLikeTheCore() {
        let existing = [ModelRole(name: "builder", description: "")]
        for ok in ["a", "scout_2", String(repeating: "a", count: 32)] { #expect(ModelRoles.nameProblem(ok, existing: existing) == nil, "\(ok)") }
        for bad in ["", "Builder", "2fast", "_x", "has space", "dash-ed", "builder", String(repeating: "a", count: 33), "é"] {
            #expect(ModelRoles.nameProblem(bad, existing: existing) != nil, "\(bad)")
        }
        #expect(ModelRoles.descriptionProblem(String(repeating: "x", count: 200)) == nil)
        #expect(ModelRoles.descriptionProblem(String(repeating: "x", count: 201)) != nil)
    }

    @Test func storeSendsTheFullListAndReadsItBack() async throws {
        let core = FakeCore()
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        core.replies["settings/get"] = try json(#"{"settings":{"modelRoles_v1":[]}}"#)
        #expect(try await store.loadModelRoles() == [])
        core.replies["settings/update"] = try json(#"{"settings":{"modelRoles_v1":[{"name":"plan","description":"","model":null,"thinking":"auto"}]},"plugins":[]}"#)
        let saved = try await store.saveModelRoles([ModelRole(name: "plan", description: "")])
        #expect(saved?.first?.name == "plan")
        #expect(core.executed.last { $0.method == "settings/update" }?.params == (try ModelRoles.patch([ModelRole(name: "plan", description: "")])))
    }
}

// MARK: - Claude Design sign-ins

private let designPending = #"{"phase":"pending","account":null,"flow":{"id":"d1","url":"https://claude.ai/oauth/authorize?code=true","mode":"code","userCode":null,"expiresAt":1800000600000},"message":null}"#
private let designConnected = #"{"phase":"connected","account":{"label":"alex@example.test","plan":null},"flow":null,"message":null}"#

@Suite(.timeLimit(.minutes(1))) @MainActor
struct ClaudeDesignTests {
    @Test func designStateDecodesAndOnlyClaudesOwnPagesOpen() throws {
        let pending = try decode(ProviderAuthState.self, #"{"phase":"pending","account":null,"flow":{"id":"d1","url":"https://claude.ai/oauth/authorize?code=true","mode":"code","userCode":null,"expiresAt":1800000600000},"message":null,"accessToken":"design-secret"}"#)
        let flow = try #require(pending.flow)
        #expect(pending.phase == .pending && flow.id == "d1" && flow.mode == .code && flow.userCode == nil)
        #expect(flow.expires == Date(timeIntervalSince1970: 1_800_000_600))
        #expect(!String(reflecting: pending).contains("secret"))
        let connected = try decode(ProviderAuthState.self, designConnected)
        #expect(connected.phase == .connected && connected.account?.label == "alex@example.test" && connected.flow == nil)

        let connection = DesignConnection.claudeChats
        for text in ["https://claude.ai/oauth/authorize?code=true", "https://claude.com/cai/oauth/authorize", "https://platform.claude.com/oauth/authorize"] {
            #expect(connection.signInURL(text) != nil, "\(text)")
        }
        let refused = [
            "http://claude.ai/oauth/authorize", "https://claude.ai.evil.example/x", "https://evil.example/claude.ai",
            "https://user@claude.ai/x", "https://claude.ai:8443/x", "https://console.anthropic.com/x", "javascript:alert(1)", "",
        ]
        for text in refused { #expect(connection.signInURL(text) == nil, "\(text)") }
        let expiry = flow.expires
        #expect(connection.signInLink(flow, at: expiry.addingTimeInterval(-1)) == .open(try #require(URL(string: flow.url))))
        #expect(connection.signInLink(flow, at: expiry) == .expired)
        let foreign = try decode(ProviderAuthState.Flow.self, #"{"id":"d2","url":"https://evil.example/oauth","mode":"code","userCode":null,"expiresAt":1800000600000}"#)
        #expect(connection.signInLink(foreign, at: foreign.expires.addingTimeInterval(-60)) == .untrusted)
    }

    @Test func eachActionCallsClaudeChatsOwnMethodWithNoSignOutAndNoMCPConnection() async throws {
        let (core, store, run) = try await online()
        defer { run.cancel() }
        let chats = "plugin/claude-agent/design/"
        core.replies[chats + "status"] = try json(signedOut)
        core.replies[chats + "start"] = try json(designPending)
        core.replies[chats + "cancel"] = try json(signedOut)
        core.replies[chats + "code"] = try json(designConnected)
        let listed = core.count("models/list")

        try await store.auth(.claudeChats, .status)
        let started = try await store.auth(.claudeChats, .start)
        #expect(started.flow?.id == "d1" && store.designAuth[.claudeChats]?.phase == .pending)
        try await store.auth(.claudeChats, .cancel(flowId: "d1"))
        #expect(store.designAuth[.claudeChats]?.phase == .signedOut)
        try await store.auth(.claudeChats, .start)
        try await store.auth(.claudeChats, .code(flowId: "d1", code: "design-code#state"))
        #expect(store.designAuth[.claudeChats]?.phase == .connected)
        // Claude chats have no sign-out here and nothing takes a key: neither call is sent.
        await #expect(throws: RPCError.self) { try await store.auth(.claudeChats, .logout) }
        await #expect(throws: RPCError.self) { try await store.auth(.claudeChats, .key("k")) }
        #expect(store.designAuth[.claudeChats]?.phase == .connected)

        let sent = core.executed.filter { $0.method.hasPrefix(chats) }
        #expect(sent.map(\.method) == [chats + "status", chats + "start", chats + "cancel", chats + "start", chats + "code"])
        #expect(sent.map(\.params) == [[:], [:], ["id": .string("d1")], [:], ["id": .string("d1"), "code": .string("design-code#state")]])
        // Apollo's own Claude Design MCP sign-in is gone: nothing reaches mcp-bridge.
        #expect(!core.executed.contains { $0.method.hasPrefix("plugin/mcp-bridge/") })
        // No provider account was asked, Claude Design lists no models, and the code is kept nowhere.
        #expect(store.providerAuth.isEmpty && core.count("models/list") == listed)
        #expect(!core.executed.contains { $0.method.contains("/auth/") })
        #expect(!String(reflecting: store.designAuth).contains("design-code"))
        store.reset()
        #expect(store.designAuth.isEmpty)
    }

    @Test func anOlderCoreOrAMissingPluginReadsAsUnavailable() async throws {
        let (core, store, run) = try await online()
        defer { run.cancel() }
        core.failures["plugin/claude-agent/design/status"] = RPCError(code: .unknown, message: "unknown rpc: plugin/claude-agent/design/status")
        let old = try await store.auth(.claudeChats, .status)
        #expect(old.phase == .unavailable && old.message?.contains("too old for Claude Design") == true)
        #expect(SettingsValues.design(store.designAuth) == "Not signed in")
        core.failures["plugin/claude-agent/design/status"] = RPCError(code: .pluginUnavailable, message: "off")
        #expect(try await store.auth(.claudeChats, .status).phase == .unavailable)
        // Any other failure is the core's to explain; the last state stays.
        core.failures["plugin/claude-agent/design/start"] = RPCError(code: .invalidParams, message: "no design sign-in")
        await #expect(throws: RPCError.self) { try await store.auth(.claudeChats, .start) }
        #expect(store.designAuth[.claudeChats]?.phase == .unavailable)
    }

    @Test func aPastedCodeIsClearedWhenTakenAndDroppedForAFlowNoLongerOffered() {
        var field = SignInCodeField(text: "  abc#def \n")
        #expect(field.hasCode)
        #expect(field.take(offered: true) == "abc#def")
        #expect(field.text.isEmpty && !field.hasCode)
        field.text = "late-code"
        #expect(field.take(offered: false) == nil && field.text.isEmpty)
        field.text = "   "
        #expect(!field.hasCode && field.take(offered: true) == nil && field.text.isEmpty)
    }

    @Test func theSettingsRowAndScreenSayOneSignInAndWhenStandaloneClaudeDesignCloses() throws {
        let out = try decode(ProviderAuthState.self, signedOut), on = try decode(ProviderAuthState.self, designConnected)
        #expect(DesignConnection.allCases == [.claudeChats])
        #expect(SettingsValues.design([:]) == nil)
        #expect(SettingsValues.design([.claudeChats: out]) == "Not signed in")
        #expect(SettingsValues.design([.claudeChats: on]) == "Signed in")
        #expect(DesignConnection.claudeChats.title == "Claude chats" && DesignConnection.claudeChats.pluginId == "claude-agent")
        #expect(DesignConnection.footer.contains("Apollo's artifact tool") && !DesignConnection.footer.contains("Apollo's connection"))

        let calendar = Calendar.current
        let lastDay = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 14, hour: 23, minute: 59)))
        let after = try #require(calendar.date(from: DateComponents(year: 2026, month: 12, day: 15)))
        #expect(DesignConnection.standaloneOpen(at: lastDay) && !DesignConnection.standaloneOpen(at: after))
        #expect(DesignConnection.revokeNote(at: lastDay) == "To revoke this access, use claude.ai/design/settings until December 14, 2026, then Claude's settings.")
        #expect(DesignConnection.revokeNote(at: after) == "To revoke this access, use Claude's settings.")
        #expect(DesignConnection.closingNote == "The standalone Claude Design site and its connection close on December 14, 2026.")
        // It is not a model provider: no account, heading or catalog id takes its place.
        #expect(!ProviderAccount.allCases.map(\.rawValue).contains { $0.contains("design") })
    }
}
@Suite struct BuiltinPluginSummaryTests {
    @Test func builtinIsDecodedWhenSentAndAbsentFromOlderCores() throws {
        let built = try decode(PluginSummary.self, #"{"id":"model-x","version":"0.1.0","state":"active","error":null,"builtin":true}"#)
        #expect(built.builtin == true)
        let plain = try decode(PluginSummary.self, #"{"id":"model-x","version":"0.1.0","state":"active","error":null}"#)
        #expect(plain.builtin == nil)
    }
}

// MARK: - Video attachments

/// A short H.264 clip written on device, so frame extraction runs on real video.
@MainActor
private func writeClip(seconds: Int, width: Int, height: Int) async throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("clip-\(UUID().uuidString).mp4")
    let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
    let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: width, AVVideoHeightKey: height])
    let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA, kCVPixelBufferWidthKey as String: width, kCVPixelBufferHeightKey as String: height,
    ])
    writer.add(input)
    #expect(writer.startWriting())
    writer.startSession(atSourceTime: .zero)
    let fps = 10
    for frame in 0..<(seconds * fps) {
        while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(5)) }
        var buffer: CVPixelBuffer?
        CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &buffer)
        let pixels = try #require(buffer)
        CVPixelBufferLockBaseAddress(pixels, [])
        memset(CVPixelBufferGetBaseAddress(pixels), Int32((frame * 7) % 255), CVPixelBufferGetDataSize(pixels))
        CVPixelBufferUnlockBaseAddress(pixels, [])
        adaptor.append(pixels, withPresentationTime: CMTime(value: CMTimeValue(frame), timescale: CMTimeScale(fps)))
    }
    input.markAsFinished()
    await writer.finishWriting()
    return url
}

@MainActor
private func temporaryFile(bytes: Int) throws -> URL {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("video-\(UUID().uuidString).mov")
    FileManager.default.createFile(atPath: url.path, contents: Data(repeating: 7, count: bytes))
    return url
}

@Suite(.timeLimit(.minutes(1))) @MainActor
struct VideoAttachmentTests {
    @Test func aSentVideoDecodesAsAVideoAttachmentWithItsSize() throws {
        let item = #"{"kind":"user_message","id":"u1","threadId":"t1","turnId":"u1","createdAt":"\#(at)","text":"make a gif","attachments":[{"id":"v1","name":"clip.mov","mimeType":"video/quicktime","size":1500000},{"id":"p1","name":"shot.png","mimeType":"image/png"}]}"#
        let snap = try snapshot(seq: 1, items: [item])
        guard case .user(let message) = snap.items.first else { Issue.record("not a user message"); return }
        let video = try #require(message.attachments?.first)
        #expect(video.isVideo && video.size == 1_500_000 && video.name == "clip.mov")
        #expect(message.attachments?.last?.isVideo == false && message.attachments?.last?.size == nil)
    }

    @Test func frameRulesMatchTheCore() {
        #expect(VideoAttachment.frameTimes(6) == [0.5, 1.5, 2.5, 3.5, 4.5, 5.5])
        #expect(VideoAttachment.frameTimes(nil) == [0])
        #expect(VideoAttachment.frameTimes(80).count == 8)
        #expect(VideoAttachment.frameSize(width: 1920, height: 1080) == (768, 432))
        #expect(VideoAttachment.frameSize(width: 640, height: 360) == (640, 360))
        #expect(VideoAttachment.mimeType(forExtension: "MOV") == "video/quicktime")
        #expect(VideoAttachment.mimeType(forExtension: "m4v") == "video/mp4")
        #expect(VideoAttachment.mimeType(forExtension: "avi") == nil)
    }

    @Test func framesComeFromTheVideoAtTheRightTimesAndSize() async throws {
        let clip = try await writeClip(seconds: 3, width: 1280, height: 720)
        defer { try? FileManager.default.removeItem(at: clip) }
        let shot = try #require(await VideoAttachment.extractFrames(from: clip))
        #expect(shot.width == 1280 && shot.height == 720)
        #expect(abs((shot.duration ?? 0) - 3) < 0.2)
        #expect(shot.frames.map(\.atSeconds) == [0.5, 1.5, 2.5])
        for frame in shot.frames {
            let image = try #require(UIImage(data: frame.jpeg)?.cgImage)
            #expect(image.width == 768 && image.height == 432)
            #expect(frame.jpeg.prefix(3) == Data([0xff, 0xd8, 0xff]))
        }
        #expect(await VideoAttachment.extractFrames(from: try temporaryFile(bytes: 64)) == nil, "not a video iOS can decode")
    }

    @Test func uploadGoesInOrderedChunksWithFramesAndProgress() async throws {
        let core = FakeCore()
        core.replies["attachment/begin"] = try json(#"{"uploadId":"up-1","chunkBytes":4194304}"#)
        core.replies["attachment/put"] = try json(#"{"id":"frame-1","name":"f","mimeType":"image/jpeg","size":3}"#)
        core.replies["attachment/chunk"] = try json(#"{"received":0}"#)
        core.replies["attachment/finish"] = try json(#"{"id":"v1","name":"clip.mov","mimeType":"video/quicktime","size":9437184,"video":{"frames":1}}"#)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        let file = try temporaryFile(bytes: 9 * 1024 * 1024)
        defer { try? FileManager.default.removeItem(at: file) }
        var seen: [Double] = []
        let frames = VideoFrames(duration: 3, width: 640, height: 360, frames: [VideoFrame(jpeg: Data([0xff, 0xd8, 0xff]), atSeconds: 0.5)])
        let info = try await store.uploadVideo(name: "clip.mov", mimeType: "video/quicktime", file: file, frames: frames, progress: { seen.append($0) })
        #expect(info?.id == "v1" && info?.size == 9_437_184)
        let calls = core.executed.filter { $0.method.hasPrefix("attachment/") }
        #expect(calls.map(\.method) == ["attachment/begin", "attachment/put", "attachment/chunk", "attachment/chunk", "attachment/chunk", "attachment/finish"])
        #expect(calls[0].params == ["name": .string("clip.mov"), "mimeType": .string("video/quicktime"), "size": .int(9 * 1024 * 1024)])
        #expect(calls[1].params["name"] == .string("clip.mov frame 1 at 0.5s.jpg"))
        #expect(calls.filter { $0.method == "attachment/chunk" }.map { $0.params["offset"] } == [.int(0), .int(4_194_304), .int(8_388_608)])
        #expect(calls.last?.params == ["uploadId": .string("up-1"), "frames": .array([.object(["attachmentId": .string("frame-1"), "atSeconds": .number(0.5)])]), "width": .int(640), "height": .int(360), "durationSeconds": .number(3)])
        #expect(seen == [4.0 / 9, 8.0 / 9, 1])
    }

    @Test func aRemovedChipAbortsAndAFailedChunkAbortsWithTheReason() async throws {
        let core = FakeCore()
        core.replies["attachment/begin"] = try json(#"{"uploadId":"up-2","chunkBytes":4194304}"#)
        core.replies["attachment/chunk"] = try json(#"{"received":0}"#)
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        let file = try temporaryFile(bytes: 5 * 1024 * 1024)
        defer { try? FileManager.default.removeItem(at: file) }
        var cancel = false
        let stopped = try await store.uploadVideo(name: "a.mov", mimeType: "video/quicktime", file: file, frames: nil, progress: { _ in cancel = true }, isCancelled: { cancel })
        #expect(stopped == nil)
        #expect(core.executed.map(\.method).filter { $0.hasPrefix("attachment/") } == ["attachment/begin", "attachment/chunk", "attachment/abort"])
        core.failures["attachment/chunk"] = RPCError(code: .invalidParams, message: "disk full")
        await #expect(throws: RPCError(code: .invalidParams, message: "disk full")) {
            _ = try await store.uploadVideo(name: "b.mov", mimeType: "video/quicktime", file: file, frames: nil, progress: { _ in })
        }
        #expect(core.executed.last?.method == "attachment/abort")
    }

    @Test func aQueuedVideoComesBackByItsMetadataAndAnOlderCoreFallsBackToGet() async throws {
        let core = FakeCore()
        core.replies["attachment/info"] = try json(#"{"id":"v1","name":"clip.mov","mimeType":"video/quicktime","size":9437184}"#)
        core.failures["attachment/get"] = RPCError(code: .invalidParams, message: "attachment v1 is a video; read it in chunks (attachment/chunk-read)")
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        let info = try await store.attachmentInfo("v1")
        #expect(info.id == "v1" && info.isVideo && info.size == 9_437_184)
        #expect(core.executed.map(\.method).filter { $0.hasPrefix("attachment/") } == ["attachment/info"], "never attachment/get for a video")
        #expect(core.executed.last?.params == ["id": .string("v1")])

        let old = FakeCore()
        old.failures["attachment/info"] = RPCError(code: .unknown, message: "unknown rpc: attachment/info")
        old.replies["attachment/get"] = try json(#"{"id":"p1","name":"shot.png","mimeType":"image/png","size":3,"dataBase64":"AAAA"}"#)
        let (_, oldStore, oldRun) = try await online(old)
        defer { oldRun.cancel() }
        let image = try await oldStore.attachmentInfo("p1")
        #expect(image.id == "p1" && image.size == 3)
        #expect(old.executed.map(\.method).filter { $0.hasPrefix("attachment/") } == ["attachment/info", "attachment/get"])
    }

    @Test func theTrayShowsProgressThenReadyAndRefusesOver512MB() async throws {
        let core = FakeCore()
        core.replies["attachment/begin"] = try json(#"{"uploadId":"up-3","chunkBytes":4194304}"#)
        core.replies["attachment/chunk"] = try json(#"{"received":0}"#)
        core.replies["attachment/finish"] = try json(#"{"id":"v3","name":"clip.mov","mimeType":"video/quicktime","size":10}"#)
        core.hold["attachment/finish"] = { core.count("attachment/chunk") >= 2 }
        let (_, store, run) = try await online(core)
        defer { run.cancel() }
        let tray = AttachmentTray()
        let file = try temporaryFile(bytes: 6 * 1024 * 1024)
        tray.addVideo(name: "clip.mov", mimeType: "video/quicktime", store: store) { file }
        #expect(tray.isUploading && tray.entries.first?.progress == 0 && tray.entries.first?.isVideo == true)
        try await until { tray.isReady }
        guard case .ready(let info) = tray.entries.first?.state else { Issue.record("not ready"); return }
        #expect(info.id == "v3" && tray.ids == ["v3"] && tray.entries.first?.progress == nil)
        #expect(!FileManager.default.fileExists(atPath: file.path), "the local copy is removed once uploaded")

        let huge = FileManager.default.temporaryDirectory.appendingPathComponent("huge-\(UUID().uuidString).mov")
        FileManager.default.createFile(atPath: huge.path, contents: nil)
        let handle = try FileHandle(forWritingTo: huge)
        try handle.truncate(atOffset: UInt64(VideoAttachment.maxBytes + 1))
        try handle.close()
        tray.addVideo(name: "huge.mov", mimeType: "video/quicktime", store: store) { huge }
        try await until { tray.entries.last?.failure != nil }
        #expect(tray.entries.last?.failure == "Larger than 512 MB")
        #expect(core.count("attachment/begin") == 1, "nothing sent for a video over the limit")
        #expect(!FileManager.default.fileExists(atPath: huge.path))
    }
}
