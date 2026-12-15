import Foundation

/// The one progress line under a running turn (SPEC: Chat, status line): what the run is doing now, said once, with
/// "N of M steps" from the turn's saved checklist and the elapsed time beside it (never an estimate of time left).
/// It is the running turn's summary line (`TurnWork`, `TurnSummaryView`): its agents and tool calls so far follow, and a
/// tap opens the turn's card live. A docked question or approval turns it into the waiting line.
struct ProgressLine: Equatable, Sendable {
    /// The current step: the checklist's item in progress, else the tool running now, else "Thinking".
    let step: String
    /// The running turn's latest saved checklist, nil when it recorded none.
    let checklist: AgentChecklist?
    /// When the running turn started, for the ticking elapsed time.
    let since: Date?
    /// Tool steps in the running turn that failed.
    let failedSteps: Int
    /// This session's agents that failed during the running turn.
    let failedAgents: Int

    /// `agents`: the session's own agent threads (any depth is fine; only failures since the turn began count).
    init(thread: ChatThread, items: [Item], turns: [Turn], pending: [Item] = [], agents: [ChatThread] = []) {
        let overview = AgentThreadOverview(thread: thread, items: items, turns: turns, pending: pending)
        let turn = turns.filter { $0.status == .running }.max { $0.index < $1.index }
        step = overview.step.map(statusPhrase) ?? "Thinking"
        checklist = overview.checklist
        let since = turn?.startedAt.flatMap(parseISODate)
        self.since = since
        let mine = turn.map { turn in items.filter { $0.turnId == turn.id } } ?? []
        failedSteps = mine.filter { if case .tool(let call) = $0 { call.status == .failed } else { false } }.count
        failedAgents = agents.filter { agent in
            guard agent.status == .error else { return false }
            guard let since, let updated = parseISODate(agent.updatedAt) else { return true }
            return updated >= since
        }.count
    }

    /// "3 of 7 steps", from the checklist the run saved; nil without one.
    var stepsLabel: String? { checklist.map { "\($0.completed) of \($0.total) steps" } }

    /// The line opens into the checklist only when there is one.
    var canExpand: Bool { checklist != nil }

    /// "1 step failed · 2 agents failed", or nil.
    var failureLabel: String? {
        var parts: [String] = []
        if failedSteps > 0 { parts.append(failedSteps == 1 ? "1 step failed" : "\(failedSteps) steps failed") }
        if failedAgents > 0 { parts.append(failedAgents == 1 ? "1 agent failed" : "\(failedAgents) agents failed") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// The line's words without the ticking time: step, steps, failures.
    var words: String { [step, stepsLabel, failureLabel].compactMap(\.self).joined(separator: " · ") }
}
