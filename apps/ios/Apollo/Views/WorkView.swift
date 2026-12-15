import SwiftUI

/// One place for a chat's work (the chat's More → Work, or the work strip's header): its agents at any depth, its own
/// checklist, the files it changed, and the working-tree checkpoints saved before its turns, behind a glass segmented
/// control. Rows open the agent's chat as everywhere else.
struct WorkView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let rootId: String
    @State private var segment: Segment
    /// The agents whose latest turn failed: their thread reads idle, so only the core can say.
    @State private var failed: Set<String> = []
    @State private var showingRedzone = false
    @State private var confirmingStop = false
    @State private var stopping = false
    @State private var error: String?
    @State private var historyFailed = false

    enum Segment: Hashable { case agents, checklist, changes, checkpoints }

    private struct SubagentList: Decodable, Sendable { let failed_v1: [String]? }

    init(rootId: String, segment: Segment = .agents) {
        self.rootId = rootId
        _segment = State(initialValue: segment)
    }

    var body: some View {
        let root = store.threads[rootId]
        let transcript = store.transcript(for: rootId)
        let rows = WorkAgentRow.rows(root: rootId, threads: Array(store.threads.values), failed: failed) { id in
            let t = store.transcript(for: id)
            return AgentTranscriptState(items: t.items, turns: t.turns, pending: t.pendingRequests, loaded: t.phase == .ready)
        }
        let checklist = currentChecklist(thread: root, items: transcript.items, turns: transcript.turns)
        let changes = transcript.fileChanges
        NavigationStack {
            VStack(spacing: 0) {
                GlassSegments(options: [
                    (Segment.agents, "Agents"),
                    (Segment.checklist, checklist.map { "Checklist · \($0.completed)/\($0.total)" } ?? "Checklist"),
                    (Segment.changes, changes.isEmpty || transcript.hasOlder ? "Changes" : "Changes · \(changes.count)"),
                    (Segment.checkpoints, "Checkpoints"),
                ], selection: $segment)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .accessibilityIdentifier("work.segments")
                switch segment {
                case .agents: agents(rows)
                case .checklist: checklistPane(checklist)
                case .changes: changesPane(transcript, changes)
                case .checkpoints: CheckpointsPane(rootId: rootId)
                }
            }
            .background(Palette.canvas.ignoresSafeArea())
            .navigationTitle("Work")
            .navigationSubtitle(workSubtitle(title: root?.displayTitle ?? "", rows: rows))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done", role: .close) { dismiss() } }
            }
        }
        .modifier(LiveWorkLoading(rootId: rootId))
        .task(id: rootId) {
            let list: SubagentList? = try? await store.call("subagents/list", ["threadId": .string(rootId)])
            failed = Set(list?.failed_v1 ?? [])
        }
        .fullScreenCover(isPresented: $showingRedzone) {
            RedzoneScreen(rootId: rootId)
        }
        .confirmationDialog("Stop every running agent?", isPresented: $confirmingStop, titleVisibility: .visible) {
            Button("Stop All", role: .destructive) { stopAll(rows) }
        } message: {
            Text("Each running agent's current turn ends now, as Stop does in its own chat. Finished work and their chats stay.")
        }
    }

    // MARK: - Agents

    @ViewBuilder private func agents(_ rows: [WorkAgentRow]) -> some View {
        List {
            if rows.isEmpty {
                Text("No agents in this chat.")
                    .font(.subheadline)
                    .foregroundStyle(Palette.secondary)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            ForEach(rows) { row in
                WorkAgentRowView(row: row) {
                    dismiss()
                    store.open(row.id)
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 0, leading: 20 + CGFloat(max(0, row.depth - 1)) * 16, bottom: 0, trailing: 16))
            }
            if let error {
                ErrorLine(message: error)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            let live = rows.filter { $0.status == .running || $0.status == .blocked }
            HStack(spacing: 8) {
                // The core offers clients no pause, so the honest bulk action is Stop, behind a confirmation.
                Button { confirmingStop = true } label: {
                    HStack(spacing: 6) {
                        if stopping { ProgressView().controlSize(.small) }
                        Text("Stop All")
                    }
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 36)
                }
                .buttonStyle(.glass)
                .disabled(live.isEmpty || stopping)
                .accessibilityIdentifier("work.stopAll")
                if store.disabledPlugins?.contains("subagent-redzone") != true {
                    Button { showingRedzone = true } label: {
                        Text("Redzone")
                            .font(.subheadline.weight(.semibold))
                            .frame(maxWidth: .infinity, minHeight: 36)
                    }
                    .buttonStyle(.glass)
                    .disabled(rows.isEmpty)
                    .accessibilityIdentifier("work.redzone")
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
        }
    }

    private func stopAll(_ rows: [WorkAgentRow]) {
        let ids = rows.filter { $0.status == .running || $0.status == .blocked }.map(\.id)
        stopping = true
        error = nil
        Task {
            var failures: [String] = []
            for id in ids {
                do { try await store.abort(id) } catch { failures.append(describe(error)) }
            }
            stopping = false
            if let first = failures.first {
                error = failures.count == 1 ? "Couldn't stop one agent: \(first)" : "Couldn't stop \(failures.count) agents: \(first)"
            }
        }
    }

    // MARK: - Checklist

    @ViewBuilder private func checklistPane(_ checklist: AgentChecklist?) -> some View {
        if let checklist {
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    HStack(alignment: .firstTextBaseline) {
                        SectionLabel(text: "Checklist · \(checklist.completed) of \(checklist.total)")
                        Spacer(minLength: 8)
                        Text("steps completed, not time")
                            .font(.caption)
                            .foregroundStyle(Palette.secondary)
                    }
                    .padding(.top, 8)
                    StepsBar(completed: checklist.completed, total: checklist.total)
                        .padding(.top, 10)
                        .padding(.bottom, 6)
                    ForEach(checklist.items) { item in
                        HStack(spacing: 12) {
                            ChecklistMark(status: item.status)
                            Text(item.text)
                                .font(.subheadline.weight(ChecklistMark.textWeight(item.status)))
                                .foregroundStyle(ChecklistMark.textColor(item.status))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(minHeight: 40)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("\(item.status == .done ? "Done" : item.status == .inProgress ? "In progress" : "To do"): \(item.text)")
                    }
                }
                .padding(.horizontal, 20)
            }
            .accessibilityIdentifier("work.checklist")
        } else {
            ContentUnavailableView("No Checklist", systemImage: "checklist",
                                   description: Text("This chat's current turn hasn't recorded a checklist."))
        }
    }

    // MARK: - Changes

    @ViewBuilder private func changesPane(_ transcript: Transcript, _ changes: [FileChange]) -> some View {
        Group {
            if transcript.hasOlder {
                // Net changes need the chat's first edit of each file, so the earlier pages come in first.
                VStack(spacing: 12) {
                    if historyFailed {
                        ErrorLine(message: "Couldn't load the earlier messages. Try again.")
                        Button("Try Again") { historyFailed = false }
                            .buttonStyle(.glass)
                    } else {
                        ProgressView()
                        Text("Loading the whole chat…").font(.footnote).foregroundStyle(Palette.secondary)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(24)
                .task(id: historyFailed) {
                    guard !historyFailed else { return }
                    if !(await store.loadAllHistory(rootId)) { historyFailed = true }
                }
            } else {
                ChangesList(changes: changes)
                    .scrollContentBackground(.hidden)
            }
        }
        .accessibilityIdentifier("work.changes")
    }
}

/// One agent: its state mark, title and role, what it is doing or how it ended, and on the right how long it has run
/// and the requests its turn used against its budget.
private struct WorkAgentRowView: View {
    @Environment(ApolloStore.self) private var store
    let row: WorkAgentRow
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            HStack(spacing: 12) {
                StateMark(kind: .init(row.status))
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 8) {
                        Text(row.title)
                            .font(.body.weight(.medium))
                            .foregroundStyle(Palette.primary)
                            .lineLimit(1)
                        if let role = row.role { TinyChip(text: role) }
                    }
                    Text(row.line)
                        .font(.footnote)
                        .foregroundStyle(tint)
                        .lineLimit(1)
                }
                Spacer(minLength: 8)
                VStack(alignment: .trailing, spacing: 4) {
                    clock
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Palette.secondary)
                    if let requests = row.requestsLabel {
                        Text(requests)
                            .font(.caption2.monospaced())
                            .foregroundStyle(Palette.secondary)
                    }
                }
                .fixedSize()
            }
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        // A reconnect empties cached transcripts, so the key reloads this row too; nothing polls.
        .task(id: "\(row.id):\(store.transcript(for: row.id).phase == .empty)@\(store.attachCount)") { await store.load(row.id) }
        .accessibilityElement(children: .combine)
        .accessibilityLabel([row.title, row.role, row.status.label, row.line, row.requestsLabel.map { "\($0) model requests" }]
            .compactMap(\.self).joined(separator: ", "))
        .accessibilityHint("Opens this agent's chat")
        .accessibilityIdentifier("work.agent.\(row.id)")
    }

    private var tint: Color {
        switch row.status {
        case .waiting: Palette.approval
        case .failed, .stopped, .blocked: Palette.danger
        default: Palette.secondary
        }
    }

    @ViewBuilder private var clock: some View {
        switch row.status {
        case .done: Text("done")
        case .paused: Text("paused")
        case .queued: Text("queued")
        default:
            if let start = row.startedAt, row.status.live || row.endedAt != nil {
                SinceLabel(since: start, until: row.status.live ? nil : row.endedAt)
            }
        }
    }
}
