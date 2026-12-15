import Foundation

// The chat's work strip and Work view: what its agents at any depth are doing, from the thread list and the loaded
// transcripts only. Counts are real; a checklist is steps completed, never time.

/// The strip's header line and the chat header's subtitle, from the live-work rows and the chat's own checklist.
struct WorkStripSummary: Equatable, Sendable {
    /// Agents running now.
    let working: Int
    /// "2 agents working", else the most urgent state: "1 agent needs input", "1 agent failed".
    let title: String
    /// The other states, "1 needs input · 1 failed"; nil when the title says it all.
    let detail: String?
    /// The state the header mark shows.
    let lead: AgentStatus
    /// "3 of 7 steps": the chat's own checklist for its current turn, when it recorded one.
    let steps: String?

    init(work: LiveWork, checklist: AgentChecklist? = nil) {
        let statuses = work.rows.map(\.status)
        working = statuses.filter { $0 == .running }.count
        let lead: AgentStatus = working > 0 ? .running : work.rows.first?.status ?? .running
        self.lead = lead
        let count = statuses.filter { $0 == lead }.count
        title = "\(HomeInbox.agents(count)) \(Self.verb(lead, plural: count != 1))"
        let rest = workSummary(statuses.filter { $0 != lead })
        detail = rest.isEmpty ? nil : rest
        steps = checklist.map(HomeInbox.steps)
    }

    private static func verb(_ status: AgentStatus, plural: Bool) -> String {
        switch status {
        case .running: "working"
        case .waiting: plural ? "need input" : "needs input"
        case .blocked: "blocked"
        case .paused: "paused"
        case .failed: "failed"
        case .queued: "queued"
        case .done: "finished"
        case .stopped: "stopped"
        case .unloaded: "not loaded"
        }
    }

    /// "2 agents working · Pompeii" while agents work; nil otherwise, so the header keeps its usual subtitle.
    static func subtitle(work: LiveWork?, project: String?) -> String? {
        guard let work else { return nil }
        let summary = WorkStripSummary(work: work)
        guard summary.working > 0 else { return nil }
        return [summary.title, project].compactMap(\.self).joined(separator: " · ")
    }
}

/// The chat's own checklist for its current turn, finished or not; nil when that turn recorded none.
func currentChecklist(thread: ChatThread?, items: [Item], turns: [Turn]) -> AgentChecklist? {
    guard let thread, let turn = agentOverviewTurn(thread: thread, turns: turns) else { return nil }
    return AgentChecklist(items: items, turnId: turn.id)
}

/// One agent in the Work view's Agents segment.
struct WorkAgentRow: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    /// The role it was started with (builder, fast_scout…), or a vibe worker's flavor; nil when not recorded.
    let role: String?
    let status: AgentStatus
    /// What it is doing now, or how it ended: "Needs you · approval for bash", "Done · DONE.md written".
    let line: String
    let startedAt: Date?
    let endedAt: Date?
    /// Model requests its latest turn recorded; nil until its transcript loads.
    let requests: Int?
    /// That turn's request budget when it is known: the call's `maxRequests`, else its role's default.
    let requestLimit: Int?
    /// 1 for the chat's own agents, 2 for theirs, and so on.
    let depth: Int

    /// "41/200", "41 requests", or nil before the transcript loads.
    var requestsLabel: String? {
        guard let requests else { return nil }
        if let requestLimit { return "\(requests)/\(requestLimit)" }
        return requests == 1 ? "1 request" : "\(requests) requests"
    }

    /// Budgets the core gives a `task` child per turn when the call names no `maxRequests`.
    static func defaultLimit(role: String) -> Int { role == "fast_scout" ? 100 : 200 }

    /// Every agent under `root` at any depth as a tree: each agent right after the one that started it, siblings in the
    /// order they started, so nesting reads at a glance. `transcript` answers for a thread's loaded items (the parent's
    /// launch calls carry the role); `failed` is the core's own list of agents whose latest turn failed.
    static func rows(root: String, threads: [ChatThread], failed: Set<String> = [],
                     transcript: (String) -> AgentTranscriptState) -> [WorkAgentRow] {
        var launches: [String: (role: String?, limit: Int?)] = [:]
        var parents = Set<String>()
        let all = tree(of: root, in: threads)
        for (thread, _) in all { if let parent = thread.parentThreadId { parents.insert(parent) } }
        for parent in parents {
            let items = transcript(parent).items
            let children = threads.filter { $0.parentThreadId == parent && $0.isSubagent }
            let links = linkAgentChildren(items: items, children: children)
            for case .tool(let call) in items where call.name == "task" {
                guard let child = links[call.id], launches[child] == nil else { continue }
                launches[child] = launch(call)
            }
        }
        return all.map { thread, depth -> WorkAgentRow in
            let state = transcript(thread.id)
            let overview = AgentThreadOverview(thread: thread, items: state.items, turns: state.turns, pending: state.pending)
            let turn = agentOverviewTurn(thread: thread, turns: state.turns)
            var status = overview.status
            if !status.live, failed.contains(thread.id) || thread.status == .error { status = .failed }
            let mine = turn.map { t in state.items.filter { $0.turnId == t.id } } ?? []
            let role = launches[thread.id]?.role ?? thread.vibeWorker?.cli
            let limit = launches[thread.id].flatMap { $0.limit ?? $0.role.map(defaultLimit) }
            let requests = state.loaded ? mine.filter { if case .modelRequest = $0 { true } else { false } }.count : nil
            return WorkAgentRow(
                id: thread.id, title: agentShortTitle(thread), role: role, status: status,
                line: line(status, overview: overview, mine: mine, pending: state.pending, turn: turn, loaded: state.loaded),
                startedAt: turn?.startedAt.flatMap(parseISODate) ?? thread.createdAt.flatMap(parseISODate),
                endedAt: status.live ? nil : turn?.endedAt.flatMap(parseISODate),
                requests: requests, requestLimit: thread.vibeWorker == nil ? limit : nil, depth: depth)
        }
    }

    /// Depth-first, cycle-safe; forks are separate chats and never count.
    private static func tree(of root: String, in threads: [ChatThread]) -> [(thread: ChatThread, depth: Int)] {
        var children: [String: [ChatThread]] = [:]
        for thread in threads where thread.isSubagent {
            if let parent = thread.parentThreadId { children[parent, default: []].append(thread) }
        }
        var seen: Set<String> = [root]
        var out: [(thread: ChatThread, depth: Int)] = []
        func visit(_ parent: String, _ depth: Int) {
            let kids = (children[parent] ?? []).sorted { ($0.createdAt ?? $0.updatedAt, $0.id) < ($1.createdAt ?? $1.updatedAt, $1.id) }
            for kid in kids where seen.insert(kid.id).inserted {
                out.append((kid, depth))
                visit(kid.id, depth + 1)
            }
        }
        visit(root, 1)
        return out
    }

    private static func launch(_ call: ToolCall) -> (role: String?, limit: Int?) {
        guard case .object(let input)? = call.input else { return (nil, nil) }
        var role: String?
        if case .string(let value)? = input["role"], !value.trimmingCharacters(in: .whitespaces).isEmpty { role = value }
        var limit: Int?
        switch input["maxRequests"] {
        case .int(let value)?: limit = value
        case .number(let value)?: limit = Int(value)
        default: break
        }
        return (role, limit)
    }

    private static func line(_ status: AgentStatus, overview: AgentThreadOverview, mine: [Item], pending: [Item], turn: Turn?,
                             loaded: Bool) -> String {
        func first(_ text: String) -> String {
            let line = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1).first.map(String.init) ?? ""
            let flat = line.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            return flat.count > 120 ? String(flat.prefix(119)) + "…" : flat
        }
        switch status {
        case .running:
            return overview.step.map(first) ?? (loaded ? "Working" : "Activity not loaded yet")
        case .waiting:
            switch pending.first {
            case .approval(let request)?: return "Needs you · approval for \(request.toolName)"
            case .question?: return "Needs you · a question"
            default: return "Needs you"
            }
        case .paused:
            return overview.step.map { $0 == "Paused by you" ? $0 : "Paused · \(first($0))" } ?? "Paused by you"
        case .blocked:
            return "Blocked · \(first(overview.step ?? "request error"))"
        case .done:
            let answer = mine.reversed().lazy.compactMap { item -> String? in
                if case .assistant(let text) = item, !text.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { text.text } else { nil }
            }.first
            return answer.map { "Done · \(first($0))" } ?? "Done"
        case .failed:
            return (turn?.error).map { "Failed · \(first($0))" } ?? "Failed"
        case .stopped:
            if let error = turn?.error, isBlockingRequestError(error) { return "Stopped · \(first(error))" }
            return "Stopped"
        case .queued:
            return "Queued"
        case .unloaded:
            return "Result not loaded"
        }
    }
}

/// The Work view's subtitle: "Province · 8 agents · 41m", the clock running from the first agent's start until the
/// last one ends (or now while any is live).
func workSubtitle(title: String, rows: [WorkAgentRow], now: Date = .now) -> String {
    var parts = [title]
    guard !rows.isEmpty else { return title }
    parts.append(HomeInbox.agents(rows.count))
    if let start = rows.compactMap(\.startedAt).min() {
        let live = rows.contains { $0.status.live }
        let end = live ? now : rows.compactMap(\.endedAt).max() ?? now
        parts.append(HomeInbox.compact(max(0, end.timeIntervalSince(start))))
    }
    return parts.joined(separator: " · ")
}
