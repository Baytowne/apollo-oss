import Foundation
import Testing
@testable import Apollo

// Agent progress overview: checklist progress only from this turn's durable `todo` receipts, live states that never
// read as Working, last activity, nested descendants and group totals. Fixtures follow the core's own shapes
// (`renderTodos` in packages/core/src/todo.ts).

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private func thread(_ id: String, parent: String? = "t1", status: String = "running", lineage: String = "subagent", extra: String = "", updated: Int = 2) throws -> ChatThread {
    let parentJSON = parent.map { #""\#($0)""# } ?? "null"
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":"Subagent: \#(id)","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(2))","updatedAt":"\#(at(updated))","usage":null,"parentThreadId":\#(parentJSON),"lineageKind":"\#(lineage)"\#(extra)}"#)
}

private func task(_ status: String = "in_progress", output: String? = nil, ended: Int? = nil, name: String = "task", input: String = #"{"task":"Ship it","title":"Ship"}"#, start: Int = 1) throws -> ToolCall {
    let end = ended.map { "\"\(at($0))\"" } ?? "null"
    return try decode(ToolCall.self, #"{"id":"k1","threadId":"t1","turnId":"u1","toolCallId":"tc","name":"\#(name)","title":"\#(name)","tier":"exec","status":"\#(status)","input":\#(input),"content":[],"output":\#(output.map(json) ?? "null"),"error":null,"startedAt":"\#(at(start))","endedAt":\#(end)}"#)
}

private func turn(_ id: String = "c1-turn", index: Int = 0, _ status: String = "running", start: Int = 2, end: Int? = nil, error: String? = nil) throws -> Turn {
    try decode(Turn.self, #"{"id":"\#(id)","threadId":"c1","index":\#(index),"status":"\#(status)","startedAt":"\#(at(start))","endedAt":\#(end.map { "\"\(at($0))\"" } ?? "null"),"error":\#(error.map(json) ?? "null")}"#)
}

/// A core `todo` receipt: `output` is the full list the core rendered after applying the op.
private func todo(_ id: String, turn: String = "c1-turn", status: String = "completed", output: String, at second: Int = 4) throws -> Item {
    try decode(Item.self, #"{"kind":"tool_call","id":"\#(id)","threadId":"c1","turnId":"\#(turn)","toolCallId":"\#(id)","name":"todo","title":"todo","tier":"read","status":"\#(status)","input":{"op":"set"},"content":[],"output":\#(json(output)),"error":null,"startedAt":"\#(at(second))","endedAt":"\#(at(second))"}"#)
}

private func tool(_ id: String, title: String, turn: String = "c1-turn", status: String = "in_progress", at second: Int = 6) throws -> Item {
    try decode(Item.self, #"{"kind":"tool_call","id":"\#(id)","threadId":"c1","turnId":"\#(turn)","toolCallId":"\#(id)","name":"bash","title":"\#(title)","tier":"exec","status":"\#(status)","input":{},"content":[],"output":null,"error":null,"startedAt":"\#(at(second))","endedAt":null}"#)
}

private func request(_ id: String, turn: String = "c1-turn", start: Int = 3, end: Int? = 5, error: String? = nil) throws -> Item {
    try decode(Item.self, #"{"kind":"model_request","id":"\#(id)","threadId":"c1","turnId":"\#(turn)","model":"provider/m","thinking":"low","startedAt":"\#(at(start))","firstTokenAt":null,"endedAt":\#(end.map { "\"\(at($0))\"" } ?? "null"),"inputTokens":null,"outputTokens":null,"error":\#(error.map(json) ?? "null")}"#)
}

private func question(turn: String = "c1-turn") throws -> Item {
    try decode(Item.self, #"{"kind":"question_request","id":"q1","createdAt":"\#(at(7))","threadId":"c1","turnId":"\#(turn)","requestId":"rq1","question":"Which?","options":["a","b"],"answer":null}"#)
}

private func list(_ marks: [String]) -> String {
    let done = marks.filter { $0 == "x" }.count
    return (["Todos (\(done)/\(marks.count) done):"] + marks.enumerated().map { "\($0.offset + 1). [\($0.element)] Step \($0.offset + 1)" }).joined(separator: "\n")
}

private func card(_ call: ToolCall, _ child: ChatThread?, _ items: [Item], _ turns: [Turn], pending: [Item] = []) -> AgentCardModel {
    AgentCardModel.make(call: call, child: child, childId: child?.id, items: items, turns: turns, loaded: true, pending: pending)
}

struct AgentChecklistTests {
    @Test func zeroOfNIsARealZeroWithItsDenominator() throws {
        let items = [try todo("t1", output: list([" ", " ", " "])), try tool("b", title: "npm test")]
        let m = card(try task(), try thread("c1"), items, [try turn()])
        #expect(m.checklist?.completed == 0 && m.checklist?.total == 3)
        #expect(m.checklist?.label == "0/3 steps completed")
        #expect(m.checklist?.accessibilityLabel == "0 of 3 steps completed")
        #expect(m.checklist?.current == nil)
        #expect(m.status == .running && m.step == "npm test")
    }

    @Test func partialProgressNamesTheItemInProgressAsTheStep() throws {
        let items = [try todo("t1", output: list(["x", "x", "~", " ", " "])), try tool("b", title: "npm test")]
        let m = card(try task(), try thread("c1"), items, [try turn()])
        #expect(m.checklist?.label == "2/5 steps completed")
        #expect(m.checklist?.current == "Step 3")
        #expect(m.step == "Step 3" && m.overview == "Step 3")
    }

    @Test func aCompleteChecklistOnAFinishedAgent() throws {
        let items = [try todo("t1", output: list(["x", "x", "x"]))]
        let m = card(try task("completed", output: "Agent thread c1 completed.\n\nShipped", ended: 30), try thread("c1", status: "idle"), items, [try turn("c1-turn", "completed", end: 30)])
        #expect(m.status == .done && m.checklist?.label == "3/3 steps completed")
        #expect(m.overview == "Finished" && m.result == "Shipped")
    }

    @Test func noChecklistIsUnknownEvenWhenTheThreadStillHoldsTodos() throws {
        // Thread.todos has no turn identity: the child's saved list alone never becomes this card's progress.
        let child = try thread("c1", extra: #","todos":[{"id":"1","text":"Old","status":"done"},{"id":"2","text":"Older","status":"pending"}]"#)
        #expect(child.todos?.count == 2)
        let m = card(try task(), child, [try tool("b", title: "npm test")], [try turn()])
        #expect(m.checklist == nil && m.status == .running && m.step == "npm test")
        #expect(AgentThreadOverview(thread: child, items: [], turns: [try turn()]).checklist == nil)
    }

    @Test func aPriorTurnsChecklistIsStaleForTheNextTurn() throws {
        let first = try turn("c1-turn", "completed", end: 10)
        let next = try turn("next", index: 1, "running", start: 20)
        let items = [try todo("t1", output: list(["x", "~", " "])), try tool("b", title: "deploy", turn: "next", at: 21)]
        // A vibe follow-up addresses the child's next turn; the first turn's list is not its progress.
        let worker = try thread("c1", extra: #","vibeWorker":{"cli":"fast","name":"w"}"#)
        let send = try task("completed", output: "Sent.", name: "vibe_send", input: #"{"session":"w","message":"deploy"}"#, start: 19)
        let followUp = card(send, worker, items, [first, next])
        #expect(followUp.checklist == nil && followUp.step == "deploy")
        let overview = AgentThreadOverview(thread: try thread("c1"), items: items, turns: [first, next])
        #expect(overview.checklist == nil && overview.step == "deploy")
        // The original task card stays bound to its own first turn and keeps that turn's real list.
        let original = card(try task("completed", output: "Agent thread c1 completed.\n\nok", ended: 10), try thread("c1"), items, [first, next])
        #expect(original.checklist?.label == "1/3 steps completed")
    }

    @Test func onlyTheLatestCompletedReceiptCountsAndNothingFallsBackToAnOlderList() throws {
        let set = try todo("t1", output: list(["~", " ", " "]), at: 4)
        let update = try todo("t2", output: list(["x", "~", " "]), at: 5)
        let failed = try todo("t3", status: "failed", output: "Error: no todo with id \"9\"; ids: 1, 2, 3", at: 6)
        #expect(AgentChecklist(items: [set, update, failed], turnId: "c1-turn")?.label == "1/3 steps completed")
        // Truncated receipt: rows disagree with the header, so the denominator is unknown, not the older list's.
        let cut = try todo("t4", output: "Todos (1/3 done):\n1. [x] Step 1\n2. [~] Step 2", at: 7)
        #expect(AgentChecklist(items: [set, update, cut], turnId: "c1-turn") == nil)
        let emptied = try todo("t5", output: "Todo list is empty.", at: 8)
        #expect(AgentChecklist(items: [set, emptied], turnId: "c1-turn") == nil)
        #expect(AgentChecklist(items: [set], turnId: nil) == nil)
        #expect(AgentChecklist(items: [set], turnId: "other") == nil)
        #expect(AgentChecklist.parse("Todos (0/0 done):") == [])
        #expect(AgentChecklist.parse("Todos (1/1 done):\n1. [x] Ship v1.2. Then rest") == [TodoItem(id: "1", text: "Ship v1.2. Then rest", status: .done)])
    }

    @Test func anUnfinishedChecklistOnCompletionStaysUnfinished() throws {
        let items = [try todo("t1", output: list(["x", "x", " ", " "]))]
        let m = card(try task("completed", output: "Agent thread c1 completed.\n\nPartly done", ended: 30), try thread("c1", status: "idle"), items, [try turn("c1-turn", "completed", end: 30)])
        #expect(m.status == .done)
        #expect(m.checklist?.completed == 2 && m.checklist?.total == 4 && m.checklist?.label == "2/4 steps completed")
    }
}

struct AgentLiveStateTests {
    @Test func aPausedAgentIsPausedWithItsRealStepAndARunningClock() throws {
        let items = [try todo("t1", output: list(["x", "~", " "]))]
        let m = card(try task(), try thread("c1", extra: #","agentPaused":true"#), items, [try turn()])
        #expect(m.status == .paused && m.status.label == "Paused" && m.status.live)
        #expect(m.step == "Step 2" && m.checklist?.label == "1/3 steps completed")
        #expect(m.startedAt != nil && m.endedAt == nil)
        let bare = card(try task(), try thread("c1", extra: #","agentPaused":true"#), [], [try turn()])
        #expect(bare.step == "Paused by you" && bare.checklist == nil)
    }

    @Test func anOwnerCardOrOpenQuestionMakesItWaitNotWork() throws {
        let waiting = card(try task(), try thread("c1", status: "waiting_approval", extra: #","agentPaused":true"#), [], [try turn()])
        #expect(waiting.status == .waiting && waiting.status.label == "Needs input" && waiting.step == "Needs your input")
        let asked = card(try task(), try thread("c1"), [try question()], [try turn()], pending: [try question()])
        #expect(asked.status == .waiting)
        // An open question on another turn does not hold this card.
        let elsewhere = card(try task(), try thread("c1"), [], [try turn()], pending: [try question(turn: "other")])
        #expect(elsewhere.status == .running)
    }

    @Test func errorsAndRateLimitsNeverReadAsWorking() throws {
        let failedTurn = card(try task(), try thread("c1", status: "error"), [], [try turn("c1-turn", "error", end: 9, error: "Connection lost")])
        #expect(failedTurn.status == .failed && failedTurn.result == nil && failedTurn.overview == "Connection lost")
        let errored = card(try task(), try thread("c1", status: "error"), [], [try turn()])
        #expect(errored.status == .failed && errored.overview == "Agent failed")
        let limited = card(try task(), try thread("c1"), [try request("r1", error: "429: rate limit reached")], [try turn()])
        #expect(limited.status == .blocked && limited.status.label == "Blocked" && limited.step == "429: rate limit reached")
        #expect(limited.endedAt == nil && limited.status.live)
        // A tool still running after the failed request means the agent moved on.
        let moving = card(try task(), try thread("c1"), [try request("r1", error: "429"), try tool("b", title: "retry", at: 7)], [try turn()])
        #expect(moving.status == .running && moving.step == "retry")
        // The core's interruption sentinels are intentional, not a provider failure: still working.
        for sentinel in ["aborted", "paused", "steered"] {
            #expect(card(try task(), try thread("c1"), [try request("r1", error: sentinel)], [try turn()]).status == .running)
            #expect(agentStatus(of: try thread("c1"), lastTurn: try turn(), items: [try request("r1", error: sentinel)]) == .running)
        }
        #expect(!isBlockingRequestError(nil) && !isBlockingRequestError("") && isBlockingRequestError("overloaded"))
        // A turn that already ended in an error reads Failed, never Blocked or Working.
        let ended = card(try task("failed", output: "Agent thread c1 error: 429 rate limit.\n\n(no answer)", ended: 9), try thread("c1", status: "idle"),
                         [try request("r1", error: "429 rate limit")], [try turn("c1-turn", "error", end: 9, error: "429 rate limit")])
        #expect(ended.status == .failed && ended.overview == "429 rate limit")
        // A stop or error head on the task result outranks the tool call's completed status.
        let stopped = card(try task("completed", output: "Agent thread c1 aborted.\n\n(no answer)", ended: 9), try thread("c1", status: "idle"), [], [try turn("c1-turn", "aborted", end: 9)])
        #expect(stopped.status == .stopped)
        let erroredHead = card(try task("completed", output: "Agent thread c1 error: disk full.\n\n(no answer)", ended: 9), try thread("c1", status: "idle"), [], [try turn("c1-turn", "completed", end: 9)])
        #expect(erroredHead.status == .failed && erroredHead.overview == "disk full")
    }

    @Test func threadLevelStatusesForTheAgentsListAndHeader() throws {
        let running = try turn()
        #expect(agentStatus(of: try thread("c1", extra: #","agentPaused":true"#), lastTurn: running) == .paused)
        #expect(agentStatus(of: try thread("c1", status: "waiting_approval"), lastTurn: running) == .waiting)
        #expect(agentStatus(of: try thread("c1", status: "error", extra: #","agentPaused":true"#), lastTurn: running) == .failed)
        #expect(agentStatus(of: try thread("c1"), lastTurn: running, items: [try request("r", error: "overloaded")]) == .blocked)
        #expect(agentStatus(of: try thread("c1"), lastTurn: running, pending: [try question()]) == .waiting)
        // A pause flag left on an idle, finished thread does not keep it paused.
        #expect(agentStatus(of: try thread("c1", status: "idle", extra: #","agentPaused":true"#), lastTurn: try turn("c1-turn", "completed", end: 9)) == .done)
        // Idle with no loaded turn proves nothing: the core resets to idle after errors and aborts too.
        #expect(agentStatus(of: try thread("c1", status: "idle"), lastTurn: nil) == .unloaded)
        #expect(AgentStatus.unloaded.label == "Result not loaded" && !AgentStatus.unloaded.finished && !AgentStatus.unloaded.live)
        // Busy again after an errored turn ended: the next turn is starting, so the old error and request are not it.
        let errored = try turn("c1-turn", "error", start: 2, end: 9, error: "boom")
        let restarted = try decode(ChatThread.self, #"{"id":"c1","title":"c1","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"running","updatedAt":"\#(at(20))","usage":null,"parentThreadId":"t1","lineageKind":"subagent"}"#)
        #expect(agentStatus(of: restarted, lastTurn: errored, items: [try request("r", error: "overloaded")]) == .running)
        let overview = AgentThreadOverview(thread: try thread("c1"), items: [try todo("t1", output: list(["x", "~"])), try request("r", error: "429")], turns: [running])
        #expect(AgentThreadOverview(thread: try thread("c1", status: "idle"), items: [], turns: []).status == .unloaded)
        #expect(overview.status == .blocked && overview.step == "429" && overview.checklist?.label == "1/2 steps completed")
    }

    @Test func lastActivityIsThisTurnsLatestRecordedInstant() throws {
        // A task card is bound to the child's first turn: a later follow-up turn's activity is not this card's.
        let first = try turn("c1-turn", "completed", start: 2, end: 9)
        let later = try turn("later", index: 1, start: 40)
        let items = [try todo("t1", output: list([" "]), at: 4), try request("r", start: 3, end: 8), try tool("next", title: "x", turn: "later", at: 50)]
        let m = card(try task("completed", output: "Agent thread c1 completed.\n\nok", ended: 9), try thread("c1"), items, [first, later])
        #expect(m.lastActivityAt == parseISODate(at(9)))
        // The agents list follows the child's latest turn instead.
        #expect(AgentThreadOverview(thread: try thread("c1"), items: items, turns: [first, later]).lastActivityAt == parseISODate(at(50)))
        let quiet = try turn("c1-turn", start: 2)
        #expect(card(try task(), try thread("c1"), [try request("r", start: 3, end: 8)], [quiet]).lastActivityAt == parseISODate(at(8)))
        #expect(lastAgentActivity(items: [], turn: nil) == nil)
        #expect(lastActivityLabel(42) == "Last activity 42s ago" && lastActivityLabel(-3) == "Last activity 0s ago")
        #expect(lastActivityLabel(6 * 60 + 5) == "Last activity 6m ago" && lastActivityLabel(2 * 3600 + 5 * 60) == "Last activity 2h 5m ago")
        #expect(lastActivityLabel(3 * 86400 + 7) == "Last activity 3d ago")
    }
}

struct AgentOverviewTotalsTests {
    @Test func groupSummaryCountsEveryStateInTheWebWording() {
        #expect(agentGroupSummary([.done, .done, .done, .running, .running, .running, .running, .blocked])
                == "8 agents · 3 finished · 4 working · 1 blocked")
        // Needs input and Blocked both hold an agent up: one "blocked" total here, separate labels on the rows.
        #expect(agentGroupSummary([.running, .waiting, .blocked, .paused, .queued, .failed, .stopped, .done, .unloaded])
                == "9 agents · 1 finished · 1 working · 2 blocked · 1 paused · 1 failed · 1 stopped · 1 queued · 1 result not loaded")
        #expect(agentGroupSummary([.waiting]) == "1 agent · 1 blocked")
        #expect(agentGroupSummary([]) == "0 agents")
    }

    @Test func nestedDescendantsAreCountedAtAnyDepthIncludingFinishedOnes() throws {
        let threads = [
            try thread("c1", status: "idle"), try thread("c2"),
            try thread("g1", parent: "c1", status: "idle"), try thread("g2", parent: "g1", status: "waiting_approval"),
            try thread("g3", parent: "c2", extra: #","agentPaused":true"#), try thread("g4", parent: "c2", status: "error"),
            try thread("k", parent: "c1", extra: #","vibeWorker":{"cli":"fast","name":"k","killed":true}"#),
            try thread("f", parent: "c1", lineage: "fork"),
            // A parent cycle never loops.
            try thread("x", parent: "y"), try thread("y", parent: "x"),
        ]
        // g1 finished in its loaded snapshot; nothing else is loaded.
        let loaded: [String: Turn] = ["g1": try turn("g1-turn", "completed", end: 9)]
        func status(_ t: ChatThread) -> AgentStatus { agentStatus(of: t, lastTurn: loaded[t.id]) }
        // A finished direct child (c1) still reports its active and finished nested work.
        #expect(nestedAgentSummary(under: ["c1"], in: threads, status: status) == "3 nested · 1 finished · 1 blocked · 1 stopped")
        #expect(nestedAgentSummary(under: ["c2"], in: threads, status: status) == "2 nested · 1 paused · 1 failed")
        #expect(nestedAgentSummary(under: ["c1", "c2"], in: threads, status: status)?.hasPrefix("5 nested") == true)
        #expect(nestedAgentSummary(under: ["x"], in: threads, status: status) == "1 nested · 1 working")
        // Idle and unloaded: never a fake finish.
        let idle = [try thread("c1"), try thread("g9", parent: "c1", status: "idle")]
        #expect(nestedAgentSummary(under: ["c1"], in: idle, status: status) == "1 nested · 1 result not loaded")
        #expect(nestedAgentSummary(under: ["g4"], in: threads, status: status) == nil)
    }
}

@MainActor struct AgentReconnectTests {
    private func snapshot(_ items: [Item], seq: Int) throws -> ThreadSnapshot {
        let encoded = try items.map { item -> String in
            guard case .tool(let call) = item else { throw CocoaError(.coderInvalidValue) }
            return #"{"kind":"tool_call","id":"\#(call.id)","threadId":"c1","turnId":"\#(call.turnId)","toolCallId":"\#(call.id)","name":"todo","title":"todo","tier":"read","status":"completed","input":{},"content":[],"output":\#(json(call.output ?? "")),"error":null,"startedAt":"\#(at(4))","endedAt":"\#(at(4))"}"#
        }
        return try decode(ThreadSnapshot.self, #"{"thread":\#(threadJSON),"turns":[{"id":"c1-turn","threadId":"c1","index":0,"status":"running","startedAt":"\#(at(2))"}],"items":[\#(encoded.joined(separator: ","))],"pendingApprovals":[],"pendingQuestions":[],"seq":\#(seq)}"#)
    }

    private var threadJSON: String {
        #"{"id":"c1","title":"c1","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"running","createdAt":"\#(at(2))","updatedAt":"\#(at(2))","usage":null,"parentThreadId":"t1","lineageKind":"subagent"}"#
    }

    @Test func reconnectKeepsTheLastRealProgressAndResyncDropsIt() throws {
        let transcript = Transcript(threadId: "c1")
        transcript.applySnapshot(try snapshot([try todo("t1", output: list(["x", "~", " "]))], seq: 5))
        let child = try thread("c1")
        func progress() -> String? { card(try! task(), child, transcript.items, transcript.turns).checklist?.label }
        #expect(progress() == "1/3 steps completed")
        // Reconnecting keeps the last visible snapshot (no guessed movement) until the reload lands.
        transcript.prepareForReconnect()
        #expect(transcript.phase == .empty && progress() == "1/3 steps completed")
        transcript.applySnapshot(try snapshot([try todo("t1", output: list(["x", "~", " "])), try todo("t2", output: list(["x", "x", "~"]))], seq: 9))
        #expect(progress() == "2/3 steps completed")
        // A resync empties the fold: progress is unknown until the fresh snapshot, never the thread's saved list.
        transcript.reset()
        #expect(progress() == nil)
    }
}

struct AgentOverviewFreshnessTests {
    @Test func aNewBusyRunDoesNotBorrowAnEndedChecklistBeforeItsSnapshotLoads() throws {
        let child = try thread("c1", updated: 120)
        let prior = try turn("c1-turn", index: 0, "completed", start: 2, end: 60)
        let receipt = try todo("prior", output: list(["x", "~"]))
        let overview = AgentThreadOverview(thread: child, items: [receipt], turns: [prior])
        #expect(overview.status == .running && overview.checklist == nil && overview.lastActivityAt == nil)
        let partial = AgentCardModel.make(call: try task(), child: child, childId: child.id,
                                         items: [try request("r")], turns: [try turn()], loaded: false)
        #expect(partial.checklist == nil && !partial.checklistKnown)
    }
}
