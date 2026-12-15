import SwiftUI

enum ProjectRoute: Hashable {
    case chats(ProjectRef)
    case changes(ProjectRef)
    case folder(connectionId: String, path: String?)
}

/// Folders chats ran in, and folder browsing on any connection to start a chat somewhere new.
struct ProjectsView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if !store.projects.isEmpty {
                    Section("Recent") {
                        ForEach(store.projects) { project in
                            NavigationLink(value: ProjectRoute.chats(project)) {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(project.label)
                                        .foregroundStyle(Palette.primary)
                                    Text(location(project))
                                        .font(.caption.monospaced())
                                        .foregroundStyle(Palette.secondary)
                                        .lineLimit(1)
                                        .truncationMode(.head)
                                }
                            }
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
                    Text("Browse")
                } footer: {
                    if store.connections.isEmpty { Text("Add a connection to browse its folders.") }
                }
            }
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: ProjectRoute.self) { route in
                switch route {
                case .chats(let project):
                    ProjectChats(project: project) { dismiss() }
                case .changes(let project):
                    ProjectChangesView(project: project)
                case .folder(let connectionId, let path):
                    FolderLevel(connectionId: connectionId, path: path) { project in
                        store.chooseProject(project)
                        dismiss()
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", role: .close) { dismiss() }
                }
            }
        }
    }

    private func location(_ project: ProjectRef) -> String {
        let name = store.connections.first { $0.id == project.connectionId }?.name
        return [name, project.path].compactMap { $0 }.joined(separator: " · ")
    }
}

private struct ProjectChats: View {
    @Environment(ApolloStore.self) private var store
    let project: ProjectRef
    let done: () -> Void

    private var chats: [ChatThread] {
        (store.pinnedThreads + store.recentThreads).filter { $0.connectionId == project.connectionId && $0.projectRoot == project.path }
    }

    var body: some View {
        List(chats) { thread in
            Button {
                store.open(thread.id)
                done()
            } label: {
                HStack {
                    Text(thread.displayTitle)
                        .foregroundStyle(Palette.primary)
                        .lineLimit(1)
                    Spacer()
                    StatusDot(status: thread.status)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
        .navigationTitle(project.label)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItemGroup(placement: .primaryAction) {
                NavigationLink(value: ProjectRoute.changes(project)) { Label("Changes", systemImage: "arrow.triangle.branch") }
                Button("New Chat", systemImage: "square.and.pencil") {
                    store.startNewChat(in: project)
                    done()
                }
            }
        }
    }
}

/// One directory level from `connections/listDir`; deeper levels push onto the same stack, which must route
/// `ProjectRoute` (Projects, and Chat Settings for moving a chat).
struct FolderLevel: View {
    @Environment(ApolloStore.self) private var store
    let connectionId: String
    let path: String?
    let use: (ProjectRef) -> Void
    @State private var listing: DirListing?
    @State private var error: String?

    var body: some View {
        List {
            if let listing {
                ForEach(listing.entries.filter { $0.kind == "dir" }, id: \.name) { entry in
                    NavigationLink(value: ProjectRoute.folder(connectionId: connectionId, path: child(of: listing.path, entry.name))) {
                        HStack {
                            Label(entry.name, systemImage: "folder")
                                .foregroundStyle(Palette.primary)
                            Spacer()
                            if entry.isRepo == true {
                                Image(systemName: "arrow.triangle.branch")
                                    .font(.caption)
                                    .foregroundStyle(Palette.secondary)
                                    .accessibilityLabel("Git repository")
                            }
                        }
                    }
                }
            }
        }
        .overlay {
            if let error {
                ContentUnavailableView("Can't Open Folder", systemImage: "folder.badge.questionmark", description: Text(error))
            } else if listing == nil {
                ProgressView()
            } else if listing?.entries.contains(where: { $0.kind == "dir" }) == false {
                ContentUnavailableView("No Folders", systemImage: "folder", description: Text("This folder has no subfolders."))
            }
        }
        .navigationTitle(listing.map { lastPathComponent($0.path) } ?? "Folders")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Use Folder") {
                    guard let listing else { return }
                    use(ProjectRef(connectionId: connectionId, path: listing.path, label: lastPathComponent(listing.path)))
                }
                .disabled(listing == nil)
            }
            ToolbarItem(placement: .primaryAction) {
                if let listing {
                    NavigationLink(value: ProjectRoute.changes(ProjectRef(connectionId: connectionId, path: listing.path, label: lastPathComponent(listing.path)))) {
                        Label("Changes", systemImage: "arrow.triangle.branch")
                    }
                }
            }
        }
        .task { await load() }
        .refreshable { await load() }
    }

    private func load() async {
        do {
            listing = try await store.listDirectory(connectionId, path: path)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Joins with the separator the listed path already uses (POSIX or Windows).
    private func child(of parent: String, _ name: String) -> String {
        let separator = parent.contains("\\") && !parent.contains("/") ? "\\" : "/"
        let base = parent.hasSuffix(separator) ? String(parent.dropLast()) : parent
        return base + separator + name
    }
}
