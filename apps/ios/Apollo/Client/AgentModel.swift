import Foundation

// What an agent card shows for a parent's `task` / `vibe_*` call and the child thread it ran. Pure mapping from
// recorded items, turns and threads, the same rules as the web client's agentModel.ts; nothing here estimates.

enum AgentStatus: String, Equatable, Sendable {
    case queued, running, waiting, paused, blocked, done, failed, stopped
    /// Idle with no loaded turn: the core resets a thread to idle after an error or abort too, so idle alone never
    /// proves it finished.
    case unloaded

    var label: String {
        switch self {
        case .queued: "Queued"
        case .running: "Running"
        case .waiting: "Needs input"
        case .paused: "Paused"
        case .blocked: "Blocked"
        case .done: "Done"
        case .failed: "Failed"
        case .stopped: "Stopped"
        case .unloaded: "Result not loaded"
        }
    }

    var finished: Bool { self == .done || self == .failed || self == .stopped }
    /// Started and not finished: its clock keeps running whether it works, waits, is parked or is held by an error.
    var live: Bool { self == .running || self == .waiting || self == .paused || self == .blocked }
}

/// An agent's own checklist, read from the durable `todo` receipts of one turn. `Thread.todos` carries no turn, so a
/// list left from an earlier turn never counts; only this turn's latest completed receipt does. Nothing is estimated.
struct AgentChecklist: Equatable, Sendable {
    let items: [TodoItem]

    var completed: Int { items.filter { $0.status == .done }.count }
    var total: Int { items.count }
    /// The item marked in progress, else nil: never a guess at which one is next.
    var current: String? { items.first { $0.status == .inProgress }?.text }
    var label: String { "\(completed)/\(total) steps completed" }
    var accessibilityLabel: String { "\(completed) of \(total) steps completed" }

    /// The turn's checklist, or nil when the turn recorded none (or only an empty list, or a receipt this client
    /// cannot read in full). The latest completed receipt is authoritative: an unreadable one never falls back to an
    /// older list from the same turn, which could be stale.
    init?(items: [Item], turnId: String?) {
        guard let turnId else { return nil }
        for case .tool(let call) in items.reversed() where call.turnId == turnId && call.name == "todo" && call.status == .completed {
            guard let parsed = Self.parse(call.output), !parsed.isEmpty else { return nil }
            self.items = parsed
            return
        }
        return nil
    }

    /// The core's `renderTodos`: "Todos (d/n done):" then one "id. [ |~|x] text" line per item, or
    /// "Todo list is empty.". A receipt whose rows disagree with its own header (truncated, multi-line text) is unread.
    static func parse(_ output: String?) -> [TodoItem]? {
        guard let output else { return nil }
        if output == "Todo list is empty." { return [] }
        var lines = output.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        guard !lines.isEmpty, let header = lines.first?.wholeMatch(of: /Todos \((\d+)\/(\d+) done\):/),
              let done = Int(header.1), let total = Int(header.2) else { return nil }
        lines.removeFirst()
        while lines.last == "" { lines.removeLast() }
        var rows: [TodoItem] = []
        for line in lines {
            guard let row = line.wholeMatch(of: /([^.\s]+)\. \[([ x~])\] (.*)/) else { return nil }
            let status: TodoStatus = row.2 == "x" ? .done : row.2 == "~" ? .inProgress : .pending
            rows.append(TodoItem(id: String(row.1), text: String(row.3), status: status))
        }
        guard rows.count == total, rows.filter({ $0.status == .done }).count == done else { return nil }
        return rows
    }
}

/// The latest recorded instant in one turn's items (and the turn's own start and end): never a prior turn's activity
/// or a configuration edit.
func lastAgentActivity(items: [Item], turn: Turn?) -> Date? {
    var stamps: [String?] = [turn?.startedAt, turn?.endedAt]
    for item in items {
        switch item {
        case .user(let m): stamps.append(m.createdAt)
        case .assistant(let a), .reasoning(let a): stamps.append(a.createdAt)
        case .tool(let c): stamps += [c.startedAt, c.endedAt]
        case .modelRequest(let r): stamps += [r.startedAt, r.firstTokenAt, r.endedAt]
        case .approval(let r): stamps.append(r.createdAt)
        case .question(let q): stamps.append(q.createdAt)
        default: break
        }
    }
    return stamps.compactMap { $0.flatMap(parseISODate) }.max()
}

/// "Last activity 42s ago", "6m ago", "2h 5m ago", "3d ago": how long since the turn recorded anything.
func lastActivityLabel(_ seconds: TimeInterval) -> String {
    let whole = max(0, Int(seconds.rounded()))
    let ago = whole < 60 ? "\(whole)s" : whole < 3600 ? "\(whole / 60)m" : whole < 86400 ? "\(whole / 3600)h \(whole % 3600 / 60)m" : "\(whole / 86400)d"
    return "Last activity \(ago) ago"
}

/// A request error that holds an agent up. The core records an intentional interruption with these exact sentinels
/// (`aborted`, `paused`, `steered`); they are not provider failures.
func isBlockingRequestError(_ error: String?) -> Bool {
    guard let error, !error.isEmpty else { return false }
    return !["aborted", "paused", "steered"].contains(error)
}

/// The turn's latest request ended in a blocking error and no tool is still going.
private func heldByRequestError(_ mine: [Item]) -> ModelRequest? {
    let request = mine.reversed().compactMap { item -> ModelRequest? in if case .modelRequest(let r) = item { r } else { nil } }.first
    let toolGoing = mine.contains { if case .tool(let c) = $0 { c.status == .inProgress || c.status == .pending } else { false } }
    guard let request, request.endedAt != nil, isBlockingRequestError(request.error), !toolGoing else { return nil }
    return request
}

/// Refines a live agent from its child thread: an error on its turn fails it, an open owner request makes it wait,
/// `agentPaused` parks it, and a request that ended in an error with no tool still going holds it as blocked (a rate
/// limit or provider error between retries). Thread-wide state counts only while `turn` is the child's latest turn.
private func refine(_ status: AgentStatus, child: ChatThread?, turn: Turn?, turns: [Turn], mine: [Item], pending: [Item]) -> AgentStatus {
    guard status == .running || status == .queued, let child else { return status }
    let latest = turns.max { $0.index < $1.index }
    let current = turn == nil || latest?.id == turn?.id
    let asks = pending.contains { item in turn == nil || item.turnId == turn?.id }
    if turn?.status == .error || (current && child.status == .error) { return .failed }
    if current && (child.status == .waitingApproval || asks) { return .waiting }
    if current && child.agentPaused == true { return .paused }
    guard status == .running else { return status }
    return heldByRequestError(mine) != nil ? .blocked : status
}

enum AgentCallKind: Equatable, Sendable {
    case task, spawn, followUp, wait
}

/// Tool calls that run (or address) a subagent: shown as agent cards, never folded into a run.
let agentToolNames: Set<String> = ["task", "vibe_spawn", "vibe_send", "vibe_wait"]

extension ToolCall {
    var isAgentCall: Bool { agentToolNames.contains(name) }
}

private func field(_ value: JSONValue?, _ key: String) -> JSONValue? {
    guard case .object(let object)? = value else { return nil }
    return object[key]
}

private func text(_ value: JSONValue?) -> String? {
    guard case .string(let s)? = value, !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
    return s
}

private func firstLine(_ s: String, max: Int = 90) -> String {
    let line = s.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
    let flat = line.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return flat.count > max ? String(flat.prefix(max - 1)) + "…" : flat
}

/// The head line the core writes for a `task` result: "Agent thread <id> <status>[: <why>]." (older cores wrote
/// "Subagent thread"). Both stay readable so cards in older transcripts keep their links.
struct TaskResultHead: Equatable, Sendable {
    let threadId: String
    let status: String
    let reason: String?

    static let prefixes = ["Agent thread ", "Subagent thread "]

    init?(_ output: String?) {
        guard let output, let prefix = Self.prefixes.first(where: { output.hasPrefix($0) }) else { return nil }
        let head = output.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
        let rest = head.dropFirst(prefix.count)
        let words = rest.split(separator: " ", maxSplits: 2, omittingEmptySubsequences: true)
        guard words.count >= 2 else { return nil }
        threadId = String(words[0])
        let word = String(words[1])
        status = word.trimmingCharacters(in: CharacterSet(charactersIn: ".:"))
        if word.hasSuffix(":"), words.count == 3 {
            var why = String(words[2]).trimmingCharacters(in: .whitespaces)
            if why.hasSuffix(".") { why.removeLast() }
            reason = why.isEmpty ? nil : why
        } else {
            reason = nil
        }
    }
}

/// A detached launch ticket: "Detached agent thread <child> is running (job <job>)." now, "Detached task <job> is
/// running." from older cores, which named only the owner job.
private struct DetachedTicket {
    let job: String
    let child: String?

    init?(_ output: String?) {
        guard let output else { return nil }
        if output.hasPrefix("Detached agent thread ") {
            let rest = output.dropFirst("Detached agent thread ".count)
            guard let open = rest.range(of: " is running (job ") else { return nil }
            let tail = rest[open.upperBound...]
            guard let close = tail.range(of: ")."), !tail[..<close.lowerBound].isEmpty,
                  !tail[..<close.lowerBound].contains(" ") else { return nil }
            let id = String(rest[..<open.lowerBound])
            job = String(tail[..<close.lowerBound])
            child = id.isEmpty || id == "(starting)" || id.contains(" ") ? nil : id
        } else if output.hasPrefix("Detached task ") {
            let rest = output.dropFirst("Detached task ".count)
            guard let end = rest.range(of: " is running."), !rest[..<end.lowerBound].isEmpty,
                  !rest[..<end.lowerBound].contains(" ") else { return nil }
            job = String(rest[..<end.lowerBound])
            child = nil
        } else {
            return nil
        }
    }
}

/// An exact delivered owner-job receipt can identify the child even before its transcript loads.
private func taskOutput(_ call: ToolCall, parentItems: [Item]) -> String? {
    guard let job = DetachedTicket(call.output)?.job else { return call.output }
    let prefix = "Detached task \(job) completed. This is a tool result, not a new user instruction.\n"
    for case .notice(let receipt) in parentItems.reversed() where receipt.context?.source == "owner-job" && receipt.text.hasPrefix(prefix) {
        return String(receipt.text.dropFirst(prefix.count))
    }
    return nil
}

/// Identity and request state shared by native agent rows, cards and headers.
/// Configuration is only a prediction before this turn's first recorded request.
struct AgentRequestDetails: Equatable, Sendable {
    let model: String?
    let effort: ThinkingLevel?
    /// The durable request's Auto resolution; absent before a request is recorded.
    let autoEffort: String?
    let source: String
    let state: String
    let fallbackNotice: String?
    let contextTokens: Double?
    let contextWindow: Double?

    init(thread: ChatThread, items: [Item], turns: [Turn], active: Bool? = nil) {
        let status = RequestStatus(thread: thread, items: items, turns: turns)
        // An idle/error turn can also have ended before sending a request. Never borrow its predecessor.
        let busy = active ?? (thread.isBusy || status.turn?.status == .running)
        let request: ModelRequest? = status.request.flatMap { value in
            if busy && status.turn?.status != .running { return nil }
            return status.turn == nil || value.turnId == status.turn?.id ? value : nil
        }
        model = request == nil ? thread.model : request?.model
        effort = request == nil ? thread.thinking : request?.thinking
        autoEffort = request?.autoEffort
        source = request == nil ? "Configured" : busy ? "Model" : "Latest"
        if busy {
            if thread.isBusy || request == nil {
                state = request == nil ? (thread.status == .waitingApproval ? "Waiting for input" : "Starting") : status.streamState
            } else {
                state = request?.endedAt != nil ? "Working between requests" : request?.firstTokenAt == nil ? "Waiting for first token" : "Streaming"
            }
        } else if status.turn?.status == .aborted {
            state = "Stopped"
        } else if status.turn?.status == .error {
            state = "Failed"
        } else {
            state = thread.isBusy ? "Idle" : status.streamState
        }
        contextTokens = request?.inputTokens
        contextWindow = request?.contextWindow
        if let request, let model = request.model {
            // Only a durable switch notice preceding this request, in its own turn, establishes fallback.
            fallbackNotice = items.prefix { $0.id != request.id }.reversed().compactMap { item -> String? in
                guard case .notice(let notice) = item, notice.turnId == request.turnId,
                      notice.level == .warning, notice.text.hasPrefix("Provider fallback:"), notice.text.contains("→ \(model) (effort: \(request.thinking?.rawValue ?? "auto"));") else { return nil }
                return notice.text
            }.first
        } else {
            fallbackNotice = nil
        }
    }

    var label: String {
        let name = model?.split(separator: "/").last.map(String.init) ?? "Unknown model"
        return line(name)
    }
    var help: String { [line(model ?? "Unknown model"), fallbackNotice].compactMap(\.self).joined(separator: ". ") }
    var effortLabel: String {
        switch autoEffort {
        case "adaptive": "Auto · adaptive (≤ high)"
        case "picked": effort.flatMap { $0 == .auto ? nil : "Auto → \($0.label)" } ?? "Auto · level not recorded"
        default: effort?.label ?? "Effort not recorded"
        }
    }
    private func line(_ name: String) -> String {
        ["\(source): \(name)", effort == .auto && autoEffort == nil ? nil : effortLabel, fallbackNotice == nil ? nil : "Fallback"]
            .compactMap(\.self).joined(separator: " · ")
    }
}

/// The worker session name a vibe call addresses.
private func sessionOf(_ call: ToolCall) -> String? {
    switch call.name {
    case "vibe_spawn":
        guard let output = call.output, output.hasPrefix("Spawned ") else { return nil }
        let parts = output.split(separator: "`", maxSplits: 2, omittingEmptySubsequences: false)
        return parts.count >= 2 ? String(parts[1]) : nil
    case "vibe_send":
        return text(field(call.input, "session"))
    case "vibe_wait":
        guard case .array(let list)? = field(call.input, "sessions") else { return nil }
        let names = list.compactMap { value -> String? in if case .string(let s) = value { s } else { nil } }
        return names.count == 1 ? names[0] : nil
    default:
        return nil
    }
}

private func date(_ iso: String?) -> Date? { iso.flatMap(parseISODate) }

/// The child a task call names: its result head, else its launch ticket.
private func namedChild(_ call: ToolCall, parentItems: [Item]) -> String? {
    TaskResultHead(taskOutput(call, parentItems: parentItems))?.threadId ?? DetachedTicket(call.output)?.child
}

/// The child each agent call ran, keyed by call id: a `task` from the child its output names, else the oldest
/// unclaimed child started after it; a vibe call by its worker session name. A failed or denied task that names no
/// child never launched one, so it claims nothing.
func linkAgentChildren(items: [Item], children: [ChatThread]) -> [String: String] {
    let ordered = children.sorted { ($0.createdAt ?? $0.updatedAt) < ($1.createdAt ?? $1.updatedAt) }
    var links: [String: String] = [:]
    var claimed = Set(items.compactMap { item -> String? in
        guard case .tool(let call) = item, call.name == "task" else { return nil }
        return namedChild(call, parentItems: items)
    })
    for case .tool(let call) in items where call.isAgentCall {
        var id: String?
        let after = (date(call.startedAt) ?? .distantPast).addingTimeInterval(-1)
        let unclaimed = { (vibe: Bool) in
            ordered.first { child in
                (child.vibeWorker != nil) == vibe && !claimed.contains(child.id) && (date(child.createdAt).map { $0 >= after } ?? true)
            }?.id
        }
        if call.name == "task" {
            let launched = call.status != .failed && call.status != .denied
            id = namedChild(call, parentItems: items) ?? (launched ? unclaimed(false) : nil)
        } else if let name = sessionOf(call) {
            id = ordered.first { $0.vibeWorker?.name == name }?.id
        } else if call.name == "vibe_spawn" {
            id = unclaimed(true)
        }
        guard let id else { continue }
        links[call.id] = id
        if call.name == "task" || call.name == "vibe_spawn" { claimed.insert(id) }
    }
    return links
}

struct AgentCardModel: Equatable, Sendable {
    var title: String
    /// What the agent was asked; nil for `vibe_wait`.
    var prompt: String?
    var status: AgentStatus
    /// Present tense while it works: its latest tool call, "Thinking…", or the input it waits on.
    var step: String?
    var result: String?
    var tokens: Double?
    /// Tool calls the child made for this call; nil before its items are known.
    var tools: Int?
    var startedAt: Date?
    var endedAt: Date?
    var steps: [ToolCall]
    var flavor: String?
    var kind: AgentCallKind
    var childId: String?
    var request: AgentRequestDetails?
    var cost: Double?
    /// This call's own turn's checklist; nil when that turn recorded none.
    var checklist: AgentChecklist? = nil
    /// Latest recorded instant in this call's turn.
    var lastActivityAt: Date? = nil
    /// Whether the child's items are known, so a missing checklist means none was recorded rather than not loaded.
    var checklistKnown = false

    /// `items`/`turns` are the child's transcript; `loaded` says whether its snapshot arrived. `pending` is the child's
    /// open approvals and questions (`Transcript.pendingRequests`).
    static func make(call: ToolCall, child: ChatThread?, childId: String?, items: [Item], turns: [Turn], loaded: Bool, parentItems: [Item] = [],
                     pending: [Item] = []) -> AgentCardModel {
        let kind: AgentCallKind = switch call.name {
        case "task": .task
        case "vibe_spawn": .spawn
        case "vibe_send": .followUp
        default: .wait
        }
        let input = call.input
        let flavor = child?.vibeWorker?.cli ?? text(field(input, "cli"))
        let prompt: String? = switch kind {
        case .task: text(field(input, "task"))
        case .spawn: text(field(input, "prompt"))
        case .followUp: text(field(input, "message"))
        case .wait: nil
        }
        let worker = child?.vibeWorker?.name ?? text(field(input, "name")) ?? sessionOf(call)
        let title: String = switch kind {
        case .task: text(field(input, "title"))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? prompt.map { firstLine($0) } ?? "Subagent"
        case .wait: "Waiting on \(worker ?? "workers")"
        case .spawn, .followUp: worker ?? prompt.map { firstLine($0) } ?? "Worker"
        }

        // The child's share of this call: all of it for `task`, the turn this call started for a vibe call.
        let callStart = date(call.startedAt)
        let ticket = kind == .task ? DetachedTicket(call.output) : nil
        let detached = ticket != nil
        let output = kind == .task ? taskOutput(call, parentItems: parentItems) : call.output
        let receipt = TaskResultHead(output)
        let turn: Turn? = kind == .task ? turns.first { $0.index == 0 } : (kind == .spawn || kind == .followUp) && child != nil
            ? turns.sorted { $0.index < $1.index }.first { t in
                guard let start = date(t.startedAt), let callStart else { return true }
                return start >= callStart.addingTimeInterval(-1)
            }
            : nil
        let mine: [Item] = child == nil ? [] : turn.map { t in items.filter { $0.turnId == t.id } } ?? []
        let steps = mine.compactMap { item -> ToolCall? in if case .tool(let c) = item { c } else { nil } }
        let known = child != nil && (loaded || !mine.isEmpty)

        var status: AgentStatus
        // A delivered receipt means the job settled, so it never reads as running again, child snapshot or not.
        let delivered = detached && output != nil
        if detached, output?.hasPrefix("Detached task failed") == true {
            status = .failed
        } else if detached, output?.hasPrefix("Apollo restarted while this agent was running") == true {
            status = .stopped
        } else if detached, let receipt {
            switch receipt.status {
            case "completed": status = .done
            case "error": status = .failed
            case "aborted": status = .stopped
            default: status = .running
            }
        } else if detached {
            switch turn?.status {
            case .completed: status = .done
            case .error: status = .failed
            case .aborted: status = .stopped
            case .running, nil: status = delivered ? .done : .running
            }
        } else if kind == .task || kind == .wait {
            let head = TaskResultHead(call.output)?.status
            switch call.status {
            case .pending: status = child.map { $0.status != .idle } == true ? .running : .queued
            case .inProgress: status = .running
            // The result's own head (and an errored turn) outranks the tool call merely having returned.
            case .completed: status = head == "error" || turn?.status == .error ? .failed : head == "aborted" ? .stopped : .done
            case .denied: status = .stopped
            case .failed: status = head == "aborted" ? .stopped : .failed
            }
        } else if call.status == .failed {
            status = .failed
        } else if call.status == .denied {
            status = .stopped
        } else if call.status == .pending {
            status = .queued
        } else if let turn {
            switch turn.status {
            case .running: status = child?.vibeWorker?.killed == true ? .stopped : .running
            case .completed: status = .done
            case .aborted: status = .stopped
            case .error: status = .failed
            }
        } else if child?.vibeWorker?.killed == true {
            status = .stopped
        } else if let child, child.status != .idle {
            status = .running
        } else {
            status = known ? .done : .running
        }

        status = refine(status, child: child, turn: turn, turns: turns, mine: mine, pending: pending)
        let checklist = AgentChecklist(items: mine, turnId: turn?.id)

        var result: String?
        if (kind == .task && (!detached || output != nil)) || kind == .wait {
            if let output, call.status != .inProgress, call.status != .pending {
                var body = output
                if kind == .task, TaskResultHead(output) != nil {
                    body = output.split(separator: "\n", maxSplits: 1, omittingEmptySubsequences: false).dropFirst().first.map(String.init) ?? ""
                    // Current cores put "Role: …" right after the head; it is shown on the card's model line instead.
                    let rest = body.drop { $0 == "\n" }
                    if rest.hasPrefix("Role:") { body = String(rest.drop { $0 != "\n" }) }
                }
                let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
                result = trimmed.isEmpty || trimmed == "(no answer)" ? nil : trimmed
            }
            if result == nil, status != .done { result = receipt?.reason ?? call.error }
        } else if status.finished {
            for case .assistant(let answer) in mine.reversed() where !answer.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                result = answer.text.trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
            if result == nil { result = turn?.error ?? (call.status == .failed ? call.output ?? call.error : nil) }
        }

        var step: String?
        let latestRequest = mine.reversed().compactMap { item -> ModelRequest? in if case .modelRequest(let r) = item { r } else { nil } }.first
        switch status {
        case .running:
            let active = steps.last { $0.status == .inProgress || $0.status == .pending }
            let update = mine.reversed().compactMap { item -> String? in if case .assistant(let a) = item, !a.text.isEmpty { a.text } else { nil } }.first
            step = checklist?.current ?? active.map { $0.title.isEmpty ? $0.name : $0.title }
                ?? (kind == .wait ? "Waiting for a turn to finish" : latestRequest?.endedAt == nil && latestRequest != nil ? "Generating a response"
                    : update.map { "Latest update: \($0)" } ?? (known ? "No activity recorded yet" : "Activity not loaded yet"))
        case .waiting: step = "Needs your input"
        case .paused: step = checklist?.current ?? "Paused by you"
        case .blocked: step = latestRequest?.error ?? "Blocked"
        case .queued: step = call.status == .pending ? "Waiting to start" : nil
        case .failed: step = result == nil ? (turn?.error ?? call.error) : nil
        case .done, .stopped, .unloaded: step = nil
        }

        var requestTokens: Double?
        for case .modelRequest(let r) in mine where r.inputTokens != nil || r.outputTokens != nil {
            requestTokens = (requestTokens ?? 0) + (r.inputTokens ?? 0) + (r.outputTokens ?? 0)
        }
        let started = status == .queued ? nil : (kind == .task && !detached ? callStart : turn.flatMap { date($0.startedAt) } ?? callStart)
        let ended = status.finished ? (kind == .task && !detached ? date(call.endedAt) : turn.flatMap { date($0.endedAt) } ?? (detached ? nil : date(call.endedAt))) : nil
        let costs = mine.compactMap { item -> Double? in if case .modelRequest(let r) = item { r.costUsd } else { nil } }
        // A task's card stays tied to its first turn even if the child later receives a follow-up.
        let requestTurns = turn.map { [$0] } ?? turns
        let request = child.map { AgentRequestDetails(thread: $0, items: mine, turns: requestTurns, active: turn.map { $0.status == .running } ?? status.live) }

        return AgentCardModel(
            title: title, prompt: prompt, status: status, step: step, result: result, tokens: requestTokens,
            tools: known && kind != .wait ? steps.count : nil, startedAt: started, endedAt: ended, steps: steps,
            flavor: flavor, kind: kind, childId: child?.id ?? childId ?? receipt?.threadId ?? ticket?.child,
            request: request, cost: costs.isEmpty ? nil : costs.reduce(0, +), checklist: checklist,
            lastActivityAt: lastAgentActivity(items: mine, turn: turn), checklistKnown: child != nil && loaded
        )
    }
}

/// "8 agents · 3 finished · 4 working · 1 blocked": every state present, as the web client words it. An owner card
/// and a request error both hold an agent up, so they count together as blocked here; each row keeps its own label.
func agentGroupSummary(_ statuses: [AgentStatus], noun: (one: String, many: String) = ("agent", "agents")) -> String {
    var parts = ["\(statuses.count) \(statuses.count == 1 ? noun.one : noun.many)"]
    let order: [([AgentStatus], String)] = [
        ([.done], "finished"), ([.running], "working"), ([.waiting, .blocked], "blocked"), ([.paused], "paused"),
        ([.failed], "failed"), ([.stopped], "stopped"), ([.queued], "queued"), ([.unloaded], "result not loaded"),
    ]
    for (group, label) in order {
        let count = statuses.filter(group.contains).count
        if count > 0 { parts.append("\(count) \(label)") }
    }
    return parts.joined(separator: " · ")
}

/// Every agent nested under `roots` (their own subagents at any depth, each once, cycle-safe), summarised like a group:
/// "2 nested · 1 working · 1 failed". Forks are separate chats and never count. Finished and failed descendants stay
/// in the count; one whose result is not loaded says so instead of reading as finished. Nil with none nested.
func nestedAgentSummary(under roots: [String], in threads: [ChatThread], status: (ChatThread) -> AgentStatus) -> String? {
    var children: [String: [ChatThread]] = [:]
    for thread in threads where thread.isSubagent {
        if let parent = thread.parentThreadId { children[parent, default: []].append(thread) }
    }
    var seen = Set(roots)
    var stack = roots.flatMap { children[$0] ?? [] }
    var statuses: [AgentStatus] = []
    while let agent = stack.popLast() {
        guard seen.insert(agent.id).inserted else { continue }
        stack += children[agent.id] ?? []
        statuses.append(status(agent))
    }
    return statuses.isEmpty ? nil : agentGroupSummary(statuses, noun: ("nested", "nested"))
}

/// What a chat's own agents at any depth (task subagents, background jobs, vibe workers) are doing, folded from each
/// agent thread's live status, so a chat whose turn has ended still shows the work it started. Forks are separate chats
/// and never count; a killed vibe worker is finished. The chat's own status is never changed.
struct AgentsSummary: Equatable, Sendable {
    enum State: Equatable, Sendable { case waiting, working, paused }
    let state: State
    let count: Int

    var label: String {
        switch state {
        case .waiting: count == 1 ? "Agent needs input" : "Agents need input"
        case .working: count == 1 ? "Agent working" : "Agents working"
        case .paused: count == 1 ? "Agent paused" : "Agents paused"
        }
    }

    /// Chats with nothing waiting, working or paused are absent.
    static func all(in threads: [ChatThread]) -> [String: AgentsSummary] {
        var children: [String: [ChatThread]] = [:]
        for thread in threads where thread.isSubagent {
            if let parent = thread.parentThreadId { children[parent, default: []].append(thread) }
        }
        var result: [String: AgentsSummary] = [:]
        for (parent, direct) in children {
            var waiting = 0, working = 0, paused = 0
            var seen: Set<String> = [parent]
            var stack = direct
            while let agent = stack.popLast() {
                guard seen.insert(agent.id).inserted else { continue }
                stack += children[agent.id] ?? []
                if agent.vibeWorker?.killed == true { continue }
                // An owner card outranks a pause: the card is still waiting either way.
                if agent.status == .waitingApproval { waiting += 1 }
                else if agent.agentPaused == true { paused += 1 }
                else if agent.status == .running { working += 1 }
            }
            if waiting > 0 { result[parent] = AgentsSummary(state: .waiting, count: waiting) }
            else if working > 0 { result[parent] = AgentsSummary(state: .working, count: working) }
            else if paused > 0 { result[parent] = AgentsSummary(state: .paused, count: paused) }
        }
        return result
    }
}

/// A thread's status in the agent vocabulary, for the agent screen's header and the agents list. An error outranks an
/// owner card, which outranks a pause; a request that ended in an error while the turn still runs reads as blocked.
func agentStatus(of thread: ChatThread, lastTurn: Turn?, items: [Item] = [], pending: [Item] = []) -> AgentStatus {
    if thread.vibeWorker?.killed == true { return .stopped }
    // A busy thread whose latest known turn ended before the thread last changed is starting its next turn: the old
    // turn's error and activity are not this run's.
    let starting = thread.isBusy && lastTurn?.endedAt != nil
        && (parseISODate(thread.updatedAt) ?? .distantPast) > (lastTurn?.endedAt.flatMap(parseISODate) ?? .distantFuture)
    if thread.status == .error || (!starting && lastTurn?.status == .error) { return .failed }
    if thread.isBusy || lastTurn?.status == .running {
        if thread.status == .waitingApproval || pending.contains(where: { lastTurn == nil || $0.turnId == lastTurn?.id }) { return .waiting }
        if thread.agentPaused == true { return .paused }
        let mine = starting ? [] : lastTurn.map { turn in items.filter { $0.turnId == turn.id } } ?? []
        return heldByRequestError(mine) != nil ? .blocked : .running
    }
    switch lastTurn?.status {
    case .aborted: return .stopped
    case .completed: return .done
    default: return .unloaded
    }
}

/// A child thread's overview for its list row and header: status, its latest turn's checklist and activity, and the
/// step it is on. All from recorded items; a list from an earlier turn is not this turn's progress.
/// Thread metadata can announce a new run before its transcript loads. Its ended predecessor is not current progress.
func agentOverviewTurn(thread: ChatThread, turns: [Turn]) -> Turn? {
    let latest = turns.max { $0.index < $1.index }
    if thread.isBusy, let ended = latest?.endedAt.flatMap(parseISODate),
       let updated = parseISODate(thread.updatedAt), updated > ended { return nil }
    return latest
}

struct AgentThreadOverview: Equatable, Sendable {
    let status: AgentStatus
    let checklist: AgentChecklist?
    let lastActivityAt: Date?
    let step: String?

    init(thread: ChatThread, items: [Item], turns: [Turn], pending: [Item] = []) {
        let latest = agentOverviewTurn(thread: thread, turns: turns)
        let mine = latest.map { turn in items.filter { $0.turnId == turn.id } } ?? []
        status = agentStatus(of: thread, lastTurn: latest, items: items, pending: pending)
        checklist = AgentChecklist(items: mine, turnId: latest?.id)
        lastActivityAt = lastAgentActivity(items: mine, turn: latest)
        let request = mine.reversed().compactMap { item -> ModelRequest? in if case .modelRequest(let r) = item { r } else { nil } }.first
        let held = heldByRequestError(mine)
        let active = mine.reversed().compactMap { item -> ToolCall? in
            if case .tool(let c) = item, c.status == .inProgress || c.status == .pending { c } else { nil }
        }.first
        switch status {
        case .running: step = checklist?.current ?? active.map { $0.title.isEmpty ? $0.name : $0.title }
            ?? (request != nil && request?.endedAt == nil ? "Generating a response" : nil)
        case .waiting: step = "Needs your input"
        case .paused: step = checklist?.current ?? "Paused by you"
        case .blocked: step = held?.error ?? "Blocked"
        case .failed: step = latest?.error
        case .queued, .done, .stopped, .unloaded: step = nil
        }
    }
}

extension AgentCardModel {
    /// The compact row's one line about now: the current step, else how it ended. A failure or stop names its recorded
    /// reason when there is one.
    var overview: String {
        if let step { return firstLine(step, max: 120) }
        switch status {
        case .done: return "Finished"
        case .failed: return result.map { firstLine($0, max: 120) } ?? "Agent failed"
        case .stopped: return result.map { firstLine($0, max: 120) } ?? "Stopped"
        default: return status.label
        }
    }
}

// MARK: - Live work strip

/// One agent thread's transcript as the live-work strip reads it; `loaded` says its snapshot arrived.
struct AgentTranscriptState: Sendable {
    var items: [Item] = []
    var turns: [Turn] = []
    var pending: [Item] = []
    var loaded = false
}

/// Every subagent under `root` at any depth, each once (cycle-safe), parents before their children. Forks are separate
/// chats: neither they nor anything started under them count.
func agentDescendants(of root: String, in threads: [ChatThread]) -> [(thread: ChatThread, depth: Int)] {
    var children: [String: [ChatThread]] = [:]
    for thread in threads where thread.isSubagent {
        if let parent = thread.parentThreadId { children[parent, default: []].append(thread) }
    }
    var seen: Set<String> = [root]
    var out: [(thread: ChatThread, depth: Int)] = []
    var level = [root]
    var depth = 1
    while !level.isEmpty {
        var next: [String] = []
        for parent in level {
            let kids = (children[parent] ?? []).sorted { ($0.createdAt ?? $0.updatedAt, $0.id) < ($1.createdAt ?? $1.updatedAt, $1.id) }
            for kid in kids where seen.insert(kid.id).inserted {
                out.append((kid, depth))
                next.append(kid.id)
            }
        }
        level = next
        depth += 1
    }
    return out
}

/// Strips the core's default "Subagent: " title prefix; the strip already says these are agents.
func agentShortTitle(_ thread: ChatThread) -> String {
    let title = thread.displayTitle
    guard title.hasPrefix("Subagent: ") else { return title }
    let rest = title.dropFirst("Subagent: ".count).trimmingCharacters(in: .whitespaces)
    return rest.isEmpty ? title : rest
}

/// "2 working · 1 needs input": counts by state only, worded and ordered like the web client's `workSummary`. No agent
/// noun; the surface already says these are agents.
func workSummary(_ statuses: [AgentStatus]) -> String {
    let order: [(AgentStatus, String)] = [
        (.running, "working"), (.waiting, "needs input"), (.blocked, "blocked"), (.paused, "paused"), (.failed, "failed"),
        (.queued, "queued"), (.done, "finished"), (.stopped, "stopped"), (.unloaded, "result not loaded"),
    ]
    return order.compactMap { status, label in
        let count = statuses.filter { $0 == status }.count
        guard count > 0 else { return nil }
        return "\(count) \(status == .waiting && count > 1 ? "need input" : label)"
    }.joined(separator: " · ")
}

extension AgentStatus {
    /// States that need the owner or went wrong carry a badge; healthy, finished and unloaded rows do not.
    var needsAttention: Bool { self == .waiting || self == .paused || self == .blocked || self == .failed || self == .stopped }
}

struct LiveWorkRow: Identifiable, Equatable, Sendable {
    let id: String
    let parentId: String?
    let title: String
    let status: AgentStatus
    /// The real current step: the checklist item in progress, else the active tool, else the latest recorded activity.
    let step: String
    let checklist: AgentChecklist?
    /// The transcript loaded, so a missing checklist means none was recorded.
    let checklistKnown: Bool
    let depth: Int
    let startedAt: Date?
    let lastActivityAt: Date?
    /// Healthy work carries no state label; anything that needs the owner or went wrong does.
    var flagged: Bool { status != .running }
}

/// The parent chat's agent calls in order.
private func agentCalls(_ items: [Item]) -> [ToolCall] {
    items.compactMap { item -> ToolCall? in if case .tool(let call) = item, call.isAgentCall { call } else { nil } }
}

/// The one strip above the composer while any agent under a chat, at any depth, is working, waiting, paused or held
/// up, plus current failures so they stay obvious. Built only from the thread list and the loaded transcripts:
/// nothing is polled, estimated or asked of a model. Nil when there is nothing current to show.
struct LiveWork: Equatable, Sendable {
    /// Most urgent first; the strip shows the first one.
    let rows: [LiveWorkRow]

    var active: Bool { rows.contains { $0.status.live } }
    var summary: String { workSummary(rows.map(\.status)) }

    private static let urgency: [AgentStatus: Int] = [.waiting: 0, .blocked: 1, .failed: 2, .paused: 3, .running: 4, .queued: 5]

    /// The children started by the chat's latest dispatch turn. They load once even when finished, so their outcome
    /// (a late failure included) comes back after a reconnect.
    static func currentRoots(root: String, threads: [ChatThread], parentItems: [Item]) -> [String] {
        let calls = agentCalls(parentItems)
        guard let turn = calls.last?.turnId else { return [] }
        let links = linkAgentChildren(items: parentItems, children: threads.filter { $0.parentThreadId == root && $0.isSubagent })
        var seen = Set<String>()
        return calls.filter { $0.turnId == turn }.compactMap { links[$0.id] }.filter { seen.insert($0).inserted }
    }

    /// Threads whose outcome the strip needs: live ones, ones that errored or changed since `since`, and the latest
    /// dispatch's children. Old history is never loaded for the strip.
    static func candidates(root: String, threads: [ChatThread], parentItems: [Item] = [], since: Date?) -> [String] {
        let roots = currentRoots(root: root, threads: threads, parentItems: parentItems)
        var seen = Set<String>()
        let live = agentDescendants(of: root, in: threads).compactMap { entry -> String? in
            let t = entry.thread
            if t.vibeWorker?.killed == true { return nil }
            let recent = since.map { (parseISODate(t.updatedAt) ?? .distantPast) >= $0 } ?? false
            return t.isBusy || t.status == .error || recent || roots.contains(t.id) ? t.id : nil
        }
        return (live + roots).filter { seen.insert($0).inserted }
    }

    static func make(root: String, threads: [ChatThread], parentItems: [Item] = [], since: Date?,
                     transcript: (String) -> AgentTranscriptState) -> LiveWork? {
        let wanted = Set(candidates(root: root, threads: threads, parentItems: parentItems, since: since))
        let calls = agentCalls(parentItems)
        let links = linkAgentChildren(items: parentItems, children: threads.filter { $0.parentThreadId == root && $0.isSubagent })
        var rows: [LiveWorkRow] = []
        for (thread, depth) in agentDescendants(of: root, in: threads) where wanted.contains(thread.id) {
            let state = transcript(thread.id)
            let overview = AgentThreadOverview(thread: thread, items: state.items, turns: state.turns, pending: state.pending)
            let turn = agentOverviewTurn(thread: thread, turns: state.turns)
            let mine = turn.map { t in state.items.filter { $0.turnId == t.id } } ?? []
            var status = overview.status
            var step = stripStep(overview, mine: mine, loaded: state.loaded)
            // Before its snapshot loads, the launch or delivery receipt in the parent can already record a failure.
            let original = calls.last { links[$0.id] == thread.id }
            if status == .unloaded, !state.loaded, let original {
                let receipt = AgentCardModel.make(call: original, child: thread, childId: thread.id, items: [], turns: [], loaded: false, parentItems: parentItems)
                if receipt.status == .failed { status = .failed; step = receipt.overview }
            }
            if !status.live {
                // A failure is current only when it ended after the owner's latest message and the latest dispatch; an older
                // child that is still running and fails late stays visible because its end is late too.
                let ended = (turn?.endedAt ?? original?.endedAt).flatMap(parseISODate) ?? parseISODate(thread.updatedAt)
                guard status == .failed, let since, let ended, ended >= since else { continue }
            }
            rows.append(LiveWorkRow(
                id: thread.id, parentId: thread.parentThreadId, title: agentShortTitle(thread), status: status, step: step,
                checklist: overview.checklist, checklistKnown: state.loaded, depth: depth,
                startedAt: turn?.startedAt.flatMap(parseISODate), lastActivityAt: overview.lastActivityAt))
        }
        rows.sort { a, b in
            let (x, y) = (urgency[a.status] ?? 9, urgency[b.status] ?? 9)
            if x != y { return x < y }
            let (p, q) = (a.lastActivityAt ?? .distantPast, b.lastActivityAt ?? .distantPast)
            return p != q ? p > q : a.id < b.id
        }
        return rows.isEmpty ? nil : LiveWork(rows: rows)
    }
}

private func stripStep(_ overview: AgentThreadOverview, mine: [Item], loaded: Bool) -> String {
    if let step = overview.step, !step.isEmpty { return firstLine(step, max: 120) }
    switch overview.status {
    case .failed: return "Agent failed"
    case .running:
        for item in mine.reversed() {
            if case .tool(let call) = item, call.name != "todo" { return "Last step: " + firstLine(call.title.isEmpty ? call.name : call.title, max: 110) }
            if case .assistant(let text) = item, !text.text.isEmpty { return "Latest update: " + firstLine(text.text, max: 106) }
        }
        if overview.checklist != nil { return "No checklist step in progress" }
        return loaded ? "No activity recorded yet" : "Activity not loaded yet"
    default: return overview.status.label
    }
}

/// The parent chat's own checklist above its composer: the latest todo receipt of its current turn (never
/// `Thread.todos`, which carries no turn), shown only while unfinished and never while the live-work strip shows.
func composerChecklist(thread: ChatThread?, items: [Item], turns: [Turn], liveWork: LiveWork?) -> [TodoItem]? {
    guard liveWork == nil, let thread, let turn = agentOverviewTurn(thread: thread, turns: turns),
          let list = AgentChecklist(items: items, turnId: turn.id), list.completed < list.total else { return nil }
    return list.items
}

/// Where an agent runs, for its expanded details only: the connection's own name and the project, from the store's
/// records. Unknown stays unknown; nothing is inferred from paths.
func agentDiagnostics(_ thread: ChatThread, connections: [Connection]) -> [String] {
    let connection = connections.first { $0.id == thread.connectionId }.map { "Connection: \($0.name)" } ?? "Connection not listed"
    let project = thread.projectLabel.map { "Project: \($0)" } ?? thread.projectRoot.map { "Project: \($0)" } ?? "No project"
    var lines = [connection, project]
    if let root = thread.projectRoot, thread.projectLabel != nil { lines.append(root) }
    return lines
}
