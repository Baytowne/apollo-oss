import SwiftUI

private enum ConnectionRoute: Hashable {
    case edit(String)
    case create
    case terminal(String)
    case status(String)
    case windows(String)
}

/// Generic runtime connections (`local`, `ssh`): names come from the user, never from the app. The drawer opens it as
/// its own sheet; Settings pushes the same list.
struct ConnectionsView: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            ConnectionsList()
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done", role: .close) { dismiss() }
                    }
                }
        }
    }
}

/// The connections and everything one opens (editor, terminal, host status, windows), inside whichever stack shows it.
struct ConnectionsList: View {
    @Environment(ApolloStore.self) private var store

    var body: some View {
        List {
            Section {
                ForEach(store.connections) { connection in
                    NavigationLink(value: ConnectionRoute.edit(connection.id)) {
                        ConnectionRow(connection: connection)
                    }
                }
            } footer: {
                if store.connections.isEmpty { Text(store.link == .online ? "No connections yet." : store.link.label) }
            }
            Section {
                NavigationLink(value: ConnectionRoute.create) {
                    Label("Add Connection", systemImage: "plus")
                }
            }
        }
        .refreshable { await store.refreshConnections() }
        .navigationTitle("Connections")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(for: ConnectionRoute.self) { route in
            switch route {
            case .edit(let id): ConnectionEditor(existing: store.connections.first { $0.id == id })
            case .create: ConnectionEditor(existing: nil)
            case .terminal(let id):
                if let connection = store.connections.first(where: { $0.id == id }) { TerminalScreen(connection: connection) }
                else { ContentUnavailableView("Connection unavailable", systemImage: "network.slash") }
            case .status(let id):
                if let connection = store.connections.first(where: { $0.id == id }) { HostStatusScreen(connection: connection) }
                else { ContentUnavailableView("Connection unavailable", systemImage: "network.slash") }
            case .windows(let id):
                if let connection = store.connections.first(where: { $0.id == id }) { WindowViewScreen(connection: connection) }
                else { ContentUnavailableView("Connection unavailable", systemImage: "network.slash") }
            }
        }
    }
}

private struct ConnectionRow: View {
    let connection: Connection

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 8) {
                Text(connection.name)
                    .foregroundStyle(Palette.primary)
                Spacer()
                health
            }
            Text(summary(connection))
                .font(.caption.monospaced())
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
            if let error = connection.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(Palette.danger)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
    }

    @ViewBuilder private var health: some View {
        switch connection.health {
        case .ok:
            Label("Healthy", systemImage: "checkmark.circle")
                .labelStyle(.iconOnly)
                .foregroundStyle(Palette.added)
        case .error:
            Label("Failing", systemImage: "exclamationmark.circle")
                .labelStyle(.iconOnly)
                .foregroundStyle(Palette.danger)
        case .unknown:
            EmptyView()
        }
    }
}

private func summary(_ connection: Connection) -> String {
    switch connection.kind {
    case .local: return "This computer"
    case .ssh:
        let user = connection.settings["user"]?.text ?? ""
        let host = connection.settings["host"]?.text ?? ""
        let port = connection.settings["port"]?.text ?? ""
        return "ssh \(user)@\(host)\(port.isEmpty ? "" : ":\(port)")"
    case .other: return "Plugin connection"
    }
}

private struct ConnectionEditor: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let existing: Connection?
    @State private var kind: ConnectionKind = .ssh
    @State private var name = ""
    @State private var host = ""
    @State private var user = ""
    @State private var port = ""
    @State private var identityFile = ""
    @State private var saving = false
    @State private var error: String?
    @State private var testing = false
    @State private var test: ConnectionTestResult?
    @State private var confirmingDelete = false

    var body: some View {
        Form {
            if existing == nil {
                Picker("Kind", selection: $kind) {
                    Text("SSH").tag(ConnectionKind.ssh)
                    Text("This Computer").tag(ConnectionKind.local)
                }
                .pickerStyle(.segmented)
            }
            Section("Name") {
                TextField("Shown in chats and Projects", text: $name)
            }
            if kind == .ssh {
                Section {
                    TextField("Host", text: $host)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("User", text: $user)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    TextField("Port", text: $port, prompt: Text("22"))
                        .keyboardType(.numberPad)
                    TextField("Identity file", text: $identityFile, prompt: Text("Optional absolute path on the core"))
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                } header: {
                    Text("SSH")
                } footer: {
                    Text("Credentials stay on the Apollo core; only a key file path is stored here.")
                }
            }
            if let existing {
                Section {
                    NavigationLink(value: ConnectionRoute.terminal(existing.id)) { Label("Terminal", systemImage: "terminal") }
                    NavigationLink(value: ConnectionRoute.status(existing.id)) { Label("Status", systemImage: "gauge.with.dots.needle.67percent") }
                    NavigationLink(value: ConnectionRoute.windows(existing.id)) { Label("App windows", systemImage: "macwindow") }
                    Button {
                        Task { await runTest(existing.id) }
                    } label: {
                        HStack {
                            Text("Test Connection")
                            Spacer()
                            if testing { ProgressView() }
                        }
                    }
                    .disabled(testing)
                    if let test {
                        Label(
                            test.detail + (test.latencyMs.map { " · \(Int($0)) ms" } ?? ""),
                            systemImage: test.ok ? "checkmark.circle" : "xmark.circle"
                        )
                        .font(.footnote)
                        .foregroundStyle(test.ok ? Palette.added : Palette.danger)
                    }
                }
                Section {
                    Button("Delete Connection", role: .destructive) { confirmingDelete = true }
                }
            }
            if let error {
                Section { ErrorLine(message: error) }
            }
        }
        .navigationTitle(existing?.name ?? "New Connection")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .confirmationAction) {
                Button("Save") { Task { await save() } }
                    .disabled(saving)
            }
        }
        .confirmationDialog("Delete this connection?", isPresented: $confirmingDelete, titleVisibility: .visible) {
            Button("Delete Connection", role: .destructive) { Task { await remove() } }
        } message: {
            Text("Apollo keeps a connection while any chat still uses it.")
        }
        .onAppear(perform: fill)
    }

    private func fill() {
        guard let existing else { return }
        kind = existing.kind
        name = existing.name
        host = existing.settings["host"]?.text ?? ""
        user = existing.settings["user"]?.text ?? ""
        port = existing.settings["port"]?.text ?? ""
        identityFile = existing.settings["identityFile"]?.text ?? ""
    }

    private func save() async {
        let name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let host = host.trimmingCharacters(in: .whitespaces)
        let user = user.trimmingCharacters(in: .whitespaces)
        let port = port.trimmingCharacters(in: .whitespaces)
        let identityFile = identityFile.trimmingCharacters(in: .whitespaces)
        guard !name.isEmpty else { error = "Enter a name."; return }
        var settings: [String: JSONValue] = [:]
        if kind == .ssh {
            guard !host.isEmpty, !user.isEmpty else { error = "Enter the SSH host and user."; return }
            settings["host"] = .string(host)
            settings["user"] = .string(user)
            if !port.isEmpty {
                guard let number = Int(port), (1...65535).contains(number) else { error = "Port must be a number from 1 to 65535."; return }
                settings["port"] = .int(number)
            }
            if !identityFile.isEmpty { settings["identityFile"] = .string(identityFile) }
        }
        saving = true
        error = nil
        defer { saving = false }
        do {
            if let existing {
                // Only SSH settings are editable here; other kinds keep theirs on the core.
                try await store.updateConnection(existing.id, name: name, settings: kind == .ssh ? settings : nil)
            } else {
                try await store.createConnection(kind: kind, name: name, settings: settings)
            }
            dismiss()
        } catch {
            self.error = describe(error)
        }
    }

    private func runTest(_ id: String) async {
        testing = true
        defer { testing = false }
        do {
            test = try await store.testConnection(id)
        } catch {
            test = ConnectionTestResult(ok: false, latencyMs: nil, detail: describe(error))
        }
    }

    private func remove() async {
        guard let existing else { return }
        do {
            try await store.deleteConnection(existing.id)
            dismiss()
        } catch {
            self.error = describe(error)
        }
    }
}
