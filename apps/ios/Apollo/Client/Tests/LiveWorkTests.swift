import Foundation
import Testing
@testable import Apollo

// The live-work strip above the composer: built from the thread list and loaded transcripts only. Fixtures follow the
// core's shapes (`renderTodos`, `Subagent: <task>` titles, idle after error/abort).

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func date(_ s: Int) -> Date { parseISODate(at(s))! }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private func thread(_ id: String, parent: String? = "root", status: String = "running", lineage: String? = "subagent", title: String? = nil,
                    updated: Int = 2, extra: String = "") throws -> ChatThread {
    let parentJSON = parent.map(json) ?? "null"
    let lineageJSON = lineage.map(json) ?? "null"
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":\#(json(title ?? "Subagent: \(id) task")),"projectRoot":null,"projectLabel":null,"connectionId":"conn-1","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(1))","updatedAt":"\#(at(updated))","usage":null,"parentThreadId":\#(parentJSON),"lineageKind":\#(lineageJSON)\#(extra)}"#)
}

private func turn(_ thread: String, index: Int = 0, _ status: String = "running", start: Int = 10, end: Int? = nil, error: String? = nil) throws -> Turn {
    try decode(Turn.self, #"{"id":"\#(thread)-\#(index)","threadId":"\#(thread)","index":\#(index),"status":"\#(status)","startedAt":"\#(at(start))","endedAt":\#(end.map { json(at($0)) } ?? "null"),"error":\#(error.map(json) ?? "null")}"#)
}

private func todo(_ thread: String, index: Int = 0, _ marks: [String], at second: Int = 12) throws -> Item {
    let done = marks.filter { $0 == "x" }.count
    let output = (["Todos (\(done)/\(marks.count) done):"] + marks.enumerated().map { "\($0.offset + 1). [\($0.element)] Step \($0.offset + 1)" }).joined(separator: "\n")
    return try decode(Item.self, #"{"kind":"tool_call","id":"\#(thread)-todo-\#(second)","threadId":"\#(thread)","turnId":"\#(thread)-\#(index)","toolCallId":"t","name":"todo","title":"todo","tier":"read","status":"completed","input":{},"content":[],"output":\#(json(output)),"error":null,"startedAt":"\#(at(second))","endedAt":"\#(at(second))"}"#)
}

private func tool(_ thread: String, index: Int = 0, title: String, status: String = "completed", at second: Int = 14) throws -> Item {
    try decode(Item.self, #"{"kind":"tool_call","id":"\#(thread)-tool-\#(second)","threadId":"\#(thread)","turnId":"\#(thread)-\#(index)","toolCallId":"b","name":"bash","title":"\#(title)","tier":"exec","status":"\#(status)","input":{},"content":[],"output":null,"error":null,"startedAt":"\#(at(second))","endedAt":null}"#)
}

private func request(_ thread: String, error: String?, at second: Int = 15) throws -> Item {
    try decode(Item.self, #"{"kind":"model_request","id":"\#(thread)-req-\#(second)","threadId":"\#(thread)","turnId":"\#(thread)-0","model":"m","startedAt":"\#(at(second))","endedAt":"\#(at(second + 1))","error":\#(error.map(json) ?? "null")}"#)
}

private func owner(_ second: Int, source: String? = nil) throws -> Item {
    let src = source.map { #","source":\#(json($0))"# } ?? ""
    return try decode(Item.self, #"{"kind":"user_message","id":"u\#(second)","threadId":"root","turnId":"root-\#(second)","text":"next","createdAt":"\#(at(second))"\#(src)}"#)
}

/// A `task` call in the parent chat whose receipt names `child` (the core's "Agent thread <id> <status>." head).
private func dispatch(_ child: String, turn: String, at second: Int, status: String = "in_progress", output: String? = nil, ended: Int? = nil) throws -> Item {
    let out = output ?? "Agent thread \(child) started in the background."
    return try decode(Item.self, #"{"kind":"tool_call","id":"call-\#(child)","threadId":"root","turnId":"\#(turn)","toolCallId":"tc-\#(child)","name":"task","title":"task","tier":"exec","status":"\#(status)","input":{"task":"x"},"content":[],"output":\#(json(out)),"error":null,"startedAt":"\#(at(second))","endedAt":\#(ended.map { json(at($0)) } ?? "null")}"#)
}

private func work(_ threads: [ChatThread], _ states: [String: AgentTranscriptState], since: Date? = nil, parentItems: [Item] = []) -> LiveWork? {
    LiveWork.make(root: "root", threads: threads, parentItems: parentItems, since: since) { states[$0] ?? AgentTranscriptState() }
}

private func loaded(_ items: [Item], _ turns: [Turn], pending: [Item] = []) -> AgentTranscriptState {
    AgentTranscriptState(items: items, turns: turns, pending: pending, loaded: true)
}

private let root = try! thread("root", parent: nil, status: "idle", lineage: nil, title: "Release chat")

struct LiveWorkStripTests {
    @Test func anIdleParentWithAWorkingAgentShowsItsRealStepAndChecklist() throws {
        let child = try thread("c1")
        let w = try #require(work([root, child], ["c1": loaded([try todo("c1", ["x", "~", " "]), try tool("c1", title: "npm test", status: "in_progress")], [try turn("c1")])]))
        #expect(root.status == .idle && w.active)
        let row = try #require(w.rows.first)
        #expect(w.rows.count == 1 && row.title == "c1 task" && row.status == .running && !row.flagged)
        // The checklist item in progress outranks the running tool; the count is the real receipt.
        #expect(row.step == "Step 2" && row.checklist?.label == "1/3 steps completed")
        #expect(w.summary == "1 working")
    }

    @Test func theStepFallsBackToTheActiveToolThenTheLatestRecordedActivity() throws {
        let child = try thread("c1")
        let active = try #require(work([root, child], ["c1": loaded([try tool("c1", title: "npm test", status: "in_progress")], [try turn("c1")])]))
        #expect(active.rows[0].step == "npm test" && active.rows[0].checklist == nil && active.rows[0].checklistKnown)
        let latest = try #require(work([root, child], ["c1": loaded([try tool("c1", title: "grep FAIL")], [try turn("c1")])]))
        #expect(latest.rows[0].step == "Last step: grep FAIL")
        let quiet = try #require(work([root, child], ["c1": loaded([], [try turn("c1")])]))
        #expect(quiet.rows[0].step == "No activity recorded yet")
        // A checklist with nothing marked in progress is said plainly; the next item is never guessed.
        let listed = try #require(work([root, child], ["c1": loaded([try todo("c1", [" ", " "])], [try turn("c1")])]))
        #expect(listed.rows[0].step == "No checklist step in progress" && listed.rows[0].checklist?.label == "0/2 steps completed")
        let unloaded = try #require(work([root, child], [:]))
        #expect(unloaded.rows[0].step == "Activity not loaded yet" && !unloaded.rows[0].checklistKnown && unloaded.rows[0].startedAt == nil)
    }

    @Test func anOffscreenTaskStaysAcrossLaterOwnerTurns() throws {
        // The task card was dispatched at 6s; Alex has written three times since, so it is far off screen.
        let child = try thread("c1", updated: 3)
        let rootItems = [try owner(5), try dispatch("c1", turn: "root-5", at: 6), try owner(40), try owner(60), try owner(80)]
        let since = liveWorkSince(parentItems: rootItems, parentTurns: [])
        #expect(since == date(80))
        let w = try #require(work([root, child], ["c1": loaded([try todo("c1", ["x", "x", "~", " "])], [try turn("c1")])], since: since, parentItems: rootItems))
        #expect(w.rows.map(\.id) == ["c1"] && w.rows[0].checklist?.label == "2/4 steps completed" && w.rows[0].step == "Step 3")
        // An agent relay is not Alex writing.
        let relayed = rootItems + [try owner(90, source: "chat_send")]
        #expect(latestOwnerMessage(items: relayed, turns: []) == date(80))
        // Only live, recently changed and latest-dispatch agents are loaded; untouched history never is.
        let old = try thread("old", status: "idle", updated: 4)
        #expect(LiveWork.candidates(root: "root", threads: [root, child, old], parentItems: rootItems, since: since) == ["c1"])
    }

    @Test func theComposerChecklistIsTheParentsCurrentTurnUnfinishedAndNeverBesideTheStrip() throws {
        let strip = try #require(work([root, try thread("c1")], ["c1": loaded([], [try turn("c1")])]))
        let earlier = try turn("root", index: 0, "completed", start: 1, end: 20)
        let current = try turn("root", index: 1, "completed", start: 30, end: 50)
        let open = try todo("root", index: 1, ["x", "~", " "], at: 35)
        #expect(composerChecklist(thread: root, items: [open], turns: [earlier, current], liveWork: nil)?.map(\.text) == ["Step 1", "Step 2", "Step 3"])
        // Hidden whenever the strip shows, even with the parent's own list unfinished.
        #expect(composerChecklist(thread: root, items: [open], turns: [earlier, current], liveWork: strip) == nil)
        let busyRoot = try thread("root", parent: nil, status: "running", lineage: nil, updated: 40)
        let running = try turn("root", index: 1, start: 30)
        #expect(composerChecklist(thread: busyRoot, items: [open], turns: [earlier, running], liveWork: strip) == nil)
        // A finished list is not current work.
        let done = try todo("root", index: 1, ["x", "x"], at: 36)
        #expect(composerChecklist(thread: root, items: [open, done], turns: [earlier, current], liveWork: nil) == nil)
        // An earlier turn's list never carries into the next turn.
        let old = try todo("root", index: 0, ["x", "~"], at: 10)
        #expect(composerChecklist(thread: root, items: [old], turns: [earlier, current], liveWork: nil) == nil)
        // Thread.todos has no turn: on its own it never shows.
        let saved = try thread("root", parent: nil, status: "idle", lineage: nil, extra: #","todos":[{"id":"1","text":"Old","status":"in_progress"}]"#)
        #expect(saved.todos?.isEmpty == false && composerChecklist(thread: saved, items: [], turns: [earlier, current], liveWork: nil) == nil)
        #expect(composerChecklist(thread: nil, items: [open], turns: [current], liveWork: nil) == nil)
    }

    @Test func nestedAgentsAtAnyDepthCountOnceWithoutForksOrCycles() throws {
        let threads = [
            root, try thread("c1", status: "idle"), try thread("g1", parent: "c1", status: "idle"),
            try thread("gg", parent: "g1"),
            try thread("fork", parent: "root", lineage: "fork"), try thread("under-fork", parent: "fork"),
            try thread("x", parent: "y"), try thread("y", parent: "x"),
            try thread("k", parent: "c1", extra: #","vibeWorker":{"cli":"fast","name":"k","killed":true}"#),
        ]
        let all = agentDescendants(of: "root", in: threads)
        #expect(all.map(\.thread.id) == ["c1", "g1", "k", "gg"] && all.map(\.depth) == [1, 2, 2, 3])
        let w = try #require(work(threads, [:]))
        // A finished direct child still surfaces its great-grandchild's live work; the killed worker is stopped.
        #expect(w.rows.map(\.id) == ["gg"] && w.rows[0].depth == 3 && w.rows[0].parentId == "g1")
        #expect(agentDescendants(of: "x", in: threads).map(\.thread.id) == ["y"])
    }

    @Test func inputPausedAndBlockedStayObviousAndHealthyRowsCarryNoLabel() throws {
        let threads = [
            root, try thread("run"), try thread("ask", status: "waiting_approval"),
            try thread("park", extra: #","agentPaused":true"#), try thread("held"),
        ]
        let w = try #require(work(threads, [
            "run": loaded([], [try turn("run")]),
            "held": loaded([try request("held", error: "429 rate limit reached")], [try turn("held")]),
        ]))
        #expect(w.rows.map(\.id) == ["ask", "held", "park", "run"])
        #expect(w.rows.map(\.status) == [.waiting, .blocked, .paused, .running])
        #expect(w.rows.map(\.flagged) == [true, true, true, false])
        #expect(w.rows[1].step == "429 rate limit reached" && w.rows[0].step == "Needs your input" && w.rows[2].step == "Paused by you")
        #expect(w.summary == "1 working · 1 needs input · 1 blocked · 1 paused")
        // An intentional interruption sentinel is not a provider failure.
        let steered = try #require(work([root, try thread("s")], ["s": loaded([try request("s", error: "steered")], [try turn("s")])]))
        #expect(steered.rows[0].status == .running)
    }

    @Test func currentFailuresEndAfterBaysLatestMessageAndLatestDispatchOldOnesAreHistory() throws {
        // Alex wrote at 5 and dispatched `old` at 6; wrote again at 40 and dispatched `new` at 41.
        let rootItems = [try owner(5), try dispatch("old", turn: "root-5", at: 6), try dispatch("stale", turn: "root-5", at: 6),
                         try owner(40), try dispatch("new", turn: "root-40", at: 41)]
        let since = try #require(liveWorkSince(parentItems: rootItems, parentTurns: []))
        #expect(since == date(41))
        let first = [try owner(5), try dispatch("old", turn: "root-5", at: 6)]
        #expect(liveWorkSince(parentItems: first, parentTurns: []) == date(6))
        #expect(liveWorkSince(parentItems: [], parentTurns: []) == nil)
        let new = try thread("new", updated: 42)
        // Failed at 20, before the latest dispatch: history, though its snapshot is loaded.
        let stale = try thread("stale", status: "idle", updated: 20)
        let staleState = loaded([], [try turn("stale", "error", start: 7, end: 20, error: "old boom")])
        let healthy = try #require(work([root, new, stale], ["new": loaded([], [try turn("new", start: 41)]), "stale": staleState], since: since, parentItems: rootItems))
        #expect(healthy.rows.map(\.id) == ["new"] && healthy.summary == "1 working")
        // An older child still running from the first dispatch fails late, after the newer dispatch: it stays visible.
        let old = try thread("old", status: "idle", updated: 50)
        let states = ["new": loaded([], [try turn("new", start: 41)]), "stale": staleState,
                      "old": loaded([], [try turn("old", "error", start: 7, end: 50, error: "ssh: timed out")])]
        let w = try #require(work([root, new, stale, old], states, since: since, parentItems: rootItems))
        #expect(w.rows.map(\.id) == ["old", "new"] && w.rows[0].status == .failed && w.rows[0].step == "ssh: timed out")
        #expect(w.summary == "1 working · 1 failed")
        // Healthy work ends: the current failure stays until Alex writes or dispatches again.
        let finished = try thread("new", status: "idle", updated: 60)
        let after = states.merging(["new": loaded([], [try turn("new", "completed", start: 41, end: 60)])]) { $1 }
        let left = try #require(work([root, finished, stale, old], after, since: since, parentItems: rootItems))
        #expect(left.rows.map(\.id) == ["old"] && !left.active)
        let wroteAgain = rootItems + [try owner(70)]
        #expect(work([root, finished, stale, old], after, since: liveWorkSince(parentItems: wroteAgain, parentTurns: []), parentItems: wroteAgain) == nil)
        // With no message or dispatch recorded, a failure cannot be shown as current.
        #expect(work([root, old], states, since: nil) == nil)
    }

    @Test func aReceiptFailureShowsBeforeTheChildLoadsAndTheLatestDispatchHydrates() throws {
        let rootItems = [try owner(40), try dispatch("r", turn: "root-40", at: 41, status: "completed", output: "Agent thread r error: disk full.\n\n(no answer)", ended: 45),
                         try dispatch("ok", turn: "root-40", at: 41, status: "completed", output: "Agent thread ok completed.\n\nShipped", ended: 44)]
        let since = liveWorkSince(parentItems: rootItems, parentTurns: [])
        // Both finished and idle; the core resets to idle after errors, so only the receipt tells them apart.
        let failed = try thread("r", status: "idle", updated: 3)
        let fine = try thread("ok", status: "idle", updated: 3)
        #expect(LiveWork.currentRoots(root: "root", threads: [root, failed, fine], parentItems: rootItems) == ["r", "ok"])
        #expect(Set(LiveWork.candidates(root: "root", threads: [root, failed, fine], parentItems: rootItems, since: since)) == ["r", "ok"])
        let w = try #require(work([root, failed, fine], [:], since: since, parentItems: rootItems))
        #expect(w.rows.map(\.id) == ["r"] && w.rows[0].status == .failed && w.rows[0].step == "disk full")
        #expect(LiveWork.currentRoots(root: "root", threads: [root], parentItems: []) == [])
    }

    @Test func completionRemovesTheStrip() throws {
        let running = try thread("c1")
        #expect(work([root, running], ["c1": loaded([], [try turn("c1")])]) != nil)
        let finished = try thread("c1", status: "idle", updated: 30)
        #expect(work([root, finished], ["c1": loaded([try todo("c1", ["x", "x"])], [try turn("c1", "completed", end: 30)])], since: date(5)) == nil)
        let stopped = try thread("c1", status: "idle", updated: 30)
        #expect(work([root, stopped], ["c1": loaded([], [try turn("c1", "aborted", end: 30)])], since: date(5)) == nil)
        // Idle and not loaded is not proof of anything, so it is not shown as current work either.
        #expect(work([root, finished], [:], since: date(5)) == nil)
        #expect(work([root], [:]) == nil)
    }

    @Test func theDefaultViewNamesNoMachineAndNoAgentNoun() throws {
        let child = try thread("c1")
        let threads = [root, child, try thread("c2"), try thread("c3", status: "waiting_approval")]
        let w = try #require(work(threads, ["c1": loaded([try tool("c1", title: "build")], [try turn("c1")])]))
        let text = ([w.summary] + w.rows.flatMap { [$0.title, $0.step, $0.checklist?.label ?? ""] }).joined(separator: " | ")
        #expect(!text.contains("Agents working") && !text.contains("Agent working") && !text.contains("Subagent:") && !text.contains(" agents"))
        #expect(!text.contains("conn-1") && !text.contains("Windows PC") && !text.contains("Mac"))
        #expect(w.summary == "2 working · 1 needs input")
    }

    @Test func workSummaryCountsStatesOnlyInTheWebOrder() {
        #expect(workSummary([.waiting, .running, .running, .waiting]) == "2 working · 2 need input")
        #expect(workSummary([.unloaded, .stopped, .done, .queued, .failed, .paused, .blocked, .waiting, .running])
                == "1 working · 1 needs input · 1 blocked · 1 paused · 1 failed · 1 queued · 1 finished · 1 stopped · 1 result not loaded")
        #expect(workSummary([.done, .done]) == "2 finished" && workSummary([]) == "")
        #expect([AgentStatus.waiting, .paused, .blocked, .failed, .stopped].allSatisfy { $0.needsAttention })
        #expect(![AgentStatus.running, .done, .queued, .unloaded].contains { $0.needsAttention })
    }

    @Test func diagnosticsComeFromTheStoreAndUnknownStaysUnknown() throws {
        let child = try thread("c1")
        #expect(agentDiagnostics(child, connections: []) == ["Connection not listed", "No project"])
        let connection = try decode(Connection.self, #"{"id":"conn-1","kind":"ssh","name":"Windows PC","settings":{},"health":"ok","lastError":null}"#)
        #expect(agentDiagnostics(child, connections: [connection]) == ["Connection: Windows PC", "No project"])
        let project = try decode(ChatThread.self, #"{"id":"p","title":"p","projectRoot":"/Users/me/app","projectLabel":"app","connectionId":"gone","model":"m","mode":"normal","autonomy":"low","status":"running","updatedAt":"\#(at(2))","usage":null,"parentThreadId":"root","lineageKind":"subagent"}"#)
        #expect(agentDiagnostics(project, connections: [connection]) == ["Connection not listed", "Project: app", "/Users/me/app"])
    }
}

@MainActor struct LiveWorkReconnectTests {
    @Test func reconnectKeepsTheLastRealStepAndAResyncFallsBackToHonestUnknowns() throws {
        let transcript = Transcript(threadId: "c1")
        let snapshot = try decode(ThreadSnapshot.self, #"{"thread":{"id":"c1","title":"Subagent: c1 task","projectRoot":null,"projectLabel":null,"connectionId":"conn-1","model":"m","mode":"normal","autonomy":"low","status":"running","updatedAt":"\#(at(2))","usage":null,"parentThreadId":"root","lineageKind":"subagent"},"turns":[{"id":"c1-0","threadId":"c1","index":0,"status":"running","startedAt":"\#(at(10))"}],"items":[{"kind":"tool_call","id":"todo1","threadId":"c1","turnId":"c1-0","toolCallId":"t","name":"todo","title":"todo","tier":"read","status":"completed","input":{},"content":[],"output":\#(json("Todos (1/2 done):\n1. [x] Read logs\n2. [~] Patch parser")),"error":null,"startedAt":"\#(at(12))","endedAt":"\#(at(12))"}],"pendingApprovals":[],"pendingQuestions":[],"seq":4}"#)
        transcript.applySnapshot(snapshot)
        let child = try thread("c1")
        func strip() -> LiveWork? {
            work([root, child], ["c1": AgentTranscriptState(items: transcript.items, turns: transcript.turns, pending: transcript.pendingRequests, loaded: transcript.phase == .ready)])
        }
        #expect(strip()?.rows.first?.step == "Patch parser" && strip()?.rows.first?.checklist?.label == "1/2 steps completed")
        transcript.prepareForReconnect()
        // The last real snapshot stays visible while reconnecting; nothing is guessed forward.
        #expect(strip()?.rows.first?.step == "Patch parser" && strip()?.rows.first?.checklistKnown == false)
        transcript.reset()
        // The thread list still says it runs, so the row stays, with unknowns until the fresh snapshot loads.
        let row = try #require(strip()?.rows.first)
        #expect(row.status == .running && row.step == "Activity not loaded yet" && row.checklist == nil && !row.checklistKnown)
    }
}
