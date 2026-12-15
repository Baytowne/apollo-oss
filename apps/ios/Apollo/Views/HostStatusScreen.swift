import SwiftUI

private struct HostStatus: Decodable, Sendable {
    struct Service: Decodable, Identifiable, Sendable {
        let name: String
        let running: Bool
        var id: String { name }
    }
    struct Model: Decodable, Identifiable, Sendable {
        let name: String
        let sizeBytes: Int?
        let expiresAt: String?
        var id: String { name }
    }
    let os: String
    let uptime: String
    let memoryTotalBytes: Int?
    let memoryAvailableBytes: Int?
    let diskTotalBytes: Int?
    let diskFreeBytes: Int?
    let services: [Service]
    let ollama: [Model]
}

struct HostStatusScreen: View {
    @Environment(ApolloStore.self) private var store
    let connection: Connection
    @State private var status: HostStatus?
    @State private var error: String?
    @State private var loading = false

    var body: some View {
        List {
            if let error { Section { ErrorLine(message: error) } }
            if loading && status == nil { Section { ProgressView("Checking host…") } }
            if let status {
                Section("System") {
                    LabeledContent("OS", value: status.os)
                    LabeledContent("Uptime", value: status.uptime)
                    LabeledContent("Memory available", value: size(status.memoryAvailableBytes))
                    LabeledContent("Memory total", value: size(status.memoryTotalBytes))
                    LabeledContent("Disk free", value: size(status.diskFreeBytes))
                    LabeledContent("Disk total", value: size(status.diskTotalBytes))
                }
                Section("Loaded models") {
                    if status.ollama.isEmpty { Text("No models loaded").foregroundStyle(Palette.secondary) }
                    ForEach(status.ollama) { model in
                        LabeledContent(model.name, value: size(model.sizeBytes))
                    }
                }
                Section("Services") {
                    if status.services.isEmpty { Text("No services reported").foregroundStyle(Palette.secondary) }
                    ForEach(status.services) { service in
                        Label(service.name, systemImage: service.running ? "checkmark.circle" : "circle")
                            .foregroundStyle(service.running ? Palette.added : Palette.secondary)
                    }
                }
            }
        }
        .navigationTitle("Status · \(connection.name)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .primaryAction) {
            Button("Refresh", systemImage: "arrow.clockwise") { Task { await refresh() } }
                .disabled(loading)
        } }
        .task(id: connection.id) { await refresh() }
        .refreshable { await refresh() }
    }

    private func size(_ bytes: Int?) -> String {
        guard let bytes else { return "Unavailable" }
        return ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }

    private func refresh() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let result: HostStatus = try await store.call("plugin/host-status/read", ["connectionId": .string(connection.id)])
            status = result
            error = nil
        } catch {
            status = nil
            self.error = error.localizedDescription
        }
    }
}
