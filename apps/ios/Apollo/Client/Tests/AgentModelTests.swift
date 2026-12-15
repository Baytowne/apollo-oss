import Foundation
import Testing
@testable import Apollo

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }

private func child(_ id: String, status: String = "running", created: Int = 2, model: String = "m", extra: String = "") throws -> ChatThread {
    try decode(ChatThread.self, #"{"id":"\#(id)","title":"Subagent: \#(id)","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"\#(model)","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(created))","updatedAt":"\#(at(created))","usage":null,"parentThreadId":"t1","lineageKind":"subagent","depth":1\#(extra)}"#)
}

private func call(_ id: String, name: String = "task", input: String, status: String = "in_progress", output: String? = nil, ended: Int? = nil) throws -> ToolCall {
    let out = output.map { try! String(data: JSONEncoder().encode($0), encoding: .utf8)! } ?? "null"
    let end = ended.map { "\"\(at($0))\"" } ?? "null"
    return try decode(ToolCall.self, #"{"id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at(1))","toolCallId":"tc-\#(id)","name":"\#(name)","title":"\#(name)","tier":"exec","status":"\#(status)","input":\#(input),"content":[],"locations":[],"output":\#(out),"error":null,"startedAt":"\#(at(1))","endedAt":\#(end)}"#)
}

private func childItems(_ thread: String) throws -> [Item] {
    let base = #""threadId":"\#(thread)","turnId":"\#(thread)-turn","createdAt":"\#(at(3))""#
    return try [
        #"{"kind":"user_message","id":"\#(thread)-u",\#(base),"text":"Find every failing test"}"#,
        #"{"kind":"tool_call","id":"\#(thread)-g",\#(base),"toolCallId":"g","name":"grep","title":"grep FAIL","tier":"read","status":"completed","input":{},"content":[],"locations":[],"output":"","error":null,"startedAt":"\#(at(3))","endedAt":"\#(at(4))"}"#,
        #"{"kind":"tool_call","id":"\#(thread)-b",\#(base),"toolCallId":"b","name":"bash","title":"npm test","tier":"exec","status":"in_progress","input":{},"content":[],"locations":[],"output":null,"error":null,"startedAt":"\#(at(5))","endedAt":null}"#,
        #"{"kind":"model_request","id":"\#(thread)-q",\#(base),"model":"m","thinking":null,"startedAt":"\#(at(2))","firstTokenAt":"\#(at(2))","endedAt":"\#(at(3))","inputTokens":9000,"outputTokens":600,"cacheReadTokens":null,"toolCalls":2,"error":null}"#,
    ].map { try decode(Item.self, $0) }
}

private func turn(_ thread: String, _ status: String, start: Int = 2, end: Int? = nil) throws -> Turn {
    let e = end.map { "\"\(at($0))\"" } ?? "null"
    return try decode(Turn.self, #"{"id":"\#(thread)-turn","threadId":"\#(thread)","index":0,"status":"\#(status)","startedAt":"\#(at(start))","endedAt":\#(e),"error":null}"#)
}


private func request(_ id: String = "r", turn: String = "c1-turn", model: String = "provider/actual", effort: String = "low", extra: String = "") throws -> Item {
    try decode(Item.self, #"{"kind":"model_request","id":"\#(id)","threadId":"c1","turnId":"\#(turn)","model":"\#(model)","thinking":"\#(effort)","startedAt":"\#(at(2))","firstTokenAt":"\#(at(3))","inputTokens":120,"outputTokens":30\#(extra)}"#)
}

private func fallbackNotice(turn: String = "c1-turn", to: String = "provider/actual") throws -> Item {
    try decode(Item.self, #"{"kind":"notice","id":"fallback","threadId":"c1","turnId":"\#(turn)","level":"warning","text":"Provider fallback: provider/primary (effort: high) → \#(to) (effort: low); retryable provider failure before any output or tool call."}"#)
}

private func answer(_ text: String, turn: String = "c1-turn") throws -> Item {
    try decode(Item.self, #"{"kind":"assistant_message","id":"answer-\#(turn)","threadId":"c1","turnId":"\#(turn)","createdAt":"\#(at(12))","text":"\#(text)","complete":true}"#)
}

@MainActor
private func agentThread(_ id: String, parent: String?, status: String = "idle", lineage: String? = "subagent", extra: String = "") throws -> ChatThread {
    let parentJSON = parent.map { #""\#($0)""# } ?? "null"
    let lineageJSON = lineage.map { #""\#($0)""# } ?? "null"
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":"\#(id)","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","updatedAt":"\#(at(1))","usage":null,"parentThreadId":\#(parentJSON),"lineageKind":\#(lineageJSON)\#(extra)}"#)
}

@MainActor struct AgentsSummaryTests {
    @Test func anIdleChatWithARunningAgentShowsAgentsWorking() throws {
        let threads = [try agentThread("p", parent: nil, lineage: nil), try agentThread("c", parent: "p", status: "running")]
        let all = AgentsSummary.all(in: threads)
        #expect(all["p"] == AgentsSummary(state: .working, count: 1))
        #expect(all["p"]?.label == "Agent working")
        #expect(all["c"] == nil)
        #expect(threads[0].status == .idle)
    }

    @Test func nestedAgentsAndBackgroundJobsCountOnTheTopChat() throws {
        let threads = [
            try agentThread("p", parent: nil, lineage: nil), try agentThread("c", parent: "p"),
            try agentThread("g", parent: "c", status: "running"), try agentThread("job", parent: "p", status: "running"),
        ]
        let all = AgentsSummary.all(in: threads)
        #expect(all["p"] == AgentsSummary(state: .working, count: 2))
        #expect(all["p"]?.label == "Agents working")
        #expect(all["c"] == AgentsSummary(state: .working, count: 1))
    }

    @Test func finishedKilledAndForkedThreadsNeverCount() throws {
        let p = try agentThread("p", parent: nil, lineage: nil)
        #expect(AgentsSummary.all(in: [p, try agentThread("c", parent: "p")]).isEmpty)
        #expect(AgentsSummary.all(in: [p, try agentThread("c", parent: "p", status: "error")]).isEmpty)
        #expect(AgentsSummary.all(in: [p, try agentThread("f", parent: "p", status: "running", lineage: "fork")]).isEmpty)
        #expect(AgentsSummary.all(in: [p, try agentThread("v", parent: "p", status: "running", extra: #","vibeWorker":{"cli":"fast","name":"v","killed":true}"#)]).isEmpty)
    }

    @Test func aParkedAgentReadsPausedAndAnOwnerCardOutranksIt() throws {
        let p = try agentThread("p", parent: nil, lineage: nil)
        let parked = try agentThread("c", parent: "p", status: "running", extra: #","agentPaused":true"#)
        #expect(parked.agentPaused == true)
        #expect(AgentsSummary.all(in: [p, parked])["p"] == AgentsSummary(state: .paused, count: 1))
        let waiting = try agentThread("w", parent: "p", status: "waiting_approval", extra: #","agentPaused":true"#)
        #expect(AgentsSummary.all(in: [p, parked, waiting])["p"]?.label == "Agent needs input")
        #expect(try agentThread("old", parent: "p").agentPaused == nil)
    }
}

struct AgentModelTests {
    @Test func aRunningTaskShowsTheChildsCurrentStepAndCounts() throws {
        let task = try call("k1", input: #"{"task":"Find every failing test\nand list them.","title":"Failing tests"}"#)
        let c1 = try child("c1")
        let model = AgentCardModel.make(call: task, child: c1, childId: "c1", items: try childItems("c1"), turns: [try turn("c1", "running")], loaded: true)
        #expect(model.title == "Failing tests")
        #expect(model.status == .running)
        #expect(model.step == "npm test")
        #expect(model.tokens == 9600)
        #expect(model.tools == 2)
        #expect(model.result == nil)
        #expect(model.endedAt == nil)
        #expect(model.prompt == "Find every failing test\nand list them.")
    }

    @Test func aFinishedTaskShowsItsAnswerAndAFailedOneSaysWhy() throws {
        let done = try call("k1", input: #"{"task":"look around"}"#, status: "completed", output: "Subagent thread c1 completed.\n\n**3 failing**\n- a\n- b", ended: 62)
        let model = AgentCardModel.make(call: done, child: try child("c1", status: "idle"), childId: "c1", items: [], turns: [], loaded: false)
        #expect(model.title == "look around")
        #expect(model.status == .done)
        #expect(model.result == "**3 failing**\n- a\n- b")
        #expect(model.step == nil)
        #expect(model.tools == nil)
        #expect(model.endedAt.map { $0.timeIntervalSince(model.startedAt!) } == 61)

        let failed = try call("k2", input: #"{"task":"x"}"#, status: "failed", output: "Subagent thread c2 error: ssh: timed out.\n\n(no answer)")
        let f = AgentCardModel.make(call: failed, child: nil, childId: nil, items: [], turns: [], loaded: false)
        #expect(f.status == .failed)
        #expect(f.result == "ssh: timed out")

        let aborted = try call("k3", input: #"{"task":"x"}"#, status: "failed", output: "Subagent thread c3 aborted.\n\n(no answer)")
        #expect(AgentCardModel.make(call: aborted, child: nil, childId: nil, items: [], turns: [], loaded: false).status == .stopped)

        let queued = AgentCardModel.make(call: try call("k4", input: #"{"task":"x"}"#, status: "pending"), child: nil, childId: nil, items: [], turns: [], loaded: false)
        #expect(queued.status == .queued)
        #expect(queued.step == "Waiting to start")
        #expect(queued.startedAt == nil)
    }

    @Test func callsLinkToTheirChildrenAndVibeWorkersCarryTheirFlavor() throws {
        let k1 = try call("k1", input: #"{"task":"a"}"#)
        let k2 = try call("k2", input: #"{"task":"b"}"#, status: "completed", output: "Subagent thread c9 completed.\n\nok")
        let spawn = try call("v1", name: "vibe_spawn", input: #"{"cli":"fast","prompt":"rename","name":"renamer"}"#, status: "completed", output: "Spawned fast session `renamer` on m.")
        let worker = try child("w1", extra: #","vibeWorker":{"cli":"fast","name":"renamer"}"#)
        let links = linkAgentChildren(items: [.tool(k1), .tool(k2), .tool(spawn)], children: [try child("c1"), try child("c9"), worker])
        #expect(links == ["k1": "c1", "k2": "c9", "v1": "w1"])

        let model = AgentCardModel.make(call: spawn, child: worker, childId: "w1", items: [], turns: [try turn("w1", "running", start: 1)], loaded: true)
        #expect(model.kind == .spawn)
        #expect(model.title == "renamer")
        #expect(model.flavor == "fast")
        #expect(model.status == .running)
        #expect(model.step == "No activity recorded yet")
    }

    @Test func groupHeadersCountAgentsByStatus() {
        #expect(agentGroupSummary([.running, .done, .running]) == "3 agents · 1 finished · 2 working")
        #expect(agentGroupSummary([.running, .failed, .done]) == "3 agents · 1 finished · 1 working · 1 failed")
        #expect(agentGroupSummary([.done, .done]) == "2 agents · 2 finished")
    }

    @Test func agentCallsBecomeTheirOwnPartNotARun() throws {
        let read = try decode(Item.self, #"{"kind":"tool_call","id":"r1","threadId":"t1","turnId":"u1","createdAt":"\#(at(1))","toolCallId":"r","name":"read_file","title":"read a.ts","tier":"read","status":"completed","input":{},"content":[],"locations":[],"output":"","error":null,"startedAt":null,"endedAt":null}"#)
        let items: [Item] = [read, .tool(try call("k1", input: #"{"task":"a"}"#)), .tool(try call("k2", input: #"{"task":"b"}"#))]
        let sections = TurnSection.build(items: items, turns: [], expired: [], openQuestions: [])
        #expect(sections.count == 1)
        guard case .run(let run) = sections[0].parts[0] else { Issue.record("expected a run"); return }
        #expect(run.tools.map(\.id) == ["r1"])
        guard case .agents(let calls) = sections[0].parts[1] else { Issue.record("expected agent cards"); return }
        #expect(calls.map(\.id) == ["k1", "k2"])
    }

    @Test func theAgentScreenReadsTheChildsStatus() throws {
        #expect(agentStatus(of: try child("c1"), lastTurn: nil) == .running)
        #expect(agentStatus(of: try child("c1", status: "error"), lastTurn: try turn("c1", "running")) == .failed)
        #expect(agentStatus(of: try child("c1", status: "idle"), lastTurn: try turn("c1", "running")) == .running)
        #expect(agentStatus(of: try child("c1", status: "idle"), lastTurn: try turn("c1", "completed", end: 9)) == .done)
        #expect(agentStatus(of: try child("c1", status: "idle"), lastTurn: try turn("c1", "aborted", end: 9)) == .stopped)
        #expect(agentStatus(of: try child("w1", status: "idle", extra: #","vibeWorker":{"cli":"good","name":"g","killed":true}"#), lastTurn: nil) == .stopped)
    }

    @Test func modelEditsNeverRewriteRunningOrIdleRequestsOrInventFallback() throws {
        for lifecycle in ["running", "idle"] {
            let chat = try child("c1", status: lifecycle, model: "provider/next", extra: #","thinking":"high""#)
            let turns = [try turn("c1", lifecycle == "running" ? "running" : "completed", end: lifecycle == "idle" ? 20 : nil)]
            let details = AgentRequestDetails(thread: chat, items: [try request()], turns: turns)
            #expect(details.model == "provider/actual")
            #expect(details.effort == .low)
            #expect(details.source == (lifecycle == "running" ? "Model" : "Latest"))
            #expect(details.fallbackNotice == nil)
            #expect(details.help.contains("provider/actual"))
            #expect(!details.label.contains("provider/next"))
            let defaultEffort = AgentRequestDetails(thread: chat, items: [try request(effort: "auto")], turns: turns)
            #expect(!defaultEffort.label.contains("Provider default") && !defaultEffort.label.contains("auto"))

            let fallback = AgentRequestDetails(thread: chat, items: [try fallbackNotice(), try request()], turns: turns)
            #expect(fallback.fallbackNotice != nil)
            #expect(fallback.label.contains("Fallback"))
            let unrelated = AgentRequestDetails(thread: chat, items: [try fallbackNotice(turn: "old"), try request()], turns: turns)
            #expect(unrelated.fallbackNotice == nil)
            let otherModel = AgentRequestDetails(thread: chat, items: [try fallbackNotice(to: "provider/other"), try request()], turns: turns)
            #expect(otherModel.fallbackNotice == nil)
            let future = AgentRequestDetails(thread: chat, items: [try request(), try fallbackNotice()], turns: turns)
            #expect(future.fallbackNotice == nil)
        }
    }

    @Test func aNewTurnShowsConfigurationUntilItsOwnRequestArrives() throws {
        let old = try turn("c1", "completed", end: 10)
        let next = try decode(Turn.self, #"{"id":"next","threadId":"c1","index":1,"status":"running","startedAt":"\#(at(11))"}"#)
        let chat = try child("c1", model: "provider/next", extra: #","thinking":"auto""#)
        let items = [try fallbackNotice(), try request()]
        let starting = AgentRequestDetails(thread: chat, items: items, turns: [next, old])
        #expect(starting.source == "Configured" && starting.model == "provider/next")
        #expect(starting.state == "Starting")
        #expect(starting.fallbackNotice == nil && starting.contextTokens == nil)
        #expect(!starting.label.contains("Provider default") && !starting.label.contains("auto"))
        // Thread-running can arrive ahead of turn-started; the preceding terminal turn is still not this run.
        #expect(AgentRequestDetails(thread: chat, items: items, turns: [old]).source == "Configured")
        let actual = AgentRequestDetails(thread: chat, items: items + [try request("new", turn: "next", model: "provider/new", effort: "none")], turns: [old, next])
        #expect(actual.model == "provider/new" && actual.effort == .some(.none))
        #expect(actual.label.contains("Off") && actual.fallbackNotice == nil)
        let failedBeforeRequest = try decode(Turn.self, #"{"id":"next","threadId":"c1","index":1,"status":"error"}"#)
        let idle = AgentRequestDetails(thread: try child("c1", status: "error", model: "provider/next"), items: items, turns: [old, failedBeforeRequest])
        #expect(idle.source == "Configured" && idle.state == "Failed")
    }

    @Test func detachedTicketsNeverPretendTheJobIdIsAChildOrBecomeAnswersOrFinishClocks() throws {
        let ticket = "Detached task job-1 is running. Its result will be delivered to this owner automatically. Continue other authorized work; do not poll or repeat the task."
        let task = try call("detached", input: #"{"task":"inspect","detached":true}"#, status: "completed", output: ticket, ended: 2)
        #expect(linkAgentChildren(items: [.tool(task)], children: [try child("c1")])[task.id] == "c1")
        #expect(linkAgentChildren(items: [.tool(task)], children: [])[task.id] == nil)
        let missing = AgentCardModel.make(call: task, child: nil, childId: nil, items: [], turns: [], loaded: false)
        #expect(missing.childId == nil && missing.status == .running)
        #expect(missing.result == nil && missing.endedAt == nil)
        #expect(missing.startedAt == parseISODate(at(1)))
        let noTurn = AgentCardModel.make(call: task, child: try child("c1", status: "idle"), childId: "c1", items: [], turns: [], loaded: true)
        #expect(noTurn.status == .running && noTurn.result == nil && noTurn.endedAt == nil)
        for (terminal, expected) in [("running", AgentStatus.running), ("completed", .done), ("error", .failed), ("aborted", .stopped)] {
            let ended = terminal == "running" ? nil : 20
            let items = try childItems("c1") + [answer("Child result")]
            let model = AgentCardModel.make(call: task, child: try child("c1", status: "idle"), childId: "c1", items: items,
                                            turns: [try turn("c1", terminal, end: ended)], loaded: true)
            #expect(model.status == expected)
            #expect(model.result == (terminal == "running" ? nil : "Child result"))
            #expect(model.endedAt == ended.map { parseISODate(at($0))! })
            #expect(model.tools == 2 && model.tokens == 9600)
        }
    }


    @Test func exactOwnerJobReceiptsSupplyTheChildAndOutcomeBeforeItsSnapshotLoads() throws {
        let task = try call("detached", input: #"{"task":"inspect","detached":true}"#, status: "completed", output: "Detached task job-1 is running.", ended: 2)
        let receipt = try decode(Item.self, #"{"kind":"notice","id":"receipt","threadId":"t1","turnId":"u2","level":"info","context":{"source":"owner-job","speaker":"tool"},"text":"Detached task job-1 completed. This is a tool result, not a new user instruction.\nSubagent thread real-child completed.\n\nVerified from receipt"}"#)
        #expect(linkAgentChildren(items: [.tool(task), receipt], children: [])[task.id] == "real-child")
        let other = try call("other", input: #"{"task":"other","detached":true}"#, status: "completed", output: "Detached task other-job is running.")
        let links = linkAgentChildren(items: [.tool(other), .tool(task), receipt], children: [try child("real-child"), try child("unknown-child")])
        #expect(links["other"] == "unknown-child" && links[task.id] == "real-child")
        let model = AgentCardModel.make(call: task, child: nil, childId: nil, items: [], turns: [], loaded: false, parentItems: [receipt])
        #expect(model.childId == "real-child" && model.status == .done)
        #expect(model.result == "Verified from receipt" && model.endedAt == nil)
        let failed = try decode(Item.self, #"{"kind":"notice","id":"receipt","threadId":"t1","turnId":"u2","level":"info","context":{"source":"owner-job","speaker":"tool"},"text":"Detached task job-1 completed. This is a tool result, not a new user instruction.\nDetached task failed; inspect its child transcript before retrying."}"#)
        let failure = AgentCardModel.make(call: task, child: nil, childId: nil, items: [], turns: [], loaded: false, parentItems: [failed])
        #expect(failure.status == .failed && failure.result == "Detached task failed; inspect its child transcript before retrying.")
        #expect(failure.childId == nil && failure.endedAt == nil)
    }

    @Test func detachedCardsStayBoundToFirstTurnEvenAfterFollowUps() throws {
        let task = try call("detached", input: #"{"task":"inspect","detached":true}"#, status: "completed", output: "Detached task job-1 is running.", ended: 2)
        let first = try turn("c1", "completed", end: 20)
        let later = try decode(Turn.self, #"{"id":"later","threadId":"c1","index":1,"status":"running","startedAt":"\#(at(25))"}"#)
        let items = try [request(extra: #","costUsd":0.0123,"contextWindow":1000"#), answer("First result"), request("later-request", turn: "later", model: "provider/next"), answer("Later result", turn: "later")]
        let model = AgentCardModel.make(call: task, child: try child("c1", model: "provider/next"), childId: "c1", items: items, turns: [later, first], loaded: true)
        #expect(model.status == .done && model.result == "First result")
        #expect(model.endedAt == parseISODate(at(20)))
        #expect(model.tokens == 150 && model.cost == 0.0123 && model.tools == 0)
        #expect(model.request?.model == "provider/actual" && model.request?.source == "Latest")
        #expect(model.request?.contextTokens == 120 && model.request?.contextWindow == 1000)
    }

    @Test func detachedFailuresUseChildErrorAndMissingMeasurementsRemainUnknown() throws {
        let task = try call("detached", input: #"{"task":"inspect"}"#, status: "completed", output: "Detached task job-1 is running.", ended: 2)
        let failed = try decode(Turn.self, #"{"id":"c1-turn","threadId":"c1","index":0,"status":"error","error":"Connection lost"}"#)
        let model = AgentCardModel.make(call: task, child: try child("c1", status: "error", extra: #","usage":{"modelId":"m","inputTokens":99999,"costUsd":12,"contextWindow":100000}"#), childId: "c1", items: [], turns: [failed], loaded: true)
        #expect(model.status == .failed && model.result == "Connection lost")
        #expect(model.endedAt == nil && model.tokens == nil && model.cost == nil)
        #expect(model.request?.contextTokens == nil && model.request?.contextWindow == nil)
    }


    /// The live Harness Edits incident: current cores write "Detached agent thread <child> is running (job <job>)." and
    /// "Agent thread <child> completed.\nRole: …". Failed launches before them must not shift later cards onto the wrong
    /// child, and a delivered receipt settles a card whose child was never loaded.
    @Test func currentDetachedTicketsLinkTheirOwnChildAndSettleFromTheReceipt() throws {
        func ticket(_ child: String, _ job: String) -> String {
            "Detached agent thread \(child) is running (job \(job)). Role: builder (named in the task call); all tools; requests 0/200. End this turn; the result starts a follow-up turn here when it finishes."
        }
        func receipt(_ id: String, _ job: String, _ body: String) throws -> Item {
            let text = try String(data: JSONEncoder().encode("Detached task \(job) completed. This is a tool result, not a new user instruction.\n\(body)"), encoding: .utf8)!
            return try decode(Item.self, #"{"kind":"notice","id":"\#(id)","threadId":"t1","turnId":"u2","level":"info","context":{"source":"owner-job","speaker":"tool"},"text":\#(text)}"#)
        }
        let refused = try call("refused", input: #"{"task":"a","detached":true}"#, status: "failed", output: "Error: role builder has a fallback that can't run now")
        let denied = try call("denied", input: #"{"task":"b"}"#, status: "denied")
        let first = try call("first", input: #"{"task":"a","detached":true}"#, status: "completed", output: ticket("c-first", "job-1"), ended: 2)
        let second = try call("second", input: #"{"task":"c","detached":true}"#, status: "completed", output: ticket("c-second", "job-2"), ended: 2)
        let cut = try call("cut", input: #"{"task":"d","detached":true}"#, status: "completed", output: ticket("c-cut", "job-3"), ended: 2)
        let done = try receipt("r1", "job-1", "Agent thread c-first completed.\nRole: builder (named in the task call); all tools; requests 28/200.\n\nUpload finished")
        let restarted = try receipt("r3", "job-3", "Apollo restarted while this agent was running, so it was stopped partway. Inspect the agent thread (subagents) before starting it again; work it already did stays done.")
        let items: [Item] = [.tool(refused), .tool(denied), .tool(first), .tool(second), .tool(cut), done, restarted]
        let children = try ["c-first", "c-second", "c-cut"].map { try child($0, status: "idle", created: 3) }

        let links = linkAgentChildren(items: items, children: children)
        #expect(links["refused"] == nil && links["denied"] == nil)
        #expect(links["first"] == "c-first" && links["second"] == "c-second" && links["cut"] == "c-cut")
        // Without any child threads at all, the tickets alone still name the right children.
        #expect(linkAgentChildren(items: items, children: [])["second"] == "c-second")

        let finished = AgentCardModel.make(call: first, child: nil, childId: nil, items: [], turns: [], loaded: false, parentItems: items)
        #expect(finished.status == .done && finished.result == "Upload finished" && finished.childId == "c-first")
        let stopped = AgentCardModel.make(call: cut, child: nil, childId: nil, items: [], turns: [], loaded: false, parentItems: items)
        #expect(stopped.status == .stopped && stopped.result?.hasPrefix("Apollo restarted") == true)
        // No receipt yet: the card stays live until the child's own turn says otherwise.
        let live = AgentCardModel.make(call: second, child: try child("c-second", status: "running", created: 3), childId: "c-second", items: [], turns: [], loaded: false, parentItems: items)
        #expect(live.status == .running && live.childId == "c-second")
        let ended = AgentCardModel.make(call: second, child: try child("c-second", status: "idle", created: 3), childId: "c-second", items: [], turns: [try turn("c-second", "completed", end: 20)], loaded: false, parentItems: items)
        #expect(ended.status == .done)
        let failedLaunch = AgentCardModel.make(call: refused, child: nil, childId: nil, items: [], turns: [], loaded: false, parentItems: items)
        #expect(failedLaunch.status == .failed && failedLaunch.childId == nil)
        // A blocking result's Role line stays off the card's answer.
        let blocking = try call("blocking", input: #"{"task":"e"}"#, status: "completed", output: "Agent thread c-b completed.\nRole: fast_scout (named in the task call); read-only tools; requests 3/100.\n\nFound it", ended: 9)
        #expect(AgentCardModel.make(call: blocking, child: nil, childId: nil, items: [], turns: [], loaded: false).result == "Found it")
        #expect(linkAgentChildren(items: [.tool(blocking)], children: [])["blocking"] == "c-b")
    }

    @Test func olderRequestPayloadsKeepUnknownIdentityAndMeasurements() throws {
        let record = try decode(Item.self, #"{"kind":"model_request","id":"old","threadId":"c1","turnId":"c1-turn"}"#)
        let details = AgentRequestDetails(thread: try child("c1", extra: #","thinking":"high""#), items: [record], turns: [try turn("c1", "running")])
        #expect(details.model == nil && details.effort == nil)
        #expect(details.source == "Model" && details.label.contains("Unknown model"))
        #expect(details.contextTokens == nil && details.contextWindow == nil)
    }

}
