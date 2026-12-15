@preconcurrency import ActivityKit
import Foundation
import UserNotifications
import Testing
@testable import Apollo

private let at = "2026-10-10T10:00:00.000Z"

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func requestJSON(_ requestId: String, thread: String = "t1", title: String = "npm test", decision: String = "null") -> String {
    #"{"kind":"approval_request","id":"a-\#(requestId)","threadId":"\#(thread)","turnId":"u1","createdAt":"\#(at)","requestId":"\#(requestId)","toolCallId":"tc-\#(requestId)","toolName":"bash","tier":"exec","title":"\#(title)","content":[],"decision":\#(decision),"expiresAt":"2026-10-10T10:05:00.000Z"}"#
}

private func turnJSON(_ status: String, thread: String = "t1", index: Int = 0, error: String? = nil) -> String {
    #"{"id":"u\#(index)","threadId":"\#(thread)","index":\#(index),"status":"\#(status)","error":\#(error.map { "\"\($0)\"" } ?? "null"),"startedAt":"\#(at)","endedAt":null}"#
}

private func event(_ seq: Int, _ body: String) throws -> EventEnvelope {
    try decode(EventEnvelope.self, #"{"seq":\#(seq),"threadId":"t1","at":"\#(at)","event":\#(body)}"#)
}

private func started(thread: String = "t1") -> String { #"{"type":"turn/started","turn":\#(turnJSON("running", thread: thread))}"# }
private func ended(_ status: String, error: String? = nil) -> String { #"{"type":"turn/ended","turn":\#(turnJSON(status, error: error))}"# }
private func requested(_ requestId: String, thread: String = "t1", title: String = "npm test") -> String {
    #"{"type":"approval/requested","request":\#(requestJSON(requestId, thread: thread, title: title))}"#
}
private func resolved(_ requestId: String, thread: String = "t1") -> String {
    #"{"type":"approval/resolved","threadId":"\#(thread)","requestId":"\#(requestId)","decision":"allow_once"}"#
}

private typealias State = ApolloActivityAttributes.ContentState

// MARK: - Notification actions

@MainActor
private final class Answers {
    var pending: [ApprovalRequest] = []
    var fetchError: (any Error)?
    var resolveError: (any Error)?
    var fetched: [String] = []
    var resolved: [String] = []

    var responder: ApprovalResponder {
        ApprovalResponder(
            pending: { threadId in
                self.fetched.append(threadId)
                if let error = self.fetchError { throw error }
                return self.pending
            },
            resolve: { request, decision in
                self.resolved.append("\(request.threadId)/\(request.requestId)/\(decision.rawValue)")
                if let error = self.resolveError { throw error }
            }
        )
    }
}

@MainActor
struct ApprovalActionTests {
    @Test func matchesOnlyTheExactThreadAndRequestStillUndecided() throws {
        let pending = try [requestJSON("r1"), requestJSON("r2"), requestJSON("r1", thread: "t2"), requestJSON("r3", decision: #""deny""#)]
            .map { try decode(ApprovalRequest.self, $0) }
        #expect(ApprovalResponder.match(pending, threadId: "t1", requestId: "r2")?.id == "a-r2")
        #expect(ApprovalResponder.match(pending, threadId: "t2", requestId: "r1")?.threadId == "t2")
        #expect(ApprovalResponder.match(pending, threadId: "t2", requestId: "r2") == nil)
        #expect(ApprovalResponder.match(pending, threadId: "t1", requestId: "R1") == nil)
        #expect(ApprovalResponder.match(pending, threadId: "t1", requestId: "r3") == nil)
        #expect(ApprovalResponder.match([], threadId: "t1", requestId: "r1") == nil)
    }

    @Test func allowAnswersTheMatchedRequestOnce() async throws {
        let answers = Answers()
        answers.pending = try [decode(ApprovalRequest.self, requestJSON("r2")), decode(ApprovalRequest.self, requestJSON("r1"))]
        #expect(await answers.responder.answer(threadId: "t1", requestId: "r1", decision: .allowOnce) == .answered)
        #expect(answers.fetched == ["t1"])
        #expect(answers.resolved == ["t1/r1/allow_once"])
    }

    @Test func aRequestNoLongerPendingGetsNoAnswer() async throws {
        let answers = Answers()
        // r1 was answered on the desktop; r2 on the same thread and r1 on another thread are pending now.
        answers.pending = try [decode(ApprovalRequest.self, requestJSON("r2")), decode(ApprovalRequest.self, requestJSON("r1", thread: "t2"))]
        #expect(await answers.responder.answer(threadId: "t1", requestId: "r1", decision: .allowOnce) == .stale)
        answers.pending = []
        #expect(await answers.responder.answer(threadId: "t1", requestId: "r1", decision: .deny) == .stale)
        #expect(answers.resolved.isEmpty)
    }

    @Test func expiryAtResolveIsStaleAndAnUnreachableCoreIsAFailure() async throws {
        let answers = Answers()
        answers.pending = try [decode(ApprovalRequest.self, requestJSON("r1"))]
        answers.resolveError = RPCError(code: .requestExpired, message: "expired")
        #expect(await answers.responder.answer(threadId: "t1", requestId: "r1", decision: .allowOnce) == .stale)
        answers.resolveError = nil
        answers.fetchError = RPCError.disconnected
        #expect(await answers.responder.answer(threadId: "t1", requestId: "r1", decision: .allowOnce) == .failed)
        #expect(answers.resolved == ["t1/r1/allow_once"])
    }

    @Test func aSignedOutPhoneAnswersNothing() async {
        let answers = Answers()
        for error in [BayIDAuthError.notSignedIn, .sessionEnded] {
            answers.fetchError = error
            #expect(await answers.responder.answer(threadId: "t1", requestId: "r1", decision: .allowOnce) == .signedOut)
        }
        #expect(answers.resolved.isEmpty)
    }

    @Test func actionsAnswerTheRequestTheAlertNamed() async throws {
        let answers = Answers()
        answers.pending = try [decode(ApprovalRequest.self, requestJSON("r7", thread: "t9"))]
        let push = ApolloPush(api: api(Wire()), responder: answers.responder, activities: LiveActivities(api: api(Wire())))
        let info: [AnyHashable: Any] = [
            "aps": ["alert": ["title": "Approval needed", "body": "npm test"], "category": ApolloPush.approvalCategory],
            "apollo": ["type": "approval", "threadId": "t9", "requestId": "r7", "seq": 42] as [String: Any],
        ]
        await push.respond(to: ApolloPushPayload(info), action: ApolloPush.denyAction)
        #expect(answers.resolved == ["t9/r7/deny"])
        // A finished alert carries no request, so no action can answer anything.
        await push.respond(to: ApolloPushPayload(["apollo": ["type": "finished", "threadId": "t9", "seq": 43] as [String: Any]]), action: ApolloPush.allowAction)
        #expect(answers.resolved == ["t9/r7/deny"])
        // A question with the same request id must never approve a tool.
        await push.respond(to: ApolloPushPayload(["apollo": ["type": "question", "threadId": "t9", "requestId": "r7", "seq": 44] as [String: Any]]), action: ApolloPush.allowAction)
        #expect(answers.resolved == ["t9/r7/deny"])
    }
    @Test func questionNotificationsOfferOpenOnly() async {
        ApolloPush.registerCategories()
        let categories = await UNUserNotificationCenter.current().notificationCategories()
        let question = categories.first { $0.identifier == ApolloPush.questionCategory }
        #expect(question?.actions.map(\.identifier) == [ApolloPush.openQuestionAction])
    }
}

/// Everything touching this process's real ActivityKit state, one test at a time: sign-out ends every Apollo activity,
/// which would cut the ActivityKit run short.
@Suite(.serialized) @MainActor
struct ActivityKitAndSignOutTests {
    @Test func unregisterRemovesEvenAnEarlierLaunchsDeviceAndSaysWhetherItWorked() async throws {
        defer { UserDefaults.standard.removeObject(forKey: ApolloPush.registeredKey) }
        let wire = Wire()
        let push = ApolloPush(api: api(wire), responder: Answers().responder, activities: LiveActivities(api: api(wire)))
        // Registered in an earlier launch; this launch has no APNs token yet.
        UserDefaults.standard.set("ab12", forKey: ApolloPush.registeredKey)
        #expect(await push.unregister())
        let device = await wire.requests.filter { ["presence", "devices"].contains($0.url?.lastPathComponent ?? "") }
        #expect(device.map { "\($0.httpMethod ?? "") \($0.url?.lastPathComponent ?? "")" } == ["PUT presence", "DELETE devices"])
        #expect(try json(device[0]) == ["token": "ab12", "threadId": NSNull()])
        #expect(try json(device[1]) == ["token": "ab12"])
        #expect(UserDefaults.standard.string(forKey: ApolloPush.registeredKey) == nil)

        UserDefaults.standard.set("ab12", forKey: ApolloPush.registeredKey)
        await wire.reply(503, #"{"error":"push_storage_failed"}"#)
        let refused = await push.unregister()
        #expect(!refused, "a refused removal is reported, never assumed")
        #expect(UserDefaults.standard.string(forKey: ApolloPush.registeredKey) == "ab12")
    }

    @Test func offlineSignOutGivesUpWithinItsDeadlineAndSaysSo() async {
        defer { UserDefaults.standard.removeObject(forKey: ApolloPush.registeredKey) }
        let offline = ApolloPushAPI(base: URL(string: "https://dashboard.example/api/apollo/push")!, environment: "sandbox",
                                    transport: { _ in
                                        try await Task.sleep(for: .seconds(60))
                                        throw URLError(.timedOut)
                                    },
                                    idToken: { "id-token" })
        let push = ApolloPush(api: offline, responder: Answers().responder, activities: LiveActivities(api: offline))
        UserDefaults.standard.set("ab12", forKey: ApolloPush.registeredKey)
        let started = ContinuousClock.now
        let removed = await push.unregister()
        #expect(!removed)
        #expect(ContinuousClock.now - started < .seconds(7))
    }
}

struct PushPayloadTests {
    private func payload(_ fields: [String: Any]) -> ApolloPushPayload? {
        ApolloPushPayload(["apollo": fields])
    }

    @Test func approvalsAndQuestionsNameARequestFinishedAlertsNone() {
        #expect(payload(["type": "approval", "threadId": "t1", "requestId": "r1", "seq": 3]) == ApolloPushPayload(kind: .approval, threadId: "t1", requestId: "r1", seq: 3))
        #expect(payload(["type": "question", "threadId": "t1", "requestId": "q_1-a", "seq": 0])?.kind == .question)
        #expect(payload(["type": "finished", "threadId": "t1", "seq": 9]) == ApolloPushPayload(kind: .finished, threadId: "t1", requestId: nil, seq: 9))
        #expect(payload(["type": "question", "threadId": "t1", "seq": 3]) == nil)
        #expect(payload(["type": "finished", "threadId": "t1", "requestId": "r1", "seq": 3]) == nil)
        #expect(payload(["type": "approval", "threadId": "t1/../x", "requestId": "r1", "seq": 3]) == nil)
        #expect(payload(["type": "approval", "threadId": "t1", "requestId": "", "seq": 3]) == nil)
        #expect(payload(["type": "approval", "threadId": "t1", "requestId": "r1"]) == nil)
        #expect(payload(["type": "unknown", "threadId": "t1", "seq": 3]) == nil)
        #expect(ApolloPushPayload(["aps": ["alert": "BayApp"]]) == nil)
        let retry = ApolloPushPayload(kind: .question, threadId: "t1", requestId: "r1", seq: 5)
        #expect(ApolloPushPayload(retry.userInfo) == retry)
    }
}

// MARK: - Presence

@MainActor
private final class PresenceLog {
    var puts: [PresenceReporter.Put] = []
    var failing = false

    func reporter() -> PresenceReporter {
        PresenceReporter { put in
            self.puts.append(put)
            if self.failing { throw URLError(.notConnectedToInternet) }
        }
    }
}

@MainActor
struct PresenceTests {
    let t1 = PresenceReporter.Viewing(token: "ab12", threadId: "t1")
    let t2 = PresenceReporter.Viewing(token: "ab12", threadId: "t2")

    @Test func showsRefreshesWithinTwentySecondsAndClears() async {
        #expect(PresenceReporter.refresh <= .seconds(20))
        let log = PresenceLog(), reporter = log.reporter()
        await reporter.set(t1).value
        #expect(log.puts == [.show(t1)])
        await reporter.set(t1).value
        #expect(log.puts == [.show(t1)], "unchanged and acknowledged: no traffic")
        await reporter.tick().value
        #expect(log.puts == [.show(t1), .show(t1)], "the refresh beat re-sends while the chat stays on screen")
        await reporter.set(nil).value
        #expect(log.puts.last == .clear(token: "ab12"), "background or disconnect clears at once")
        await reporter.tick().value
        await reporter.set(nil).value
        #expect(log.puts.count == 3, "nothing claimed, nothing sent")
    }

    @Test func switchingChatsMovesTheClaim() async {
        let log = PresenceLog(), reporter = log.reporter()
        await reporter.set(t1).value
        await reporter.set(t2).value
        #expect(log.puts == [.show(t1), .show(t2)])
        #expect(reporter.claimed == t2)
    }

    @Test func aClaimWhoseResponseWasLostIsRetriedAndStillCleared() async {
        let log = PresenceLog(), reporter = log.reporter()
        log.failing = true
        await reporter.set(t1).value
        log.failing = false
        await reporter.set(t1).value
        #expect(log.puts == [.show(t1), .show(t1)], "an unacknowledged claim is sent again")
        log.failing = true
        await reporter.set(t2).value
        await reporter.set(nil).value
        #expect(log.puts.suffix(2) == [.show(t2), .clear(token: "ab12")], "the server may hold t2, so it is cleared")
        #expect(reporter.claimed == t2, "the clear failed too: still owed")
        log.failing = false
        await reporter.tick().value
        #expect(log.puts.last == .clear(token: "ab12") && reporter.claimed == nil)
    }

    @Test func burstsSendOnlyWhatIsStillTrueInOrder() async {
        let log = PresenceLog(), reporter = log.reporter()
        await reporter.set(t1).value
        reporter.set(t2)
        reporter.set(nil)
        await reporter.set(nil).value
        #expect(log.puts == [.show(t1), .clear(token: "ab12")], "t2 was gone before its turn came")
    }
}

// MARK: - Live Activity states

/// One activity's fold behind a reference, so each step reads as a single expectation.
private final class Run {
    private(set) var fold: ApolloActivityFold

    init(seq: Int) { fold = ApolloActivityFold(threadId: "t1", seq: seq) }
    init(showing state: State) { fold = ApolloActivityFold(threadId: "t1", state: state) }

    func on(_ seq: Int, _ body: String) throws -> ApolloActivityFold.Change? {
        try fold.apply(event(seq, body))
    }

    func snapshot(_ seq: Int, _ turns: [String], pending: [String] = [], questions: [String] = []) throws -> ApolloActivityFold.Change? {
        fold.reconcile(seq: seq, turns: try turns.map { try decode(Turn.self, $0) },
                       pending: try pending.map { try decode(ApprovalRequest.self, $0) },
                       questions: try questions.map { try decode(QuestionRequest.self, $0) })
    }
}

struct ActivityFoldTests {
    @Test func approvalsMoveTheRunToNeedsInputAndBackByExactRequestId() throws {
        let run = Run(seq: 10)
        #expect(try run.on(11, requested("r1", title: "npm test")) == .update(State(seq: 11, status: .needsInput, summary: "npm test", requestId: "r1")))
        #expect(try run.on(12, requested("r2", title: "git push")) == .update(State(seq: 12, status: .needsInput, summary: "git push", requestId: "r2")))
        #expect(try run.on(13, resolved("r2", thread: "t2")) == nil, "another thread's request")
        #expect(try run.on(14, resolved("r9")) == nil, "a request this run never showed")
        #expect(try run.on(15, resolved("r2")) == .update(State(seq: 15, status: .needsInput, summary: "npm test", requestId: "r1")), "r1 still waits")
        #expect(try run.on(16, resolved("r1")) == .update(State(seq: 16, status: .working, summary: "Working", requestId: nil)))
        #expect(run.fold.pending.isEmpty)
    }

    @Test func questionNeedsInputUntilItsExactAnswerAndSnapshotChoosesNewestPendingRequest() throws {
        let q = #"{"kind":"question_request","id":"k-q1","threadId":"t1","turnId":"u1","createdAt":"2026-10-10T10:00:01.000Z","requestId":"q1","question":"Which database?","options":["SQLite","Postgres"],"answer":null}"#
        let ask = #"{"type":"question/requested","request":\#(q)}"#
        // The Live Activity's own snapshot reader keeps a waiting question too (it rejected the whole snapshot before).
        let activity = try decode(ActivitySnapshot.self, #"{"seq":20,"turns":[],"pendingApprovals":[],"pendingQuestions":[\#(q)]}"#)
        #expect(activity.pendingQuestions?.map(\.requestId) == ["q1"])
        let run = Run(seq: 10)
        _ = try run.on(11, ask)
        #expect(run.fold.state.status == .needsInput && run.fold.state.requestId == "q1")
        #expect(run.fold.state.summary == "Which database?")
        #expect(try run.on(12, #"{"type":"question/answered","threadId":"t2","requestId":"q1","answer":"SQLite"}"#) == nil)
        _ = try run.on(13, #"{"type":"question/answered","threadId":"t1","requestId":"q1","answer":"SQLite"}"#)
        #expect(run.fold.state.status == .working && run.fold.pending.isEmpty)
        let restored = Run(seq: 10)
        _ = try restored.snapshot(20, [turnJSON("running", index: 1)], pending: [requestJSON("r1")], questions: [q])
        #expect(restored.fold.state.status == .needsInput && restored.fold.state.requestId == "q1")
    }

    @Test func anOlderOrRepeatedSeqNeverReplacesNewerState() throws {
        let run = Run(seq: 10)
        _ = try run.on(12, requested("r1"))
        #expect(try run.on(12, resolved("r1")) == nil)
        #expect(try run.on(11, ended("completed")) == nil)
        #expect(try run.on(10, started()) == nil)
        #expect(run.fold.state == State(seq: 12, status: .needsInput, summary: "npm test", requestId: "r1"))
    }

    @Test func turnEndIsTerminalAndNothingReopensIt() throws {
        let outcomes: [(String, String?, State)] = [
            ("completed", nil, State(seq: 12, status: .completed, summary: "Finished", requestId: nil)),
            ("aborted", nil, State(seq: 12, status: .interrupted, summary: "Stopped", requestId: nil)),
            ("error", "Provider 429: key sk-\\u2026 over quota", State(seq: 12, status: .failed, summary: "The run failed.", requestId: nil)),
            ("error", nil, State(seq: 12, status: .failed, summary: "The run failed.", requestId: nil)),
        ]
        for (status, error, outcome) in outcomes {
            let run = Run(seq: 10)
            _ = try run.on(11, requested("r1"))
            #expect(try run.on(12, ended(status, error: error)) == .end(outcome))
            #expect(try run.on(13, requested("r2")) == nil)
            #expect(try run.on(14, started()) == nil)
            #expect(try run.on(15, #"{"type":"thread/deleted","threadId":"t1"}"#) == nil)
            #expect(try run.snapshot(16, [turnJSON("running", index: 1)]) == nil)
            #expect(run.fold.state == outcome && run.fold.pending.isEmpty)
        }
    }

    @Test func aRunningTurnEndsNothingAndOtherThreadsAreIgnored() throws {
        let run = Run(seq: 10)
        #expect(try run.on(11, #"{"type":"turn/ended","turn":\#(turnJSON("running"))}"#) == nil)
        #expect(try run.on(12, requested("r1", thread: "t2")) == nil)
        #expect(try run.on(13, #"{"type":"turn/ended","turn":\#(turnJSON("completed", thread: "t2"))}"#) == nil)
        #expect(try run.on(14, #"{"type":"connections/changed"}"#) == nil)
        #expect(try run.on(15, started()) == nil, "already working: nothing to redraw")
        #expect(run.fold.state == State(seq: 15, status: .working, summary: "Working", requestId: nil))
    }

    @Test func aTurnReplayedWithItsFinalStateIsAnEndNotAStart() throws {
        // Forks replay their turns as `turn/started` carrying the final status.
        let run = Run(seq: 10)
        #expect(try run.on(11, #"{"type":"turn/started","turn":\#(turnJSON("aborted"))}"#) == .end(State(seq: 11, status: .interrupted, summary: "Stopped", requestId: nil)))
    }

    @Test func aDeletedChatTakesTheActivityDown() throws {
        let run = Run(seq: 10)
        #expect(try run.on(11, #"{"type":"thread/deleted","threadId":"t1"}"#) == .remove(State(seq: 11, status: .interrupted, summary: "Chat deleted", requestId: nil)))
    }

    @Test func aSnapshotRepairsEventsAResyncSkipped() throws {
        let run = Run(seq: 10)
        let running = turnJSON("running", index: 1)
        #expect(try run.snapshot(20, [turnJSON("completed", index: 0), running], pending: [requestJSON("r1", title: "first"), requestJSON("r2", title: "second")])
            == .update(State(seq: 20, status: .needsInput, summary: "second", requestId: "r2")))
        #expect(try run.snapshot(19, [running]) == nil, "older than what is shown")
        #expect(try run.on(21, resolved("r2")) == .update(State(seq: 21, status: .needsInput, summary: "first", requestId: "r1")))
        #expect(try run.snapshot(30, [running, turnJSON("error", index: 2, error: "boom")]) == .end(State(seq: 30, status: .failed, summary: "The run failed.", requestId: nil)))
    }

    @Test func anActivityFromAnEarlierLaunchKeepsItsRequest() throws {
        let run = Run(showing: State(seq: 30, status: .needsInput, summary: "npm test", requestId: "r1"))
        #expect(try run.on(31, resolved("r1")) == .update(State(seq: 31, status: .working, summary: "Working", requestId: nil)))
    }

    @Test func summariesAreOneLineWithinTheDashboardLimit() {
        #expect(ApolloActivityFold.clip("  run\r\nnpm   test ", or: "x") == "run npm   test")
        #expect(ApolloActivityFold.clip(" \n ", or: "Approval needed") == "Approval needed")
        #expect(ApolloActivityFold.clip(String(repeating: "é", count: 300), or: "x").unicodeScalars.count == 240)
    }

    @Test func contentStateDecodesWhatTheDashboardPushes() throws {
        let pushed = try decode(State.self, #"{"seq":7,"status":"needsInput","summary":"Run npm test","requestId":"r1"}"#)
        #expect(pushed == State(seq: 7, status: .needsInput, summary: "Run npm test", requestId: "r1"))
        let working = try decode(State.self, #"{"seq":8,"status":"working","summary":"Working"}"#)
        #expect(working.requestId == nil)
        #expect(try decode(State.self, #"{"seq":9,"status":"paused","summary":"x"}"#).status == .working)
        #expect(!String(decoding: try JSONEncoder().encode(working), as: UTF8.self).contains("requestId"))
        let terminal = [ApolloActivityAttributes.Status.working, .needsInput, .completed, .failed, .interrupted].filter(\.isTerminal)
        #expect(terminal == [.completed, .failed, .interrupted])
    }

    @Test func activityLinksOpenTheirChat() {
        let url = ApolloActivityAttributes(threadId: "t_1-x", title: "Chat").url
        #expect(url.absoluteString == "apollo-ios://thread?id=t_1-x")
        #expect(ApolloActivityAttributes.threadId(from: url) == "t_1-x")
        #expect(ApolloActivityAttributes.threadId(from: URL(string: "apollo-ios://auth/callback?id=t1")!) == nil)
        #expect(ApolloActivityAttributes.threadId(from: URL(string: "apollo-ios://thread")!) == nil)
        #expect(ApolloActivityAttributes.threadId(from: URL(string: "apollo://thread?id=t1")!) == nil)
    }
}

// MARK: - Dashboard routes

private actor Wire {
    private(set) var requests: [URLRequest] = []
    private var issued = 0
    private var status = 200
    private var body = #"{"ok":true}"#

    func token() -> String {
        issued += 1
        return "id-token-\(issued)"
    }

    func reply(_ status: Int, _ body: String) {
        self.status = status
        self.body = body
    }

    func send(_ request: URLRequest) -> (Data, URLResponse) {
        requests.append(request)
        return (Data(body.utf8), HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: nil)!)
    }
}

private func api(_ wire: Wire) -> ApolloPushAPI {
    ApolloPushAPI(base: URL(string: "https://dashboard.example/api/apollo/push")!, environment: "sandbox",
                  transport: { await wire.send($0) }, idToken: { await wire.token() })
}

private func json(_ request: URLRequest) throws -> NSDictionary {
    let body = try #require(request.httpBody)
    return try #require(JSONSerialization.jsonObject(with: body) as? NSDictionary)
}

struct PushAPITests {
    @Test func everyRouteSendsItsExactBodyWithAFreshIdToken() async throws {
        let wire = Wire(), api = api(wire)
        try await api.registerDevice("ab12")
        try await api.presence("ab12", threadId: "t1")
        try await api.presence("ab12", threadId: nil)
        try await api.registerActivity(id: "A1-B2", threadId: "t1", token: "cd34", minimumSeq: 41)
        try await api.unregisterActivity(id: "A1-B2")
        try await api.unregisterDevice("ab12")
        let requests = await wire.requests
        #expect(requests.map { "\($0.httpMethod ?? "") \($0.url?.path() ?? "")" } == [
            "POST /api/apollo/push/devices", "PUT /api/apollo/push/presence", "PUT /api/apollo/push/presence",
            "POST /api/apollo/push/activities", "DELETE /api/apollo/push/activities", "DELETE /api/apollo/push/devices",
        ])
        #expect(requests.map { $0.value(forHTTPHeaderField: "Authorization") } == (1...6).map { "Bearer id-token-\($0)" })
        #expect(requests.allSatisfy { $0.value(forHTTPHeaderField: "Content-Type") == "application/json" && $0.url?.query() == nil })
        #expect(try json(requests[0]) == ["token": "ab12", "env": "sandbox"])
        #expect(try json(requests[1]) == ["token": "ab12", "threadId": "t1"])
        #expect(try json(requests[2]) == ["token": "ab12", "threadId": NSNull()])
        #expect(try json(requests[3]) == ["activityId": "A1-B2", "threadId": "t1", "token": "cd34", "env": "sandbox", "minimumSeq": 41])
        #expect(try json(requests[4]) == ["activityId": "A1-B2"])
        #expect(try json(requests[5]) == ["token": "ab12"])
    }

    @Test func onlyAnOkReplyCountsAsSuccess() async throws {
        let wire = Wire(), api = api(wire)
        await wire.reply(404, #"{"error":"unknown_device"}"#)
        await #expect(throws: ApolloPushAPI.Refused(status: 404, code: "unknown_device")) { try await api.presence("ab12", threadId: "t1") }
        await wire.reply(200, "{}")
        await #expect(throws: ApolloPushAPI.Refused(status: 200, code: nil)) { try await api.registerDevice("ab12") }
        await wire.reply(503, #"{"error":"push_delivery_incomplete"}"#)
        await #expect(throws: ApolloPushAPI.Refused(status: 503, code: "push_delivery_incomplete")) {
            try await api.registerActivity(id: "A1", threadId: "t1", token: "cd34", minimumSeq: 1)
        }
    }

    @Test func tokensAreLowercaseHexForTheApolloDashboard() {
        #expect(ApolloPushAPI.hex(Data([0x00, 0xAB, 0x7F, 0xFF])) == "00ab7fff")
        // The live backend comes from this build's Info.plist (project.yml), never from source.
        #expect(ApolloPushAPI.live.base?.absoluteString == (Bundle.main.object(forInfoDictionaryKey: "ApolloPushURL") as? String).flatMap { $0.isEmpty ? nil : $0 })
        #if targetEnvironment(simulator)
        #expect(APNsEnvironment.current == "sandbox")
        #endif
    }
}

// MARK: - ActivityKit

private struct TimedOut: Error {}

/// Polls every 50 ms for up to 5 s: ActivityKit applies updates asynchronously.
@MainActor
private func eventually<T>(_ probe: @MainActor () async -> T?) async throws -> T {
    for _ in 0..<100 {
        if let value = await probe() { return value }
        try await Task.sleep(for: .milliseconds(50))
    }
    throw TimedOut()
}

/// Real ActivityKit in the simulator, through the same controller the app uses: durable events start, update and end
/// an activity and its registration is removed. APNs delivery to it needs a device and the deployed dashboard.
extension ActivityKitAndSignOutTests {
    @Test(.enabled(if: ActivityAuthorizationInfo().areActivitiesEnabled))
    func durableEventsDriveARealActivityToItsEnd() async throws {
        let thread = "t-runtime-\(UUID().uuidString.prefix(8))"
        let snapshot = try decode(ActivitySnapshot.self, #"{"seq":1,"turns":[],"pendingApprovals":[]}"#)
        let wire = Wire()
        let activities = LiveActivities(api: api(wire), isActive: { true }, snapshot: { _ in snapshot })
        activities.showing(thread)
        activities.apply(try event(100, started(thread: thread)))
        let activity = try await eventually { Activity<ApolloActivityAttributes>.activities.first { $0.attributes.threadId == thread } }
        #expect(activity.content.state == State(seq: 100, status: .working, summary: "Working", requestId: nil))
        #expect(activity.attributes.url == ApolloActivityAttributes.url(threadId: thread))

        if let token = try? await eventually({ activity.pushToken }) {
            // This simulator issued a push token: it is registered from the run's start seq.
            let post = try await eventually { await wire.requests.first { $0.httpMethod == "POST" } }
            #expect(try json(post) == ["activityId": activity.id, "threadId": thread, "token": ApolloPushAPI.hex(token), "env": "sandbox", "minimumSeq": 100])
        }

        activities.apply(try event(101, requested("r1", thread: thread, title: "npm test")))
        _ = try await eventually { activity.content.state.seq == 101 ? true : nil }
        #expect(activity.content.state == State(seq: 101, status: .needsInput, summary: "npm test", requestId: "r1"))

        activities.apply(try event(102, #"{"type":"turn/ended","turn":\#(turnJSON("completed", thread: thread))}"#))
        _ = try await eventually { activity.activityState == .ended ? true : nil }
        activities.apply(try event(103, requested("r2", thread: thread)))
        let removal = try await eventually { await wire.requests.first { $0.httpMethod == "DELETE" } }
        #expect(try json(removal) == ["activityId": activity.id])
        #expect(activity.content.state == State(seq: 102, status: .completed, summary: "Finished", requestId: nil))
        await activity.end(nil, dismissalPolicy: .immediate)
    }
}

// MARK: - Visible thread notification regression

@MainActor
struct VisibilityTests {
    private func visible(_ selection: String? = "chat",
                         active: Bool = true, signedIn: Bool = true, online: Bool = true) -> String? {
        VisibleThread.viewing(selection, active: active, signedIn: signedIn, online: online)
    }

    private func finished(_ threadId: String) -> ApolloPushPayload {
        ApolloPushPayload(kind: .finished, threadId: threadId, requestId: nil, seq: 42)
    }

    @Test func theOpenChatOwnsPresenceAndForegroundSuppression() {
        let viewing = visible("chat")
        #expect(viewing == "chat")
        #expect(ApolloPush.presentation(for: finished("chat"), viewing: viewing, signedIn: true, active: true, online: true).isEmpty)
        #expect(!ApolloPush.presentation(for: finished("other"), viewing: viewing, signedIn: true, active: true, online: true).isEmpty)
        #expect(visible(nil) == nil, "Home or a new-chat draft shows no conversation")
    }

    @Test func inactiveBackgroundOfflineAndSignedOutClearVisibility() {
        #expect(visible(active: false) == nil)
        #expect(visible(online: false) == nil)
        #expect(visible(signedIn: false) == nil)
        // iOS may call the local guard while a prior foreground claim is still being cleared.
        #expect(!ApolloPush.presentation(for: finished("chat"), viewing: "chat", signedIn: true, active: false, online: true).isEmpty)
        #expect(!ApolloPush.presentation(for: finished("chat"), viewing: "chat", signedIn: true, active: true, online: false).isEmpty)
        #expect(!ApolloPush.presentation(for: finished("chat"), viewing: visible(online: false), signedIn: true, active: true, online: false).isEmpty)
        #expect(ApolloPush.presentation(for: finished("chat"), viewing: "chat", signedIn: false, active: true, online: true).isEmpty)
        #expect(!ApolloPush.presentation(for: nil, viewing: "chat", signedIn: true, active: true, online: true).isEmpty)
    }

    @Test func selectionAndLifecycleChangesMoveOrClearTheServerClaim() async {
        var puts: [PresenceReporter.Put] = []
        let reporter = PresenceReporter { puts.append($0) }
        func show(_ threadId: String?) async {
            await reporter.set(threadId.map { PresenceReporter.Viewing(token: "ab12", threadId: $0) }).value
        }
        await show(visible("chat"))
        await show(visible("chat")) // Same chat: no extra PUT.
        await show(visible("other"))
        await show(visible("other", active: false))
        await show(visible("other"))
        await show(visible("other", online: false))
        await show(visible(nil))
        await show(visible("chat"))
        await show(visible("chat", signedIn: false))
        #expect(puts == [
            .show(.init(token: "ab12", threadId: "chat")),
            .show(.init(token: "ab12", threadId: "other")),
            .clear(token: "ab12"),
            .show(.init(token: "ab12", threadId: "other")),
            .clear(token: "ab12"),
            .show(.init(token: "ab12", threadId: "chat")),
            .clear(token: "ab12"),
        ])
    }
}
