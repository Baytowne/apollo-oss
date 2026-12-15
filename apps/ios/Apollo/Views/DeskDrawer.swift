import SwiftUI

/// Desk's sessions drawer (SPEC: Sidebar, iPhone drawer): New session and Search, then the unpinned sessions that need
/// the owner or are working, Pinned, and Recents: about eight sessions, newest activity first, with Show more, each with
/// the agent sessions it started nested beneath it. The Recents header's Organize menu switches to project folders
/// (remembered), holds the Working filter and folds the folders. The footer holds Projects, Artifacts and Redzone, then
/// the account and Settings. Long-press a session to pin, rename or delete it, or to move a pin up or down.
///
/// Pinned shows the first five pins in their order (`pinOrder_v1`) and "Show N more" for the rest, marked with the
/// strongest of what they hold; a pin stays in its slot while it runs or needs the owner, so Needs you and Working list
/// only unpinned sessions. An open, empty Search lists every pin first.
///
/// Contrast: session names and controls are primary or secondary text; tertiary grey is only for metadata (section
/// labels, counts, subtitles), which keeps 4.5:1 on the drawer. The selected row's subtitle steps up to secondary, since
/// tertiary falls under 4.5:1 on its highlight.
struct DeskDrawer: View {
    @Environment(ApolloStore.self) private var store
    let close: () -> Void
    let newSession: () -> Void
    let present: (ShellSheet) -> Void
    let redzone: (String) -> Void
    @State private var query = ""
    @State private var searching = false
    @FocusState private var searchFocused: Bool
    @State private var grouping = WorkGrouping.saved()
    @State private var collapsed = WorkGrouping.savedCollapsed()
    @State private var expanded = DeskDrawerState.savedExpanded()
    @State private var folded = DeskDrawerState.savedFolded()
    /// Recents past the first `DeskSessions.recentsShown`, until the drawer closes.
    @State private var allRecents = false
    @State private var renaming: ChatThread?
    @State private var newTitle = ""
    @State private var deleting: ChatThread?
    @State private var failure: String?
    @State private var deleteRefusal: DeleteRefusal?
    @State private var allPins = UserDefaults.standard.bool(forKey: DeskDrawerState.allPinsKey)
    /// The pins' order while a reorder is being written.
    @State private var pinOverride: [String]?
    @State private var editingPins = false

    var body: some View {
        let threads = Array(store.threads.values)
        let inbox = HomeInbox.make(threads: threads, surface: nil) { id in
            let t = store.transcript(for: id)
            return AgentTranscriptState(items: t.items, turns: t.turns, pending: t.pendingRequests, loaded: t.phase == .ready)
        }
        let needsYou = inbox.unpinnedNeedsYou
        let working = inbox.unpinnedWorking
        let tree = DeskSessions.make(threads: threads, query: query, grouping: grouping, apart: (needsYou + working).map(\.id),
                                     pinOverride: pinOverride) { store.isUnread($0) }
        let apart = Dictionary(tree.apart.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        // Needs you and Working sit above Pinned, so the open session there stays folded unless the owner opened it or
        // one of its agents is the open one; its agents are a tap away (and lead the activity sheet).
        let apartSelection = store.selection.flatMap { apart[$0] == nil ? $0 : nil }
        // An open, empty Search is a quick way back to a home chat: every pin, first.
        let pinsFirst = searching && query.isEmpty
        VStack(spacing: 0) {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    topRows
                    if query.isEmpty {
                        if pinsFirst { pinned(tree.pinned, steps: inbox.runningSubtitles, capped: false) }
                        if !needsYou.isEmpty {
                            label("Needs you", count: needsYou.count, tint: Palette.approval)
                            ForEach(DeskSessions.rows(needsYou.compactMap { apart[$0.id] }, expanded: expanded, folded: folded, selected: apartSelection)) { row in
                                let home = needsYou.first { $0.id == row.id }
                                session(row, step: home?.subtitle, since: home?.since, needs: home != nil)
                            }
                        }
                        if !working.isEmpty {
                            label("Working", count: working.count)
                            ForEach(DeskSessions.rows(working.compactMap { apart[$0.id] }, expanded: expanded, folded: folded, selected: apartSelection)) {
                                session($0, step: inbox.runningSubtitles[$0.id])
                            }
                        }
                        if !pinsFirst { pinned(tree.pinned, steps: inbox.runningSubtitles, capped: !allPins) }
                        // The header (and its Organize menu) shows while there is a list to organize.
                        if !tree.recents.isEmpty || !tree.folders.isEmpty {
                            listHeader(folders: tree.folders.map(\.key))
                        }
                        switch grouping {
                        case .recent: recents(tree.recents, steps: inbox.runningSubtitles)
                        case .projects: ForEach(tree.folders) { folder($0, steps: inbox.runningSubtitles) }
                        }
                    } else {
                        label("Results")
                        ForEach(tree.results) { session(SessionRow(node: $0, depth: 0, expanded: false)) }
                    }
                    if tree.isEmpty && needsYou.isEmpty {
                        Text(emptyNote)
                            .font(.subheadline)
                            .foregroundStyle(Palette.tertiary)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                    }
                }
                .padding(.bottom, 12)
            }
            .scrollDismissesKeyboard(.immediately)
            .refreshable { await store.refreshThreads(); await store.refreshActivity() }
            Rectangle().fill(Palette.hairline).frame(height: 1)
            footer
        }
        .background(Palette.drawer)
        .modifier(DrawerLoading(ids: inbox.transcriptIds))
        .alert("Rename Session", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Title", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Save") {
                guard let thread = renaming else { return }
                let title = newTitle.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !title.isEmpty else { return }
                perform { try await store.update(thread.id, ["title": .string(title)]) }
            }
        }
        .confirmationDialog("Delete “\(deleting?.displayTitle ?? "")”?",
                            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible) {
            Button("Delete Session", role: .destructive) {
                guard let thread = deleting else { return }
                Task {
                    do {
                        try await store.delete(thread.id)
                    } catch {
                        // Never swallowed: a session with its own worktree offers that block.
                        deleteRefusal = DeleteRefusal(threadId: thread.id, title: thread.displayTitle, reason: describe(error),
                                                      worktree: thread.worktree_v1 != nil)
                    }
                }
            }
        } message: {
            Text("The transcript is removed from Apollo on every device.")
        }
        .alert("Couldn't Delete “\(deleteRefusal?.title ?? "")”", isPresented: Binding(get: { deleteRefusal != nil }, set: { if !$0 { deleteRefusal = nil } }),
               presenting: deleteRefusal) { refusal in
            if refusal.worktree {
                Button("Open Worktree") {
                    store.open(refusal.threadId)
                    store.revealWorktree = refusal.threadId
                    close()
                }
            }
            Button("OK", role: .cancel) {}
        } message: { refusal in
            Text(refusal.reason)
        }
        .sheet(isPresented: $editingPins) {
            PinOrderSheet(pins: tree.pinned) { ids in reorder(ids) }
        }
        .alert("Couldn't Update Session", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(failure ?? "")
        }
        .accessibilityIdentifier("desk.drawer.panel")
    }

    private var emptyNote: String {
        if !query.isEmpty { return "No sessions match “\(query)”." }
        return store.link == .online ? "No sessions yet." : store.link.label
    }

    // MARK: Top

    @ViewBuilder private var topRows: some View {
        rowButton("New session", systemImage: "plus", id: "drawer.new") { newSession() }
        if searching {
            HStack(spacing: 10) {
                Image(systemName: "magnifyingglass").font(.subheadline).foregroundStyle(Palette.tertiary).frame(width: 20)
                TextField("", text: $query, prompt: Text("Search sessions").foregroundStyle(Palette.tertiary))
                    .focused($searchFocused)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .submitLabel(.search)
                    .foregroundStyle(Palette.primary)
                    .accessibilityIdentifier("drawer.search.field")
                Button {
                    query = ""
                    searching = false
                } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.tertiary).frame(width: 36, height: 44).contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Close search")
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 44)
        } else {
            rowButton("Search", systemImage: "magnifyingglass", id: "drawer.search") {
                searching = true
                searchFocused = true
            }
        }
    }

    /// Recents' header (Sessions when grouped by folder) and its small Organize menu.
    private func listHeader(folders: [String]) -> some View {
        HStack(spacing: 0) {
            label(OrganizeMenu.title(grouping))
            Spacer(minLength: 0)
            Menu {
                ForEach(Array(OrganizeMenu.items(grouping: grouping, folders: folders, folded: collapsed).enumerated()),
                        id: \.offset) { _, item in
                    switch item {
                    case .grouping(let choice, let checked):
                        Button { set(choice) } label: {
                            Label(OrganizeMenu.label(choice), systemImage: checked ? "checkmark" : (choice == .projects ? "folder" : "clock"))
                        }
                    case .foldAll:
                        Section {
                            Button("Fold All Folders", systemImage: "chevron.up") { setCollapsed(Set(folders)) }
                        }
                    case .unfoldAll:
                        Section {
                            Button("Unfold All Folders", systemImage: "chevron.down") { setCollapsed([]) }
                        }
                    }
                }
            } label: {
                Image(systemName: "ellipsis")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Palette.tertiary)
                    .frame(width: 44, height: 36)
                    .contentShape(.rect)
            }
            .padding(.top, 12)
            .padding(.trailing, 6)
            .accessibilityLabel("Organize sessions")
            .accessibilityValue(OrganizeMenu.label(grouping))
            .accessibilityIdentifier("drawer.organize")
        }
    }

    private func set(_ next: WorkGrouping) {
        grouping = next
        WorkGrouping.save(next)
    }

    private func setCollapsed(_ keys: Set<String>) {
        collapsed = keys
        WorkGrouping.saveCollapsed(keys)
    }

    /// Recents: the newest few (and the open session), then "Show N more" or "Show fewer".
    @ViewBuilder private func recents(_ nodes: [SessionNode], steps: [String: String]) -> some View {
        let cut = DeskSessions.cappedRecents(nodes, all: allRecents, selected: store.selection)
        ForEach(DeskSessions.rows(cut.shown, expanded: expanded, folded: folded, selected: store.selection)) { session($0, step: steps[$0.id]) }
        if cut.hidden > 0 {
            pinsToggle("Show \(cut.hidden) more", mark: DeskSessions.hiddenMark(Array(nodes.filter { n in !cut.shown.contains { $0.id == n.id } })), id: "drawer.recents.toggle") {
                allRecents = true
            }
        } else if allRecents, nodes.count > DeskSessions.recentsShown {
            pinsToggle("Show fewer", mark: nil, id: "drawer.recents.toggle") { allRecents = false }
        }
    }

    // MARK: Lists

    private func label(_ title: String, count: Int? = nil, tint: Color = Palette.tertiary) -> some View {
        HStack(spacing: 6) {
            Text(title).font(.caption.weight(.medium)).foregroundStyle(Palette.tertiary)
            if let count { Text("\(count)").font(.caption.monospacedDigit()).foregroundStyle(tint) }
        }
        .padding(.horizontal, 16)
        .padding(.top, 18)
        .padding(.bottom, 2)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }

    /// Pinned: the first `DeskSessions.pinsShown` pins (all of them when not `capped`), then "Show N more" carrying the
    /// strongest mark among the hidden ones, or "Show fewer" once opened.
    @ViewBuilder private func pinned(_ pins: [SessionNode], steps: [String: String], capped: Bool) -> some View {
        if !pins.isEmpty {
            let shown = capped ? Array(pins.prefix(DeskSessions.pinsShown)) : pins
            let hidden = Array(pins.dropFirst(shown.count))
            HStack(spacing: 0) {
                label("Pinned")
                Spacer(minLength: 0)
                if pins.count > 1 {
                    Button("Edit") { editingPins = true }
                        .font(.caption)
                        .foregroundStyle(Palette.secondary)
                        .buttonStyle(.plain)
                        .frame(minWidth: 44, minHeight: 32)
                        .padding(.top, 14)
                        .padding(.trailing, 10)
                        .accessibilityLabel("Edit pin order")
                        .accessibilityIdentifier("drawer.pins.edit")
                }
            }
            ForEach(DeskSessions.rows(shown, expanded: expanded, folded: folded, selected: store.selection)) { row in
                session(row, step: steps[row.id], pinIds: row.depth == 0 ? pins.map(\.id) : nil)
            }
            if !hidden.isEmpty {
                pinsToggle("Show \(hidden.count) more", mark: DeskSessions.hiddenMark(hidden), id: "drawer.pins.toggle") { setAllPins(true) }
            } else if !capped, allPins, pins.count > DeskSessions.pinsShown {
                pinsToggle("Show fewer", mark: nil, id: "drawer.pins.toggle") { setAllPins(false) }
            }
        }
    }

    private func pinsToggle(_ title: String, mark: HiddenPinMark?, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Text(title).font(.footnote).foregroundStyle(Palette.secondary)
                Spacer(minLength: 6)
                if let mark {
                    Circle().fill(Self.color(mark)).frame(width: 6, height: 6).frame(width: 12).accessibilityHidden(true)
                }
            }
            .padding(.leading, 38)
            .padding(.trailing, 16)
            .frame(maxWidth: .infinity, minHeight: 40, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel([title, mark.map(Self.words)].compactMap(\.self).joined(separator: ", "))
        .accessibilityIdentifier(id)
    }

    static func color(_ mark: HiddenPinMark) -> Color {
        switch mark {
        case .needsYou: Palette.approval
        case .failed: Palette.danger
        case .unread: Palette.accent
        }
    }

    static func words(_ mark: HiddenPinMark) -> String {
        switch mark {
        case .needsYou: "one needs you"
        case .failed: "one failed"
        case .unread: "one has an unread reply"
        }
    }

    private func setAllPins(_ on: Bool) {
        allPins = on
        UserDefaults.standard.set(on, forKey: DeskDrawerState.allPinsKey)
    }

    /// Shows `ids` as the order at once, then writes it; a refusal puts the core's order back and says why.
    private func reorder(_ ids: [String]) {
        pinOverride = ids
        Task {
            defer { pinOverride = nil }
            do { try await store.reorderPins(ids) } catch { failure = describe(error) }
        }
    }

    private func folder(_ folder: SessionFolder, steps: [String: String]) -> some View {
        let isFolded = collapsed.contains(folder.key)
        return VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 0) {
                Button {
                    if isFolded { collapsed.remove(folder.key) } else { collapsed.insert(folder.key) }
                    WorkGrouping.saveCollapsed(collapsed)
                } label: {
                    // A project folder reads as a section header, small and dim, like Pinned.
                    HStack(spacing: 5) {
                        Text(folder.title)
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Palette.tertiary)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 8, weight: .semibold))
                            .foregroundStyle(Palette.tertiary)
                            .rotationEffect(.degrees(isFolded ? 0 : 90))
                        Spacer(minLength: 0)
                    }
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("\(folder.title), \(folder.sessions.count) \(folder.sessions.count == 1 ? "session" : "sessions")")
                .accessibilityValue(isFolded ? "Collapsed" : "Expanded")
                .accessibilityIdentifier("drawer.folder.\(folder.key)")
                if let place = folder.place {
                    Button {
                        store.startNewChat(in: place)
                        close()
                    } label: {
                        Image(systemName: "square.and.pencil")
                            .font(.caption)
                            .foregroundStyle(Palette.tertiary)
                            .frame(width: 44, height: 44)
                            .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("New session in \(folder.title)")
                }
            }
            .padding(.leading, 16)
            .padding(.trailing, 4)
            .padding(.top, 8)
            if !isFolded {
                ForEach(DeskSessions.rows(folder.sessions, expanded: expanded, folded: folded, selected: store.selection)) { session($0, step: steps[$0.id]) }
            }
        }
    }

    /// `step`: a running session's current step and checklist count (Home's subtitle), shown under its title; for one
    /// in Needs you (`needs`), the request word for word, with how long it has waited (`since`) on the right.
    /// `pinIds`: the pins in order, for a top-level row in Pinned, so its menu can move it up or down.
    private func session(_ row: SessionRow, step: String? = nil, since: Date? = nil, needs: Bool = false, pinIds: [String]? = nil) -> some View {
        let selected = row.id == store.selection
        let thread = store.threads[row.id]
        return HStack(spacing: 0) {
            if row.hasChildren {
                Button {
                    if row.expanded {
                        expanded.remove(row.id)
                        folded.insert(row.id)
                    } else {
                        expanded.insert(row.id)
                        folded.remove(row.id)
                    }
                    DeskDrawerState.saveExpanded(expanded)
                    DeskDrawerState.saveFolded(folded)
                } label: {
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Palette.tertiary)
                        .rotationEffect(.degrees(row.expanded ? 90 : 0))
                        .frame(width: 24, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(row.expanded ? "Hide agents of \(row.node.title)" : "Show \(row.node.descendantCount) agents of \(row.node.title)")
            } else {
                Color.clear.frame(width: 24, height: 1)
            }
            Button { open(row.id) } label: {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(row.node.title)
                            .font(.subheadline.weight(selected ? .medium : .regular))
                            .foregroundStyle(Palette.primary)
                            .lineLimit(1)
                        if let step {
                            Text(step)
                                .font(.caption)
                                .foregroundStyle(selected ? Palette.secondary : Palette.tertiary)
                                .lineLimit(needs ? 2 : 1)
                        }
                    }
                    Spacer(minLength: 6)
                    if let since {
                        SinceLabel(since: since).font(.caption.monospacedDigit()).foregroundStyle(Palette.tertiary)
                    }
                    SessionDotView(dot: row.node.dot)
                }
                .padding(.horizontal, 8)
                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                .background(selected ? Color.white.opacity(0.09) : .clear, in: .rect(cornerRadius: 8))
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityLabel([row.node.title, row.node.pinned ? "Pinned" : nil, row.depth > 0 ? "Agent" : nil,
                                 needs ? "Needs you" : SessionDotView.label(row.node.dot), step, selected ? "Open" : nil].compactMap(\.self).joined(separator: ", "))
            .accessibilityIdentifier(needs ? "drawer.needs.\(row.id)" : "drawer.session.\(row.id)")
            .contextMenu {
                if let thread {
                    Button(thread.isPinned ? "Unpin" : "Pin", systemImage: thread.isPinned ? "pin.slash" : "pin") {
                        perform { try await store.setPinned(thread.id, !thread.isPinned) }
                    }
                    if let pinIds {
                        if let up = PinOrder.moved(pinIds, row.id, by: -1) {
                            Button("Move Up", systemImage: "arrow.up") { reorder(up) }
                        }
                        if let down = PinOrder.moved(pinIds, row.id, by: 1) {
                            Button("Move Down", systemImage: "arrow.down") { reorder(down) }
                        }
                    }
                    Button("Rename", systemImage: "pencil") {
                        newTitle = thread.title
                        renaming = thread
                    }
                    Button("Delete", systemImage: "trash", role: .destructive) { deleting = thread }
                }
            }
        }
        .padding(.leading, 6 + CGFloat(row.depth) * 18)
        .padding(.trailing, 8)
    }

    // MARK: Footer

    private var footer: some View {
        let current = store.selection.flatMap { store.threads[$0] }
        let root = current.map { rootSession($0) }
        let hasAgents = root.map { root in store.threads.values.contains { $0.parentThreadId == root.id && $0.isSubagent } } ?? false
        return VStack(spacing: 0) {
            rowButton("Projects", systemImage: "square.grid.2x2", id: "drawer.projects") { present(.projects) }
            if let current, !current.isChat {
                rowButton("Artifacts", systemImage: "square.stack", id: "drawer.artifacts") { present(.artifacts(current.id)) }
            }
            if let root, hasAgents, store.disabledPlugins?.contains("subagent-redzone") != true {
                rowButton("Redzone", systemImage: "waveform.path.ecg", id: "drawer.redzone") { redzone(root.id) }
            }
            Button { present(.settings) } label: {
                HStack(spacing: 10) {
                    let name = BayIDAuth.shared.displayName ?? (ManualConnection.shared.saved != nil ? "Token connection" : "Apollo")
                    Text(Monogram.letter(name))
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.white)
                        .frame(width: 26, height: 26)
                        .background(Palette.accent, in: .circle)
                        .accessibilityHidden(true)
                    Text(name).font(.subheadline).foregroundStyle(Palette.primary).lineLimit(1)
                    Text(URL(string: store.coreURLString)?.host() ?? "").font(.caption).foregroundStyle(Palette.tertiary).lineLimit(1)
                    Spacer(minLength: 4)
                    Image(systemName: "gearshape").font(.subheadline).foregroundStyle(Palette.secondary)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Settings")
            .accessibilityIdentifier("drawer.settings")
        }
        .padding(.bottom, 4)
    }

    private func rowButton(_ title: String, systemImage: String, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: systemImage).font(.subheadline).foregroundStyle(Palette.secondary).frame(width: 20)
                Text(title).font(.subheadline).foregroundStyle(Palette.primary)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 14)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier(id)
    }

    private func rootSession(_ thread: ChatThread) -> ChatThread {
        var current = thread
        var seen: Set<String> = [current.id]
        while current.isSubagent, let parent = current.parentThreadId.flatMap({ store.threads[$0] }), seen.insert(parent.id).inserted {
            current = parent
        }
        return current
    }

    private func open(_ id: String) {
        store.open(id)
        close()
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        Task {
            do { try await action() } catch { failure = describe(error) }
        }
    }
}

/// Drag pins into order (Edit in Pinned's header); Done writes the new order.
private struct PinOrderSheet: View {
    @Environment(\.dismiss) private var dismiss
    @State private var order: [SessionNode]
    private let original: [String]
    let save: ([String]) -> Void

    init(pins: [SessionNode], save: @escaping ([String]) -> Void) {
        _order = State(initialValue: pins)
        original = pins.map(\.id)
        self.save = save
    }

    var body: some View {
        NavigationStack {
            List {
                ForEach(order) { pin in
                    HStack(spacing: 8) {
                        Text(pin.title).lineLimit(1)
                        Spacer(minLength: 6)
                        SessionDotView(dot: pin.dot)
                    }
                    .listRowBackground(Palette.raised)
                }
                .onMove { order.move(fromOffsets: $0, toOffset: $1) }
            }
            .environment(\.editMode, .constant(.active))
            .scrollContentBackground(.hidden)
            .background(Palette.drawer)
            .navigationTitle("Pin Order")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") {
                        let ids = order.map(\.id)
                        if ids != original { save(ids) }
                        dismiss()
                    }
                    .accessibilityIdentifier("pins.done")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationBackground(Palette.drawer)
    }
}

/// Loads, once each, the latest page of the sessions waiting on the owner or running, so their request text arrives
/// without opening them (as Home did). Nothing polls.
private struct DrawerLoading: ViewModifier {
    @Environment(ApolloStore.self) private var store
    let ids: [String]

    func body(content: Content) -> some View {
        let key = ids.map { "\($0):\(store.transcript(for: $0).phase == .empty)" }.joined(separator: ",") + "@\(store.attachCount)"
        content.task(id: key) {
            for id in ids { await store.load(id, latestTurns: ApolloStore.historyPage) }
        }
    }
}
