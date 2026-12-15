import SwiftUI

// Agent cards in the transcript (`task` and vibe worker calls), their group header, and the agent screen's header.
// Same graphite as the rest of the app; colour only for state.

extension AgentStatus {
    var tint: Color {
        switch self {
        case .running: Palette.primary
        case .waiting: Palette.approval
        case .paused: Palette.secondary
        case .blocked: Palette.danger
        case .done: Palette.added
        case .failed: Palette.danger
        case .queued: Palette.approval
        case .stopped, .unloaded: Palette.secondary
        }
    }
}

/// The status pill shared by cards, the group header and the agent screen: a dot (pulsing while running) and a word.
struct AgentStatusBadge: View {
    let status: AgentStatus
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "circle.fill")
                .font(.system(size: 6))
                .symbolEffect(.pulse, options: .repeating, isActive: status == .running && !reduceMotion)
            Text(status.label)
                .lineLimit(1)
        }
        // Never broken mid-word: at large text the row stacks instead.
        .fixedSize()
        .font(.caption2.weight(.semibold))
        .foregroundStyle(status.tint)
        .padding(.horizontal, 8)
        .frame(minHeight: 20)
        .background(status.tint.opacity(status == .running ? 0.1 : 0.14), in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(status.label)
    }
}

struct AgentFlavorBadge: View {
    let flavor: String

    var body: some View {
        Text(flavor)
            .font(.caption2.weight(.semibold))
            .foregroundStyle(Palette.primary)
            .padding(.horizontal, 6)
            .frame(minHeight: 17)
            .overlay(Capsule().strokeBorder(Color.white.opacity(0.22)))
            .accessibilityLabel("\(flavor) worker")
    }
}

/// The agent mark in its tile: a spinner while it runs.
struct AgentGlyph: View {
    let status: AgentStatus
    var size: CGFloat = 32

    var body: some View {
        ZStack {
            if status == .running {
                ProgressView().controlSize(.small)
            } else {
                Image(systemName: symbol)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(status == .queued || status == .stopped || status == .unloaded ? Palette.secondary : status.tint)
            }
        }
        .frame(width: size, height: size)
        .background(Palette.inset, in: .rect(cornerRadius: 9))
        .accessibilityHidden(true)
    }

    private var symbol: String {
        switch status {
        case .failed: "exclamationmark.triangle"
        case .blocked: "exclamationmark.arrow.triangle.2.circlepath"
        case .waiting: "hand.raised"
        case .paused: "pause"
        case .done: "checkmark"
        case .running, .queued, .stopped, .unloaded: "person.2"
        }
    }
}

/// Real checklist progress from the agent's own `todo` receipts for this turn, or a plain unknown: never a percentage
/// from elapsed time, never an ETA.
struct AgentChecklistLine: View {
    let checklist: AgentChecklist?
    let status: AgentStatus
    /// False before the child's transcript is loaded: absence then proves nothing.
    var known = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if let checklist {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { bar(checklist).frame(minWidth: 56, maxWidth: 140); label(checklist) }
                VStack(alignment: .leading, spacing: 4) { label(checklist); bar(checklist) }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Checklist")
            .accessibilityValue(checklist.accessibilityLabel)
        } else {
            HStack(spacing: 6) {
                Image(systemName: "circle.dotted")
                    .symbolEffect(.pulse, options: .repeating, isActive: status == .running && !reduceMotion)
                    .accessibilityHidden(true)
                Text(!known ? "Checklist not loaded" : "Progress not measured")
            }
            .font(.caption)
            .foregroundStyle(Palette.secondary)
        }
    }

    /// Filled in exact proportion to completed items; the accessibility value carries the same count.
    private func bar(_ checklist: AgentChecklist) -> some View {
        Capsule()
            .fill(Palette.hairline)
            .overlay(alignment: .leading) {
                Capsule()
                    .fill(checklist.completed == checklist.total ? Palette.added : Palette.primary.opacity(0.82))
                    .scaleEffect(x: CGFloat(checklist.completed) / CGFloat(max(checklist.total, 1)), anchor: .leading)
            }
            .frame(height: 4)
    }

    private func label(_ checklist: AgentChecklist) -> some View {
        Text(checklist.label)
            .font(.caption.monospacedDigit())
            .foregroundStyle(Palette.secondary)
            .fixedSize()
    }
}

/// How long ago the agent's turn last recorded anything, then any trailing facts (nested agents) on the same line so
/// they wrap as one sentence; ticks each second only while it is live.
struct AgentLastActivity: View {
    let at: Date?
    var live = false
    var trailing: String? = nil

    var body: some View {
        if let at {
            TimelineView(.periodic(from: .now, by: live ? 1 : 30)) { context in
                Text([lastActivityLabel(context.date.timeIntervalSince(at)), trailing].compactMap(\.self).joined(separator: " · "))
            }
        } else if let trailing {
            Text(trailing)
        }
    }
}

/// A thread's current agent state from its loaded transcript; unloaded and idle reads as not loaded, never finished.
@MainActor func liveAgentStatus(_ thread: ChatThread, store: ApolloStore) -> AgentStatus {
    let transcript = store.transcript(for: thread.id)
    return agentStatus(of: thread, lastTurn: transcript.turns.max { $0.index < $1.index }, items: transcript.items, pending: transcript.pendingRequests)
}

/// Elapsed time; ticks once a second only while the agent runs.
struct AgentElapsed: View {
    let start: Date?
    let end: Date?
    var running = true

    var body: some View {
        if let start {
            if let end {
                Text(formatDuration(max(0, end.timeIntervalSince(start))))
            } else if running {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(formatDuration(max(0, context.date.timeIntervalSince(start))))
                }
            }
        }
    }
}

private func agentStats(_ tokens: Double?, _ tools: Int?, cost: Double? = nil, request: AgentRequestDetails? = nil) -> String {
    var parts = [tokens.map { "\(tokenCount($0)) tok" }, tools.map { "\($0) \($0 == 1 ? "tool" : "tools")" }].compactMap(\.self)
    if let used = request?.contextTokens {
        let limit = request?.contextWindow.map { "/\(tokenCount($0))" } ?? " used"
        parts.append("Context \(tokenCount(used))\(limit)")
    } else if let window = request?.contextWindow {
        parts.append("Context window \(tokenCount(window))")
    }
    if let cost { parts.append(cost.formatted(.currency(code: "USD").precision(.fractionLength(2...4)))) }
    return parts.joined(separator: " · ")
}

private struct AgentRequestLabel: View {
    let request: AgentRequestDetails

    var body: some View {
        Text(request.label)
            .font(.caption)
            .foregroundStyle(Palette.secondary)
            .lineLimit(2)
            .help(request.help)
            .accessibilityLabel(request.help)
    }
}

/// The agents overview (More → Agents, or the live-work strip): what runs now at any depth, then this chat's earlier
/// agents folded under History so finished and failed runs never read as current alarms. Regular list rows keep request
/// details, live clocks and where each agent runs.
struct AgentListView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let parentId: String
    @State private var showingHistory = false
    /// The agents whose latest turn failed: their thread reads idle, so only the core can say.
    @State private var failed: Set<String> = []

    private struct SubagentList: Decodable, Sendable { let failed_v1: [String]? }

    var body: some View {
        let threads = Array(store.threads.values)
        let work = liveWork(for: parentId, store: store)
        let now = work?.rows.compactMap { row in threads.first { $0.id == row.id } } ?? []
        let current = Set(now.map(\.id))
        let history = threads.filter { $0.parentThreadId == parentId && $0.isSubagent && !current.contains($0.id) && $0.status != .error && !failed.contains($0.id) }.sorted { $0.updatedAt > $1.updatedAt }
        NavigationStack {
            List {
                if let work {
                    Section {
                        ForEach(now) { thread in
                            row(thread, under: thread.parentThreadId == parentId ? nil : thread.parentThreadId.flatMap { store.threads[$0] })
                        }
                    } header: {
                        Text(work.summary)
                    }
                }
                if !history.isEmpty {
                    Section {
                        DisclosureGroup(isExpanded: $showingHistory) {
                            ForEach(history) { thread in row(thread, under: nil) }
                        } label: {
                            Text("History · \(history.count)").foregroundStyle(Palette.primary)
                        }
                        .listRowBackground(Palette.raised)
                    }
                }
                if work == nil && history.isEmpty {
                    Text("No agents in this chat.").foregroundStyle(Palette.secondary).listRowBackground(Palette.raised)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Palette.canvas)
            .navigationTitle("Agents")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done", role: .close) { dismiss() } }
            }
            .task(id: parentId) {
                let list: SubagentList? = try? await store.call("subagents/list", ["threadId": .string(parentId)])
                failed = Set(list?.failed_v1 ?? [])
            }
        }
    }

    private func row(_ thread: ChatThread, under parent: ChatThread?) -> some View {
        AgentListRow(thread: thread, under: parent) {
            dismiss()
            store.open(thread.id)
        }
        .listRowBackground(Palette.raised)
    }
}

private struct AgentListRow: View {
    @Environment(ApolloStore.self) private var store
    let thread: ChatThread
    /// The agent that started this one, when it is nested deeper than the chat's own agents.
    var under: ChatThread? = nil
    let open: () -> Void

    var body: some View {
        let transcript = store.transcript(for: thread.id)
        let request = AgentRequestDetails(thread: thread, items: transcript.items, turns: transcript.turns)
        let overview = AgentThreadOverview(thread: thread, items: transcript.items, turns: transcript.turns, pending: transcript.pendingRequests)
        let status = overview.status
        let nested = nestedAgentSummary(under: [thread.id], in: Array(store.threads.values)) { liveAgentStatus($0, store: store) }
        let records = transcript.items.compactMap { item -> ModelRequest? in if case .modelRequest(let r) = item { r } else { nil } }
        let measuredTokens = records.filter { $0.inputTokens != nil || $0.outputTokens != nil }
        let costs = records.compactMap(\.costUsd)
        let tools = transcript.phase == .ready ? transcript.items.filter { if case .tool = $0 { true } else { false } }.count : nil
        let stats = agentStats(measuredTokens.isEmpty ? nil : measuredTokens.reduce(0) { $0 + ($1.inputTokens ?? 0) + ($1.outputTokens ?? 0) }, tools,
                               cost: costs.isEmpty ? nil : costs.reduce(0, +), request: request)
        let started = transcript.turns.min { $0.index < $1.index }?.startedAt.flatMap(parseISODate)
        let ended = transcript.turns.max { $0.index < $1.index }?.endedAt.flatMap(parseISODate)
        let diagnostics = agentDiagnostics(thread, connections: store.connections)
        Button(action: open) {
            HStack(alignment: .top, spacing: 12) {
                AgentGlyph(status: status)
                VStack(alignment: .leading, spacing: 4) {
                    Text(thread.displayTitle).font(.subheadline.weight(.semibold)).foregroundStyle(Palette.primary).lineLimit(2)
                    if let under { Text("Started by \(agentShortTitle(under))").font(.caption).foregroundStyle(Palette.secondary) }
                    AgentRequestLabel(request: request)
                    if let step = overview.step {
                        Text(step).font(.footnote).foregroundStyle(status == .blocked ? Palette.danger : Palette.primary.opacity(0.86)).lineLimit(2)
                    }
                    AgentChecklistLine(checklist: overview.checklist, status: status, known: transcript.phase == .ready)
                    HStack(spacing: 8) {
                        AgentStatusBadge(status: status)
                        AgentElapsed(start: started, end: status.finished ? ended : nil, running: status.live)
                            .font(.caption.monospacedDigit()).foregroundStyle(Palette.secondary)
                    }
                    AgentLastActivity(at: overview.lastActivityAt, live: status.live, trailing: nested)
                        .font(.caption.monospacedDigit()).foregroundStyle(Palette.secondary)
                    Text(request.state).font(.caption).foregroundStyle(Palette.secondary)
                    if !stats.isEmpty { Text(stats).font(.caption.monospacedDigit()).foregroundStyle(Palette.secondary) }
                    Text(diagnostics.joined(separator: " · ")).font(.caption).foregroundStyle(Palette.secondary).lineLimit(3)
                }
                Spacer(minLength: 0)
            }
            .padding(.vertical, 4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        // A reconnect empties cached transcripts and reloads only the open chat, so the key reloads this row too.
        .task(id: "\(thread.id):\(store.transcript(for: thread.id).phase == .empty)@\(store.attachCount)") { await store.load(thread.id) }
        .help(request.help)
        .accessibilityLabel(([thread.displayTitle, request.help, status.label, overview.step, overview.checklist?.accessibilityLabel ?? "Progress not measured",
                             nested, request.state, stats] + diagnostics.map(Optional.some)).compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

/// One compact group per owning turn. Every row opens its recorded request, task, steps and result.
struct AgentGroupView: View {
    @Environment(ApolloStore.self) private var store
    let calls: [ToolCall]

    var body: some View {
        let parentId = calls.first?.threadId ?? ""
        let children = store.threads.values.filter { $0.parentThreadId == parentId && $0.isSubagent }
        let parentItems = store.transcript(for: parentId).items
        let links = linkAgentChildren(items: parentItems.isEmpty ? calls.map(Item.tool) : parentItems, children: Array(children))
        let models = calls.map { call in
            let id = links[call.id]
            let child = id.flatMap { store.threads[$0] }
            let transcript = id.map { store.transcript(for: $0) }
            return AgentCardModel.make(call: call, child: child, childId: id, items: transcript?.items ?? [], turns: transcript?.turns ?? [],
                                       loaded: transcript?.phase == .ready, parentItems: parentItems, pending: transcript?.pendingRequests ?? [])
        }
        let threads = Array(store.threads.values)
        let nested = models.map { model in model.childId.flatMap { id in nestedAgentSummary(under: [id], in: threads) { liveAgentStatus($0, store: store) } } }
        let nestedAll = nestedAgentSummary(under: models.compactMap(\.childId), in: threads) { liveAgentStatus($0, store: store) }
        VStack(alignment: .leading, spacing: 0) {
            let summary = workSummary(models.map(\.status))
            let live = models.contains { $0.status.live }
            let start = models.compactMap(\.startedAt).min()
            let end = models.compactMap(\.endedAt).max()
            HStack(spacing: 10) {
                // A quiet pill like a folded tool run: lilac ring while any agent works, else how they ended.
                HStack(spacing: 8) {
                    StateMark(kind: live ? .lilacRing : models.contains { $0.status == .failed || $0.status == .stopped } ? .redDot : .greenDot)
                    HStack(spacing: 4) {
                        Text(HomeInbox.agents(models.count))
                        if let start, live || end != nil {
                            Text("·").accessibilityHidden(true)
                            SinceLabel(since: start, until: live ? nil : end)
                        }
                    }
                }
                .font(.footnote.weight(.medium).monospacedDigit())
                .foregroundStyle(Palette.primary.opacity(0.86))
                .padding(.horizontal, 12)
                .frame(minHeight: 32)
                .background(Color.white.opacity(0.06), in: .capsule)
                .overlay(Capsule().strokeBorder(Palette.hairline))
                .fixedSize()
                VStack(alignment: .leading, spacing: 2) {
                    Text(summary)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Palette.secondary)
                    if let nestedAll {
                        Text(nestedAll).font(.caption).foregroundStyle(Palette.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .accessibilityElement(children: .combine)
            .accessibilityLabel([summary, nestedAll].compactMap(\.self).joined(separator: ", "))
            .accessibilityIdentifier("agents.header")
            ForEach(Array(calls.enumerated()), id: \.element.id) { index, call in
                Hairline().padding(.horizontal, 12)
                TaskCardView(model: models[index], grouped: true, nested: nested[index])
                    .accessibilityIdentifier("agent.\(call.id)")
            }
        }
        .background(Palette.inset, in: .rect(cornerRadius: 18))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Agents for this turn")
    }
}

/// Native symbols identify the recorded provider route; model and effort remain explicit in details.
private struct AgentProviderIcon: View {
    let model: String?
    var flavor: String?
    @ScaledMetric(relativeTo: .caption) private var size: CGFloat = 22

    private var route: String { model?.split(separator: "/").first.map(String.init) ?? flavor ?? "" }
    private var symbol: String {
        switch route.lowercased() {
        case "claude", "anthropic": "sparkle"
        case "codex", "openai": "chevron.left.forwardslash.chevron.right"
        case "cursor": "cursorarrow"
        case "google", "gemini", "antigravity": "sparkles"
        case "grok", "xai": "xmark"
        default: "cpu"
        }
    }

    var body: some View {
        Image(systemName: symbol)
            .font(.caption)
            .foregroundStyle(Palette.secondary)
            .frame(width: size, height: size)
            .accessibilityLabel(route.isEmpty ? "Provider not recorded" : route)
    }
}

struct TaskCardView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let model: AgentCardModel
    var grouped = false
    /// "2 nested · 1 working · 1 failed": the agent's own subagents at any depth; nil with none.
    var nested: String? = nil
    @State private var expanded = false
    @State private var fullPrompt = false

    private static let stepLimit = 8

    var body: some View {
        let m = model
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 0) {
                Button {
                    withAnimation(reduceMotion ? nil : .snappy) { expanded.toggle() }
                } label: {
                    header(m)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(["Agent \(m.title)", m.status.label, m.overview,
                                     m.kind == .wait ? nil : m.checklist?.accessibilityLabel ?? (m.checklistKnown ? "Progress not measured" : "Checklist not loaded"), nested,
                                     m.request?.help, m.request?.state, agentStats(m.tokens, m.tools, cost: m.cost, request: m.request)]
                    .compactMap(\.self).filter { !$0.isEmpty }.joined(separator: ", "))
                .help(m.request?.help ?? m.title)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
                .accessibilityHint("Shows the task, its steps and the result")
                if let childId = m.childId {
                    Button { store.open(childId) } label: {
                        Image(systemName: "arrow.up.right")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(Palette.secondary)
                            .frame(width: 44, height: 56)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open agent")
                }
            }
            if expanded { details(m).transition(.opacity) }
        }
        .background(grouped ? Color.clear : Palette.raised, in: .rect(cornerRadius: 12))
        .overlay {
            if m.status == .failed { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.danger.opacity(0.3)) }
        }
        // Every visible card loads its child once, finished ones included, so saved checklists show before opening (no
        // polling: a failed load is not retried here); live events keep it current after that. A resync
        // empties every transcript, which changes the key and loads it again.
        .task(id: m.childId.map { "\($0):\(store.transcript(for: $0).phase == .empty)" }) {
            if let childId = m.childId { await store.load(childId) }
        }
        .contextMenu {
            if let childId = m.childId { Button("Open Agent", systemImage: "arrow.up.right") { store.open(childId) } }
            if let result = m.result { Button("Copy Result", systemImage: "doc.on.doc") { UIPasteboard.general.string = result } }
        }
    }

    private func header(_ m: AgentCardModel) -> some View {
        HStack(alignment: .top, spacing: 8) {
            AgentProviderIcon(model: m.request?.model, flavor: m.flavor)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 5) {
                Text(m.title)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(Palette.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text(m.overview)
                    .font(.footnote)
                    .foregroundStyle(m.status == .failed || m.status == .blocked ? Palette.danger : m.status == .unloaded ? Palette.secondary : Palette.primary.opacity(0.86))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                if m.kind != .wait { AgentChecklistLine(checklist: m.checklist, status: m.status, known: m.checklistKnown) }
                if m.status.needsAttention || m.kind == .followUp {
                    HStack(spacing: 8) { summary(m) }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Palette.secondary)
                .rotationEffect(.degrees(expanded ? 90 : 0))
                .padding(.top, 4)
        }
        .padding(.leading, 12)
        .padding(.trailing, m.childId == nil ? 12 : 0)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .contentShape(.rect)
    }

    @ViewBuilder private func summary(_ m: AgentCardModel) -> some View {
        if m.status.needsAttention { AgentStatusBadge(status: m.status) }
        if m.kind == .followUp { Text("Follow-up").font(.caption).foregroundStyle(Palette.secondary) }
    }

    private func details(_ m: AgentCardModel) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, -14)
            section("Request") {
                if let request = m.request {
                    Text([request.source + ": " + (request.model ?? "Unknown model"), request.effortLabel].joined(separator: " · "))
                        .font(.footnote).foregroundStyle(Palette.primary)
                        .textSelection(.enabled)
                    Text(request.state).font(.footnote).foregroundStyle(Palette.secondary)
                    if let fallback = request.fallbackNotice { Text(fallback).font(.footnote).foregroundStyle(Palette.secondary) }
                } else {
                    Text("Model and effort not recorded yet").font(.footnote).foregroundStyle(Palette.secondary)
                }
                if let step = m.step { Text(step).font(.footnote).foregroundStyle(Palette.primary).textSelection(.enabled) }
                HStack(spacing: 8) {
                    Text(m.status.label)
                    AgentElapsed(start: m.startedAt, end: m.endedAt, running: m.status.live)
                }
                .font(.caption.monospacedDigit())
                .foregroundStyle(Palette.secondary)
                AgentLastActivity(at: m.lastActivityAt, live: m.status.live, trailing: nested)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.secondary)
                let stats = agentStats(m.tokens, m.tools, cost: m.cost, request: m.request)
                if !stats.isEmpty { Text(stats).font(.caption.monospacedDigit()).foregroundStyle(Palette.secondary) }
            }
            if let prompt = m.prompt {
                section("Task") {
                    Text(prompt)
                        .font(.footnote)
                        .foregroundStyle(Palette.primary.opacity(0.88))
                        .lineLimit(fullPrompt ? nil : 6)
                        .textSelection(.enabled)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Palette.inset, in: .rect(cornerRadius: 10))
                    if prompt.count > 300 || prompt.filter(\.isNewline).count > 5 {
                        Button(fullPrompt ? "Show less" : "Show all") { fullPrompt.toggle() }
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Palette.secondary)
                            .buttonStyle(.plain)
                            .frame(minHeight: 44)
                    }
                }
            }
            if let checklist = m.checklist, m.kind != .wait {
                section("Checklist · \(checklist.label)") {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(checklist.items) { item in
                            HStack(alignment: .firstTextBaseline, spacing: 8) {
                                ChecklistMark(status: item.status)
                                Text(item.text)
                                    .font(.footnote.weight(ChecklistMark.textWeight(item.status)))
                                    .foregroundStyle(ChecklistMark.textColor(item.status))
                            }
                            .accessibilityElement(children: .combine)
                            .accessibilityLabel("\(item.status == .done ? "Done" : item.status == .inProgress ? "In progress" : "To do"): \(item.text)")
                        }
                    }
                }
            }
            if m.kind != .wait {
                let recent = m.steps.suffix(Self.stepLimit)
                section(m.steps.count > Self.stepLimit ? "Steps · last \(Self.stepLimit) of \(m.steps.count)" : "Steps") {
                    if recent.isEmpty {
                        Text(m.status == .queued ? "Not started yet." : m.status == .running ? "Thinking…" : m.status.live ? "No tool calls yet." : "No tool calls.")
                            .font(.footnote)
                            .foregroundStyle(Palette.secondary)
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(Array(recent), id: \.id) { step in
                                HStack(spacing: 8) {
                                    Circle().fill(stepTint(step.status)).frame(width: 6, height: 6)
                                    Text(step.title.isEmpty ? step.name : step.title)
                                        .font(.footnote)
                                        .foregroundStyle(Palette.primary.opacity(0.86))
                                        .lineLimit(1)
                                }
                                .accessibilityElement(children: .combine)
                            }
                        }
                    }
                }
            }
            if let result = m.result {
                section("Result") { MarkdownText(result) }
            }
            if let childId = m.childId {
                Button { store.open(childId) } label: {
                    Label("Open Agent", systemImage: "arrow.up.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.primary)
                        .padding(.horizontal, 14)
                        .frame(minHeight: 44)
                        .background(Color.white.opacity(0.08), in: .capsule)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.leading, 14)
        .padding(.trailing, 14)
        .padding(.bottom, 14)
    }

    private func section<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Palette.secondary)
            content()
        }
    }

    private func stepTint(_ status: ToolStatus) -> Color {
        switch status {
        case .pending: Palette.approval
        case .inProgress: Palette.primary
        case .completed: Palette.added
        case .failed, .denied: Palette.danger
        }
    }
}

/// Top of a subagent chat. One row by default, so the conversation keeps the screen: the way back, the status and the
/// clock. Tapping the status opens the task and stats; that choice is remembered, and typing folds them again.
struct AgentHeaderView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let thread: ChatThread
    let transcript: Transcript
    /// The composer has the keyboard, so the details step aside whatever was chosen.
    var typing = false
    @AppStorage("apollo.panel.agent-header") private var showDetails = false
    @State private var expanded = false

    var body: some View {
        let parent = thread.parentThreadId.flatMap { store.threads[$0] }
        let latestTurn = transcript.turns.max { $0.index < $1.index }
        let status = agentStatus(of: thread, lastTurn: latestTurn, items: transcript.items, pending: transcript.pendingRequests)
        let request = AgentRequestDetails(thread: thread, items: transcript.items, turns: transcript.turns)
        let costs = transcript.items.compactMap { item -> Double? in if case .modelRequest(let r) = item { r.costUsd } else { nil } }
        let task = transcript.items.lazy.compactMap { item -> String? in if case .user(let m) = item { m.text } else { nil } }.first
        let tools = transcript.phase == .ready ? transcript.items.filter { if case .tool = $0 { true } else { false } }.count : nil
        var tokens: Double?
        for case .modelRequest(let r) in transcript.items where r.inputTokens != nil || r.outputTokens != nil {
            tokens = (tokens ?? 0) + (r.inputTokens ?? 0) + (r.outputTokens ?? 0)
        }
        let started = transcript.turns.min { $0.index < $1.index }.flatMap { $0.startedAt.flatMap(parseISODate) }
        let ended = status.live ? nil : latestTurn.flatMap { $0.endedAt.flatMap(parseISODate) }
        let details = showDetails && !typing
        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 10) {
                if let parentId = thread.parentThreadId {
                    Button { store.open(parentId) } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.left").font(.caption.weight(.semibold))
                            Text("Agent of ").foregroundStyle(Palette.secondary)
                                + Text(parent?.displayTitle ?? "parent chat").foregroundStyle(Palette.primary).fontWeight(.semibold)
                        }
                        .font(.footnote)
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                        .frame(minHeight: 36)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Agent of \(parent?.displayTitle ?? "parent chat")")
                    .accessibilityHint("Goes back to the parent chat")
                    .accessibilityIdentifier("agent.back")
                }
                Spacer(minLength: 0)
                Button { withAnimation(reduceMotion ? nil : .snappy) { showDetails.toggle() } } label: {
                    HStack(spacing: 8) {
                        AgentStatusBadge(status: status)
                        AgentElapsed(start: started, end: ended, running: status.live)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(Palette.secondary)
                            .lineLimit(1)
                            .fixedSize()
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Palette.secondary)
                            .rotationEffect(.degrees(details ? 180 : 0))
                    }
                    .frame(minHeight: 36)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .layoutPriority(1)
                .accessibilityLabel("Agent details, \(status.label)")
                .accessibilityValue(details ? "Expanded" : "Collapsed")
                .accessibilityHint(details ? "Hides the task and stats" : "Shows the task and stats")
                .accessibilityIdentifier("agent.details")
            }
            .padding(.horizontal, 6)
            if details {
                VStack(alignment: .leading, spacing: 10) {
                    HStack(alignment: .center, spacing: 12) {
                        AgentGlyph(status: status)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(thread.vibeWorker?.name ?? thread.displayTitle.replacingOccurrences(of: #"^Subagent:\s*"#, with: "", options: .regularExpression))
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(Palette.primary)
                                    .lineLimit(1)
                                if let flavor = thread.vibeWorker?.cli { AgentFlavorBadge(flavor: flavor) }
                            }
                            AgentRequestLabel(request: request)
                            let stats = agentStats(tokens, tools,
                                                   cost: costs.isEmpty ? nil : costs.reduce(0, +), request: request)
                            if !stats.isEmpty { Text(stats).font(.caption.monospacedDigit()).foregroundStyle(Palette.secondary).fixedSize(horizontal: false, vertical: true) }
                            Text(request.state).font(.caption).foregroundStyle(Palette.secondary)
                        }
                        Spacer(minLength: 0)
                    }
                    if let task {
                        Button { withAnimation(.snappy) { expanded.toggle() } } label: {
                            Text(task)
                                .font(.footnote)
                                .foregroundStyle(Palette.primary.opacity(0.88))
                                .lineLimit(expanded ? 12 : 2)
                                .multilineTextAlignment(.leading)
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Palette.inset, in: .rect(cornerRadius: 10))
                                .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Task: \(task)")
                        .accessibilityHint(expanded ? "Shows less" : "Shows more of the task")
                        .accessibilityIdentifier("agent.task")
                    }
                }
                .padding(12)
                .background(Palette.raised, in: .rect(cornerRadius: 16))
                .transition(.opacity)
            }
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 4)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Agent")
    }
}

// MARK: - Live work strip

/// The strip's model for one chat, from the store's thread list and loaded transcripts.
@MainActor func liveWork(for rootId: String, store: ApolloStore) -> LiveWork? {
    let root = store.transcript(for: rootId)
    return LiveWork.make(root: rootId, threads: Array(store.threads.values), parentItems: root.items,
                         since: liveWorkSince(parentItems: root.items, parentTurns: root.turns)) { id in
        let t = store.transcript(for: id)
        return AgentTranscriptState(items: t.items, turns: t.turns, pending: t.pendingRequests, loaded: t.phase == .ready)
    }
}

/// Loads, once each, the agent threads the strip reads (live ones, ones changed since the owner's latest message or
/// dispatch, and the latest dispatch's children), so steps, checklists and outcomes arrive whether or not their task
/// cards are on screen. Live events keep them current; a reconnect or resync changes the key and loads them again.
/// Nothing polls and a failed load is not retried in a loop.
struct LiveWorkLoading: ViewModifier {
    @Environment(ApolloStore.self) private var store
    let rootId: String

    func body(content: Content) -> some View {
        let root = store.transcript(for: rootId)
        let ids = LiveWork.candidates(root: rootId, threads: Array(store.threads.values), parentItems: root.items,
                                      since: liveWorkSince(parentItems: root.items, parentTurns: root.turns))
        let key = ids.map { "\($0):\(store.transcript(for: $0).phase == .empty)" }.joined(separator: ",") + "@\(store.attachCount)"
        content.task(id: key) {
            for id in ids { await store.load(id) }
        }
    }
}
