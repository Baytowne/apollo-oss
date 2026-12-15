import Foundation
import Testing
@testable import Apollo

// One summary per turn (variant A): the line's words, the card's sections and actions, the tool cap, what stays outside
// the fold (failed agents, failed calls nothing retried) and what folds in (a failure a later call retried), the
// running line, and several work runs giving one line.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private func call(_ id: String, name: String = "bash", status: String = "completed", input: String = "{}", content: String = "[]",
                  output: String = "ok", turn: String = "t1") throws -> ToolCall {
    try decode(ToolCall.self, #"{"kind":"tool_call","id":"\#(id)","threadId":"a","turnId":"\#(turn)","toolCallId":"tc-\#(id)","name":"\#(name)","title":"\#(name) \#(id)","tier":"exec","status":"\#(status)","input":\#(input),"content":\#(content),"output":\#(json(output)),"error":null,"startedAt":null,"endedAt":null}"#)
}

private func command(_ id: String, _ text: String, status: String = "completed") throws -> ToolCall {
    try call(id, status: status, input: #"{"command":\#(json(text))}"#)
}

private func edit(_ id: String, path: String, old: String = "a\n", new: String = "b\n") throws -> ToolCall {
    try call(id, name: "edit_file", input: #"{"path":\#(json(path))}"#,
             content: #"[{"type":"diff","path":\#(json(path)),"oldText":\#(json(old)),"newText":\#(json(new))}]"#)
}

private func agent(_ id: String, title: String, status: String = "completed", output: String = "done") throws -> ToolCall {
    try call(id, name: "task", status: status, input: #"{"title":\#(json(title)),"task":\#(json(title))}"#, output: output)
}

private func item(_ json: String) throws -> Item { try decode(Item.self, json) }
private func user(_ id: String = "u", turn: String = "t1") throws -> Item {
    try item(#"{"kind":"user_message","id":"\#(id)","threadId":"a","turnId":"\#(turn)","text":"go","createdAt":"\#(at(10))"}"#)
}
private func says(_ id: String, _ text: String, turn: String = "t1") throws -> Item {
    try item(#"{"kind":"assistant_message","id":"\#(id)","threadId":"a","turnId":"\#(turn)","text":\#(json(text)),"complete":true,"createdAt":"\#(at(20))"}"#)
}
private func turn(_ status: String, id: String = "t1", started: Int = 10, ended: Int? = 411) throws -> Turn {
    try decode(Turn.self, #"{"id":"\#(id)","threadId":"a","index":0,"status":"\#(status)","startedAt":"\#(at(started))","endedAt":\#(status == "running" ? "null" : "\"\(at(ended ?? started))\"" ),"error":null}"#)
}
private func session(status: String) throws -> ChatThread {
    try decode(ChatThread.self, #"{"id":"a","title":"Chat","projectRoot":null,"projectLabel":null,"connectionId":"c","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(1))","updatedAt":"\#(at(2))","usage":null,"parentThreadId":null,"lineageKind":null,"pinned":false}"#)
}

private func entries(_ items: [Item], _ turns: [Turn], steps: Set<String> = []) -> [WorkFold.Entry] {
    WorkFold.entries(TrajectoryRow.rows(TurnSection.build(items: items, turns: turns, expired: [], openQuestions: [])), turns: turns, steps: steps)
}

private func summaries(_ entries: [WorkFold.Entry]) -> [TurnWork] {
    entries.compactMap { if case .summary(let work) = $0 { work } else { nil } }
}

private func ids(_ entries: [WorkFold.Entry]) -> [String] {
    entries.map { entry in
        switch entry {
        case .row(let row): row.id
        case .summary: "SUMMARY"
        }
    }
}

struct TurnSummaryLineTests {
    @Test func theLineLeavesOutZeroParts() throws {
        var work = TurnWork(turnId: "t1", calls: [try command("c1", "ls")], duration: 401)
        #expect(work.text == "Worked 6m 41s · 1 tool call")
        #expect(work.counts.map(\.text) == ["1 tool call"])
        // No recorded time: just "Worked".
        work.duration = nil
        #expect(work.text == "Worked · 1 tool call")
        // Everything present, plural.
        let busy = TurnWork(turnId: "t1",
                            calls: try [edit("e1", path: "/r/a.css"), edit("e2", path: "/r/b.tsx"), command("c3", "npm test")],
                            agentCalls: try [agent("g1", title: "One"), agent("g2", title: "Two"), agent("g3", title: "Three")], duration: 401)
        #expect(busy.text == "Worked 6m 41s · 3 agents · 2 files · 3 tool calls")
        #expect(!busy.counts.contains { $0.failure })
        // A checklist alone is work, with nothing to count on the line.
        let listOnly = TurnWork(turnId: "t1", checklist: [TodoItem(id: "1", text: "x", status: .done)])
        #expect(!listOnly.isEmpty && listOnly.text == "Worked")
    }

    @Test func theCardShowsItsSectionsInOrderAndEachRowsAction() throws {
        let todos = [TodoItem(id: "1", text: "Build", status: .done), TodoItem(id: "2", text: "Ship", status: .pending)]
        let work = TurnWork(turnId: "t1", calls: try [edit("e1", path: "/r/a.css"), edit("e2", path: "/r/b.tsx", old: "", new: "new\n"), command("c3", "npm test")],
                            agentCalls: [try agent("g1", title: "Contrast pass")], checklist: todos)
        let sections = work.sections(allCalls: false)
        #expect(sections.map(\.title) == ["Agents", "Files changed", "Tool calls", "Checklist", "Timing"])
        #expect(work.actions(allCalls: false) == [
            .openAgent(callId: "g1"),
            .openDiff(path: "/r/a.css"), .openDiff(path: "/r/b.tsx"), .reviewAll,
            .openTool(callId: "e1"), .openTool(callId: "e2"), .openTool(callId: "c3"),
        ])
        // Empty sections leave; Timing always ends the card. One file has no Review all.
        let small = TurnWork(turnId: "t1", calls: [try edit("e1", path: "/r/a.css")])
        #expect(small.sections(allCalls: false).map(\.title) == ["Files changed", "Tool calls", "Timing"])
        #expect(small.actions(allCalls: false) == [.openDiff(path: "/r/a.css"), .openTool(callId: "e1")])
    }

    @Test func toolCallsStopAtEightThenShowAll() throws {
        let calls = try (1...12).map { try command("c\($0)", "step \($0)") }
        let work = TurnWork(turnId: "t1", calls: calls)
        guard case .calls(let shown, let total) = work.sections(allCalls: false)[0] else { Issue.record("expected calls"); return }
        #expect(TurnWork.callCap == 8 && shown.map(\.id) == calls.prefix(8).map(\.id) && total == 12)
        #expect(work.actions(allCalls: false).last == .showAllCalls)
        guard case .calls(let all, _) = work.sections(allCalls: true)[0] else { Issue.record("expected calls"); return }
        #expect(all.count == 12 && !work.actions(allCalls: true).contains(.showAllCalls))
        // Eight or fewer: no Show all.
        #expect(!TurnWork(turnId: "t1", calls: Array(calls.prefix(8))).actions(allCalls: false).contains(.showAllCalls))
    }
}

struct TurnSummaryFailureTests {
    @Test func aRetriedFailureFoldsInWithARedCount() throws {
        // The rule: same tool name, a later call, the same target where the failed call names one.
        let calls = try [command("tc1", "npm run typecheck", status: "failed"), edit("e1", path: "/r/x.tsx"), command("tc2", "npm run typecheck")]
        let work = TurnWork(turnId: "t1", calls: calls, duration: 401)
        #expect(work.retriedFailures.map(\.id) == ["tc1"] && work.unresolvedFailures.isEmpty)
        #expect(work.counts.last == TurnWork.Part(text: "1 call failed, retried", failure: true))
        #expect(work.text == "Worked 6m 41s · 1 file · 3 tool calls · 1 call failed, retried")
        // The card keeps the failed row (ToolStep draws it red) and counts it.
        guard case .calls(let shown, _) = work.sections(allCalls: false).last(where: { $0.title == "Tool calls" }) else { Issue.record("calls"); return }
        #expect(shown.first?.status == .failed)
    }

    @Test func onlyALaterSuccessOfTheSameToolOnTheSameTargetCountsAsARetry() throws {
        // A different command is not a retry.
        #expect(!TurnWork.isRetried(0, in: try [command("a", "npm test", status: "failed"), command("b", "npm run build")]))
        // An earlier success is not a retry.
        #expect(!TurnWork.isRetried(1, in: try [command("a", "npm test"), command("b", "npm test", status: "failed")]))
        // A different tool on the same target is not a retry.
        #expect(!TurnWork.isRetried(0, in: try [call("a", name: "read_file", status: "failed", input: #"{"path":"/x"}"#),
                                                 call("b", name: "view", input: #"{"path":"/x"}"#)]))
        // A later failure is not a success.
        #expect(!TurnWork.isRetried(0, in: try [command("a", "npm test", status: "failed"), command("b", "npm test", status: "failed")]))
        // A failed call with no target is retried by any later success of the same tool.
        #expect(TurnWork.isRetried(0, in: try [call("a", name: "web_search", status: "failed"), call("b", name: "web_search")]))
        // The same path under a different input key still matches.
        #expect(TurnWork.isRetried(0, in: try [call("a", name: "edit_file", status: "failed", input: #"{"path":"/x"}"#),
                                                call("b", name: "edit_file", input: #"{"file_path":"/x"}"#)]))
    }

    @Test func aFailedCallNothingRetriedFoldsInAndTheLineCountsIt() throws {
        let failed = try call("bad", status: "failed", input: #"{"command":"npm test"}"#)
        let items: [Item] = [try user(), .tool(failed), .tool(try call("ok", input: #"{"command":"npm run build"}"#)), try says("ans", "Tests fail.")]
        let folded = entries(items, [try turn("completed")])
        let work = try #require(summaries(folded).first)
        #expect(work.unresolvedFailures.map(\.id) == ["bad"] && work.retriedFailures.isEmpty)
        // The failed call folds in like every call: the transcript keeps no stuck row, and the line counts it in red.
        #expect(ids(folded) == ["u", "SUMMARY", "ans", "answer:t1"])
        #expect(work.counts.contains { $0 == TurnWork.Part(text: "1 failed call", failure: true) })
        #expect(work.text.contains("1 failed call"))
    }

    @Test func aFailedAgentShowsOutsideTheFold() throws {
        let failed = try agent("g1", title: "Composer field pass", status: "failed", output: "Paused at its request budget after 3 failed edits.")
        let fine = try agent("g2", title: "Contrast pass")
        let items: [Item] = [try user(), .tool(failed), .tool(fine), try says("ans", "Four of five are in.")]
        let folded = entries(items, [try turn("completed")])
        // The agents card leaves the stream; the summary carries both agents.
        #expect(ids(folded) == ["u", "SUMMARY", "ans", "answer:t1"])
        let work = try #require(summaries(folded).first)
        #expect(work.agentCalls.map(\.id) == ["g1", "g2"] && work.text.contains("2 agents"))
        // Only the failed one makes a notice, from its card model; it does not depend on the card being open.
        let models = work.agentCalls.map { AgentCardModel.make(call: $0, child: nil, childId: nil, items: [], turns: [], loaded: false) }
        let notices = TurnWork.failedAgents(models)
        #expect(notices.map(\.title) == ["Composer field pass"])
        #expect(notices.first?.result == "Paused at its request budget after 3 failed edits.")
    }
}

struct TurnSummaryFoldTests {
    @Test func severalWorkRunsGiveOneSummaryAndTextStaysInOrder() throws {
        let items: [Item] = [
            try user(), try says("intro", "I'll do the CSS myself."),
            .tool(try command("c1", "ls")), .tool(try edit("e1", path: "/r/a.css")),
            try says("mid", "Now the tests."),
            .tool(try command("c2", "npm test")),
            try says("ans", "Done."),
        ]
        let folded = entries(items, [try turn("completed")])
        #expect(summaries(folded).count == 1)
        // Apollo's words between runs stay, in order; the line sits where the last work block was, before the answer.
        #expect(ids(folded) == ["u", "intro", "mid", "SUMMARY", "ans", "answer:t1"])
        let work = try #require(summaries(folded).first)
        #expect(work.calls.map(\.id) == ["c1", "e1", "c2"] && work.duration == 401 && !work.live)
        #expect(work.files.map(\.path) == ["/r/a.css"])
        // The line says how long it took, so the answer drops its own "Responded in".
        #expect(folded.allSatisfy { if case .row(let row) = $0 { row.responseTime == nil } else { true } })
        // Show every step: every row back in place, under the one line.
        let open = entries(items, [try turn("completed")], steps: ["t1"])
        #expect(ids(open) == ["u", "intro", "SUMMARY", "run:c1", "mid", "run:c2", "ans", "answer:t1"])
    }

    @Test func aTurnWithoutWorkHasNoLine() throws {
        let folded = entries([try user(), try says("ans", "Hi.")], [try turn("completed")])
        #expect(summaries(folded).isEmpty && ids(folded) == ["u", "ans", "answer:t1"])
    }

    @Test func aRunningTurnsLineIsTheProgressLine() throws {
        let list = "Todos (1/3 done):\n1. [x] Build\n2. [~] Wire the mic\n3. [ ] Screenshots"
        let items: [Item] = [
            try user(), try says("intro", "Building first."),
            .tool(try command("c1", "npm run build")),
            .tool(try agent("g1", title: "iPhone screenshots", status: "in_progress", output: "")),
            .tool(try call("todo-t1", name: "todo", output: list)),
            .tool(try command("c2", "node shots.mjs", status: "in_progress")),
        ]
        let running = try turn("running")
        let folded = entries(items, [running])
        let work = try #require(summaries(folded).first)
        #expect(work.live && summaries(folded).count == 1)
        // Work collapses while it runs too; the line is last, where the work is.
        #expect(ids(folded) == ["u", "intro", "SUMMARY"])
        let line = ProgressLine(thread: try session(status: "running"), items: items, turns: [running])
        #expect(work.progressWords(line) == "Wire the mic · 1 of 3 steps · 1 agent · 2 tool calls")
        for word in ["Worked", "left", "remaining", "ETA", "about", "~"] { #expect(!work.progressWords(line).contains(word)) }
        // A running turn with no work yet still carries its line, at the end.
        let quiet = entries([try user(), try says("intro", "Looking.")], [running])
        // (The view drops the stream's "Thinking" row while the line shows.)
        #expect(ids(quiet) == ["u", "intro", "working:t1", "SUMMARY"] && summaries(quiet).first?.live == true)
    }
}
