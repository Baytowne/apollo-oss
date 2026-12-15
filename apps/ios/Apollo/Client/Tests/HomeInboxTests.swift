import Foundation
import Testing
@testable import Apollo

// Home's grouping (Needs you, Working, Recent), its subtitles and times, and the Chats stack it drives. Fixtures follow
// the core's shapes, as in LiveWorkTests.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func date(_ s: Int) -> Date { parseISODate(at(s))! }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private func chat(_ id: String, status: String = "idle", parent: String? = nil, title: String? = nil, project: String? = nil,
                  pinned: Bool = false, updated: Int = 2, created: Int = 1, extra: String = "") throws -> ChatThread {
    let lineage = parent == nil ? "null" : json("subagent")
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":\#(json(title ?? "Chat \(id)")),"projectRoot":\#(project.map { json("D:/Projects/\($0)") } ?? "null"),"projectLabel":\#(project.map(json) ?? "null"),"connectionId":"conn-1","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(created))","updatedAt":"\#(at(updated))","usage":null,"parentThreadId":\#(parent.map(json) ?? "null"),"lineageKind":\#(lineage),"pinned":\#(pinned)\#(extra)}"#)
}

private func turn(_ thread: String, _ status: String = "running", start: Int = 10) throws -> Turn {
    try decode(Turn.self, #"{"id":"\#(thread)-0","threadId":"\#(thread)","index":0,"status":"\#(status)","startedAt":"\#(at(start))","endedAt":null,"error":null}"#)
}

private func todo(_ thread: String, _ marks: [String]) throws -> Item {
    let done = marks.filter { $0 == "x" }.count
    let output = (["Todos (\(done)/\(marks.count) done):"] + marks.enumerated().map { "\($0.offset + 1). [\($0.element)] Step \($0.offset + 1)" }).joined(separator: "\n")
    return try decode(Item.self, #"{"kind":"tool_call","id":"\#(thread)-todo","threadId":"\#(thread)","turnId":"\#(thread)-0","toolCallId":"t","name":"todo","title":"todo","tier":"read","status":"completed","input":{},"content":[],"output":\#(json(output)),"error":null,"startedAt":"\#(at(12))","endedAt":"\#(at(12))"}"#)
}

private func approval(_ thread: String, command: String, at second: Int) throws -> Item {
    try decode(Item.self, #"{"kind":"approval_request","id":"\#(thread)-ap","createdAt":"\#(at(second))","threadId":"\#(thread)","turnId":"\#(thread)-0","requestId":"r1","toolName":"bash","tier":"exec","title":"$ \#(command)","content":[{"type":"terminal","command":\#(json(command)),"output":"","exitCode":null}],"decision":null,"expiresAt":"\#(at(59))"}"#)
}

private func question(_ thread: String, _ text: String, at second: Int) throws -> Item {
    try decode(Item.self, #"{"kind":"question_request","id":"\#(thread)-q","createdAt":"\#(at(second))","threadId":"\#(thread)","turnId":"\#(thread)-0","requestId":"q1","question":\#(json(text)),"options":["A","B"],"answer":null}"#)
}

private func loaded(_ items: [Item] = [], _ turns: [Turn] = [], pending: [Item] = []) -> AgentTranscriptState {
    AgentTranscriptState(items: items, turns: turns, pending: pending, loaded: true)
}

private var utc: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    return calendar
}

private func inbox(_ threads: [ChatThread], query: String = "", _ states: [String: AgentTranscriptState] = [:]) -> HomeInbox {
    HomeInbox.make(threads: threads, query: query, now: date(30), calendar: utc, locale: Locale(identifier: "en_US_POSIX")) {
        states[$0] ?? AgentTranscriptState()
    }
}

struct HomeInboxTests {
    @Test func chatsGroupByWhatTheyNeedAndAgentsNeverList() throws {
        let threads = [
            try chat("ask", status: "waiting_approval", updated: 5),
            try chat("run", status: "running", updated: 9),
            try chat("lead", updated: 8),
            try chat("kid", status: "running", parent: "lead", title: "Subagent: legion-path"),
            try chat("old", updated: 3),
            try chat("pin", pinned: true, updated: 1),
            try chat("chat", status: "running", updated: 20),
        ]
        let home = inbox(threads)
        #expect(home.needsYou.map(\.id) == ["ask"])
        // Newest activity first; an idle chat whose agent works counts as working.
        #expect(home.working.map(\.id) == ["chat", "run", "lead"])
        #expect(home.working.map(\.glyph) == [.run, .run, .agents])
        // Pinned leads Recent with no section of its own; the agent is nowhere.
        #expect(home.recent.map(\.id) == ["pin", "old"] && home.recent[0].pinned)
        #expect(!(home.needsYou + home.working + home.recent).contains { $0.id == "kid" })
        #expect(home.transcriptIds == ["ask", "chat", "run"])
    }

    @Test func needsYouQuotesTheOpenRequestWordForWord() throws {
        let ask = try chat("ask", status: "waiting_approval", updated: 5)
        let approval = inbox([ask], ["ask": loaded(pending: [try approval("ask", command: "git push origin main", at: 4)])]).needsYou[0]
        #expect(approval.subtitle == "Approval · bash: git push origin main" && approval.glyph == .needsYou && approval.since == date(4))
        let asked = inbox([ask], ["ask": loaded(pending: [try question("ask", "Which parts should\nthe sketches cover?", at: 3)])]).needsYou[0]
        #expect(asked.subtitle == "Question · Which parts should the sketches cover?" && asked.since == date(3))
        // Before the transcript arrives it says so plainly, timed from the status change.
        let unknown = inbox([ask]).needsYou[0]
        #expect(unknown.subtitle == "Needs your input" && unknown.since == date(5))
    }

    @Test func anAgentWaitingAtAnyDepthPutsItsChatInNeedsYou() throws {
        let threads = [
            try chat("lead"), try chat("mid", status: "running", parent: "lead"),
            try chat("deep", status: "waiting_approval", parent: "mid", title: "Subagent: torch", updated: 7),
        ]
        let row = try #require(inbox(threads).needsYou.first)
        #expect(row.id == "lead" && row.subtitle == "Agent needs input · torch" && row.since == date(7))
    }

    @Test func theOwnRunShowsItsStepAndRealChecklistCount() throws {
        let run = try chat("run", status: "running")
        let row = inbox([run], ["run": loaded([try todo("run", ["x", "~", " "])], [try turn("run", start: 10)])]).working[0]
        #expect(row.subtitle == "Step 2 · 1 of 3 steps" && row.glyph == .run && row.since == date(10))
        // Its working agents add to the line; unloaded it never guesses a step or a clock.
        let busy = inbox([run, try chat("k", status: "running", parent: "run")]).working[0]
        #expect(busy.subtitle == "Working · 1 agent" && busy.since == nil)
    }

    @Test func agentWorkCountsWorkersAndNamesTheMostRecentOne() throws {
        let threads = [
            try chat("lead", project: "Pompeii"),
            try chat("a", status: "running", parent: "lead", title: "Subagent: legion-path", updated: 6, created: 4),
            try chat("b", status: "running", parent: "a", title: "Subagent: wall-guard", updated: 9, created: 7),
            try chat("c", parent: "lead", title: "Subagent: lines", updated: 12),
            try chat("gone", status: "running", parent: "lead", extra: #","vibeWorker":{"cli":"fast","name":"w","killed":true}"#),
        ]
        let row = try #require(inbox(threads).working.first)
        #expect(row.subtitle == "2 agents · wall-guard" && row.glyph == .agents && row.since == date(4))
    }

    @Test func recentReadsProjectAndDayAndMarksPausedAndFailedChats() throws {
        let threads = [
            try chat("p", project: "Apollo", updated: 2),
            try chat("x", status: "error", updated: 1),
            try chat("held", updated: 0),
            try chat("parked", status: "running", parent: "held", extra: #","agentPaused":true"#),
        ]
        let recent = inbox(threads).recent
        #expect(recent.map(\.subtitle) == ["Apollo · today", "Failed · today", "1 agent paused · today"])
        #expect(recent.map(\.glyph) == [.none, .failed, .paused])
        #expect(recent.allSatisfy { $0.since == nil })
    }

    @Test func searchMatchesTitlesAndProjectsAcrossEverySection() throws {
        let threads = [try chat("a", status: "running", title: "Source tab speed"), try chat("b", title: "Claude resets", project: "Apollo"),
                       try chat("c", title: "GitHub for agents?")]
        #expect(inbox(threads, query: "source").working.map(\.id) == ["a"])
        #expect(inbox(threads, query: "apollo").recent.map(\.id) == ["b"])
        #expect(inbox(threads, query: "nothing here").isEmpty)
    }

    @Test func labelsAreShortAndInBaysCalendar() {
        #expect(HomeInbox.compact(12) == "12s" && HomeInbox.compact(6 * 60 + 59) == "6m" && HomeInbox.compact(-4) == "0s")
        #expect(HomeInbox.compact(2 * 3600) == "2h" && HomeInbox.compact(2 * 3600 + 5 * 60) == "2h 5m" && HomeInbox.compact(3 * 86400) == "3d")
        let now = parseISODate("2026-11-11T09:30:00.000Z")!
        let posix = Locale(identifier: "en_US_POSIX")
        #expect(HomeInbox.day(parseISODate("2026-11-11T01:00:00.000Z")!, now: now, calendar: utc, locale: posix) == "today")
        #expect(HomeInbox.day(parseISODate("2026-11-10T23:00:00.000Z")!, now: now, calendar: utc, locale: posix) == "yesterday")
        #expect(HomeInbox.day(parseISODate("2026-11-09T12:00:00.000Z")!, now: now, calendar: utc, locale: posix) == "Mon")
        #expect(HomeInbox.day(parseISODate("2026-10-03T12:00:00.000Z")!, now: now, calendar: utc, locale: posix) == "Oct 3")
        #expect(HomeInbox.day(parseISODate("2025-10-03T12:00:00.000Z")!, now: now, calendar: utc, locale: posix) == "Oct 3, 2025")
    }
}

struct HomeNavigationTests {
    @Test func openingAChatReplacesWhatIsAboveHomeAndAnAgentPushes() {
        #expect(HomeNavigation.path(current: [], selection: "a", newDraft: false, isAgent: false) == [.chat("a")])
        #expect(HomeNavigation.path(current: [.chat("a")], selection: "b", newDraft: false, isAgent: false) == [.chat("b")])
        #expect(HomeNavigation.path(current: [.newChat], selection: "made", newDraft: false, isAgent: false) == [.chat("made")])
        // An agent opened from its chat stacks, so Back returns to the parent; from Home it stands alone.
        #expect(HomeNavigation.path(current: [.chat("a")], selection: "kid", newDraft: false, isAgent: true) == [.chat("a"), .chat("kid")])
        #expect(HomeNavigation.path(current: [], selection: "kid", newDraft: false, isAgent: true) == [.chat("kid")])
        // "Agent of a" goes back to the chat already on the stack instead of pushing it again.
        #expect(HomeNavigation.path(current: [.chat("a"), .chat("kid"), .chat("deep")], selection: "a", newDraft: false, isAgent: false) == [.chat("a")])
    }

    @Test func noSelectionIsHomeUnlessADraftWasJustStarted() {
        #expect(HomeNavigation.path(current: [.chat("a")], selection: nil, newDraft: false, isAgent: false) == [])
        #expect(HomeNavigation.path(current: [.chat("a")], selection: nil, newDraft: true, isAgent: false) == [.newChat])
        #expect(HomeNavigation.path(current: [.newChat], selection: nil, newDraft: false, isAgent: false) == [.newChat])
        #expect(HomeNavigation.selection(for: []) == nil && HomeNavigation.selection(for: [.newChat]) == nil)
        #expect(HomeNavigation.selection(for: [.chat("a"), .chat("kid")]) == "kid")
    }
}
