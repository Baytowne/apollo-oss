import SwiftUI

/// Desk's new session: a composer from the first frame. The first send creates and titles the thread, on no project until
/// the owner picks one; the place chips under the composer say whether it is a Chat or Work in a folder (and on which
/// computer); model, effort and permission mode sit in the composer. It defaults to the kind of the chat opened last.
struct NewChatView: View {
    @Environment(ApolloStore.self) private var store
    let browseProjects: () -> Void
    @State private var tray = AttachmentTray()
    @State private var submission = NewChatSubmission()
    @State private var showingSettings = false
    @State private var showingCommands = false
    @FocusState private var typing: Bool
    /// The composer's dictation; a preview can hand in one with a stand-in recognizer.
    var dictation: DictationController? = nil

    private var project: ProjectRef? {
        switch store.draft.project {
        case .latest: store.projects.first
        case .none: nil
        case .project(let project): project
        }
    }

    /// Started on Home's Chat side: no project, connection or access to pick; model and effort stay.
    private var chat: Bool { store.draft.surface == .chat }

    private var connectionId: String? {
        project?.connectionId ?? store.draft.connectionId ?? store.connections.first?.id
    }

    private var model: String? {
        store.draft.model ?? store.defaultModel ?? store.models.first(where: { $0.provider != "anthropic" })?.id
    }

    /// The mode the first send will set: the owner's pick, else what the server gives a new chat of this kind.
    private var permission: PermissionMode? {
        store.draft.permission ?? (chat ? .auto : store.defaultPermission)
    }

    var body: some View {
        @Bindable var store = store
        // Desk's new session: the Apollo mark and one question, the composer under it, then where it runs.
        VStack(spacing: 16) {
            Spacer()
            ApolloMark()
                .stroke(Palette.accentText, style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                .frame(width: 34, height: 34)
                .accessibilityHidden(true)
            Text("What should we build?")
                .font(.title2.weight(.medium))
                .foregroundStyle(Palette.primary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 32)
                .accessibilityAddTraits(.isHeader)
            VStack(spacing: 8) {
                if let error = submission.error { ErrorLine(message: error).padding(.horizontal, 22) }
                Composer(text: $store.draft.text, tray: tray, placeholder: "Describe what to build", sending: submission.sending,
                         editingLocked: submission.sending, focus: $typing, dictation: dictation, send: { Task { await send() } },
                         cycleMode: { store.draft.permission = (permission ?? .ask).next },
                         manageCommands: { endEditing(); showingCommands = true }) {
                    ModelChip(model: model, effort: store.draft.thinking) { showingSettings = true }
                    ModeChip(mode: permission) { store.draft.permission = $0 }
                }
            }
            .padding(.horizontal, 2)
            place
            if store.link != .online {
                Text(store.link.label)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
            }
            Spacer()
            Spacer()
        }
        .frame(maxWidth: .infinity)
        .contentShape(.rect)
        .onTapGesture { endEditing() }
        .background(Palette.canvas.ignoresSafeArea())
        .safeAreaInset(edge: .top, spacing: 0) {
            DeskTopBar(title: "New session", subtitle: placeLine) {
                Button("Chat Settings", systemImage: "slider.horizontal.3") { showingSettings = true }
                Button("Browse Folders…", systemImage: "folder.badge.plus", action: browseProjects)
            }
        }
        .toolbar(.hidden, for: .navigationBar)
        .task(id: store.attachCount) { if store.link == .online { await store.refreshDefaults() } }
        .sheet(isPresented: $showingSettings) {
            ChatSettingsSheet(threadId: nil)
        }
        // No session yet: the picked folder's commands on its computer (personal ones only for a Chat).
        .sheet(isPresented: $showingCommands) {
            NavigationStack {
                CommandsScreen(threadId: nil, place: commandPlace)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { showingCommands = false } } }
            }
        }
    }

    /// Where the Commands sheet reads commands before the session exists: the picked computer and folder.
    private var commandPlace: CommandWhere? {
        guard !chat, let connectionId else { return nil }
        return CommandWhere(connectionId: connectionId, projectRoot: project?.path)
    }

    /// "Apollo · Windows PC" under the title: where the first send runs.
    private var placeLine: String {
        if chat { return "Chat" }
        let computer = store.connections.first { $0.id == connectionId }?.name
        return [project?.label ?? "No project", computer].compactMap(\.self).joined(separator: " · ")
    }

    /// Where the first send runs: a Chat (the core's own connection, nothing to pick), a project folder, or a computer
    /// when Work has no project.
    private var place: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 8) {
                pickers
                worktreeToggle
            }
            VStack(spacing: 4) {
                HStack(spacing: 8) { pickers }
                worktreeToggle
            }
        }
        .disabled(submission.hasCreatedThread || submission.sending)
    }

    /// Desk: "Use a worktree" for a Work session in a project folder; the core refuses a folder outside Git, in words
    /// shown above the composer, and leaves no session behind.
    @ViewBuilder private var worktreeToggle: some View {
        if !chat, project != nil {
            @Bindable var store = store
            Button { store.draft.worktree.toggle() } label: {
                HStack(spacing: 6) {
                    Image(systemName: store.draft.worktree ? "checkmark.circle.fill" : "circle")
                        .foregroundStyle(store.draft.worktree ? Palette.accentText : Palette.tertiary)
                    Text("Use a worktree").lineLimit(1)
                }
                .font(.subheadline)
                .foregroundStyle(Palette.secondary)
                .padding(.horizontal, 14)
                .frame(height: 34)
                .background(Color.white.opacity(store.draft.worktree ? 0.1 : 0.07), in: .capsule)
                .frame(minHeight: 44)
                .contentShape(.capsule)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Use a worktree")
            .accessibilityValue(store.draft.worktree ? "On" : "Off")
            .accessibilityHint("Starts this session in its own Git worktree, so its edits stay apart until you apply them")
            .accessibilityAddTraits(.isToggle)
            .accessibilityIdentifier("newchat.worktree")
        }
    }

    @ViewBuilder private var pickers: some View {
        Menu {
            Button("Chat", systemImage: "bubble.left") { store.chooseSurface(.chat) }
            ForEach(store.projects.prefix(6)) { candidate in
                Button(candidate.label) { store.chooseProject(candidate) }
            }
            Button("No Project", systemImage: "tray") {
                store.chooseSurface(.work)
                store.draft.project = .none
            }
            Divider()
            Button("Browse Folders…", systemImage: "folder.badge.plus", action: browseProjects)
        } label: {
            placeLabel(chat ? "Chat" : project?.label ?? "No project", systemImage: chat ? "bubble.left" : "folder")
        }
        .accessibilityLabel(chat ? "Thread: Chat" : "Project: \(project?.label ?? "none")")
        .accessibilityIdentifier("newchat.project")
        if !chat, project == nil, store.connections.count > 1 {
            Menu {
                ForEach(store.connections) { connection in
                    Button(connection.name) { store.draft.connectionId = connection.id }
                }
            } label: {
                placeLabel(connectionName, systemImage: "desktopcomputer")
            }
            .accessibilityLabel("Computer: \(connectionName)")
        }
    }

    private func placeLabel(_ title: String, systemImage: String) -> some View {
        HStack(spacing: 6) {
            Image(systemName: systemImage)
            Text(title).lineLimit(1)
            Image(systemName: "chevron.down").font(.caption2.weight(.semibold))
        }
        .font(.subheadline)
        .foregroundStyle(Palette.secondary)
        .padding(.horizontal, 14)
        .frame(height: 34)
        .background(Color.white.opacity(0.07), in: .capsule)
        .frame(minHeight: 44)
        .contentShape(.capsule)
    }

    private var connectionName: String {
        store.connections.first { $0.id == connectionId }?.name ?? "Computer"
    }

    private func send() async {
        await submission.send(store: store, tray: tray, connectionId: connectionId, projectRoot: project?.path, model: model, focusComposer: { typing })
    }
}
