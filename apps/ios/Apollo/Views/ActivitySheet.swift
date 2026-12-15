import SwiftUI

/// What `settings/get` says about connectors: the plugins the core runs and its MCP servers, each with its state.
struct ConnectorsSnapshot: Decodable, Sendable {
    struct Server: Decodable, Identifiable, Sendable {
        let name: String
        let transport: String?
        let state: String
        let error: String?
        var id: String { name }
    }
    let plugins: [PluginSummary]
    let mcpServers: [Server]?

    /// The Connectors section lists MCP servers, the plugins the owner added (`origin_v1` "owner", switched off ones
    /// too, marked off) and anything failing; the plugins that come with Apollo are counted in a note. A core without
    /// `origin_v1` marks only its own built-ins, so then only healthy built-ins stay out.
    static func visible(_ plugins: [PluginSummary]) -> (shown: [PluginSummary], hidden: Int, knowsOrigin: Bool) {
        let failing = { (p: PluginSummary) in p.state == "error" || !(p.error ?? "").isEmpty }
        let shown = plugins.filter { p in failing(p) || (p.origin_v1.map { $0 == "owner" } ?? (p.builtin != true)) }
        return (shown, plugins.count - shown.count, plugins.allSatisfy { $0.origin_v1 != nil })
    }

    /// The note for the plugins left out.
    static func hiddenNote(_ count: Int, knowsOrigin: Bool) -> String {
        knowsOrigin
            ? "\(count == 1 ? "1 plugin that comes" : "\(count) plugins that come") with Apollo not listed."
            : "\(count == 1 ? "1 built-in plugin" : "\(count) built-in plugins") not listed: \(count == 1 ? "it's" : "all") working."
    }
}

/// The activity sheet's order, its urgent notices and its shortcuts menu, apart from the view so tests can read them.
enum ActivityLayout {
    /// What leads the sheet, each shown only when it holds something.
    static let top = ["nested", "outputs"]
    /// What the collapsed "Session details" group holds, each still a section that folds.
    static let details = ["env", "context", "instructions", "connectors"]
    /// The group's open state, kept on the phone; closed until the owner opens it.
    static let detailsOpenKey = "apollo.desk.activityDetailsOpen"
    /// Context at or above this share of the window gets a notice above the group.
    static let contextWarning = 0.8

    static func savedDetailsOpen(_ defaults: UserDefaults = .standard) -> Bool { defaults.bool(forKey: detailsOpenKey) }
    static func saveDetailsOpen(_ open: Bool, _ defaults: UserDefaults = .standard) { defaults.set(open, forKey: detailsOpenKey) }

    /// The details section that holds a focus target ("worktree" sits in Environment); nil for one outside the group.
    static func detailsSection(for focus: String) -> String? {
        switch focus {
        case "worktree", "env": "env"
        case "context", "instructions", "connectors": focus
        default: nil
        }
    }

    /// A one-line notice above the group for something urgent inside it; tapping opens the group at `section` and
    /// scrolls to `target`.
    struct Notice: Equatable, Identifiable {
        let id: String
        let text: String
        let section: String
        let target: String
    }

    /// A worktree with conflicts or a blocked apply, failing connectors (by name), and context at or above 80 %.
    static func notices(worktree: WorktreeStatus?, failingConnectors: [String], context: Double?) -> [Notice] {
        var out: [Notice] = []
        if let worktree {
            if !worktree.conflicts.isEmpty {
                out.append(Notice(id: "worktree", text: "Worktree conflicts with the checkout in \(plural(worktree.conflicts.count, "file"))",
                                  section: "env", target: "worktree"))
            } else if let reason = worktree.blocked.first {
                out.append(Notice(id: "worktree", text: "Worktree can't apply: \(reason)", section: "env", target: "worktree"))
            }
        }
        if let first = failingConnectors.first {
            let text = failingConnectors.count == 1 ? "Connector failing: \(first)" : "\(failingConnectors.count) connectors failing"
            out.append(Notice(id: "connectors", text: text, section: "connectors", target: "connectors"))
        }
        if let context, context >= contextWarning {
            out.append(Notice(id: "context", text: "Context \(Int((context * 100).rounded()))% full", section: "context", target: "context"))
        }
        return out
    }

    /// The panes the sheet opens, gathered in one menu at its top.
    enum Shortcut: Equatable { case review, artifacts, checkpoints, work, agentDetails, redzone, sourceChanges, chatSettings }

    static func shortcuts(isChat: Bool, hasChanges: Bool, hasAgents: Bool, redzone: Bool, sourceChanges: Bool) -> [Shortcut] {
        var out: [Shortcut] = []
        if hasChanges { out.append(.review) }
        out.append(.artifacts)
        if !isChat { out.append(.checkpoints) }
        if hasAgents {
            out += [.work, .agentDetails]
            if redzone { out.append(.redzone) }
        }
        if sourceChanges { out.append(.sourceChanges) }
        out.append(.chatSettings)
        return out
    }

    /// The one quiet line when neither Nested sessions nor Outputs has anything; nil while either does.
    static func emptyLine(agents: Int, changes: Int, isChat: Bool, hasOlder: Bool) -> String? {
        guard agents == 0, changes == 0 else { return nil }
        if isChat { return "No agents in this chat yet." }
        return hasOlder ? "No agents, and no edits in the loaded part of this session." : "No agents or file edits yet."
    }
}

/// Desk's activity sheet (SPEC: Activity panel, iPhone): Nested sessions and Outputs lead; Environment (with the
/// session's Worktree block), Context, Instructions and Connectors sit in a "Session details" group that starts closed
/// and remembers its state. Anything urgent in it (a worktree with conflicts or blocked, a failing connector, context
/// at 80 % or more) shows a one-line notice at the top that opens the group at that section. The panes Apollo keeps
/// elsewhere (Work and its tabs, review, artifacts, checkpoints, agent details, Redzone, source changes, chat settings)
/// open from the menu at the top; status details from Context.
struct ActivitySheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    let actions: Actions
    /// A section to scroll to on open: "worktree" for a refused delete's offer.
    var focus: String? = nil
    @State private var workspace: ThreadWorkspace?
    @State private var workspaceError: String?
    @State private var connectors: ConnectorsSnapshot?
    @State private var connectorsError: String?
    @State private var folded: Set<String> = []
    @State private var confirmingCompact = false
    @State private var compacting = false
    @State private var compactNote: String?
    @State private var compactError: String?
    @State private var instructions: InstructionList?
    @State private var detailsOpen = ActivityLayout.savedDetailsOpen()
    @State private var worktreeStatus: WorktreeStatus?

    /// The panes this sheet opens, owned by the session screen.
    struct Actions {
        var work: (WorkView.Segment) -> Void = { _ in }
        var changes: (String?) -> Void = { _ in }
        var artifacts: () -> Void = {}
        var agents: () -> Void = {}
        var redzone: (() -> Void)? = nil
        var statusDetails: () -> Void = {}
        var settings: () -> Void = {}
        var sourceChanges: ((ProjectRef) -> Void)? = nil
        /// Settings → Plugins, every plugin (the Connectors note's link).
        var plugins: () -> Void = {}
    }

    var body: some View {
        let thread = store.threads[threadId]
        ScrollViewReader { reader in
        ScrollView {
            VStack(alignment: .leading, spacing: 6) {
                if let thread {
                    let agents = nestedRows
                    let changes = fileChanges(thread)
                    header(thread, hasAgents: !agents.isEmpty, hasChanges: !changes.isEmpty)
                    // By text: a notice's id names its section, which is also the scroll target's id.
                    ForEach(notices(thread), id: \.text) { notice in
                        noticeRow(notice) { open(notice.section, scrollTo: notice.target, reader: reader) }
                    }
                    ForEach(ActivityLayout.top, id: \.self) { key in
                        switch key {
                        case "nested": if !agents.isEmpty { nested(agents) }
                        default: if !changes.isEmpty { outputs(changes) }
                        }
                    }
                    if let line = ActivityLayout.emptyLine(agents: agents.count, changes: changes.count, isChat: thread.isChat,
                                                           hasOlder: store.transcript(for: threadId).hasOlder) {
                        note(line).frame(minHeight: 36).accessibilityIdentifier("activity.empty")
                    }
                    details(thread)
                } else {
                    Color.clear.frame(height: 14)
                    Text("This session isn't loaded yet.").font(.subheadline).foregroundStyle(Palette.secondary)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 26)
        }
        .task(id: focus) {
            guard let focus else { return }
            try? await Task.sleep(for: .milliseconds(450))
            open(ActivityLayout.detailsSection(for: focus) ?? focus, scrollTo: focus, reader: reader)
        }
        }
        .background(Palette.drawer)
        .presentationDetents([.fraction(0.8), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(Palette.drawer)
        .presentationCornerRadius(22)
        .task(id: "\(threadId)-\(store.attachCount)") { await load() }
        .onChange(of: store.threads[threadId]?.isBusy) { _, busy in
            // A turn that ended may have changed the worktree: read its status again for the notice.
            if busy == false { Task { await loadWorktree() } }
        }
        .confirmationDialog("Compact this session's context?", isPresented: $confirmingCompact, titleVisibility: .visible) {
            Button("Compact Now") { compact() }
        } message: {
            Text("Apollo summarizes older context with the model, which uses tokens. The full chat stays visible.")
        }
    }

    /// Opens `section` (inside the details group when it lives there) and scrolls to `target`.
    private func open(_ section: String, scrollTo target: String, reader: ScrollViewProxy) {
        if ActivityLayout.details.contains(section) { detailsOpen = true }
        // Connectors starts folded, so its key in `folded` means open.
        if section == "connectors" { folded.insert(section) } else { folded.remove(section) }
        Task {
            try? await Task.sleep(for: .milliseconds(120))
            withAnimation { reader.scrollTo(target, anchor: .top) }
        }
    }

    // MARK: Top

    private func header(_ thread: ChatThread, hasAgents: Bool, hasChanges: Bool) -> some View {
        HStack(spacing: 8) {
            Text("Activity").font(.headline).foregroundStyle(Palette.primary).accessibilityAddTraits(.isHeader)
            Spacer(minLength: 8)
            Menu {
                ForEach(ActivityLayout.shortcuts(isChat: thread.isChat, hasChanges: hasChanges, hasAgents: hasAgents, redzone: actions.redzone != nil,
                                                 sourceChanges: thread.projectRoot != nil && actions.sourceChanges != nil), id: \.self) { item in
                    shortcut(item, thread)
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Palette.secondary)
                    .frame(width: 34, height: 34)
                    .background(Color.white.opacity(0.08), in: .circle)
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .accessibilityLabel("More")
            .accessibilityHint("Review, artifacts, checkpoints, Work, agent details, Redzone, source changes and chat settings")
            .accessibilityIdentifier("activity.more")
        }
        .padding(.top, 12)
    }

    @ViewBuilder private func shortcut(_ item: ActivityLayout.Shortcut, _ thread: ChatThread) -> some View {
        switch item {
        case .review: Button("Review Changes", systemImage: "plus.forwardslash.minus") { actions.changes(nil) }
        case .artifacts: Button("Artifacts", systemImage: "square.stack", action: actions.artifacts)
        case .checkpoints: Button("Checkpoints", systemImage: "clock.arrow.circlepath") { actions.work(.checkpoints) }
        case .work: Button("Work", systemImage: "rectangle.stack") { dismiss(); actions.work(.agents) }
        case .agentDetails: Button("Agent Details", systemImage: "person.2") { dismiss(); actions.agents() }
        case .redzone: if let redzone = actions.redzone { Button("Redzone", systemImage: "waveform.path.ecg") { dismiss(); redzone() } }
        case .sourceChanges:
            if let root = thread.projectRoot, let open = actions.sourceChanges {
                Button("Source Changes", systemImage: "arrow.triangle.branch") {
                    open(ProjectRef(connectionId: thread.connectionId, path: root, label: HomeInbox.projectName(thread) ?? lastPathComponent(root)))
                }
            }
        case .chatSettings: Button("Chat Settings", systemImage: "slider.horizontal.3", action: actions.settings)
        }
    }

    private func notices(_ thread: ChatThread) -> [ActivityLayout.Notice] {
        let worktree = worktreeStatus.flatMap { $0.worktree.id == thread.worktree_v1?.id ? $0 : nil }
        return ActivityLayout.notices(worktree: worktree, failingConnectors: failingConnectors,
                                      context: ContextUsage(thread: thread, store: store).fraction)
    }

    private var failingConnectors: [String] {
        let plugins = ConnectorsSnapshot.visible(connectors?.plugins ?? store.server?.plugins ?? []).shown
            .filter { $0.state == "error" || !($0.error ?? "").isEmpty }.map { $0.title ?? $0.id }
        let servers = (connectors?.mcpServers ?? []).filter { $0.state == "error" }.map(\.name)
        return servers + plugins
    }

    private func noticeRow(_ notice: ActivityLayout.Notice, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").font(.caption).foregroundStyle(Palette.approval)
                Text(notice.text).font(.footnote).foregroundStyle(Palette.primary).lineLimit(1).truncationMode(.tail)
                Spacer(minLength: 6)
                Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Palette.tertiary)
            }
            .padding(.horizontal, 12)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .background(Palette.approval.opacity(0.1), in: .rect(cornerRadius: 10))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint("Opens Session details at this")
        .accessibilityIdentifier("activity.notice.\(notice.id)")
    }

    // MARK: Session details

    private func details(_ thread: ChatThread) -> some View {
        let usage = ContextUsage(thread: thread, store: store)
        let place = HomeInbox.projectName(thread) ?? store.connections.first { $0.id == thread.connectionId }?.name
        let summary = [place, usage.fraction == nil ? nil : "\(usage.label) context"].compactMap(\.self).joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                detailsOpen.toggle()
                ActivityLayout.saveDetailsOpen(detailsOpen)
            } label: {
                HStack(spacing: 6) {
                    Text("Session details").font(.subheadline).foregroundStyle(Palette.primary)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 9, weight: .semibold))
                        .foregroundStyle(Palette.tertiary)
                        .rotationEffect(.degrees(detailsOpen ? 0 : -90))
                    Spacer(minLength: 6)
                    Text(summary).font(.footnote).foregroundStyle(Palette.tertiary).lineLimit(1)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 48)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Session details\(summary.isEmpty ? "" : ", \(summary)")")
            .accessibilityValue(detailsOpen ? "Expanded" : "Collapsed")
            .accessibilityHint("Environment, context, instructions and connectors")
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("activity.details")
            if detailsOpen {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(ActivityLayout.details, id: \.self) { key in
                        switch key {
                        case "env": environment(thread)
                        case "context": context(thread)
                        case "instructions": if !thread.isChat, thread.projectRoot != nil { instructionsSection(thread) }
                        default: connectorsSection
                        }
                    }
                }
                .padding(.horizontal, 12)
                .padding(.bottom, 4)
            }
        }
        .background(Color.white.opacity(0.035), in: .rect(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline, lineWidth: 1))
        .padding(.top, 10)
    }

    // MARK: Sections

    private func environment(_ thread: ChatThread) -> some View {
        let computer = store.connections.first { $0.id == thread.connectionId }?.name ?? (thread.isChat ? "This core's computer" : "Unknown computer")
        let folder = thread.isChat ? "Chat (no folder)" : thread.projectRoot ?? "No folder"
        return section("env", "Environment", trailing: HomeInbox.projectName(thread) ?? computer) {
            row("Computer", computer)
            row("Folder", folder, mono: thread.projectRoot != nil)
            if let branch = workspace?.branch { row("Branch", branch, mono: true) }
            if thread.worktree_v1 == nil, let worktree = workspace?.worktreePath { row("Worktree", worktree, mono: true) }
            if let workspaceError, !thread.isChat { note("Branch unknown: \(workspaceError)", error: true) }
            if thread.worktree_v1 != nil {
                WorktreeBlock(thread: thread) { path in actions.changes(path) }
                    .id("worktree")
            }
        }
        .id("env")
    }

    private func context(_ thread: ChatThread) -> some View {
        let usage = ContextUsage(thread: thread, store: store)
        return section("context", "Context", trailingView: AnyView(HStack(spacing: 8) {
            Text(usage.fraction == nil ? "—" : usage.label).font(.footnote.monospacedDigit()).foregroundStyle(Palette.tertiary)
            if let fraction = usage.fraction {
                Capsule().fill(Color.white.opacity(0.12)).frame(width: 26, height: 4)
                    .overlay(alignment: .leading) { Capsule().fill(Palette.accent).frame(width: 26 * fraction, height: 4) }
            }
        })) {
            row("Used", usage.fraction.map { _ in "\(usage.label) of the window" } ?? usage.label)
            if let input = usage.inputTokens { row("Last request", "\(tokenCount(input)) tokens in") }
            if let compactNote { note(compactNote) }
            if let compactError { note(compactError, error: true) }
            HStack(spacing: 8) {
                small(compacting ? "Compacting…" : "Compact now") { confirmingCompact = true }
                    .disabled(thread.isBusy || compacting)
                small("Details", action: actions.statusDetails)
            }
            if thread.isBusy { note("Compacting waits until the run ends.") }
        }
        .id("context")
    }

    private func instructionsSection(_ thread: ChatThread) -> some View {
        let loaded = instructions?.files.filter(\.loaded).count
        return section("instructions", "Instructions", trailing: loaded.map { plural($0, "file") + " loaded" } ?? "") {
            InstructionsList(thread: thread, list: $instructions)
        }
        .id("instructions")
    }

    private var connectorsSection: some View {
        let visible = ConnectorsSnapshot.visible(connectors?.plugins ?? store.server?.plugins ?? [])
        let plugins = visible.shown
        let servers = connectors?.mcpServers ?? []
        let ready = plugins.filter { $0.state == "active" }.count + servers.filter { $0.state == "ready" }.count
        let total = plugins.count + servers.count
        return section("connectors", "Connectors", trailing: total == 0 ? "" : "\(ready) of \(total) on", startFolded: true) {
            if let connectorsError { note("Couldn't read connectors: \(connectorsError)", error: true) }
            ForEach(servers) { server in
                status(server.name, kind: "MCP", state: server.state, error: server.error)
            }
            ForEach(plugins) { plugin in
                status(plugin.title ?? plugin.id, kind: "Plugin", state: plugin.state, error: plugin.error)
            }
            if total == 0, connectorsError == nil { note(connectors == nil ? "Loading…" : "No MCP servers or added plugins.") }
            if visible.hidden > 0 {
                HStack(spacing: 8) {
                    note(ConnectorsSnapshot.hiddenNote(visible.hidden, knowsOrigin: visible.knowsOrigin))
                    Spacer(minLength: 4)
                    small("All plugins", action: actions.plugins)
                        .accessibilityHint("Opens Settings → Plugins")
                }
            }
        }
        .id("connectors")
    }

    /// This session's agents at any depth.
    private var nestedRows: [SessionRow] {
        DeskSessions.nested(under: threadId, threads: Array(store.threads.values)) { store.isUnread($0) }
    }

    private func fileChanges(_ thread: ChatThread) -> [FileChange] {
        thread.isChat ? [] : store.transcript(for: threadId).fileChanges
    }

    /// Live agents and the newest few; "Show N more" lists the rest.
    private func nested(_ rows: [SessionRow]) -> some View {
        let all = folded.contains("nested-all")
        let capped = DeskSessions.capped(rows)
        let shown = all ? rows : capped.rows
        return section("nested", "Nested sessions", trailing: "\(rows.count)") {
            ForEach(shown) { item in
                Button {
                    dismiss()
                    store.open(item.node.id)
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "arrow.triangle.branch").font(.caption).foregroundStyle(Palette.tertiary)
                        Text(item.node.title).font(.subheadline).foregroundStyle(Palette.primary).lineLimit(1)
                        Spacer(minLength: 6)
                        if item.node.failed { Text("Failed").font(.caption).foregroundStyle(Palette.danger) }
                        SessionDotView(dot: item.node.dot)
                    }
                    .padding(.leading, CGFloat(item.depth) * 16)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel([item.node.title, item.node.failed ? "Failed" : nil, SessionDotView.label(item.node.dot)].compactMap(\.self).joined(separator: ", "))
            }
            if !all, capped.hidden > 0 {
                small("Show \(capped.hidden) more") { folded.insert("nested-all") }
                    .accessibilityIdentifier("activity.nested.more")
            }
        }
        .id("nested")
    }

    private func outputs(_ changes: [FileChange]) -> some View {
        let shown = 4
        return section("outputs", "Outputs", trailing: "\(changes.count) \(changes.count == 1 ? "file" : "files")") {
            ForEach(changes.prefix(folded.contains("outputs-all") ? changes.count : shown)) { change in
                Button { actions.changes(change.path) } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "doc").font(.caption).foregroundStyle(Palette.tertiary)
                        Text(lastPathComponent(change.path)).font(.subheadline).foregroundStyle(Palette.primary).lineLimit(1)
                        Spacer(minLength: 6)
                        let counts = LineDiff.counts(LineDiff.diff(old: change.oldText, new: change.newText))
                        if change.oldText.isEmpty { Text("new file").font(.caption).foregroundStyle(Palette.tertiary) }
                        else { DiffCounts(added: counts.added, removed: counts.removed) }
                    }
                    .frame(minHeight: 40)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
            if changes.count > shown, !folded.contains("outputs-all") {
                small("Show \(changes.count - shown) more") { folded.insert("outputs-all") }
            }
        }
        .id("outputs")
    }

    // MARK: Pieces

    private func section(_ key: String, _ title: String, trailing: String = "", trailingView: AnyView? = nil, startFolded: Bool = false,
                         @ViewBuilder content: () -> some View) -> some View {
        let isFolded = folded.contains(key) != startFolded
        return VStack(alignment: .leading, spacing: 4) {
            Button {
                if folded.contains(key) { folded.remove(key) } else { folded.insert(key) }
            } label: {
                // Small, dim headers (SPEC: Activity panel), so the rows under them carry the weight.
                HStack(spacing: 5) {
                    Text(title).font(.footnote.weight(.medium)).foregroundStyle(Palette.tertiary)
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8, weight: .semibold))
                        .foregroundStyle(Palette.tertiary)
                        .rotationEffect(.degrees(isFolded ? -90 : 0))
                    Spacer(minLength: 6)
                    if let trailingView { trailingView } else {
                        Text(trailing).font(.footnote).foregroundStyle(Palette.tertiary).lineLimit(1)
                    }
                }
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(title)\(trailing.isEmpty ? "" : ", \(trailing)")")
            .accessibilityValue(isFolded ? "Collapsed" : "Expanded")
            .accessibilityAddTraits(.isHeader)
            .accessibilityIdentifier("activity.\(key)")
            if !isFolded {
                VStack(alignment: .leading, spacing: 4) { content() }
                    .padding(.bottom, 8)
            }
        }
    }

    private func row(_ label: String, _ value: String, mono: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).foregroundStyle(Palette.tertiary)
            Spacer(minLength: 8)
            Text(value)
                .font(mono ? .footnote.monospaced() : .footnote)
                .foregroundStyle(Palette.secondary)
                .lineLimit(2)
                .truncationMode(.head)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .font(.footnote)
        .frame(minHeight: 22)
        .accessibilityElement(children: .combine)
    }

    private func status(_ name: String, kind: String, state: String, error: String?) -> some View {
        HStack(spacing: 10) {
            Circle().fill(state == "active" || state == "ready" ? Palette.done : state == "error" ? Palette.danger : Palette.tertiary)
                .frame(width: 7, height: 7)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.subheadline).foregroundStyle(Palette.primary).lineLimit(1)
                if let error, !error.isEmpty { Text(error).font(.caption).foregroundStyle(Palette.danger).lineLimit(2) }
            }
            Spacer(minLength: 6)
            Text("\(kind) · \(stateLabel(state))").font(.caption).foregroundStyle(Palette.tertiary)
        }
        .frame(minHeight: 36)
        .accessibilityElement(children: .combine)
    }

    private func stateLabel(_ state: String) -> String {
        switch state {
        case "active", "ready": "on"
        case "disabled": "off"
        case "error": "error"
        default: state
        }
    }

    private func note(_ text: String, error: Bool = false) -> some View {
        Text(text).font(.footnote).foregroundStyle(error ? Palette.danger : Palette.tertiary)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func small(_ title: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(.footnote.weight(.medium))
                .foregroundStyle(Palette.primary)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(Color.white.opacity(0.08), in: .rect(cornerRadius: 8))
                .frame(minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }

    // MARK: Loading

    private func loadWorktree() async {
        guard store.threads[threadId]?.worktree_v1 != nil else { worktreeStatus = nil; return }
        worktreeStatus = try? await store.worktreeStatus(threadId)
    }

    private func load() async {
        await loadWorktree()
        if let thread = store.threads[threadId], !thread.isChat {
            do {
                workspace = try await store.call("thread/workspace", ["threadId": .string(threadId)])
                workspaceError = nil
            } catch {
                workspace = nil
                workspaceError = describe(error)
            }
        }
        do {
            connectors = try await store.call("settings/get")
            connectorsError = nil
        } catch {
            connectorsError = describe(error)
        }
    }

    private func compact() {
        compacting = true
        compactNote = nil
        compactError = nil
        Task {
            defer { compacting = false }
            do {
                try await store.compact(threadId)
                compactNote = "Older context summarized. The full chat stays visible."
            } catch {
                compactError = describe(error)
            }
        }
    }
}

/// A drawer or sheet row's state dot.
struct SessionDotView: View {
    let dot: SessionDot
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch dot {
            case .needsYou: Circle().fill(Palette.approval)
            case .unread: Circle().fill(Palette.accent)
            case .running:
                if reduceMotion {
                    Circle().fill(Palette.accent)
                } else {
                    TimelineView(.animation(minimumInterval: 1 / 15)) { context in
                        let t = context.date.timeIntervalSinceReferenceDate
                        Circle().fill(Palette.accent).opacity(0.35 + 0.65 * (0.5 + 0.5 * cos(t * .pi / 0.8)))
                    }
                }
            case .none: Color.clear
            }
        }
        .frame(width: 6, height: 6)
        .frame(width: 12)
        .accessibilityHidden(true)
    }

    static func label(_ dot: SessionDot) -> String? {
        switch dot {
        case .needsYou: "Needs you"
        case .running: "Running"
        case .unread: "Unread"
        case .none: nil
        }
    }
}
