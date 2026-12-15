import Foundation
import SwiftUI
import Testing
@testable import Apollo

// Desk's logic on iPhone: the permission modes, the drawer's nested sessions, the folded tool sentence and its compact
// rows, steer versus queue, read cursors and the "New" rule, and the dictation state machine with a stand-in recognizer.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private func session(_ id: String, status: String = "idle", parent: String? = nil, project: String? = nil, pinned: Bool = false,
                     pinOrder: Double? = nil, updated: Int = 2, mode: String = "normal", autonomy: String = "low") throws -> ChatThread {
    let lineage = parent == nil ? "null" : json("subagent")
    let order = pinOrder.map { #","pinOrder_v1":\#($0)"# } ?? ""
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":"Chat \#(id)","projectRoot":\#(project.map { json("D:/Projects/\($0)") } ?? "null"),"projectLabel":\#(project.map(json) ?? "null"),"connectionId":"conn-1","model":"m","mode":"\#(mode)","autonomy":"\#(autonomy)","status":"\#(status)","createdAt":"\#(at(1))","updatedAt":"\#(at(updated))","usage":null,"parentThreadId":\#(parent.map(json) ?? "null"),"lineageKind":\#(lineage),"pinned":\#(pinned)\#(order)}"#)
}

private func tool(_ id: String, name: String, title: String, turn: String = "t1") throws -> ToolCall {
    try decode(ToolCall.self, #"{"kind":"tool_call","id":"\#(id)","threadId":"a","turnId":"\#(turn)","toolCallId":"tc-\#(id)","name":"\#(name)","title":\#(json(title)),"tier":"exec","status":"completed","input":{},"content":[],"output":"ok","error":null,"startedAt":null,"endedAt":null}"#)
}

struct PermissionModeTests {
    @Test func eachModeIsOneUpdateOfModeAndAutonomy() {
        #expect(PermissionMode.ask.fields(current: .normal) == ["mode": .string("normal"), "autonomy": .string("off")])
        #expect(PermissionMode.acceptEdits.fields(current: .normal) == ["mode": .string("normal"), "autonomy": .string("low")])
        #expect(PermissionMode.auto.fields(current: .plan) == ["mode": .string("normal"), "autonomy": .string("medium")])
        #expect(PermissionMode.fullAccess.fields(current: .normal) == ["mode": .string("normal"), "autonomy": .string("high")])
        // Plan keeps the access level underneath.
        #expect(PermissionMode.plan.fields(current: .normal) == ["mode": .string("plan")])
        // An orchestrating chat keeps orchestrating when only its access changes.
        #expect(PermissionMode.auto.fields(current: .orchestrate) == ["mode": .string("orchestrate"), "autonomy": .string("medium")])
    }

    @Test func aChatReadsAsTheModeItIsIn() {
        #expect(PermissionMode(mode: .normal, autonomy: .off) == .ask)
        #expect(PermissionMode(mode: .normal, autonomy: .low) == .acceptEdits)
        #expect(PermissionMode(mode: .normal, autonomy: .medium) == .auto)
        #expect(PermissionMode(mode: .orchestrate, autonomy: .high) == .fullAccess)
        #expect(PermissionMode(mode: .plan, autonomy: .high) == .plan)
        // Every mode round-trips through its own fields.
        for mode in PermissionMode.allCases where mode != .plan {
            #expect(PermissionMode(mode: .normal, autonomy: mode.autonomy!) == mode)
        }
    }

    @Test func shiftTabCyclesInMenuOrder() {
        #expect(PermissionMode.order.map(\.label) == ["Ask before edits", "Accept edits", "Plan mode", "Auto", "Full access"])
        #expect(PermissionMode.ask.next == .acceptEdits)
        #expect(PermissionMode.fullAccess.next == .ask)
        #expect(PermissionMode.fullAccess.longDetail?.contains("Settings → Permissions") == true)
    }
}

struct DeskSessionsTests {
    @Test func agentsNestUnderTheSessionThatStartedThemAsDeepAsTheyGo() throws {
        let threads = [
            try session("root", project: "Apollo", updated: 5),
            try session("kid", status: "running", parent: "root", updated: 7),
            try session("grandkid", status: "waiting_approval", parent: "kid", updated: 8),
            try session("other", project: "Apollo", updated: 9),
            try session("loose", parent: "missing", updated: 3),
            try session("plain", updated: 4),
        ]
        let tree = DeskSessions.make(threads: threads)
        #expect(tree.folders.map(\.title) == ["Apollo", "No folder"])
        // Newest activity first within a folder; agents never list as roots unless their parent is unknown.
        #expect(tree.folders[0].sessions.map(\.id) == ["other", "root"])
        #expect(tree.folders[1].sessions.map(\.id) == ["plain", "loose"])
        let root = tree.folders[0].sessions[1]
        #expect(root.children.map(\.id) == ["kid"])
        #expect(root.children[0].children.map(\.id) == ["grandkid"])
        #expect(root.descendantCount == 2)
        // A parent whose agent waits on the owner says so even folded; the agent's own dots stay its own.
        #expect(root.dot == .needsYou)
        #expect(root.children[0].dot == .needsYou)
        #expect(root.children[0].children[0].dot == .needsYou)
        #expect(tree.folders[0].place?.path == "D:/Projects/Apollo")
        #expect(tree.folders[1].place == nil)
    }

    @Test func rowsOpenWhereAskedAndAroundTheOpenSession() throws {
        let threads = [try session("root"), try session("kid", parent: "root"), try session("deep", parent: "kid")]
        let nodes = DeskSessions.make(threads: threads).folders[0].sessions
        #expect(DeskSessions.rows(nodes, expanded: []).map(\.id) == ["root"])
        #expect(DeskSessions.rows(nodes, expanded: ["root"]).map(\.id) == ["root", "kid"])
        #expect(DeskSessions.rows(nodes, expanded: ["root", "kid"]).map(\.depth) == [0, 1, 2])
        // The open session and its agents show, unless the owner folded them.
        #expect(DeskSessions.rows(nodes, expanded: [], selected: "deep").map(\.id) == ["root", "kid", "deep"])
        #expect(DeskSessions.rows(nodes, expanded: [], selected: "root").map(\.id) == ["root", "kid"])
        #expect(DeskSessions.rows(nodes, expanded: [], folded: ["root"], selected: "root").map(\.id) == ["root"])
        #expect(DeskSessions.nested(under: "root", threads: threads).map(\.id) == ["kid", "deep"])
    }

    @Test func dotsPinnedSearchAndLiveOnly() throws {
        let threads = [
            try session("pinned", pinned: true, updated: 1),
            try session("running", status: "running", updated: 2),
            try session("read", updated: 3),
            try session("unread", updated: 4),
        ]
        let tree = DeskSessions.make(threads: threads) { $0 == "unread" }
        #expect(tree.pinned.map(\.id) == ["pinned"])
        let dots = Dictionary(uniqueKeysWithValues: tree.folders[0].sessions.map { ($0.id, $0.dot) })
        #expect(dots == ["running": .running, "read": .none, "unread": .unread])
        // Recents is one list, not a folder.
        let recents = DeskSessions.make(threads: threads, grouping: .recent)
        #expect(recents.folders.isEmpty && recents.recents.map(\.id) == ["unread", "read", "running"])
        let found = DeskSessions.make(threads: threads, query: "unr")
        #expect(found.results.map(\.id) == ["unread"] && found.folders.isEmpty)
    }

    @Test func launchOpensTheLastSessionOnlyWhileItExists() throws {
        let threads = ["a": try session("a")]
        #expect(DeskDrawerState.launchSelection(saved: "a", threads: threads) == "a")
        #expect(DeskDrawerState.launchSelection(saved: "gone", threads: threads) == nil)
        #expect(DeskDrawerState.launchSelection(saved: nil, threads: threads) == nil)
    }
}

struct DeskChatTests {
    @Test func toolWorkReadsAsOnePlainSentence() {
        #expect(naturalJoin([]) == "")
        #expect(naturalJoin(["read 6 files"]) == "read 6 files")
        #expect(naturalJoin(["read 6 files", "ran 2 commands"]) == "read 6 files and ran 2 commands")
        #expect(naturalJoin(["read 6 files", "ran 2 commands", "searched 3 times"]) == "read 6 files, ran 2 commands and searched 3 times")
    }

    @Test func compactRowsSayVerbAndTarget() throws {
        #expect(ToolVerb.split(try tool("1", name: "read_file", title: "Read BRIEF.md")) == ("Read", "BRIEF.md"))
        #expect(ToolVerb.split(try tool("2", name: "bash", title: "npm test")) == ("Ran", "npm test"))
        #expect(ToolVerb.split(try tool("3", name: "edit_file", title: "Edit NpcCore/Patrol.luau")) == ("Edited", "NpcCore/Patrol.luau"))
        #expect(ToolVerb.split(try tool("4", name: "web_fetch", title: "")) == ("Fetched", "web_fetch"))
        #expect(ToolVerb.split(try tool("5", name: "bash", title: "$ git push")) == ("Ran", "git push"))
    }

    @Test func runSentenceJoinsWithAnd() throws {
        let run = Run(id: "r", steps: [.tool(try tool("1", name: "read_file", title: "Read a")), .tool(try tool("2", name: "read_file", title: "Read b")),
                                       .tool(try tool("3", name: "bash", title: "ls")), .tool(try tool("4", name: "grep", title: "grep x"))])
        #expect(run.summary == "Read 2 files, ran a command and searched once")
    }

    @Test func sendSteersWhileRunningAndQueuesOnRequest() {
        #expect(SendRoute.decide(busy: false, waiting: false, queueRequested: false, repeatsQueued: nil) == .prompt)
        #expect(SendRoute.decide(busy: false, waiting: false, queueRequested: true, repeatsQueued: nil) == .prompt)
        #expect(SendRoute.decide(busy: true, waiting: false, queueRequested: false, repeatsQueued: nil) == .steer)
        #expect(SendRoute.decide(busy: true, waiting: false, queueRequested: true, repeatsQueued: nil) == .queue)
        // A question or approval open on the owner: the message waits in the queue, as it always has.
        #expect(SendRoute.decide(busy: true, waiting: true, queueRequested: false, repeatsQueued: nil) == .queue)
        // Repeating a queued message sends that one in now.
        #expect(SendRoute.decide(busy: true, waiting: false, queueRequested: true, repeatsQueued: "q1") == .steerQueued("q1"))
        #expect(SendRoute.steer.failurePrefix == "Not added to the run" && SendRoute.queue.failurePrefix == "Not queued")
    }

    @Test func readCursorsNeverMoveBackward() {
        let read = ReadCursor(readSeq: 10, replySeq: 12)
        #expect(read.unread)
        #expect(!read.merged(ReadCursor(readSeq: 12)).unread)
        #expect(read.merged(ReadCursor(readSeq: 3, replySeq: 5)) == read)
        #expect(!ReadCursor().unread)
    }

    @Test func newRuleSitsAboveTheNewestTurnsReply() throws {
        let user = try decode(UserMessage.self, #"{"id":"u2","threadId":"a","turnId":"t2","text":"go","attachments":null,"steered":null,"directive":null}"#)
        let answer = try decode(AgentText.self, #"{"id":"m2","threadId":"a","turnId":"t2","text":"done","complete":true}"#)
        let rows = [
            TrajectoryRow(id: "old", kind: .part(.assistant(answer)), anchor: "old", turnId: "t1", live: false, prompt: nil, newest: false, gap: 0),
            TrajectoryRow(id: "u2", kind: .part(.user(user)), anchor: "u2", turnId: "t2", live: false, prompt: nil, newest: true, gap: 0),
            TrajectoryRow(id: "m2", kind: .part(.assistant(answer)), anchor: "m2", turnId: "t2", live: false, prompt: nil, newest: true, gap: 0),
        ]
        #expect(NewRule.anchor(rows) == "m2")
        #expect(NewRule.anchor([]) == nil)
    }

    @Test func aTurnsChecklistIsOneCardAtItsLatestUpdate() throws {
        func todo(_ id: String, _ output: String) throws -> Item {
            try decode(Item.self, #"{"kind":"tool_call","id":"\#(id)","threadId":"a","turnId":"t1","toolCallId":"tc","name":"todo","title":"todo","tier":"read","status":"completed","input":{},"content":[],"output":\#(json(output)),"error":null,"startedAt":null,"endedAt":null}"#)
        }
        let items = [
            try todo("d1", "Todos (0/2 done):\n1. [~] One\n2. [ ] Two"),
            Item.tool(try tool("r", name: "read_file", title: "Read x")),
            try todo("d2", "Todos (1/2 done):\n1. [x] One\n2. [~] Two"),
        ]
        let turn = try decode(Turn.self, #"{"id":"t1","threadId":"a","index":0,"status":"running","startedAt":null,"endedAt":null,"error":null}"#)
        let parts = TurnSection.build(items: items, turns: [turn], expired: [], openQuestions: []).first?.parts ?? []
        #expect(parts.map(\.id) == ["run:r", "checklist:t1"])
        guard case .checklist(_, let todos)? = parts.last else { Issue.record("expected a checklist card"); return }
        #expect(todos.map(\.status) == [.done, .inProgress])
    }
}

/// A recognizer that reports what the test tells it to.
@MainActor private final class FakeSpeech: SpeechRecognizing {
    var failure: DictationFailure?
    private(set) var started = 0
    private(set) var finished = 0
    private(set) var canceled = 0
    var heard: (@MainActor @Sendable (String, Bool) -> Void)?
    var level: (@MainActor @Sendable (Float) -> Void)?
    var ended: (@MainActor @Sendable (DictationFailure?) -> Void)?

    func start(heard: @escaping @MainActor @Sendable (String, Bool) -> Void, level: @escaping @MainActor @Sendable (Float) -> Void,
               ended: @escaping @MainActor @Sendable (DictationFailure?) -> Void) async throws {
        started += 1
        if let failure { throw failure }
        self.heard = heard
        self.level = level
        self.ended = ended
    }

    /// The last words the recognizer settles on when asked to finish.
    var finalWords: String?
    /// Finishing waits for the test to call `ended` itself (the last words still on their way).
    var holdEnd = false

    func finish() async {
        finished += 1
        if let finalWords { heard?(finalWords, true) }
        if !holdEnd { ended?(nil) }
    }

    func cancel() async { canceled += 1 }
}

@MainActor struct DictationTests {
    @Test func holdRecordsAndReleaseKeeps() {
        var machine = DictationMachine()
        #expect(machine.press(text: "Fix") == .start)
        machine.started()
        #expect(machine.phase == .listening(.hold))
        machine.heard("the mic", final: true)
        machine.heard("on the", final: false)
        #expect(machine.text == "Fix the mic on the")
        #expect(machine.keptText == "Fix the mic")
        #expect(machine.release(held: 1.2) == .finish)
        #expect(machine.phase == .finishing)
        machine.heard("on the right", final: true)
        #expect(machine.ended() == "Fix the mic on the right")
        #expect(machine.phase == .idle)
    }

    @Test func aQuickTapKeepsListeningUntilTheNextTap() {
        var machine = DictationMachine()
        _ = machine.press(text: "")
        // Released before the recognizer even started: it becomes tap-to-talk.
        #expect(machine.release(held: 0.1) == nil)
        #expect(machine.phase == .starting(.toggle))
        machine.started()
        #expect(machine.phase == .listening(.toggle))
        machine.heard("hello", final: false)
        // The next tap's press ends it; its release does nothing more.
        #expect(machine.press(text: "ignored") == .finish)
        #expect(machine.release(held: 0.05) == nil)
        #expect(machine.ended() == "hello")
    }

    @Test func cancelRestoresTheBoxAndSaysSo() {
        var machine = DictationMachine()
        _ = machine.press(text: "Draft")
        machine.started()
        machine.heard("words", final: true)
        let canceled = machine.cancel()
        #expect(canceled?.effect == .cancel && canceled?.restored == "Draft")
        #expect(machine.notice == "Dictation canceled" && machine.failure == nil)
        #expect(machine.cancel() == nil)
    }

    @Test func failuresAreSaidInPlainWords() {
        var machine = DictationMachine()
        _ = machine.press(text: "Keep")
        #expect(machine.failed(.microphoneDenied) == "Keep")
        #expect(machine.notice?.contains("Microphone") == true)
        #expect(DictationFailure.noOnDeviceModel(language: "English", downloading: true).message.contains("downloading"))
        #expect(DictationFailure.speechDenied.message.contains("Speech Recognition"))
        machine.clearNotice()
        #expect(machine.notice == nil)
    }

    @Test func controllerStreamsWordsAndCommitsOnRelease() async throws {
        let fake = FakeSpeech()
        let controller = DictationController { fake }
        var box = "Also"
        controller.commit = { box = $0 }
        let t0 = Date()
        controller.pressDown(text: box, at: t0)
        try await wait { fake.started == 1 && controller.machine.isListening }
        fake.heard?("keep the mic", true)
        fake.heard?("on the", false)
        fake.level?(0.8)
        #expect(controller.machine.text == "Also keep the mic on the")
        #expect(controller.levels.last == 0.8)
        #expect(box == "Also")
        controller.pressUp(at: t0.addingTimeInterval(2))
        try await wait { fake.finished == 1 && !controller.isActive }
        #expect(box == "Also keep the mic on the")
    }

    @Test func controllerCancelAndDeniedPermission() async throws {
        let fake = FakeSpeech()
        let controller = DictationController { fake }
        var box = "Before"
        controller.commit = { box = $0 }
        controller.pressDown(text: box)
        controller.pressUp(at: .now)
        try await wait { controller.machine.isListening }
        #expect(controller.machine.mode == .toggle)
        fake.heard?("stray words", false)
        controller.cancel()
        try await wait { fake.canceled == 1 }
        #expect(box == "Before" && controller.notice == "Dictation canceled")

        let denied = FakeSpeech()
        denied.failure = .microphoneDenied
        let refused = DictationController { denied }
        refused.commit = { box = $0 }
        refused.pressDown(text: "Typed")
        try await wait { !refused.isActive && refused.notice != nil }
        #expect(refused.machine.failure == .microphoneDenied)
        #expect(box == "Typed")
    }

    /// Starts a tap-to-talk take with `box` already in the box and waits until it listens.
    private func listen(_ controller: DictationController, _ fake: FakeSpeech, box: String) async throws {
        controller.pressDown(text: box)
        controller.pressUp(at: .now)
        try await wait { fake.started == 1 && controller.machine.isListening }
    }

    @Test func sendWhileListeningWaitsForTheFinalWordsThenSends() async throws {
        let fake = FakeSpeech()
        fake.holdEnd = true
        let controller = DictationController { fake }
        var box = ""
        var sent: [String] = []
        controller.commit = { box = $0 }
        try await listen(controller, fake, box: "")
        fake.heard?("fix the", false)
        controller.finish(thenSend: { sent.append(box) })
        try await wait { fake.finished == 1 }
        // Stopped, but the last words are still on their way: nothing is sent yet, and Send shows it is waiting.
        #expect(controller.machine.phase == .finishing && controller.machine.then == .send)
        #expect(sent.isEmpty && box == "")
        fake.heard?("fix the drawer", true)
        fake.ended?(nil)
        // The box holds the final words before the send reads it.
        #expect(box == "fix the drawer")
        #expect(sent == ["fix the drawer"])
        #expect(!controller.isActive)
    }

    @Test func queueWhileListeningQueuesAndTheMicStillKeeps() async throws {
        let fake = FakeSpeech()
        fake.finalWords = "after this run"
        let controller = DictationController { fake }
        var box = ""
        var routes: [String] = []
        controller.commit = { box = $0 }
        try await listen(controller, fake, box: "")
        fake.heard?("after", false)
        // During a run Queue passes its own action: that one runs, not Send's.
        controller.finish(thenSend: { routes.append("queue:\(box)") })
        try await wait { !controller.isActive }
        #expect(routes == ["queue:after this run"])

        // The mic (or Shift+Return) stops and keeps the words to edit; nothing is sent.
        let keeper = FakeSpeech()
        let kept = DictationController { keeper }
        kept.commit = { box = $0 }
        try await listen(kept, keeper, box: "Draft")
        keeper.heard?("more words here", true)
        kept.pressDown(text: box)
        kept.pressUp()
        try await wait { !kept.isActive }
        #expect(box == "Draft more words here")
        #expect(routes.count == 1)
    }

    @Test func aFailedFinalKeepsTheWordsAndSendsNothing() async throws {
        let fake = FakeSpeech()
        fake.holdEnd = true
        let controller = DictationController { fake }
        var box = "Before"
        var sent = 0
        controller.commit = { box = $0 }
        try await listen(controller, fake, box: box)
        fake.heard?("keep these words", false)
        controller.finish(thenSend: { sent += 1 })
        try await wait { fake.finished == 1 }
        fake.ended?(.failed("the recognizer stopped"))
        #expect(sent == 0)
        #expect(box == "Before keep these words")
        #expect(controller.machine.failure == .failed("the recognizer stopped"))
        #expect(controller.notice == "Dictation stopped: the recognizer stopped. Nothing was sent; the words heard so far are in the box.")
    }

    @Test func finalWordsThatNeverArriveTimeOutKeepTheWordsAndSendNothing() async throws {
        let fake = FakeSpeech()
        fake.holdEnd = true
        let controller = DictationController(recognizer: { fake }, finishTimeout: .milliseconds(60))
        var box = ""
        var sent = 0
        controller.commit = { box = $0 }
        try await listen(controller, fake, box: "")
        fake.heard?("half a sentence", false)
        controller.finish(thenSend: { sent += 1 })
        try await wait { !controller.isActive && fake.canceled == 1 }
        #expect(sent == 0)
        #expect(box == "half a sentence")
        #expect(controller.notice?.contains("the last words didn't arrive") == true)
        #expect(controller.notice?.contains("Nothing was sent") == true)
        // A late callback from the stuck take changes nothing.
        fake.ended?(nil)
        #expect(sent == 0)
    }

    @Test func aTakeThatHeardNothingSendsNothing() async throws {
        var machine = DictationMachine()
        _ = machine.press(text: "Typed earlier")
        machine.started()
        #expect(!machine.hasHeard)
        #expect(machine.finish(then: .send) == .finish)
        let ending = machine.end()
        #expect(ending?.kept == "Typed earlier" && ending?.send == false)

        let fake = FakeSpeech()
        let controller = DictationController { fake }
        var box = "Typed earlier"
        var sent = 0
        controller.commit = { box = $0 }
        try await listen(controller, fake, box: box)
        controller.finish(thenSend: { sent += 1 })
        try await wait { !controller.isActive }
        #expect(sent == 0 && box == "Typed earlier")
    }

    @Test func sendWhenILetGoNeedsThreeWords() async throws {
        #expect(DictationSettings.sendOnReleaseWords == 3)
        var machine = DictationMachine()
        _ = machine.press(text: "")
        machine.started()
        machine.heard("ok go", final: true)
        #expect(machine.release(held: 1.5, sendOnRelease: true) == .finish)
        #expect(machine.then == .sendIfWords(3))
        let short = machine.end()
        #expect(short?.kept == "ok go" && short?.send == false)

        _ = machine.press(text: "Also")
        machine.started()
        machine.heard("fix the", final: true)
        machine.heard("drawer", final: false)
        _ = machine.release(held: 1.5, sendOnRelease: true)
        // Three words of this take (the box's own "Also" doesn't count toward them).
        let enough = machine.end()
        #expect(enough?.kept == "Also fix the drawer" && enough?.send == true)

        // A quick tap is still tap-to-talk with the setting on: nothing ends, nothing sends.
        _ = machine.press(text: "")
        #expect(machine.release(held: 0.1, sendOnRelease: true) == nil)
        #expect(machine.phase == .starting(.toggle) && machine.then == .keep)
        _ = machine.cancel()

        // Through the controller: a held release sends a long enough take; with the setting off it keeps it.
        let fake = FakeSpeech()
        fake.finalWords = "please fix the drawer"
        let controller = DictationController { fake }
        var box = ""
        var sent: [String] = []
        controller.commit = { box = $0 }
        let t0 = Date()
        controller.pressDown(text: "", at: t0)
        try await wait { controller.machine.isListening }
        controller.pressUp(at: t0.addingTimeInterval(2), sendOnRelease: { sent.append(box) })
        try await wait { !controller.isActive }
        #expect(sent == ["please fix the drawer"])

        let off = FakeSpeech()
        off.finalWords = "please fix the drawer"
        let keeping = DictationController { off }
        keeping.commit = { box = $0 }
        keeping.pressDown(text: "", at: t0)
        try await wait { keeping.machine.isListening }
        keeping.pressUp(at: t0.addingTimeInterval(2))
        try await wait { !keeping.isActive }
        #expect(sent.count == 1 && box == "please fix the drawer")
    }

    private func wait(_ condition: @MainActor () -> Bool) async throws {
        for _ in 0..<200 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
        #expect(condition())
    }
}

struct NestedSessionsCapTests {
    @Test func showsLiveAgentsAndTheFiveNewestWithTheRestBehindShowMore() throws {
        var threads = [try session("root", project: "Apollo", updated: 1)]
        threads.append(try session("a1", status: "error", parent: "root", updated: 10))
        threads.append(try session("a2", parent: "root", updated: 11))
        threads.append(try session("a3", parent: "root", updated: 12))
        threads.append(try session("a4", parent: "root", updated: 13))
        threads.append(try session("g", status: "running", parent: "a4", updated: 5))
        for n in 5...9 { threads.append(try session("a\(n)", parent: "root", updated: 9 + n)) }
        let rows = DeskSessions.nested(under: "root", threads: threads) { $0 == "a2" }
        #expect(rows.map(\.id) == ["a9", "a8", "a7", "a6", "a5", "a4", "g", "a3", "a2", "a1"])
        let capped = DeskSessions.capped(rows)
        // The five newest, the failed a1, the unseen a2 and the running grandchild g with its parent a4; a3 waits.
        #expect(capped.rows.map(\.id) == ["a9", "a8", "a7", "a6", "a5", "a4", "g", "a2", "a1"])
        #expect(capped.hidden == 1)
        #expect(capped.rows.first { $0.id == "a1" }?.node.failed == true)
        #expect(capped.rows.first { $0.id == "g" }?.depth == 1)
    }

    @Test func aFewQuietAgentsAllShow() throws {
        let threads = [try session("root", updated: 1), try session("a", parent: "root", updated: 2), try session("b", parent: "root", updated: 3)]
        let capped = DeskSessions.capped(DeskSessions.nested(under: "root", threads: threads))
        #expect(capped.rows.map(\.id) == ["b", "a"] && capped.hidden == 0)
        #expect(DeskSessions.nestedNewest == 5)
    }
}

struct PinOrderTests {
    private func base(_ extra: String) -> String {
        #"{"id":"p","title":"Pin","projectRoot":null,"projectLabel":null,"connectionId":"c","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":null,"updatedAt":"\#(at(2))","usage":null,"parentThreadId":null,"lineageKind":null,"pinned":true\#(extra)}"#
    }

    @Test func pinOrderDecodesAndIsOptional() throws {
        // A core without the field (every core before it) decodes as no order.
        #expect(try decode(ChatThread.self, base("")).pinOrder_v1 == nil)
        #expect(try decode(ChatThread.self, base(#","pinOrder_v1":null"#)).pinOrder_v1 == nil)
        #expect(try decode(ChatThread.self, base(#","pinOrder_v1":3"#)).pinOrder_v1 == 3)
        #expect(try decode(ChatThread.self, base(#","pinOrder_v1":1.5"#)).pinOrder_v1 == 1.5)
        // Something unreadable never drops the thread.
        #expect(try decode(ChatThread.self, base(#","pinOrder_v1":"first""#)).pinOrder_v1 == nil)
    }

    @Test func orderedPinsLeadInOrderAndTheRestFollowNewestFirst() throws {
        let threads = [
            try session("loose-old", pinned: true, updated: 3),
            try session("third", pinned: true, pinOrder: 7, updated: 1),
            try session("first", pinned: true, pinOrder: -2, updated: 1),
            try session("loose-new", pinned: true, updated: 9),
            try session("second", pinned: true, pinOrder: 0.5, updated: 1),
            try session("plain", updated: 50),
        ]
        let tree = DeskSessions.make(threads: threads)
        #expect(tree.pinned.map(\.id) == ["first", "second", "third", "loose-new", "loose-old"])
        #expect(tree.folders.flatMap(\.sessions).map(\.id) == ["plain"])
        // A reorder being written shows at once.
        let moving = DeskSessions.make(threads: threads, pinOverride: ["second", "first"])
        #expect(moving.pinned.map(\.id) == ["second", "first", "third", "loose-new", "loose-old"])
    }

    @Test func theComparatorTheStoreUsesPutsOrderedPinsFirst() throws {
        let threads = [try session("c", pinned: true, updated: 20), try session("b", pinned: true, pinOrder: 1, updated: 9),
                       try session("a", pinned: true, pinOrder: 0, updated: 1), try session("d", pinned: true, updated: 30)]
        #expect(threads.sorted(by: PinOrder.precedes).map(\.id) == ["a", "b", "d", "c"])
    }

    @Test func pinsBeyondFiveHideBehindAMarkOfTheStrongestState() throws {
        #expect(DeskSessions.pinsShown == 5)
        func pins(_ hidden: [(String, String)], unread: Set<String> = []) throws -> [SessionNode] {
            var threads = try (0..<5).map { try session("shown\($0)", status: $0 == 0 ? "waiting_approval" : "idle", pinned: true, pinOrder: Double($0)) }
            for (i, (id, status)) in hidden.enumerated() { threads.append(try session(id, status: status, pinned: true, pinOrder: Double(10 + i))) }
            return Array(DeskSessions.make(threads: threads, unread: { unread.contains($0) }).pinned.dropFirst(DeskSessions.pinsShown))
        }
        // A shown pin needing the owner doesn't mark the row; only the hidden ones count.
        #expect(DeskSessions.hiddenMark(try pins([("quiet", "idle")])) == nil)
        // Running alone isn't a mark.
        #expect(DeskSessions.hiddenMark(try pins([("busy", "running")])) == nil)
        #expect(DeskSessions.hiddenMark(try pins([("quiet", "idle"), ("seen", "idle")], unread: ["seen"])) == .unread)
        #expect(DeskSessions.hiddenMark(try pins([("broke", "error"), ("seen", "idle")], unread: ["seen"])) == .failed)
        #expect(DeskSessions.hiddenMark(try pins([("broke", "error"), ("asks", "waiting_approval")])) == .needsYou)
        // A running pin that also has an unread reply still marks unread.
        #expect(DeskSessions.hiddenMark(try pins([("busy", "running")], unread: ["busy"])) == .unread)
        // A hidden pin whose agent waits on the owner marks amber too.
        var threads = try (0..<6).map { try session("p\($0)", pinned: true, pinOrder: Double($0)) }
        threads.append(try session("agent", status: "waiting_approval", parent: "p5"))
        let hidden = Array(DeskSessions.make(threads: threads).pinned.dropFirst(5))
        #expect(hidden.map(\.id) == ["p5"] && DeskSessions.hiddenMark(hidden) == .needsYou)
    }

    @Test func movingAPinWritesOnlyThePlacesThatChanged() {
        let ids = ["a", "b", "c", "d"]
        #expect(PinOrder.moved(ids, "c", by: -1) == ["a", "c", "b", "d"])
        #expect(PinOrder.moved(ids, "c", by: 1) == ["a", "b", "d", "c"])
        #expect(PinOrder.moved(ids, "a", by: -1) == nil)
        #expect(PinOrder.moved(ids, "d", by: 1) == nil)
        #expect(PinOrder.moved(ids, "zz", by: 1) == nil)
        // Already numbered 0...3: a swap writes the two that moved.
        let numbered: [String: Double?] = ["a": 0, "b": 1, "c": 2, "d": 3]
        let swap = PinOrder.writes(["a", "c", "b", "d"], current: numbered)
        #expect(swap.map(\.0) == ["c", "b"] && swap.map(\.1) == [1, 2])
        // Pins without an order (or with the core's own numbers) get their place written.
        let loose: [String: Double?] = ["a": 0, "b": 5, "c": nil, "d": nil]
        let all = PinOrder.writes(["a", "b", "c", "d"], current: loose)
        #expect(all.map(\.0) == ["b", "c", "d"] && all.map(\.1) == [1, 2, 3])
        #expect(PinOrder.writes(ids, current: numbered).isEmpty)
    }

    @Test func pinsStayInTheirSlotOutOfNeedsYouAndWorking() throws {
        let threads = [
            try session("pin-run", status: "running", pinned: true, pinOrder: 0, updated: 9),
            try session("pin-ask", status: "waiting_approval", pinned: true, pinOrder: 1, updated: 8),
            try session("pin-idle", pinned: true, pinOrder: 2, updated: 7),
            try session("run", status: "running", updated: 6),
            try session("ask", status: "waiting_approval", updated: 5),
            try session("idle", updated: 4),
        ]
        let inbox = HomeInbox.make(threads: threads)
        #expect(Set(inbox.working.map(\.id)) == ["pin-run", "run"])
        #expect(inbox.unpinnedWorking.map(\.id) == ["run"])
        #expect(inbox.unpinnedNeedsYou.map(\.id) == ["ask"])
        // Set apart in Working and Needs you, the unpinned live ones leave the folders; every pin keeps its slot and dot.
        let live = DeskSessions.make(threads: threads, apart: ["run", "ask"])
        #expect(live.pinned.map(\.id) == ["pin-run", "pin-ask", "pin-idle"])
        #expect(live.pinned.map(\.dot) == [.running, .needsYou, .none])
        #expect(Set(live.folders.flatMap(\.sessions).map(\.id)) == ["idle"])
    }
}

struct ProgressLineTests {
    private func item(_ json: String) throws -> Item { try decode(Item.self, json) }
    private func call(_ id: String, name: String = "read_file", title: String, status: String = "completed", output: String = "ok", turn: String = "t1") throws -> Item {
        try item(#"{"kind":"tool_call","id":"\#(id)","threadId":"a","turnId":"\#(turn)","toolCallId":"tc-\#(id)","name":"\#(name)","title":\#(json(title)),"tier":"read","status":"\#(status)","input":{},"content":[],"output":\#(json(output)),"error":null,"startedAt":null,"endedAt":null}"#)
    }
    private func todo(_ output: String, turn: String = "t1") throws -> Item { try call("todo-\(turn)", name: "todo", title: "todo", output: output, turn: turn) }
    private func turn(_ status: String, id: String = "t1", started: Int = 10) throws -> Turn {
        try decode(Turn.self, #"{"id":"\#(id)","threadId":"a","index":0,"status":"\#(status)","startedAt":"\#(at(started))","endedAt":null,"error":null}"#)
    }
    private let checklist = "Todos (1/3 done):\n1. [x] Read the composer\n2. [~] Wire the mic\n3. [ ] Take screenshots"

    @Test func aChecklistGivesTheStepOnceItsCountAndOpensIntoTheWholeList() throws {
        let line = ProgressLine(thread: try session("a", status: "running"), items: [try call("r", title: "Read Composer.swift"), try todo(checklist)],
                                turns: [try turn("running")])
        #expect(line.step == "Wire the mic")
        #expect(line.stepsLabel == "1 of 3 steps")
        #expect(line.words == "Wire the mic · 1 of 3 steps")
        #expect(line.since == parseISODate(at(10)))
        // Tapping opens the full checklist inline, every item in order with its state.
        #expect(line.canExpand)
        #expect(line.checklist?.items.map(\.text) == ["Read the composer", "Wire the mic", "Take screenshots"])
        #expect(line.checklist?.items.map(\.status) == [.done, .inProgress, .pending])
        #expect(line.failureLabel == nil)
    }

    @Test func neverAnEstimateOfTimeLeft() throws {
        let line = ProgressLine(thread: try session("a", status: "running"), items: [try todo(checklist)], turns: [try turn("running")])
        for word in ["left", "remaining", "ETA", "about", "~", "until", "min"] {
            #expect(!line.words.localizedCaseInsensitiveContains(word))
        }
    }

    @Test func withoutAChecklistTheLineIsTheStepAndItsDotsAndOpensTheDetail() throws {
        let running = ProgressLine(thread: try session("a", status: "running"),
                                   items: [try call("r", title: "Read Composer.swift", status: "in_progress")], turns: [try turn("running")])
        #expect(running.step == "Read Composer.swift")
        #expect(running.stepsLabel == nil && running.checklist == nil && !running.canExpand)
        #expect(running.words == "Read Composer.swift")
        let quiet = ProgressLine(thread: try session("a", status: "running"), items: [], turns: [try turn("running")])
        #expect(quiet.step == "Thinking" && !quiet.canExpand)
    }

    @Test func failedStepsAndAgentsInThisTurnStayOnTheLine() throws {
        let agents = [
            try session("late", status: "error", parent: "a", updated: 20),
            try session("old", status: "error", parent: "a", updated: 5),
            try session("fine", status: "running", parent: "a", updated: 30),
        ]
        let line = ProgressLine(thread: try session("a", status: "running"),
                                items: [try call("bad", title: "Run tests", status: "failed"), try call("prior", title: "x", status: "failed", turn: "t0"),
                                        try todo(checklist)],
                                turns: [try turn("running")], agents: agents)
        #expect(line.failedSteps == 1 && line.failedAgents == 1)
        #expect(line.failureLabel == "1 step failed · 1 agent failed")
        #expect(line.words == "Wire the mic · 1 of 3 steps · 1 step failed · 1 agent failed")
    }

    @Test func theRunningChecklistMovesIntoTheLinesCardAndTheFailedStepStaysOut() throws {
        let items = [try item(#"{"kind":"user_message","id":"u","threadId":"a","turnId":"t1","text":"go","createdAt":"\#(at(10))"}"#),
                     try call("r", title: "Read x", status: "failed"), try todo(checklist)]
        let rows = TrajectoryRow.rows(TurnSection.build(items: items, turns: [try turn("running")], expired: [], openQuestions: []))
        // As the view does while the line shows, the stream's "Thinking" row is left out.
        let entries = WorkFold.entries(rows.filter { $0.kind != .working }, turns: [try turn("running")])
        // The stream keeps the prompt and the live line; the checklist card and the run fold into it.
        #expect(entries.map(\.id) == ["u", "summary:t1"])
        guard case .summary(let work) = entries.last else { Issue.record("expected the line"); return }
        #expect(work.live && work.checklist?.map(\.text) == ["Read the composer", "Wire the mic", "Take screenshots"])
        // The failed step folds into the line too, counted in red, so the transcript keeps no stuck row.
        #expect(work.unresolvedFailures.map(\.id) == ["r"])
        #expect(work.counts.contains { $0 == TurnWork.Part(text: "1 failed call", failure: true) })
    }

    @Test func aFinishedTurnsChecklistFoldsIntoItsSummaryCard() throws {
        let done = "Todos (3/3 done):\n1. [x] Read the composer\n2. [x] Wire the mic\n3. [x] Take screenshots"
        let items = [try item(#"{"kind":"user_message","id":"u","threadId":"a","turnId":"t1","text":"go","createdAt":"\#(at(10))"}"#),
                     try call("r", title: "Read x"), try todo(done),
                     try item(#"{"kind":"assistant_message","id":"ans","threadId":"a","turnId":"t1","text":"Done.","complete":true,"createdAt":"\#(at(20))"}"#)]
        let finished = try decode(Turn.self, #"{"id":"t1","threadId":"a","index":0,"status":"completed","startedAt":"\#(at(10))","endedAt":"\#(at(20))","error":null}"#)
        let rows = TrajectoryRow.rows(TurnSection.build(items: items, turns: [finished], expired: [], openQuestions: []))
        let isCard = { (entry: WorkFold.Entry) -> Bool in
            if case .row(let row) = entry, case .part(.checklist) = row.kind { return true }
            return false
        }
        let folded = WorkFold.entries(rows, turns: [finished])
        let work = try #require(folded.lazy.compactMap { if case .summary(let work) = $0 { work } else { nil } }.first)
        #expect(!folded.contains(where: isCard))
        // The card holds the checklist; Show every step puts the stream's own card back in place.
        #expect(work.sections(allCalls: false).contains { if case .checklist(let todos) = $0 { todos.count == 3 } else { false } })
        #expect(WorkFold.entries(rows, turns: [finished], steps: ["t1"]).contains(where: isCard))
    }
}

@MainActor struct DrawerContrastTests {
    private func luminance(_ color: Color, over background: Color = Palette.drawer, alpha: CGFloat = 1) -> CGFloat {
        var (w, b): (CGFloat, CGFloat) = (0, 0)
        UIColor(color).getWhite(&w, alpha: nil)
        UIColor(background).getWhite(&b, alpha: nil)
        let mixed = w * alpha + b * (1 - alpha)
        let linear = mixed <= 0.04045 ? mixed / 12.92 : pow((mixed + 0.055) / 1.055, 2.4)
        return linear
    }

    private func ratio(_ text: Color, on background: CGFloat) -> CGFloat {
        let t = luminance(text)
        return (max(t, background) + 0.05) / (min(t, background) + 0.05)
    }

    @Test func drawerTextKeepsFourAndAHalfToOne() {
        let drawer = luminance(Palette.drawer)
        // The selected row's highlight: white at 9% over the drawer.
        let selected = luminance(.white, alpha: 0.09)
        #expect(ratio(Palette.primary, on: drawer) >= 4.5)
        #expect(ratio(Palette.secondary, on: drawer) >= 4.5)
        // Tertiary (section labels, counts, subtitles) holds on the drawer...
        #expect(ratio(Palette.tertiary, on: drawer) >= 4.5)
        // ...but not on the highlight, which is why the selected row's subtitle is secondary.
        #expect(ratio(Palette.tertiary, on: selected) < 4.5)
        #expect(ratio(Palette.secondary, on: selected) >= 4.5)
        #expect(ratio(Palette.primary, on: selected) >= 4.5)
    }
}
