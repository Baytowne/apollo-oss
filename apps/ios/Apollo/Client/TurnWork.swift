import Foundation

/// One turn's work behind one summary line (variant A, "one summary per turn"): "Worked 6m 41s · 3 agents · 6 files ·
/// 12 tool calls ›". Its tool runs, the agents it started and its saved checklist collapse into this line wherever they
/// fell in the turn, so several work runs still give one line; the owner's words, Apollo's text between the runs, the
/// answer and published artifacts stay in the conversation in order. Opening the line shows one card: agents, files
/// changed, tool calls, the checklist and timing. While the turn runs, the line is the progress line instead.
struct TurnWork: Equatable, Sendable {
    let turnId: String
    /// Ordinary tool calls in the order they ran: agent launches, published artifacts and the saved checklist are apart.
    var calls: [ToolCall] = []
    /// The turn's agent calls, one card row each.
    var agentCalls: [ToolCall] = []
    /// The checklist as the turn's latest saved `todo` left it.
    var checklist: [TodoItem]? = nil
    /// The turn is still running (or waiting on the owner).
    var live = false
    /// When the turn started and, once it finished, how long it took (recorded clocks only).
    var startedAt: Date? = nil
    var duration: TimeInterval? = nil

    /// The card lists this many tool calls before "Show all N".
    static let callCap = 8

    var isEmpty: Bool { calls.isEmpty && agentCalls.isEmpty && checklist == nil }

    /// Files this turn's own calls changed, as the net edit per file (the chat's file chips' rule, for one turn).
    var files: [FileChange] { FileChange.net(calls) }

    // MARK: Failures

    /// A failed call counts as retried when a later call of the same tool succeeded on the same target, where the failed
    /// call names one (a path, a command, a URL, a pattern); a failed call with no target is retried by any later
    /// successful call of that tool. Every failure folds into the card either way; this rule only decides the line's
    /// wording ("1 call failed, retried" against "1 failed call").
    static func isRetried(_ index: Int, in calls: [ToolCall]) -> Bool {
        let failed = calls[index]
        guard failed.status == .failed else { return false }
        let target = target(of: failed)
        return calls[(index + 1)...].contains { later in
            later.status == .completed && later.name == failed.name && (target == nil || Self.target(of: later) == target)
        }
    }

    /// What a call acted on, from the first of its usual input fields; nil when it names none.
    static func target(of call: ToolCall) -> String? {
        guard case .object(let input)? = call.input else { return nil }
        for key in ["path", "file_path", "filePath", "command", "cmd", "url", "pattern", "query"] {
            if case .string(let value)? = input[key], !value.isEmpty { return value }
        }
        return nil
    }

    /// Failed calls a later call retried successfully: in the card, red, and counted on the line.
    var retriedFailures: [ToolCall] {
        calls.indices.filter { Self.isRetried($0, in: calls) }.map { calls[$0] }
    }

    /// Failed calls nothing recovered. They fold into the card like every call; the line counts them in red, so a pile of
    /// failed rows never stays stuck in the transcript.
    var unresolvedFailures: [ToolCall] {
        calls.indices.filter { calls[$0].status == .failed && !Self.isRetried($0, in: calls) }.map { calls[$0] }
    }

    // MARK: The line

    struct Part: Equatable, Sendable {
        let text: String
        /// Red: a failure the card holds.
        var failure = false
    }

    /// The counts after the lead, zero parts left out: agents, files, tool calls, then failures in red.
    var counts: [Part] {
        var parts: [Part] = []
        if !agentCalls.isEmpty { parts.append(Part(text: Self.count(agentCalls.count, "agent"))) }
        let files = files.count
        if files > 0 { parts.append(Part(text: Self.count(files, "file"))) }
        if !calls.isEmpty { parts.append(Part(text: Self.count(calls.count, "tool call"))) }
        let retried = retriedFailures.count
        if retried > 0 { parts.append(Part(text: retried == 1 ? "1 call failed, retried" : "\(retried) calls failed, retried", failure: true)) }
        let standing = unresolvedFailures.count
        if standing > 0 { parts.append(Part(text: Self.count(standing, "failed call"), failure: true)) }
        return parts
    }

    /// A finished turn's lead: "Worked 6m 41s", or "Worked" without a recorded time.
    var lead: String {
        guard let duration, duration >= 1 else { return "Worked" }
        return "Worked \(WorkFold.compact(duration))"
    }

    /// The whole finished line as words: "Worked 6m 41s · 3 agents · 6 files · 12 tool calls".
    var text: String { ([lead] + counts.map(\.text)).joined(separator: " · ") }

    /// The running line's words: the progress line's step, steps and failures, then this turn's agents and calls so far.
    /// Never an estimate of time left.
    func progressWords(_ line: ProgressLine) -> String {
        ([line.step, line.stepsLabel].compactMap(\.self) + counts.map(\.text)).joined(separator: " · ")
    }

    static func count(_ n: Int, _ noun: String) -> String { n == 1 ? "1 \(noun)" : "\(n) \(noun)s" }

    // MARK: The card

    enum Section: Equatable, Sendable {
        case agents([ToolCall])
        case files([FileChange])
        /// `shown`: the first `callCap` unless the owner chose Show all.
        case calls(shown: [ToolCall], total: Int)
        case checklist([TodoItem])
        case timing

        var title: String {
            switch self {
            case .agents: "Agents"
            case .files: "Files changed"
            case .calls: "Tool calls"
            case .checklist: "Checklist"
            case .timing: "Timing"
            }
        }
    }

    /// What a row of the card does when tapped.
    enum Action: Equatable, Sendable {
        /// The agent's session (its call; the view links it to the child thread).
        case openAgent(callId: String)
        /// That file's diff in review, as a file chip did.
        case openDiff(path: String)
        /// The call's own tool card, opened in place.
        case openTool(callId: String)
        case showAllCalls
        /// Every change in review, as the chips' "Review all" did.
        case reviewAll
    }

    /// The card's sections in order, empty ones left out; Timing always ends it.
    func sections(allCalls: Bool) -> [Section] {
        var out: [Section] = []
        if !agentCalls.isEmpty { out.append(.agents(agentCalls)) }
        let files = files
        if !files.isEmpty { out.append(.files(files)) }
        if !calls.isEmpty { out.append(.calls(shown: allCalls ? calls : Array(calls.prefix(Self.callCap)), total: calls.count)) }
        if let checklist, !checklist.isEmpty { out.append(.checklist(checklist)) }
        out.append(.timing)
        return out
    }

    /// Every tappable row of the card, in order, as the view wires them.
    func actions(allCalls: Bool) -> [Action] {
        sections(allCalls: allCalls).flatMap { section -> [Action] in
            switch section {
            case .agents(let calls): return calls.map { .openAgent(callId: $0.id) }
            case .files(let files): return files.map { .openDiff(path: $0.path) } + (files.count > 1 ? [.reviewAll] : [])
            case .calls(let shown, let total): return shown.map { .openTool(callId: $0.id) } + (shown.count < total ? [.showAllCalls] : [])
            case .checklist, .timing: return []
            }
        }
    }

    /// The agents that failed, from their card models: each shows outside the fold as a red one-line notice.
    static func failedAgents(_ models: [AgentCardModel]) -> [AgentCardModel] {
        models.filter { $0.status == .failed }
    }
}

extension FileChange {
    /// Net edits from completed calls' diff content: each path from its first old text to its last new text, unchanged
    /// files left out.
    static func net(_ calls: [ToolCall]) -> [FileChange] {
        var order: [String] = []
        var first: [String: String] = [:]
        var last: [String: String] = [:]
        for call in calls where call.status == .completed {
            for case .diff(let path, let oldText, let newText) in call.content {
                if first[path] == nil {
                    first[path] = oldText
                    order.append(path)
                }
                last[path] = newText
            }
        }
        return order.compactMap { path in
            guard let old = first[path], let new = last[path], old != new else { return nil }
            return FileChange(path: path, oldText: old, newText: new)
        }
    }
}
