import SwiftUI

struct ContextInfo: Equatable {
    let usedTokens: Double?
    let limitTokens: Double?
}

func contextInfo(_ thread: ChatThread, model: ModelInfo?) -> ContextInfo {
    guard let usage = thread.usage, usage.modelId == thread.model else {
        return ContextInfo(usedTokens: nil, limitTokens: model?.contextWindow)
    }
    return ContextInfo(usedTokens: usage.inputTokens, limitTokens: usage.contextWindow ?? model?.contextWindow)
}

/// The message "Rewind to here" opened its sheet for.
struct RewindTarget: Identifiable {
    let message: UserMessage
    var id: String { message.id }
}

/// A slash command's answer above the composer; `text` nil while it is on its way.
struct SlashAnswer: Equatable {
    let title: String
    var text: String?
}

/// One session on Desk: the top bar (drawer, title with its session menu, context ring for the activity sheet), the
/// conversation, any request waiting on the owner docked above the composer with the goal and the queue, and the
/// composer with its slash commands, permission mode and dictation. Settings, changes, fork, rename and delete sit in the
/// session menu behind the title.
struct ThreadScreen: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.deskPreview) private var preview
    @Environment(\.deskPreviewDraft) private var previewDraft
    let threadId: String
    /// The composer's dictation; a preview can hand in one with a stand-in recognizer.
    var dictation: DictationController? = nil
    @State private var text = ""
    @FocusState private var typing: Bool
    @State private var tray = AttachmentTray()
    @State private var error: String?
    @State private var notice: String?
    @State private var working: String?
    @State private var renaming = false
    @State private var newTitle = ""
    @State private var confirmingDelete = false
    @State private var confirmingReset = false
    @State private var confirmingCompact = false
    @State private var showingSettings = false
    /// Every plugin (Settings → Plugins), from the activity sheet's Connectors note.
    @State private var showingPlugins = false
    @State private var showingUsage = false
    @State private var showingChanges = false
    @State private var showingAgents = false
    @State private var showingRedzone = false
    @State private var showingWork = false
    @State private var showingArtifacts = false
    @State private var showingMoveToWork = false
    @State private var showingActivity = false
    @State private var workSegment: WorkView.Segment = .agents
    @State private var changesFocus: String?
    @State private var sourceChanges: ProjectRef?
    @State private var showingStatusDetails = false
    /// Where the red "New" rule sits for this visit: captured once, when the chat opened with an unread reply.
    @State private var newRule: String?
    @State private var newRuleChecked = false
    @State private var confirmingHandoff = false
    @State private var sending = false
    @State private var follow = 0
    @State private var revealPlan = 0
    @State private var answer: SlashAnswer?
    /// The docked question's own answer field has the keyboard; the composer steps aside so the card fits.
    @State private var answeringQuestion = false
    /// Desk depth 2: the session's command files for the slash list, its rewind sheet and list, Commands, and the
    /// activity sheet opened on one section.
    @State private var commandList = CommandList.empty
    @State private var commandsError: String?
    @State private var rewinding: RewindTarget?
    @State private var showingRewinds = false
    @State private var showingCommands = false
    /// A command the slash list opens in the Commands sheet (a hidden one, or one a built-in hides).
    @State private var commandToOpen: CommandRoute?
    @State private var activityFocus: String?
    @State private var deleteRefusal: DeleteRefusal?

    var body: some View {
        let transcript = store.transcript(for: threadId)
        let thread = store.threads[threadId]
        let chrome = ThreadChrome(thread)
        TrajectoryView(transcript: transcript, thread: thread, follow: follow, revealPlan: revealPlan, actions: actions,
                       showChanges: reviewChanges, chat: chrome.foldsToolRuns, newRuleBefore: newRule,
                       openDetail: { if chrome.workView { workSegment = .agents; showingWork = true } else { showingAgents = true } },
                       loadOlder: { Task { await store.loadOlder(threadId) } },
                       agents: thread?.isBusy == true ? agentDescendants(of: threadId, in: Array(store.threads.values)).map(\.thread) : []) {
            Task { await store.load(threadId, latestTurns: latestTurns) }
        }
        .modifier(ConversationReadReceipt(threadId: threadId, transcript: transcript))
        .background(Palette.canvas.ignoresSafeArea())
        .safeAreaInset(edge: .top, spacing: 0) {
            VStack(spacing: 0) {
                DeskTopBar(title: thread?.displayTitle ?? "", subtitle: subtitle(thread), current: threadId,
                           context: thread.map { ContextUsage(thread: $0, store: store) },
                           openActivity: thread == nil ? nil : { openActivity(focus: nil) }) {
                    if let thread { sessionMenu(thread, transcript) }
                }
                if let thread, thread.isSubagent { AgentHeaderView(thread: thread, transcript: transcript, typing: typing) }
            }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) { bottom(thread, transcript) }
        .toolbar(.hidden, for: .navigationBar)
        .onAppear { if store.takeComposerFocus(threadId) { typing = true } }
        .task {
            if let previewDraft { text = previewDraft }
            guard preview.contains(.activity) else { return }
            if preview.contains(.connectors) { activityFocus = "connectors" }
            if preview.contains(.nested) { activityFocus = "nested" }
            try? await Task.sleep(for: .milliseconds(600))
            showingActivity = true
        }
        // The "New" rule: decided once, from the read state the chat had when it opened.
        .onChange(of: transcript.phase == .ready, initial: true) { _, ready in
            guard ready, !newRuleChecked else { return }
            newRuleChecked = true
            if store.isUnread(threadId) { newRule = NewRule.anchor(ThreadChrome(thread).foldsToolRuns ? transcript.chatRows : transcript.rows) }
        }
        // Opened from a notification or link on the other side, or just moved to Work: Home follows this chat.
        .onChange(of: thread?.surface, initial: true) { store.followSurface(of: threadId) }
        .task(id: store.attachCount) {
            await store.load(threadId, latestTurns: latestTurns)
        }
        // Slash commands from the session's project and computer: read again when either changes.
        .task(id: "\(threadId)|\(thread?.projectRoot ?? "")|\(thread?.connectionId ?? "")|\(store.attachCount)") { await loadCommands() }
        // A refused delete elsewhere (the drawer) offered this session's Worktree block.
        .onChange(of: store.revealWorktree, initial: true) { _, id in
            guard id == threadId else { return }
            store.revealWorktree = nil
            openActivity(focus: "worktree")
        }
        .sheet(item: $rewinding) { target in
            RewindSheet(threadId: threadId, message: target.message) { result in rewound(result) }
        }
        .sheet(isPresented: $showingRewinds) {
            RewindsSheet(threadId: threadId) { words in notice = words }
        }
        .sheet(isPresented: $showingCommands, onDismiss: { commandToOpen = nil; Task { await loadCommands() } }) {
            NavigationStack {
                CommandsScreen(threadId: threadId, open: commandToOpen)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { showingCommands = false } } }
            }
        }
        .alert("Couldn't Delete Session", isPresented: Binding(get: { deleteRefusal != nil }, set: { if !$0 { deleteRefusal = nil } }), presenting: deleteRefusal) { refusal in
            if refusal.worktree { Button("Open Worktree") { openActivity(focus: "worktree") } }
            Button("OK", role: .cancel) {}
        } message: { refusal in
            Text(refusal.reason)
        }
        .alert("Rename Chat", isPresented: $renaming) {
            TextField("Title", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !title.isEmpty else { return }
                perform { try await store.update(threadId, ["title": .string(title)]) }
            }
        }
        .confirmationDialog("Delete this chat?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete Chat", role: .destructive) { deleteSession() }
        } message: {
            Text("The transcript is removed from Apollo on every device.")
        }
        .confirmationDialog("Clear this chat?", isPresented: $confirmingReset, titleVisibility: .visible) {
            Button("Clear Chat", role: .destructive) { perform { try await store.reset(threadId) } }
        } message: {
            Text("Apollo permanently deletes this chat’s local history and context. The tab, project, model and settings stay. There is no undo.")
        }
        .confirmationDialog("Summarize older context?", isPresented: $confirmingCompact, titleVisibility: .visible) {
            Button("Summarize with Model") { compact() }
        } message: {
            Text("This uses model tokens. The full chat remains visible.")
        }
        .confirmationDialog("Hand off this chat?", isPresented: $confirmingHandoff, titleVisibility: .visible) {
            Button("Hand Off") { compact() }
        } message: {
            Text("Summarize older context into a handoff? This uses model tokens. Your full chat stays visible.")
        }
        .sheet(isPresented: $showingSettings) {
            ChatSettingsSheet(threadId: threadId)
        }
        .sheet(isPresented: $showingPlugins) {
            NavigationStack {
                PluginsScreen()
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { showingPlugins = false } } }
            }
        }
        .sheet(isPresented: $showingUsage) {
            NavigationStack { UsageScreen() }
        }
        .sheet(isPresented: $showingChanges) {
            ChangesView(changes: transcript.fileChanges, focus: changesFocus)
        }
        .sheet(isPresented: $showingActivity) {
            ActivitySheet(threadId: threadId, actions: activityActions(thread), focus: activityFocus)
        }
        .sheet(isPresented: $showingStatusDetails) {
            StatusDetailsSheet(threadId: threadId)
        }
        .sheet(item: $sourceChanges) { project in
            NavigationStack { ProjectChangesView(project: project) }
        }
        .sheet(isPresented: $showingAgents) {
            AgentListView(parentId: threadId)
        }
        .sheet(isPresented: $showingWork) {
            WorkView(rootId: threadId, segment: workSegment)
        }
        .sheet(isPresented: $showingArtifacts) {
            ArtifactsSheet(threadId: threadId)
        }
        .sheet(isPresented: $showingMoveToWork) {
            MoveToWorkSheet(threadId: threadId)
        }
        .fullScreenCover(isPresented: $showingRedzone) {
            RedzoneScreen(rootId: threadId)
        }
    }

    /// A chat opens on its latest turns; an agent's own chat loads whole, since its header totals the whole run.
    private var latestTurns: Int? {
        store.threads[threadId]?.isSubagent == true ? nil : ApolloStore.historyPage
    }

    /// Runs `action` once the whole chat is held, paging in what the latest page left out; says so if it could not.
    private func withWholeChat(_ label: String, _ action: @escaping @MainActor (Transcript) -> Void) {
        let transcript = store.transcript(for: threadId)
        guard transcript.hasOlder else { return action(transcript) }
        working = "Loading the whole chat…"
        error = nil
        Task {
            let whole = await store.loadAllHistory(threadId)
            working = nil
            if whole { action(transcript) } else { error = "\(label): couldn't load the earlier messages. Try again." }
        }
    }

    private func reviewChanges(_ path: String?) {
        withWholeChat("Review Changes") { _ in
            changesFocus = path
            showingChanges = true
        }
    }

    /// The panes the activity sheet opens; each closes the sheet first.
    private func activityActions(_ thread: ChatThread?) -> ActivitySheet.Actions {
        let hasAgents = store.threads.values.contains { $0.parentThreadId == threadId && $0.isSubagent }
        func after(_ action: @escaping () -> Void) -> () -> Void {
            { showingActivity = false; Task { try? await Task.sleep(for: .milliseconds(350)); action() } }
        }
        return ActivitySheet.Actions(
            work: { segment in after { workSegment = segment; showingWork = true }() },
            changes: { path in after { reviewChanges(path) }() },
            artifacts: after { showingArtifacts = true },
            agents: after { showingAgents = true },
            redzone: hasAgents && store.disabledPlugins?.contains("subagent-redzone") != true ? after { showingRedzone = true } : nil,
            statusDetails: after { showingStatusDetails = true },
            settings: after { showingSettings = true },
            sourceChanges: { project in after { sourceChanges = project }() },
            plugins: after { showingPlugins = true }
        )
    }

    private var actions: ConversationActions {
        ConversationActions(
            resend: { message in resend(message) },
            edit: { prompt in text = prompt },
            fork: { turnId in fork(through: turnId) },
            rewind: { message in endEditing(); rewinding = RewindTarget(message: message) }
        )
    }

    private func bottom(_ thread: ChatThread?, _ transcript: Transcript) -> some View {
        let requests = transcript.pendingRequests
        let busy = thread?.isBusy ?? false
        return VStack(spacing: 8) {
            if let request = requests.first {
                Group {
                    switch request {
                    case .approval(let approval):
                        ApprovalCard(request: approval, position: position(requests))
                    case .question(let question):
                        QuestionCard(question: question, position: position(requests), composing: typing,
                                     onExpand: { typing = false }, onAnswering: { answeringQuestion = $0 })
                    default:
                        EmptyView()
                    }
                }
                .id(request.id)
                .padding(.horizontal, 10)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            if let thread, let full = contextFull(thread) {
                HStack(spacing: 8) {
                    Label("Context \(full)% full", systemImage: "gauge.with.dots.needle.67percent")
                        .foregroundStyle(Palette.approval)
                    Spacer(minLength: 8)
                    Button("Summarize") { confirmingCompact = true }
                        .disabled(busy)
                }
                .font(.footnote.weight(.medium))
                .padding(.horizontal, 22)
            }
            if let working {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(working)
                }
                .font(.footnote)
                .foregroundStyle(Palette.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 22)
            }
            if let error {
                ErrorLine(message: error).padding(.horizontal, 22)
            }
            if let rewind = thread?.lastRewind_v1, rewind.undoneAt == nil {
                RewindBanner(threadId: threadId, rewind: rewind, busy: busy) { words in notice = words }
            }
            if let notice {
                Text(notice)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 22)
            }
            if let goal = thread?.goal {
                GoalBar(goal: goal) { op in try await store.goal(threadId, op: op) }
            }
            if let answer {
                SlashCard(title: answer.title, text: answer.text) { self.answer = nil }
            }
            if let queue = thread?.queue, !queue.isEmpty {
                QueueChips(queue: queue, edit: editQueued, steer: { queued in
                    perform { try await store.steerQueued(threadId, queuedId: queued.id) }
                }, remove: { queued in
                    perform { try await store.dequeue(threadId, queuedId: queued.id) }
                })
            }
            let entries = SlashCommand.query(text).map { SlashEntry.filter($0, commands: commandList.commands, shadowed: commandList.shadowed) } ?? []
            if !entries.isEmpty {
                SlashMenu(entries: entries, blocked: { blocked($0, busy: busy) }, pick: pick,
                          note: commandsError.map { "Couldn't read this session's commands: \($0)" })
                    .transition(.opacity)
            }
            if !(answeringQuestion && !requests.isEmpty) {
                Composer(
                    text: $text, tray: tray, placeholder: placeholder(thread, busy: busy), running: busy, waiting: !requests.isEmpty, sending: sending,
                    focus: $typing, dictation: dictation,
                    send: { submit(queue: false) },
                    // A command queues on its own while a run is going (`thread/command/run`), so it has no Queue.
                    queue: busy && SlashCommand.parse(text) == nil && invocation == nil ? { submit(queue: true) } : nil,
                    stop: { perform { try await store.abort(threadId) } },
                    cycleMode: thread.map { thread in { setMode(PermissionMode(mode: thread.mode, autonomy: thread.autonomy).next) } },
                    manageCommands: { endEditing(); showingCommands = true }
                ) {
                    ModelChip(model: thread?.model, effort: thread?.thinking, nextTurn: busy) { showingSettings = true }
                    if let thread {
                        ModeChip(mode: PermissionMode(mode: thread.mode, autonomy: thread.autonomy)) { setMode($0) }
                    }
                }
            }
        }
        .animation(.snappy, value: SlashCommand.query(text) == nil)
        .animation(.snappy, value: answeringQuestion)
        .modifier(LiveWorkLoading(rootId: threadId))
    }

    /// "Reply to Apollo"; while a run is active, Send steers it and Queue waits for it.
    private func placeholder(_ thread: ChatThread?, busy: Bool) -> String {
        if !store.transcript(for: threadId).pendingRequests.isEmpty { return "Waits in the queue until you answer" }
        if thread?.isSubagent == true { return busy ? "Steer this agent, or queue for later" : "Message this agent" }
        return busy ? "Steer the run, or queue for later" : "Reply to Apollo"
    }

    /// One `thread/update` with the mode's `mode` and `autonomy`.
    private func setMode(_ mode: PermissionMode) {
        guard let thread = store.threads[threadId] else { return }
        perform { try await store.update(threadId, mode.fields(current: thread.mode)) }
    }

    private func sessionMenu(_ thread: ChatThread, _ transcript: Transcript) -> some View {
        let agents = store.threads.values
            .filter { $0.parentThreadId == threadId && $0.lineageKind == "subagent" }
            .sorted { $0.updatedAt > $1.updatedAt }
        return Group {
            Section {
                Button("New Session", systemImage: "square.and.pencil") { store.startNewChat() }
                    .accessibilityIdentifier("thread.newChat")
                Button("Chat Settings", systemImage: "slider.horizontal.3") { showingSettings = true }
                Button("Usage", systemImage: "chart.bar.xaxis") { showingUsage = true }
                    .accessibilityIdentifier("thread.usage")
                Button("Copy Chat as Markdown", systemImage: "doc.on.doc") {
                    withWholeChat("Copy Chat as Markdown") { transcript in
                        UIPasteboard.general.string = transcript.markdown(title: thread.displayTitle)
                        notice = "Chat copied as Markdown."
                    }
                }
            }
            Section {
                Button(thread.isPinned ? "Unpin" : "Pin", systemImage: thread.isPinned ? "pin.slash" : "pin") {
                    perform { try await store.setPinned(threadId, !thread.isPinned) }
                }
                Button("Rename", systemImage: "pencil") {
                    newTitle = thread.title
                    renaming = true
                }
                Button("Fork Chat", systemImage: "arrow.triangle.branch") { fork(through: nil) }
                    .disabled(thread.isBusy)
                Button("Rewinds", systemImage: "arrow.uturn.backward") { showingRewinds = true }
                    .accessibilityIdentifier("thread.rewinds")
                Button("Summarize Older Context", systemImage: "text.append") { confirmingCompact = true }
                    .disabled(thread.isBusy)
            }
            if let parent = thread.parentThreadId.flatMap({ store.threads[$0] }) {
                Button("Open \(parent.displayTitle)", systemImage: "arrow.turn.left.up") { store.open(parent.id) }
            }
            // Desk: a session in a project folder can move into its own Git worktree while idle.
            if thread.worktree_v1 != nil {
                Button("Worktree", systemImage: "arrow.triangle.branch") { openActivity(focus: "worktree") }
                    .accessibilityIdentifier("thread.worktree")
            } else if !thread.isChat, !thread.isSubagent, thread.projectRoot != nil {
                Button {
                    workInWorktree()
                } label: {
                    Label("Work in a worktree", systemImage: "arrow.triangle.branch")
                    if thread.isBusy { Text("Available when the run ends") }
                }
                .disabled(thread.isBusy)
                .accessibilityIdentifier("thread.workInWorktree")
            }
            // A Chat thread can move to Work, one way; its access is the composer's permission mode now.
            if ThreadChrome(thread).moveToWork, !thread.isSubagent {
                Button("Move to Work…", systemImage: "folder") { showingMoveToWork = true }
                    .disabled(thread.isBusy)
                    .accessibilityIdentifier("thread.moveToWork")
            }
            Section {
                if ThreadChrome(thread).workView, !agents.isEmpty || !transcript.fileChanges.isEmpty || transcript.hasOlder
                    || currentChecklist(thread: thread, items: transcript.items, turns: transcript.turns) != nil {
                    Button("Work", systemImage: "square.stack.3d.up") { workSegment = .agents; showingWork = true }
                        .accessibilityIdentifier("thread.work")
                }
                Button("Commands", systemImage: "command") { showingCommands = true }
                    .accessibilityIdentifier("thread.commands")
                if ThreadChrome(thread).artifactsButton {
                    Button("Artifacts", systemImage: "doc.richtext") { showingArtifacts = true }
                        .accessibilityIdentifier("thread.artifacts")
                }
                if !agents.isEmpty {
                    Button("Agent Details", systemImage: "person.2") { showingAgents = true }
                    if store.disabledPlugins?.contains("subagent-redzone") != true {
                        Button("Redzone", systemImage: "sportscourt") { showingRedzone = true }
                            .accessibilityIdentifier("thread.redzone")
                    }
                }
            }
            Section {
                Button("Delete Chat", systemImage: "trash", role: .destructive) { confirmingDelete = true }
            }
        }
    }

    private func position(_ requests: [Item]) -> String? {
        requests.count > 1 ? "1 of \(requests.count)" : nil
    }

    /// "project · computer" under the title; "in <parent>" for an agent; the link state while offline.
    private func subtitle(_ thread: ChatThread?) -> String {
        guard store.link == .online else { return store.link.label }
        guard let thread else { return "" }
        if thread.isSubagent, let parent = thread.parentThreadId.flatMap({ store.threads[$0] }) { return "in \(parent.displayTitle)" }
        let computer = store.connections.first { $0.id == thread.connectionId }?.name
        // A Chat thread's scratch folder is not a workspace to show.
        let project = ThreadChrome(thread).workspaceLabel ? thread.projectLabel ?? thread.worktree_v1.map { lastPathComponent($0.checkoutRoot) } ?? thread.projectRoot.map(lastPathComponent) : "Chat"
        return sessionSubtitle(project: project, branch: thread.worktree_v1?.branch, computer: computer)
    }

    /// Percent of the context window the last request used, once it passes 80%.
    private func contextFull(_ thread: ChatThread) -> Int? {
        let info = contextInfo(thread, model: store.models.first { $0.id == thread.model })
        guard let used = info.usedTokens, let limit = info.limitTokens, limit > 0, used / limit >= 0.8 else { return nil }
        return Int((used / limit * 100).rounded())
    }

    /// A known `/command` runs; anything else (an unknown `/word`, a path) is sent as text.
    private func submit(queue: Bool) {
        if let slash = SlashCommand.parse(text) {
            run(slash.command, args: slash.args)
        } else if let invocation {
            Task { await runCommand(invocation) }
        } else {
            Task { await send(queue: queue) }
        }
    }

    /// While a run is active Send steers it and Queue holds the message for after it (a request waiting on the owner
    /// queues either way); sending a queued message's text again sends that one in now; an idle chat starts the next
    /// turn. A failure puts the text back ahead of anything typed since.
    private func send(_ override: String? = nil, directive: String? = nil, queue: Bool = false) async {
        guard !sending else { return }
        let original = override ?? text
        let prompt = original.trimmingCharacters(in: .whitespacesAndNewlines)
        let thread = store.threads[threadId]
        let again = prompt.isEmpty ? nil : steerTarget(thread?.queue ?? [], text: prompt, hasFiles: !tray.entries.isEmpty)
        guard !prompt.isEmpty || !tray.ids.isEmpty || again != nil, tray.isReady else { return }
        let busy = thread?.isBusy ?? false
        let route = SendRoute.decide(busy: busy, waiting: !store.transcript(for: threadId).pendingRequests.isEmpty,
                                     queueRequested: queue, repeatsQueued: again?.id)
        if directive != nil, busy {
            error = "Guided interviews start when the run ends."
            return
        }
        sending = true
        defer { sending = false }
        let saved = tray.entries
        let ids = tray.ids
        if override == nil { text = "" }
        tray.clear()
        error = nil
        notice = nil
        follow += 1
        do {
            switch route {
            case .steerQueued(let id): try await store.steerQueued(threadId, queuedId: id)
            case .queue: try await store.enqueue(threadId, text: prompt, attachmentIds: ids)
            case .steer: try await store.steer(threadId, text: prompt, attachmentIds: ids)
            case .prompt: try await store.prompt(threadId, text: prompt, attachmentIds: ids, directive: directive)
            }
        } catch {
            if !original.isEmpty { text = text.isEmpty ? original : "\(original)\n\n\(text)" }
            tray.restore(saved)
            let reason = describe(error)
            if route != .prompt {
                let bare = reason.replacingOccurrences(of: #"[.\s]+$"#, with: "", options: .regularExpression)
                self.error = "\(route.failurePrefix): \(bare).\(prompt.isEmpty ? "" : " Your message is back in the composer.")"
            } else {
                self.error = reason
            }
        }
    }

    /// Takes a queued message back into the box, files included, ahead of any draft.
    private func editQueued(_ queued: QueuedMessage) {
        perform {
            var files: [AttachmentInfo] = []
            for id in queued.attachmentIds ?? [] {
                // Metadata only (`attachment/info`): a video is never fetched whole.
                files.append(try await store.attachmentInfo(id))
            }
            try await store.dequeue(threadId, queuedId: queued.id)
            // A queued command comes back as its "/name arguments", so sending it runs the command again.
            let back = queued.command_v1?.label ?? queued.text
            text = text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? back : "\(back)\n\n\(text)"
            tray.adopt(files)
        }
    }

    // MARK: - Slash commands

    /// Why a command can't run right now, or nil.
    private func blocked(_ command: SlashCommand, busy: Bool) -> String? {
        command.need == .idle && busy ? "Available when the run ends" : nil
    }

    /// A tapped suggestion runs at once unless it needs arguments; then its name goes in the box to finish.
    private func pick(_ entry: SlashEntry) {
        switch entry {
        case .builtin(let command):
            if command.requiresArgs { text = "/\(command.name) " }
            else { run(command, args: "") }
        case .custom(let command, let shadowedBy):
            // A command a built-in hides opens in Commands to rename it.
            if shadowedBy != nil { return openCommand(command) }
            // A command file goes in the box to add arguments or files; Send runs it.
            text = "/\(command.name) "
            typing = true
        case .hidden(let command, _):
            // A command another one hides only opens: typing its name runs the winner.
            openCommand(command)
        }
    }

    /// Opens one command in the Commands sheet, by its own source.
    private func openCommand(_ command: CommandInfo) {
        if text.hasPrefix("/") { text = "" }
        endEditing()
        commandToOpen = CommandRoute(name: command.name, source: command.source)
        showingCommands = true
    }

    private func run(_ command: SlashCommand, args: String) {
        let busy = store.threads[threadId]?.isBusy ?? false
        if let reason = blocked(command, busy: busy) {
            error = "/\(command.name): \(reason)."
            return
        }
        text = ""
        error = nil
        notice = nil
        answer = nil
        Task {
            do {
                try await execute(command.name, args.trimmingCharacters(in: .whitespacesAndNewlines))
            } catch {
                self.error = "/\(command.name): \(describe(error))"
            }
        }
    }

    private struct SlashFailure: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    private func execute(_ name: String, _ args: String) async throws {
        guard let thread = store.threads[threadId] else { throw SlashFailure("This chat is not loaded yet.") }
        switch name {
        case "switch", "models", "model":
            try await switchModel(thread, args)
        case "effort":
            try await setEffort(thread, args)
        case "btw":
            guard !args.isEmpty else { throw SlashFailure("Ask a question after /btw.") }
            let title = "btw: \(args)"
            answer = SlashAnswer(title: title, text: nil)
            do {
                let reply = try await store.btw(threadId, text: args)
                if answer?.title == title { answer = SlashAnswer(title: title, text: reply) }
            } catch {
                if answer?.title == title { answer = nil }
                throw error
            }
        case "new", "clear":
            confirmingReset = true
        case "plan":
            try await store.update(threadId, ["mode": .string(thread.mode == .plan ? ThreadMode.normal.rawValue : ThreadMode.plan.rawValue)])
        case "normal", "orchestrate":
            try await store.update(threadId, ["mode": .string(name)])
        case "compact":
            compact()
        case "handoff":
            confirmingHandoff = true
        case "goal":
            switch args {
            case "":
                answer = SlashAnswer(title: "Goal", text: thread.goal.map { goal in
                    let budget = goal.tokenBudget.map { " of \(tokenCount($0))" } ?? ""
                    return "**\(goal.status.rawValue)** · \(tokenCount(goal.tokensUsed)) tokens used\(budget)\n\n\(goal.objective)"
                } ?? "No goal set. `/goal <objective>` sets one.")
            case "pause", "resume", "drop":
                try await store.goal(threadId, op: args)
            default:
                try await store.goal(threadId, op: "set", objective: args)
            }
        case "vibe":
            let on = thread.vibe?.on == true
            if !on && thread.mode == .plan { throw SlashFailure("Exit plan mode first.") }
            try await store.update(threadId, ["vibe": .bool(!on)])
        case "advisor":
            let current = thread.advisor
            func set(_ on: Bool) async throws {
                var advisor: [String: JSONValue] = ["on": .bool(on)]
                if let model = current?.model { advisor["model"] = .string(model) }
                try await store.update(threadId, ["advisor": .object(advisor)])
            }
            switch args.lowercased() {
            case "status":
                answer = SlashAnswer(title: "Advisor", text: current?.on == true
                    ? "**on** · reviews each round with \(modelLabel(current?.model ?? thread.model))\(current?.model == nil ? " (this chat's model)" : "")"
                    : "**off** · `/advisor` turns it on: a second model reviews each round and leaves notes.")
            case "": try await set(current?.on != true)
            case "on": try await set(true)
            case "off": try await set(false)
            default: throw SlashFailure("Try /advisor on, off or status.")
            }
        case "autoresearch":
            let op = args == "resume" || args == "stop" ? args : "start"
            let notice = try await store.autoresearch(threadId, op: op, text: op == "start" && !args.isEmpty ? args : nil)
            if let notice { answer = SlashAnswer(title: "Autoresearch", text: notice) }
        case "rename":
            var title = args
            if title.isEmpty {
                title = SlashCommand.cleanTitle(try await store.btw(threadId, text: SlashCommand.titlePrompt))
                guard !title.isEmpty else { throw SlashFailure("No title came back.") }
            }
            try await store.update(threadId, ["title": .string(title)])
        case "queue":
            guard !args.isEmpty else { throw SlashFailure("Write the message after /queue.") }
            try await store.enqueue(threadId, text: args)
        case "usage", "context":
            answer = usage(thread)
        case "fork":
            fork(through: nil)
        case "pin", "unpin":
            try await store.setPinned(threadId, name == "pin")
        case "dump":
            let transcript = store.transcript(for: threadId)
            if transcript.hasOlder, !(await store.loadAllHistory(threadId)) { throw SlashFailure("Couldn't load the earlier messages. Try again.") }
            UIPasteboard.general.string = transcript.markdown(title: thread.displayTitle)
            let messages = transcript.items.filter { item in
                switch item {
                case .user, .assistant: true
                default: false
                }
            }.count
            answer = SlashAnswer(title: "Transcript copied", text: "Copied \(messages) messages as markdown.")
        case "delete":
            confirmingDelete = true
        case "plan-review":
            let transcript = store.transcript(for: threadId)
            guard let plan = transcript.latestPlanId else { throw SlashFailure("No plan to review yet.") }
            // The newest plan may sit in an earlier page: bring the chat in until it is on screen.
            if latestPlanId(transcript.items) != plan, !(await store.loadAllHistory(threadId)) {
                throw SlashFailure("Couldn't load the earlier messages with that plan. Try again.")
            }
            revealPlan += 1
        case "guided-goal", "guided-plan":
            await send(args.isEmpty ? "(no idea yet)" : args, directive: name)
        default:
            throw SlashFailure("Not available here.")
        }
    }

    /// `/switch opus`, or OMP's `opus:high` with an effort level; no argument opens the model picker.
    private func switchModel(_ thread: ChatThread, _ query: String) async throws {
        guard !query.isEmpty else {
            showingSettings = true
            return
        }
        var name = query
        var level: ThinkingLevel?
        if let colon = query.firstMatch(of: /^(.*):(\w+)$/), let known = SlashCommand.levels[colon.2.lowercased()] {
            name = String(colon.1)
            level = known
        }
        guard let found = matchModel(store.models, name) else { throw SlashFailure("No model matches “\(query)”.") }
        let offered = found.thinkingLevels ?? []
        if let level, level != .auto, !offered.contains(level) {
            throw SlashFailure("\(modelLabel(found.id)) doesn't offer \(level.rawValue) effort.")
        }
        var patch: [String: JSONValue] = ["model": .string(found.id)]
        if let level {
            patch["thinking"] = .string(level.rawValue)
        } else if let thinking = thread.thinking, thinking != .auto, !offered.contains(thinking) {
            patch["thinking"] = .string(ThinkingLevel.auto.rawValue)
        }
        try await store.update(threadId, patch)
    }

    private func setEffort(_ thread: ChatThread, _ word: String) async throws {
        guard !word.isEmpty else {
            showingSettings = true
            return
        }
        let offered = store.models.first { $0.id == thread.model }?.thinkingLevels ?? []
        let choices = (["auto"] + offered.map(\.rawValue)).joined(separator: ", ")
        guard let level = SlashCommand.levels[word.lowercased()] else { throw SlashFailure("Unknown effort “\(word)”. Try \(choices).") }
        if level != .auto, !offered.contains(level) {
            throw SlashFailure(offered.isEmpty ? "\(modelLabel(thread.model)) has no effort setting." : "\(modelLabel(thread.model)) offers \(choices).")
        }
        try await store.update(threadId, ["thinking": .string(level.rawValue)])
    }

    /// The last request's tokens, context and cost, as reported.
    private func usage(_ thread: ChatThread) -> SlashAnswer {
        guard let usage = thread.usage else { return SlashAnswer(title: "Usage", text: "No usage reported for this chat yet.") }
        let model = usage.modelId ?? thread.model
        let window = usage.contextWindow ?? store.models.first { $0.id == model }?.contextWindow
        var rows = ["- Input: \(tokenCount(usage.inputTokens)) tokens"]
        if let output = usage.outputTokens { rows.append("- Output: \(tokenCount(output)) tokens") }
        if let cached = usage.cacheReadTokens { rows.append("- Cache read: \(tokenCount(cached)) tokens") }
        if let window, window > 0 {
            rows.append("- Context: \(Int(min(100, (usage.inputTokens / window * 100).rounded())))% of \(tokenCount(window))")
        } else {
            rows.append("- Context: window not reported")
        }
        if let cost = usage.costUsd { rows.append("- Cost: $\(String(format: "%.2f", cost))") }
        return SlashAnswer(title: "Usage · \(modelLabel(model))", text: "Last request:\n\n\(rows.joined(separator: "\n"))")
    }

    /// Sends an earlier prompt again, with its attachments, as a new turn.
    private func resend(_ message: UserMessage) {
        follow += 1
        perform { try await store.prompt(threadId, text: message.text, attachmentIds: message.attachments?.map(\.id) ?? []) }
    }

    private func fork(through turnId: String?) {
        working = turnId == nil ? "Forking chat…" : "Forking from this answer…"
        perform {
            defer { working = nil }
            _ = try await store.fork(threadId, through: turnId)
        }
    }

    private func compact() {
        working = "Summarizing older context…"
        perform {
            defer { working = nil }
            try await store.compact(threadId)
            notice = "Older context summarized. The full chat remains."
        }
    }

    // MARK: - Desk depth 2

    /// The composer's text as a command file's invocation, when it names one (and no built-in).
    private var invocation: CommandInvocation? {
        CommandInvocation.parse(text, commands: commandList.commands)
    }

    private func loadCommands() async {
        guard store.link == .online, store.threads[threadId] != nil else { return }
        do {
            commandList = try await store.commands(threadId)
            commandsError = nil
        } catch {
            // The slash list keeps the built-ins and says why the session's own are missing.
            commandsError = describe(error)
        }
    }

    /// Runs a command file: the core expands it and starts a turn, or queues it while a run is going. A failure puts
    /// the line and files back.
    private func runCommand(_ invocation: CommandInvocation) async {
        guard !sending, tray.isReady else { return }
        sending = true
        defer { sending = false }
        let original = text
        let saved = tray.entries
        let ids = tray.ids
        text = ""
        tray.clear()
        error = nil
        notice = nil
        follow += 1
        do {
            let ran = try await store.runCommand(threadId, invocation, attachmentIds: ids)
            if ran.queued != nil { notice = "/\(invocation.name) is queued for after this run." }
        } catch {
            text = text.isEmpty ? original : "\(original)\n\n\(text)"
            tray.restore(saved)
            self.error = "/\(invocation.name): \(describe(error)) Your command is back in the composer."
        }
    }

    private func openActivity(focus: String?) {
        endEditing()
        activityFocus = focus
        showingActivity = true
    }

    /// A rewind's message and files go back in the composer to edit, ahead of any draft; nothing is sent.
    private func rewound(_ result: RewindDone) {
        if result.rewind.mode != .code {
            let draft = text.trimmingCharacters(in: .whitespacesAndNewlines)
            text = draft.isEmpty ? result.text : "\(result.text)\n\n\(text)"
            tray.adopt(result.attachments)
        }
        error = nil
        notice = RewindChoice.done(result)
    }

    private func workInWorktree() {
        working = "Making this session's worktree…"
        perform {
            defer { working = nil }
            let worktree = try await store.createWorktree(threadId)
            notice = "This session now works in its own worktree on \(worktree.branch). Apply its changes from the activity sheet."
        }
    }

    /// Delete, saying why when the core refuses; a session with its own worktree offers that block.
    private func deleteSession() {
        error = nil
        let thread = store.threads[threadId]
        Task {
            do {
                try await store.delete(threadId)
            } catch {
                deleteRefusal = DeleteRefusal(threadId: threadId, title: thread?.displayTitle ?? "", reason: describe(error),
                                              worktree: thread?.worktree_v1 != nil)
            }
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        error = nil
        Task {
            do {
                try await action()
            } catch {
                self.error = describe(error)
            }
        }
    }
}
