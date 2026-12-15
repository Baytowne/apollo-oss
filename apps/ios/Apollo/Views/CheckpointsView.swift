import SwiftUI

/// Work → Checkpoints: the working tree the core saved before each turn of this project chat, newest first. A row opens
/// what changed since then and a restore behind a confirmation; nothing is written until the owner confirms.
struct CheckpointsPane: View {
    @Environment(ApolloStore.self) private var store
    let rootId: String
    @State private var loadingOlder = false
    @State private var olderFailed = false

    var body: some View {
        let transcript = store.transcript(for: rootId)
        let rows = CheckpointRow.rows(turns: transcript.turns, items: transcript.items)
        List {
            if !rows.isEmpty {
                Section {
                    ForEach(rows) { row in
                        NavigationLink(value: row) { CheckpointRowView(row: row) }
                            .listRowBackground(Color.clear)
                            .accessibilityIdentifier("work.checkpoint.\(row.turnId)")
                    }
                } footer: {
                    Text("Saved before each turn without touching your branch or index. Restoring puts the files back as they were; Apollo saves the current tree first so you can undo.")
                }
            }
            if transcript.hasOlder {
                // Checkpoints of turns on pages not loaded yet; only on request, since it reads the whole chat.
                Button {
                    loadingOlder = true
                    olderFailed = false
                    Task {
                        olderFailed = !(await store.loadAllHistory(rootId))
                        loadingOlder = false
                    }
                } label: {
                    HStack(spacing: 8) {
                        if loadingOlder { ProgressView().controlSize(.small) }
                        Text(loadingOlder ? "Loading earlier turns…" : "Load earlier checkpoints")
                    }
                    .font(.subheadline)
                    .frame(maxWidth: .infinity, minHeight: 44)
                }
                .disabled(loadingOlder)
                .listRowBackground(Color.clear)
                .accessibilityIdentifier("work.checkpoints.older")
                if olderFailed {
                    ErrorLine(message: "Couldn't load the earlier messages. Try again.")
                        .listRowBackground(Color.clear)
                }
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .overlay {
            if rows.isEmpty && !transcript.hasOlder {
                ContentUnavailableView("No Checkpoints", systemImage: "clock.arrow.circlepath",
                                       description: Text("Apollo saves the working tree before each turn of a chat with a Git project folder."))
            }
        }
        .navigationDestination(for: CheckpointRow.self) { row in
            CheckpointDetail(threadId: rootId, row: row)
        }
        .accessibilityIdentifier("work.checkpoints")
    }
}

private struct CheckpointRowView: View {
    let row: CheckpointRow

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(row.title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Palette.primary)
                if row.checkpoint.restoredAt != nil { TinyChip(text: "Restored") }
                Spacer(minLength: 8)
                if let time = CheckpointRow.time(row.checkpoint.capturedAt) {
                    Text(time)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                }
            }
            if let prompt = row.prompt {
                Text(prompt)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(2)
            }
            Text([row.checkpoint.branch, row.shortTree].compactMap(\.self).joined(separator: " · "))
                .font(.caption.monospaced())
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
    }
}

/// What differs between a checkpoint and the working tree now, and the restore (with its undo).
struct CheckpointDetail: View {
    @Environment(ApolloStore.self) private var store
    let threadId: String
    let row: CheckpointRow
    @State private var preview: CheckpointPreview?
    @State private var loading = false
    @State private var error: String?
    @State private var confirming = false
    @State private var restoring = false
    @State private var restored: CheckpointRestore?
    @State private var undone: CheckpointRestore?

    var body: some View {
        let running = store.threads[threadId]?.isBusy == true
        List {
            Section {
                LabeledContent("Captured", value: CheckpointRow.time(row.checkpoint.capturedAt) ?? row.checkpoint.capturedAt)
                if let branch = row.checkpoint.branch { LabeledContent("Branch", value: branch) }
                LabeledContent("Tree") { Text(row.shortTree).font(.body.monospaced()) }
                if let head = row.shortHead { LabeledContent("Head") { Text(head).font(.body.monospaced()) } }
                if let restoredAt = row.checkpoint.restoredAt {
                    LabeledContent("Last restored", value: CheckpointRow.time(restoredAt) ?? restoredAt)
                }
                if let prompt = row.prompt {
                    Text(prompt).font(.footnote).foregroundStyle(Palette.secondary)
                }
            }
            if let error {
                Section { ErrorLine(message: error) }
            }
            if let restored {
                Section("Restore") {
                    Text(undone.map { "Restore undone · \(checkpointRestoreSummary($0))" } ?? checkpointRestoreSummary(restored))
                        .font(.subheadline)
                        .foregroundStyle(Palette.primary)
                        .accessibilityIdentifier("checkpoint.restoreSummary")
                    if undone == nil {
                        Button {
                            undo(restored.backupTree)
                        } label: {
                            HStack(spacing: 8) {
                                if restoring { ProgressView().controlSize(.small) }
                                Text("Undo restore")
                            }
                        }
                        .disabled(restoring || running)
                        .accessibilityIdentifier("checkpoint.undo")
                    }
                }
            }
            Section {
                if let preview {
                    if preview.files.isEmpty {
                        Text("The working tree matches this checkpoint.")
                            .foregroundStyle(Palette.secondary)
                    }
                    ForEach(preview.files) { file in
                        CheckpointFileRow(file: file)
                    }
                } else if loading {
                    ProgressView("Comparing with the working tree…")
                }
            } header: {
                Text(preview.map { "Changed since · \($0.files.count)" } ?? "Changed since")
            }
            Section {
                Button(role: .destructive) { confirming = true } label: {
                    HStack(spacing: 8) {
                        if restoring && restored == nil { ProgressView().controlSize(.small) }
                        Text("Restore working tree")
                    }
                    .frame(maxWidth: .infinity, minHeight: 36)
                }
                .disabled(running || restoring || preview == nil || preview?.files.isEmpty == true)
                .accessibilityIdentifier("checkpoint.restore")
            } footer: {
                Text(running ? "Wait for this chat's turn to finish, or stop it, to restore."
                     : "Files changed since go back to this checkpoint and files added since are removed. Your branch, index and commits are not touched.")
            }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Palette.canvas.ignoresSafeArea())
        .navigationTitle(row.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button("Refresh", systemImage: "arrow.clockwise") { Task { await load() } }
                    .disabled(loading)
            }
        }
        .task(id: row.turnId) { await load() }
        .refreshable { await load() }
        .confirmationDialog("Restore the working tree to \(row.title.lowercased())?", isPresented: $confirming, titleVisibility: .visible) {
            Button("Restore Working Tree", role: .destructive) { restore() }
        } message: {
            Text("\(preview?.files.count ?? 0) \(preview?.files.count == 1 ? "file goes" : "files go") back to how they were. Apollo saves the current tree first, so you can undo this.")
        }
    }

    private func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            preview = try await store.previewCheckpoint(threadId: threadId, turnId: row.turnId)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func restore() {
        restoring = true
        error = nil
        Task {
            do {
                restored = try await store.restoreCheckpoint(threadId: threadId, turnId: row.turnId)
                undone = nil
            } catch {
                self.error = describe(error)
            }
            restoring = false
            await load()
        }
    }

    private func undo(_ backupTree: String) {
        restoring = true
        error = nil
        Task {
            do {
                undone = try await store.restoreCheckpoint(threadId: threadId, tree: backupTree)
            } catch {
                self.error = describe(error)
            }
            restoring = false
            await load()
        }
    }
}

/// A changed file with its A/M/D mark, in the diff colours Changes uses.
private struct CheckpointFileRow: View {
    let file: CheckpointDiffFile

    var body: some View {
        let status = CheckpointFileStatus(file)
        HStack(spacing: 12) {
            Text(status.letter)
                .font(.caption.weight(.bold).monospaced())
                .foregroundStyle(tint(status))
                .frame(width: 22, height: 22)
                .background(tint(status).opacity(0.14), in: .rect(cornerRadius: 6))
            VStack(alignment: .leading, spacing: 2) {
                Text(lastPathComponent(file.path))
                    .font(.body)
                    .foregroundStyle(Palette.primary)
                Text(file.path)
                    .font(.caption.monospaced())
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(1)
                    .truncationMode(.head)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(status.label): \(file.path)")
    }

    private func tint(_ status: CheckpointFileStatus) -> Color {
        switch status {
        case .added: Palette.added
        case .deleted: Palette.danger
        case .modified, .other: Palette.secondary
        }
    }
}
