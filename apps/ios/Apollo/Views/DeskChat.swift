import SwiftUI

// Desk's chat pieces (SPEC: Chat): the checklist card, the agents card and the red "New" rule. The turn summary's card
// (`TurnSummaryView`) shows the first two unframed. Each reads the same store and transcript the rest of the chat does.

/// The turn's checklist as a bordered card: pending (dashed circle), active (spinner), done (green check).
struct ChecklistCard: View {
    let todos: [TodoItem]
    /// Its own bordered card with a heading; false inside the turn summary's card, whose section names it.
    var framed = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let done = todos.filter { $0.status == .done }.count
        VStack(alignment: .leading, spacing: 8) {
            if framed {
                Text("Checklist · \(done) of \(todos.count) done")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.primary)
                    .accessibilityAddTraits(.isHeader)
            }
            VStack(alignment: .leading, spacing: 7) {
                ForEach(todos) { todo in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        mark(todo.status)
                        Text(todo.text)
                            .font(.subheadline)
                            .foregroundStyle(todo.status == .inProgress ? Palette.primary : todo.status == .done ? Palette.secondary : Palette.tertiary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel("\(todo.status == .done ? "Done" : todo.status == .inProgress ? "In progress" : "To do"): \(todo.text)")
                }
            }
        }
        .padding(.horizontal, framed ? 14 : 0)
        .padding(.top, framed ? 12 : 0)
        .padding(.bottom, framed ? 13 : 0)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay { if framed { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line, lineWidth: 1) } }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("chat.checklist")
    }

    @ViewBuilder private func mark(_ status: TodoStatus) -> some View {
        switch status {
        case .done:
            Image(systemName: "checkmark")
                .font(.system(size: 9, weight: .heavy))
                .foregroundStyle(Color(red: 0.047, green: 0.141, blue: 0.078))
                .frame(width: 15, height: 15)
                .background(Palette.done, in: .circle)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
        case .inProgress:
            Group {
                if reduceMotion {
                    Circle().strokeBorder(Palette.primary, lineWidth: 1.5)
                } else {
                    ProgressView().controlSize(.mini).tint(Palette.primary)
                }
            }
            .frame(width: 15, height: 15)
            .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
        case .pending:
            Circle()
                .strokeBorder(Palette.tertiary, style: StrokeStyle(lineWidth: 1.5, dash: [2.5, 2]))
                .frame(width: 15, height: 15)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 4 }
        }
    }
}

/// The agents a turn started, as one bordered card of rows: title, status dot, elapsed / New / Done, chevron. A row
/// opens that agent's session; holding it offers the detailed agent cards.
struct DeskAgentsCard: View {
    @Environment(ApolloStore.self) private var store
    let calls: [ToolCall]
    /// Its own bordered card; false inside the turn summary's card.
    var framed = true
    @State private var showingDetails = false

    var body: some View {
        let parentId = calls.first?.threadId ?? ""
        VStack(spacing: 0) {
            ForEach(Array(agentCardModels(calls, store: store).enumerated()), id: \.offset) { index, model in
                if index > 0 { Rectangle().fill(Palette.hairline).frame(height: 1) }
                row(model)
            }
        }
        .overlay { if framed { RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.line, lineWidth: 1) } }
        .clipShape(.rect(cornerRadius: framed ? 12 : 0))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Agents for this turn")
        .accessibilityIdentifier("chat.agents")
        .sheet(isPresented: $showingDetails) { AgentListView(parentId: parentId) }
    }

    private func row(_ model: AgentCardModel) -> some View {
        let unread = model.childId.map { store.isUnread($0) } ?? false
        return Button {
            if let id = model.childId { store.open(id) } else { showingDetails = true }
        } label: {
            HStack(spacing: 10) {
                Text(model.title)
                    .font(.subheadline)
                    .foregroundStyle(Palette.primary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if model.status == .waiting {
                    Circle().fill(Palette.approval).frame(width: 6, height: 6).accessibilityHidden(true)
                } else if model.status.live || unread {
                    Circle().fill(Palette.accent).frame(width: 6, height: 6).accessibilityHidden(true)
                }
                meta(model, unread: unread)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(model.status == .failed ? Palette.danger : Palette.tertiary)
                Image(systemName: "chevron.right")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Palette.tertiary)
            }
            .padding(.leading, framed ? 14 : 0)
            .padding(.trailing, framed ? 12 : 0)
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(model.title), \(unread && !model.status.live ? "New" : model.status.label)")
        .accessibilityHint(model.childId == nil ? "Shows the agents' details" : "Opens this agent's session")
        .contextMenu {
            if let id = model.childId {
                Button("Open Session", systemImage: "arrow.up.right") { store.open(id) }
            }
            Button("Agent Details", systemImage: "person.2") { showingDetails = true }
        }
    }

    @ViewBuilder private func meta(_ model: AgentCardModel, unread: Bool) -> some View {
        if model.status.live, let start = model.startedAt {
            SinceLabel(since: start)
        } else if model.status == .waiting {
            Text("Needs you")
        } else if unread {
            Text("New")
        } else if model.status.finished {
            Text(model.status == .done ? "Done" : model.status.label)
        } else {
            Text(model.status.label)
        }
    }
}

/// The agent calls' card models, each linked to the agent session it started (as the agents card shows them).
@MainActor func agentCardModels(_ calls: [ToolCall], store: ApolloStore) -> [AgentCardModel] {
    let parentId = calls.first?.threadId ?? ""
    let children = store.threads.values.filter { $0.parentThreadId == parentId && $0.isSubagent }
    let parentItems = store.transcript(for: parentId).items
    let links = linkAgentChildren(items: parentItems.isEmpty ? calls.map(Item.tool) : parentItems, children: Array(children))
    return calls.map { call in
        let id = links[call.id]
        let transcript = id.map { store.transcript(for: $0) }
        return AgentCardModel.make(call: call, child: id.flatMap { store.threads[$0] }, childId: id,
                                   items: transcript?.items ?? [], turns: transcript?.turns ?? [],
                                   loaded: transcript?.phase == .ready, parentItems: parentItems,
                                   pending: transcript?.pendingRequests ?? [])
    }
}

/// Lays chips out in rows, wrapping to the next row when one is full.
struct FlowLayout: Layout {
    var spacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0, y: CGFloat = 0, row: CGFloat = 0, widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.init(width: width, height: nil))
            if x > 0, x + size.width > width { y += row + spacing; x = 0; row = 0 }
            x += size.width + spacing
            row = max(row, size.height)
            widest = max(widest, x - spacing)
        }
        return CGSize(width: proposal.width ?? widest, height: y + row)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX, y = bounds.minY, row: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.init(width: bounds.width, height: nil))
            if x > bounds.minX, x + size.width > bounds.maxX { y += row + spacing; x = bounds.minX; row = 0 }
            view.place(at: CGPoint(x: x, y: y), proposal: .init(size))
            x += size.width + spacing
            row = max(row, size.height)
        }
    }
}

/// "New": where the unread part of the chat starts.
struct NewRuleView: View {
    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(Palette.newRule.opacity(0.55)).frame(height: 1)
            Text("New").font(.caption).foregroundStyle(Palette.newRule)
            Rectangle().fill(Palette.newRule.opacity(0.55)).frame(height: 1)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("New since you last looked")
        .accessibilityIdentifier("chat.newRule")
    }
}

/// "1m 41s", ticking every second.
struct SecondsLabel: View {
    let since: Date

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Text(WorkFold.compact(max(0, context.date.timeIntervalSince(since))))
        }
    }
}

/// The status line's words: one line of what the run is doing now.
func statusPhrase(_ step: String) -> String {
    step.split(whereSeparator: \.isWhitespace).joined(separator: " ")
}
