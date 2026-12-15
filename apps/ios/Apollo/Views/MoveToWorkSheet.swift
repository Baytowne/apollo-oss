import SwiftUI

/// Moves a Chat thread to the Work side, one way: pick a recent project, browse a computer's folders with the usual
/// folder picker, or use a computer with no project. History stays; Home follows the chat to Work.
struct MoveToWorkSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    @State private var path: [ProjectRoute] = []
    @State private var choice: Choice?
    @State private var moving = false
    @State private var error: String?

    /// Where the chat would go: a folder, or a computer without one.
    private struct Choice: Equatable {
        let connectionId: String
        let projectRoot: String?
        let label: String
    }

    var body: some View {
        NavigationStack(path: $path) {
            List {
                if !store.projects.isEmpty {
                    Section("Recent Projects") {
                        ForEach(store.projects) { project in
                            Button { pick(project) } label: {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(project.label).foregroundStyle(Palette.primary)
                                    Text(location(project))
                                        .font(.caption.monospaced())
                                        .foregroundStyle(Palette.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                }
                                .contentShape(.rect)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                Section {
                    ForEach(store.connections) { connection in
                        NavigationLink(value: ProjectRoute.folder(connectionId: connection.id, path: nil)) {
                            Label(connection.name, systemImage: connection.kind == .local ? "desktopcomputer" : "server.rack")
                        }
                    }
                } header: {
                    Text("Browse Folders")
                } footer: {
                    if store.connections.isEmpty { Text("Add a connection to browse its folders.") }
                }
                if !store.connections.isEmpty {
                    Section("No Project") {
                        ForEach(store.connections) { connection in
                            Button("\(connection.name), no folder") {
                                choice = Choice(connectionId: connection.id, projectRoot: nil, label: connection.name)
                            }
                        }
                    }
                }
                if let error {
                    Section { ErrorLine(message: error) }
                }
            }
            .disabled(moving || store.threads[threadId]?.isBusy == true)
            .navigationTitle("Move to Work")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", role: .cancel) { dismiss() }
                }
            }
            .navigationDestination(for: ProjectRoute.self) { route in
                switch route {
                case .folder(let connectionId, let folder):
                    FolderLevel(connectionId: connectionId, path: folder) { pick($0) }
                case .changes(let project):
                    ProjectChangesView(project: project)
                case .chats:
                    EmptyView()
                }
            }
            .safeAreaInset(edge: .bottom) {
                Text(store.threads[threadId]?.isBusy == true
                     ? "This chat can move once its run finishes."
                     : "The chat moves to the Work side with its history. This can't be undone.")
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 8)
            }
            .confirmationDialog("Move this chat to Work?", isPresented: Binding(get: { choice != nil }, set: { if !$0 { choice = nil } }),
                                titleVisibility: .visible, presenting: choice) { choice in
                Button("Move to \(choice.label)") { move(choice) }
            } message: { _ in
                Text("It leaves the Chat side for good and runs in this place from the next message. Approvals allowed for this chat are cleared.")
            }
        }
        .presentationDetents([.medium, .large])
    }

    private func pick(_ project: ProjectRef) {
        choice = Choice(connectionId: project.connectionId, projectRoot: project.path, label: project.label)
    }

    private func location(_ project: ProjectRef) -> String {
        let name = store.connections.first { $0.id == project.connectionId }?.name
        return [name, project.path].compactMap { $0 }.joined(separator: " · ")
    }

    private func move(_ choice: Choice) {
        moving = true
        error = nil
        Task {
            defer { moving = false }
            do {
                try await store.moveToWork(threadId, connectionId: choice.connectionId, projectRoot: choice.projectRoot)
                dismiss()
            } catch {
                self.error = describe(error)
            }
        }
    }
}
