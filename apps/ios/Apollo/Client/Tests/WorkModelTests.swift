import Foundation
import Testing
@testable import Apollo

// The chat's work strip header and the Work view's agent rows: real counts from the thread list and loaded
// transcripts, roles and budgets from the launch calls, steps rather than time.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func date(_ s: Int) -> Date { parseISODate(at(s))! }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private func thread(_ id: String, parent: String? = "root", status: String = "running", created: Int = 1, extra: String = "") throws -> ChatThread {
    let lineage = parent == nil ? "null" : json("subagent")
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":"Subagent: \#(id)","projectRoot":null,"projectLabel":null,"connectionId":"conn-1","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(created))","updatedAt":"\#(at(created + 1))","usage":null,"parentThreadId":\#(parent.map(json) ?? "null"),"lineageKind":\#(lineage)\#(extra)}"#)
}

private func turn(_ thread: String, _ status: String = "running", start: Int = 10, end: Int? = nil, error: String? = nil) throws -> Turn {
    try decode(Turn.self, #"{"id":"\#(thread)-0","threadId":"\#(thread)","index":0,"status":"\#(status)","startedAt":"\#(at(start))","endedAt":\#(end.map { json(at($0)) } ?? "null"),"error":\#(error.map(json) ?? "null")}"#)
}

private func launch(_ child: String, in parent: String, input: String, at second: Int, status: String = "in_progress") throws -> Item {
    try decode(Item.self, #"{"kind":"tool_call","id":"call-\#(child)","threadId":"\#(parent)","turnId":"\#(parent)-0","toolCallId":"tc-\#(child)","name":"task","title":"task","tier":"exec","status":"\#(status)","input":\#(input),"content":[],"output":"Agent thread \#(child) started in the background.","error":null,"startedAt":"\#(at(second))","endedAt":null}"#)
}

private func request(_ thread: String, at second: Int) throws -> Item {
    try decode(Item.self, #"{"kind":"model_request","id":"\#(thread)-req-\#(second)","threadId":"\#(thread)","turnId":"\#(thread)-0","model":"m","startedAt":"\#(at(second))","endedAt":"\#(at(second + 1))","error":null}"#)
}

private func answer(_ thread: String, _ text: String) throws -> Item {
    try decode(Item.self, #"{"kind":"assistant_message","id":"\#(thread)-a","threadId":"\#(thread)","turnId":"\#(thread)-0","text":\#(json(text)),"complete":true}"#)
}

private func approval(_ thread: String) throws -> Item {
    try decode(Item.self, #"{"kind":"approval_request","id":"\#(thread)-ap","createdAt":"\#(at(12))","threadId":"\#(thread)","turnId":"\#(thread)-0","requestId":"r1","toolName":"bash","tier":"exec","title":"$ ls","content":[],"decision":null,"expiresAt":"\#(at(59))"}"#)
}

private func todo(_ thread: String, _ marks: [String]) throws -> Item {
    let done = marks.filter { $0 == "x" }.count
    let output = (["Todos (\(done)/\(marks.count) done):"] + marks.enumerated().map { "\($0.offset + 1). [\($0.element)] Step \($0.offset + 1)" }).joined(separator: "\n")
    return try decode(Item.self, #"{"kind":"tool_call","id":"\#(thread)-todo","threadId":"\#(thread)","turnId":"\#(thread)-0","toolCallId":"t","name":"todo","title":"todo","tier":"read","status":"completed","input":{},"content":[],"output":\#(json(output)),"error":null,"startedAt":"\#(at(12))","endedAt":"\#(at(12))"}"#)
}

private func loaded(_ items: [Item], _ turns: [Turn], pending: [Item] = []) -> AgentTranscriptState {
    AgentTranscriptState(items: items, turns: turns, pending: pending, loaded: true)
}

private func row(_ id: String, _ status: AgentStatus, start: Int? = nil) -> LiveWorkRow {
    LiveWorkRow(id: id, parentId: "root", title: id, status: status, step: "Step", checklist: nil, checklistKnown: true, depth: 1,
                startedAt: start.map(date), lastActivityAt: nil)
}

struct WorkStripSummaryTests {
    @Test func theHeaderCountsWorkingAgentsAndCarriesTheChatsOwnSteps() throws {
        let root = try thread("root", parent: nil)
        let checklist = AgentChecklist(items: [try todo("root", ["x", "x", "x", "~", " ", " ", " "])], turnId: "root-0")
        let summary = WorkStripSummary(work: LiveWork(rows: [row("w", .waiting), row("a", .running), row("b", .running)]), checklist: checklist)
        #expect(summary.working == 2 && summary.lead == .running)
        #expect(summary.title == "2 agents working" && summary.detail == "1 needs input")
        // Steps completed, never time.
        #expect(summary.steps == "3 of 7 steps")
        #expect(currentChecklist(thread: root, items: [try todo("root", ["x", " "])], turns: [try turn("root")])?.label == "1/2 steps completed")
        #expect(currentChecklist(thread: root, items: [], turns: [try turn("root")]) == nil)
    }

    @Test func withNothingRunningTheMostUrgentStateLeads() {
        let asking = WorkStripSummary(work: LiveWork(rows: [row("w1", .waiting), row("w2", .waiting)]))
        #expect(asking.title == "2 agents need input" && asking.detail == nil && asking.lead == .waiting && asking.steps == nil)
        let failed = WorkStripSummary(work: LiveWork(rows: [row("f", .failed), row("p", .paused)]))
        #expect(failed.title == "1 agent failed" && failed.detail == "1 paused" && failed.working == 0)
    }

    @Test func theChatHeaderSaysAgentsWorkOnlyWhileTheyDo() {
        #expect(WorkStripSummary.subtitle(work: nil, project: "Pompeii") == nil)
        #expect(WorkStripSummary.subtitle(work: LiveWork(rows: [row("w", .waiting)]), project: "Pompeii") == nil)
        #expect(WorkStripSummary.subtitle(work: LiveWork(rows: [row("a", .running), row("b", .running)]), project: "Pompeii") == "2 agents working · Pompeii")
        #expect(WorkStripSummary.subtitle(work: LiveWork(rows: [row("a", .running)]), project: nil) == "1 agent working")
    }
}

struct WorkAgentRowTests {
    private func fixture() throws -> (threads: [ChatThread], states: [String: AgentTranscriptState]) {
        let threads = [
            try thread("root", parent: nil, status: "idle"),
            try thread("c1", created: 1), try thread("c2", status: "idle", created: 2),
            try thread("c3", status: "waiting_approval", created: 3), try thread("c5", status: "idle", created: 5),
            try thread("c4", parent: "c1", created: 6),
            try thread("v", status: "idle", created: 7, extra: #","vibeWorker":{"cli":"fast","name":"w","killed":false}"#),
        ]
        let states: [String: AgentTranscriptState] = [
            "root": loaded([
                try launch("c1", in: "root", input: #"{"task":"x","role":"builder"}"#, at: 1),
                try launch("c2", in: "root", input: #"{"task":"x","role":"review_model","maxRequests":50}"#, at: 2),
                try launch("c3", in: "root", input: #"{"task":"x"}"#, at: 3),
            ], [try turn("root", "completed", start: 0, end: 4)]),
            "c1": loaded([try launch("c4", in: "c1", input: #"{"task":"y","role":"fast_scout"}"#, at: 6, status: "completed"),
                          try request("c1", at: 11), try request("c1", at: 13)],
                         [try turn("c1", start: 10)]),
            "c2": loaded([try request("c2", at: 9), try answer("c2", "All tests pass\nand more")], [try turn("c2", "completed", start: 8, end: 20)]),
            "c3": loaded([], [try turn("c3", start: 11)], pending: [try approval("c3")]),
        ]
        return (threads, states)
    }

    @Test func rowsFormATreeAndCarryRoleBudgetAndOutcome() throws {
        let (threads, states) = try fixture()
        let rows = WorkAgentRow.rows(root: "root", threads: threads, failed: ["c5"]) { states[$0] ?? AgentTranscriptState() }
        // Each agent sits right under the one that started it; siblings keep their start order.
        #expect(rows.map(\.id) == ["c1", "c4", "c2", "c3", "c5", "v"])
        #expect(rows.map(\.depth) == [1, 2, 1, 1, 1, 1])
        let byId = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        let asking = try #require(byId["c3"])
        #expect(asking.status == .waiting && asking.line == "Needs you · approval for bash" && asking.role == nil && asking.requestsLabel == "0 requests")
        let builder = try #require(byId["c1"])
        #expect(builder.status == .running && builder.role == "builder" && builder.requestsLabel == "2/200" && builder.line == "Working")
        #expect(builder.startedAt == date(10) && builder.endedAt == nil && builder.title == "c1")
        // A nested agent's role comes from its own parent's launch; before it loads no count is guessed.
        let scout = try #require(byId["c4"])
        #expect(scout.depth == 2 && scout.role == "fast_scout" && scout.requestLimit == 100 && scout.requestsLabel == nil)
        #expect(scout.line == "Activity not loaded yet")
        // The core's failed list outranks an idle thread; done names its answer's first line; an explicit budget wins.
        #expect(byId["c5"]?.status == .failed && byId["c5"]?.line == "Failed")
        let done = try #require(byId["c2"])
        #expect(done.status == .done && done.line == "Done · All tests pass" && done.requestsLabel == "1/50" && done.endedAt == date(20))
        // A vibe worker shows its flavor and has no task budget.
        #expect(byId["v"]?.role == "fast" && byId["v"]?.requestLimit == nil)
    }

    @Test func theSubtitleCountsAgentsAndRunsTheClockWhileAnyIsLive() throws {
        let (threads, states) = try fixture()
        let rows = WorkAgentRow.rows(root: "root", threads: threads) { states[$0] ?? AgentTranscriptState() }
        #expect(workSubtitle(title: "Release", rows: rows, now: date(65)) == "Release · 6 agents · 1m")
        #expect(workSubtitle(title: "Release", rows: []) == "Release")
        let finished = rows.filter { $0.id == "c2" }
        #expect(workSubtitle(title: "Release", rows: finished, now: date(600)) == "Release · 1 agent · 12s")
    }
}
