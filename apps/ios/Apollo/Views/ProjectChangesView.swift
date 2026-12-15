import SwiftUI

private struct WorkingTree: Decodable, Sendable {
    struct File: Decodable, Identifiable, Sendable {
        let path: String
        let status: String
        let additions: Int
        let deletions: Int
        var id: String { path }
    }
    let files: [File]
    let diff: String
}

struct ProjectChangesView: View {
    @Environment(ApolloStore.self) private var store
    let project: ProjectRef
    @State private var changes: WorkingTree?
    @State private var error: String?
    @State private var loading = false

    var body: some View {
        List {
            if let error { Section { ErrorLine(message: error) } }
            if loading && changes == nil { Section { ProgressView("Reading working tree…") } }
            if let changes {
                Section("Files · \(changes.files.count)") {
                    if changes.files.isEmpty { Text("No changes, or this folder is not a Git repository.").foregroundStyle(Palette.secondary) }
                    ForEach(changes.files) { file in
                        HStack(alignment: .firstTextBaseline) {
                            Text(file.path)
                                .font(.footnote.monospaced())
                                .lineLimit(2)
                                .truncationMode(.middle)
                            Spacer(minLength: 8)
                            Text(file.status)
                                .font(.caption.monospaced())
                                .foregroundStyle(Palette.secondary)
                            Text("+\(file.additions) −\(file.deletions)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(Palette.secondary)
                        }
                    }
                }
                if !changes.diff.isEmpty {
                    Section("Diff") {
                        ScrollView(.horizontal) {
                            Text(changes.diff)
                                .font(.system(size: 11, design: .monospaced))
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .frame(minHeight: 220, maxHeight: 450)
                    }
                }
            }
        }
        .navigationTitle(project.label)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .primaryAction) {
            Button("Refresh Changes", systemImage: "arrow.clockwise") { Task { await refresh() } }
                .disabled(loading)
        } }
        .task(id: project) { await refresh() }
        .refreshable { await refresh() }
    }

    private func refresh() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let result: WorkingTree = try await store.call("plugin/git-workspaces/changes", [
                "connectionId": .string(project.connectionId), "projectRoot": .string(project.path)
            ])
            changes = result
            error = nil
        } catch {
            changes = nil
            self.error = error.localizedDescription
        }
    }
}
