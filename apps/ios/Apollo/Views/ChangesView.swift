import SwiftUI

/// Diff summary: each file this chat edited, with its net added and removed lines.
struct ChangesView: View {
    @Environment(\.dismiss) private var dismiss
    let changes: [FileChange]
    /// A file chip's path: review opens straight on that file's diff, with the list one Back away.
    var focus: String? = nil
    @State private var path: [ChangesList.FileDiff] = []

    var body: some View {
        NavigationStack(path: $path) {
            ChangesList(changes: changes, focus: focus) { path = [$0] }
                .navigationTitle("Changes")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done", role: .close) { dismiss() }
                    }
                }
        }
    }
}

/// The files and their diffs, for a navigation stack that already exists (Changes, and Work's Changes segment).
struct ChangesList: View {
    let changes: [FileChange]
    var focus: String? = nil
    var reveal: (FileDiff) -> Void = { _ in }
    @State private var files: [FileDiff]?

    struct FileDiff: Identifiable, Hashable {
        let path: String
        let lines: [DiffLine]
        let added: Int
        let removed: Int
        var id: String { path }
    }

    var body: some View {
        List {
            if let files, !files.isEmpty {
                Section {
                    ForEach(files) { file in
                        NavigationLink(value: file) {
                            HStack(spacing: 12) {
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
                                Spacer(minLength: 8)
                                DiffCounts(added: file.added, removed: file.removed)
                            }
                        }
                    }
                } header: {
                    let added = files.reduce(0) { $0 + $1.added }
                    let removed = files.reduce(0) { $0 + $1.removed }
                    Text("\(files.count) \(files.count == 1 ? "file" : "files") · +\(added) −\(removed)")
                } footer: {
                    Text("Net edits made through Apollo file tools in this chat. Changes made by shell commands are not included.")
                }
            }
        }
        .overlay {
            if files == nil {
                ProgressView()
            } else if files?.isEmpty == true {
                ContentUnavailableView("No Changes", systemImage: "doc.text",
                                       description: Text("This chat hasn't edited files through Apollo's file tools."))
            }
        }
        .navigationDestination(for: FileDiff.self) { file in
            ScrollView {
                DiffBlock(path: file.path, lines: LineDiff.hunks(file.lines))
                    .padding(16)
            }
            .navigationTitle(lastPathComponent(file.path))
            .navigationBarTitleDisplayMode(.inline)
        }
        .task(id: changes.map(\.path)) {
            // Diffing whole files can take a moment for large ones; do it once per opening and per new file.
            files = changes.map { change in
                let lines = LineDiff.diff(old: change.oldText, new: change.newText)
                let counts = LineDiff.counts(lines)
                return FileDiff(path: change.path, lines: lines, added: counts.added, removed: counts.removed)
            }
            if let focus, let file = files?.first(where: { $0.path == focus }) { reveal(file) }
        }
    }
}
