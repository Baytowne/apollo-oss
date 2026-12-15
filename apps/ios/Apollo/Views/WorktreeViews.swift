import SwiftUI

/// A small rounded action under an activity-sheet section (30 pt high, 44 pt target).
struct DeskPill: View {
    let title: String
    var role: ButtonRole? = nil
    let action: () -> Void

    init(_ title: String, role: ButtonRole? = nil, action: @escaping () -> Void) {
        self.title = title
        self.role = role
        self.action = action
    }

    var body: some View {
        Button(role: role, action: action) {
            Text(title)
                .font(.footnote.weight(.medium))
                .foregroundStyle(role == .destructive ? Palette.danger : Palette.primary)
                .padding(.horizontal, 10)
                .frame(height: 30)
                .background(Color.white.opacity(0.08), in: .rect(cornerRadius: 8))
                .frame(minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
    }
}

/// The activity sheet's Worktree block (DEPTH2 §1): branch, base and the status in counts, refreshed when it opens and
/// when a turn ends, with Review, Apply to checkout, Undo apply and Remove worktree. Every refusal is the core's words.
struct WorktreeBlock: View {
    @Environment(ApolloStore.self) private var store
    let thread: ChatThread
    /// Opens a file's diff in Changes, when this session's own edits hold it.
    let openDiff: (String) -> Void
    @State private var status: WorktreeStatus?
    @State private var statusError: String?
    @State private var working: String?
    @State private var message: String?
    @State private var error: String?
    @State private var confirmingApply = false
    @State private var confirmingRemove = false
    @State private var reviewing = false

    var body: some View {
        let model = WorktreeBlockModel(thread: thread, status: status)
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: "arrow.triangle.branch").font(.caption).foregroundStyle(Palette.accentText)
                Text("Worktree").font(.subheadline.weight(.medium)).foregroundStyle(Palette.primary)
                Spacer(minLength: 6)
                if working != nil { ProgressView().controlSize(.mini) }
            }
            .frame(minHeight: 28)
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
            line("Branch", model.worktree.branch, mono: true)
            line("Base", String(model.worktree.baseHead.prefix(8)), mono: true)
            line("Checkout", model.worktree.checkoutRoot, mono: true)
            HStack(spacing: 10) {
                Text(model.summary)
                    .foregroundStyle(status?.files ?? 0 > 0 ? Palette.primary : Palette.tertiary)
                if let status, status.files > 0 {
                    HStack(spacing: 8) {
                        Text("+\(status.added)").foregroundStyle(Palette.added)
                        Text("~\(status.modified)").foregroundStyle(Palette.secondary)
                        Text("−\(status.deleted)").foregroundStyle(Palette.removed)
                    }
                    .monospacedDigit()
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(model.countsLabel ?? "")
                }
            }
            .font(.footnote)
            .padding(.top, 2)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("worktree.summary")
            if let status {
                if let state = model.stateLine { note(state) }
                if !status.conflicts.isEmpty { note("Conflicts with the checkout: \(listedPaths(status.conflicts))", tint: Palette.approval) }
                ForEach(status.blocked, id: \.self) { note($0, tint: Palette.danger) }
                ForEach(status.notes, id: \.self) { note($0) }
            }
            if let statusError { note("Couldn't read the worktree's status: \(statusError)", tint: Palette.danger) }
            if let working { note(working) }
            if let message { note(message, tint: Palette.secondary).accessibilityIdentifier("worktree.message") }
            if let error { note(error, tint: Palette.danger).accessibilityIdentifier("worktree.error") }
            FlowLayout(spacing: 6) {
                DeskPill("Review") { reviewing = true }
                    .accessibilityHint("Lists every changed file")
                    .accessibilityIdentifier("worktree.review")
                DeskPill("Apply to checkout") { confirmingApply = true }
                    .disabled(model.blocked(.apply) != nil || working != nil)
                    .accessibilityHint(model.blocked(.apply) ?? "Writes these changes into the checkout's files, without committing")
                    .accessibilityIdentifier("worktree.apply")
                if model.blocked(.undo) == nil || (thread.isBusy && model.worktree.applied != nil) {
                    DeskPill("Undo apply") { undo() }
                        .disabled(model.blocked(.undo) != nil || working != nil)
                        .accessibilityIdentifier("worktree.undo")
                }
                DeskPill("Remove worktree", role: .destructive) { confirmingRemove = true }
                    .disabled(model.blocked(.remove) != nil || working != nil)
                    .accessibilityIdentifier("worktree.remove")
            }
            if thread.isBusy {
                note("Apply, undo and remove are available when the run ends.")
            } else if let reason = model.blocked(.apply), status != nil, status?.blocked.isEmpty ?? true {
                note("Apply: \(reason)")
            }
        }
        .padding(12)
        .background(Color.white.opacity(0.035), in: .rect(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline, lineWidth: 1))
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("worktree.block")
        .task(id: "\(thread.worktree_v1?.id ?? "")-\(store.attachCount)") { await refresh() }
        // A turn that ended may have changed files: read the counts again.
        .onChange(of: thread.isBusy) { _, busy in if !busy { Task { await refresh() } } }
        .confirmationDialog(applyTitle(model), isPresented: $confirmingApply, titleVisibility: .visible) {
            Button("Apply to Checkout") { apply() }
        } message: {
            Text("Apollo writes this worktree's changes into the working files of \(model.worktree.repoRoot). Nothing is committed, and Undo apply puts the files back.")
        }
        .confirmationDialog(model.removeDiscards ? "Discard this worktree's unapplied work?" : "Remove this worktree?",
                            isPresented: $confirmingRemove, titleVisibility: .visible) {
            Button(model.removeDiscards ? "Remove and Discard" : "Remove Worktree", role: .destructive) { remove(discard: model.removeDiscards) }
        } message: {
            Text(model.removeMessage)
        }
        .sheet(isPresented: $reviewing) {
            WorktreeReviewSheet(threadId: thread.id, openDiff: { path in reviewing = false; openDiff(path) }) { result in
                message = result
                Task { await refresh() }
            }
        }
    }

    private func applyTitle(_ model: WorktreeBlockModel) -> String {
        guard let files = status?.files, files > 0 else { return "Apply to the checkout?" }
        return "Apply \(plural(files, "file")) to the checkout?"
    }

    private func refresh() async {
        guard thread.worktree_v1 != nil else { return }
        do {
            status = try await store.worktreeStatus(thread.id)
            statusError = nil
        } catch {
            statusError = describe(error)
        }
    }

    /// Apply passes the `resultTree` of a preview read just now, so what is written is what the core checked.
    private func apply() {
        run("Applying to the checkout…") {
            let preview = try await store.worktreePreview(thread.id)
            if !preview.blocked.isEmpty { throw WorktreeRefusal(preview.blocked.joined(separator: " ")) }
            return WorktreeBlockModel.applied(try await store.applyWorktree(thread.id, resultTree: preview.resultTree))
        }
    }

    private func undo() {
        run("Undoing the apply…") { WorktreeBlockModel.undone(try await store.undoWorktree(thread.id)) }
    }

    private func remove(discard: Bool) {
        run("Removing the worktree…") { WorktreeBlockModel.removed(try await store.removeWorktree(thread.id, discard: discard)) }
    }

    private func run(_ label: String, _ action: @escaping @MainActor () async throws -> String) {
        working = label
        message = nil
        error = nil
        Task {
            do {
                message = try await action()
            } catch {
                self.error = describe(error)
            }
            working = nil
            await refresh()
        }
    }

    private func line(_ label: String, _ value: String, mono: Bool = false) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text(label).foregroundStyle(Palette.tertiary)
            Spacer(minLength: 8)
            Text(value)
                .font(mono ? .footnote.monospaced() : .footnote)
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
                .truncationMode(.head)
                .textSelection(.enabled)
        }
        .font(.footnote)
        .frame(minHeight: 22)
        .accessibilityElement(children: .combine)
    }

    private func note(_ text: String, tint: Color = Palette.tertiary) -> some View {
        Text(text).font(.footnote).foregroundStyle(tint).fixedSize(horizontal: false, vertical: true)
    }
}

struct WorktreeRefusal: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

/// Review: every file the worktree changed, with its kind and how it stands against the checkout, conflicts, what
/// apply leaves out and the diff stat; a file this session edited through Apollo opens its diff. Apply from here
/// writes exactly this preview (`resultTree`).
struct WorktreeReviewSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    let openDiff: (String) -> Void
    let applied: (String) -> Void
    @State private var preview: WorktreePreview?
    @State private var error: String?
    @State private var applying = false
    @State private var confirming = false

    var body: some View {
        let thread = store.threads[threadId]
        NavigationStack {
            List {
                if let preview {
                    Section {
                        if preview.files.isEmpty {
                            Text("No changes against the base yet.").foregroundStyle(Palette.tertiary)
                        }
                        ForEach(preview.files) { file in fileRow(file, diff: diffPath(file, preview: preview)) }
                    } header: {
                        Text("\(plural(preview.files.count, "file")) · \(preview.worktree.branch)")
                    }
                    if !preview.conflicts.isEmpty {
                        Section("Conflicts with the checkout") {
                            ForEach(preview.conflicts, id: \.self) { Text($0).font(.footnote.monospaced()).foregroundStyle(Palette.approval) }
                        }
                    }
                    if !preview.blocked.isEmpty || !preview.notes.isEmpty || preview.sessionCommits == true {
                        Section("Before applying") {
                            ForEach(preview.blocked, id: \.self) { Text($0).foregroundStyle(Palette.danger) }
                            ForEach(preview.notes, id: \.self) { Text($0).foregroundStyle(Palette.secondary) }
                            if preview.sessionCommits == true {
                                Text("The session committed on its branch. Apply uses its working files, not the commits.").foregroundStyle(Palette.secondary)
                            }
                        }
                        .font(.footnote)
                    }
                    if let excluded = preview.excluded, !excluded.isEmpty {
                        Section("Left out of apply") {
                            ForEach(excluded, id: \.path) { item in
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(item.path).font(.footnote.monospaced()).foregroundStyle(Palette.primary)
                                    Text(item.reason).font(.caption).foregroundStyle(Palette.tertiary)
                                }
                            }
                        }
                    }
                    if let stat = preview.stat, !stat.isEmpty {
                        Section("Diff stat") {
                            Text(stat).font(.caption.monospaced()).foregroundStyle(Palette.secondary).textSelection(.enabled)
                        }
                    }
                } else if let error {
                    ErrorLine(message: error)
                } else {
                    HStack { ProgressView(); Text("Reading the worktree…").foregroundStyle(Palette.secondary) }
                }
                if preview != nil, let error { Section { ErrorLine(message: error) } }
            }
            .scrollContentBackground(.hidden)
            .background(Palette.drawer)
            .navigationTitle("Review worktree")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(applying ? "Applying…" : "Apply") { confirming = true }
                        .disabled(!canApply(thread))
                        .accessibilityLabel("Apply to checkout")
                        .accessibilityIdentifier("worktree.review.apply")
                }
            }
            .confirmationDialog("Apply \(plural(preview?.files.count ?? 0, "file")) to the checkout?", isPresented: $confirming, titleVisibility: .visible) {
                Button("Apply to Checkout") { apply() }
            } message: {
                Text("Apollo writes exactly these changes into the checkout's working files. Nothing is committed, and Undo apply puts the files back.")
            }
        }
        .presentationDetents([.large])
        .task { await load() }
    }

    private func canApply(_ thread: ChatThread?) -> Bool {
        guard let preview, let thread, !thread.isBusy, !applying else { return false }
        return preview.blocked.isEmpty && !preview.files.isEmpty && preview.state != "applying" && preview.state != "undoing"
    }

    /// The transcript's own edit of this file, when there is one to diff.
    private func diffPath(_ file: WorktreeFile, preview: WorktreePreview) -> String? {
        let changes = store.transcript(for: threadId).fileChanges
        let suffix = "/" + file.path
        return changes.first { $0.path.replacingOccurrences(of: "\\", with: "/").hasSuffix(suffix) }?.path
    }

    @ViewBuilder private func fileRow(_ file: WorktreeFile, diff: String?) -> some View {
        let content = HStack(spacing: 10) {
            Image(systemName: file.change == "added" ? "plus.circle" : file.change == "deleted" ? "minus.circle" : "pencil.circle")
                .foregroundStyle(file.change == "added" ? Palette.added : file.change == "deleted" ? Palette.removed : Palette.secondary)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(file.path).font(.footnote.monospaced()).foregroundStyle(Palette.primary).lineLimit(2).truncationMode(.head)
                Text(WorktreeBlockModel.describe(file)).font(.caption)
                    .foregroundStyle(file.parent == "drifted" ? Palette.approval : Palette.tertiary)
            }
            Spacer(minLength: 4)
            if diff != nil { Image(systemName: "chevron.right").font(.caption2.weight(.semibold)).foregroundStyle(Palette.tertiary) }
        }
        .frame(minHeight: 44)
        .accessibilityElement(children: .combine)
        if let diff {
            Button { openDiff(diff) } label: { content.contentShape(.rect) }
                .buttonStyle(.plain)
                .accessibilityHint("Opens this file's diff")
        } else {
            content
        }
    }

    private func load() async {
        do {
            preview = try await store.worktreePreview(threadId)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func apply() {
        guard let preview else { return }
        applying = true
        error = nil
        Task {
            do {
                let result = try await store.applyWorktree(threadId, resultTree: preview.resultTree)
                applied(WorktreeBlockModel.applied(result))
                dismiss()
            } catch {
                self.error = describe(error)
                await load()
            }
            applying = false
        }
    }
}
