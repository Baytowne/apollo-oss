import SwiftUI

/// Opens from the compact strip in a chat; all numbers are provider/core reports.
struct StatusDetailsSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let threadId: String
    @State private var workspace: ThreadWorkspace?
    @State private var workspaceError: String?
    @State private var authError: String?
    @State private var loading = false
    @State private var showingSettings = false

    private var thread: ChatThread? { store.threads[threadId] }
    private var status: RequestStatus? {
        guard let thread else { return nil }
        let transcript = store.transcript(for: threadId)
        return RequestStatus(thread: thread, items: transcript.items, turns: transcript.turns)
    }
    private var provider: ProviderAccount? {
        guard let model = status?.actualModel,
              let id = store.models.first(where: { $0.id == model })?.provider else { return nil }
        return ProviderAccount.modelAccounts.first { $0.modelProvider == id }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let thread, let status {
                    Section(thread.isBusy ? "Current turn" : "Last request") {
                        detail("Model", status.actualModel.map { modelName($0, in: store.models) } ?? "Not reported")
                        if let id = status.actualModel { detail("Model ID", id) }
                        detail("Effort", autoEffortLabel(status.request))
                        detail("State", status.streamState)
                        detail("Connection to Apollo", store.link.label)
                        if let date = status.request?.startedAt { detail("Started", date) }
                        if let duration = status.requestSeconds { detail("Request time", seconds(duration)) }
                        if let latency = status.firstTokenSeconds { detail("First token", seconds(latency)) }
                        if thread.isBusy, let start = status.turn?.startedAt.flatMap(parseISODate) {
                            TimelineView(.periodic(from: .now, by: 1)) { context in
                                detail("Turn elapsed", seconds(max(0, context.date.timeIntervalSince(start))))
                            }
                        }
                        if let error = status.request?.error { detail("Request error", error) }
                    }
                    Section(thread.isBusy ? "Next turn settings" : "Chat settings") {
                        detail("Primary model", modelName(thread.model, in: store.models))
                        detail("Effort", (thread.thinking ?? .auto).label)
                        Button("Model, effort & fallbacks") { showingSettings = true }
                    }
                    Section {
                        let request = status.request
                        if let input = request?.inputTokens { detail("Input tokens", tokenCount(input)) }
                        if let output = request?.outputTokens { detail("Output tokens", tokenCount(output)) }
                        if let cache = request?.cacheReadTokens { detail("Cache read tokens", tokenCount(cache)) }
                        if let calls = request?.toolCalls { detail("Tool calls", String(calls)) }
                        if let cost = request?.costUsd { detail("Request cost", cost.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))) }
                        if let usage = thread.usage {
                            detail("Usage model", usage.modelId.map { modelName($0, in: store.models) } ?? "Not reported")
                            detail("Context input", tokenCount(usage.inputTokens))
                            if let window = usage.contextWindow { detail("Context window", tokenCount(window)) }
                            if let cache = usage.cacheReadTokens { detail("Usage cache read", tokenCount(cache)) }
                            if let cost = usage.costUsd { detail("Usage cost", cost.formatted(.currency(code: "USD").precision(.fractionLength(2...6)))) }
                        } else if request?.inputTokens == nil {
                            Text("No usage reported yet.").foregroundStyle(Palette.secondary)
                        }
                    } header: { Text("Reported usage") } footer: {
                        Text("Usage is the last reported provider snapshot. Missing values are unknown; costs are not a subscription allowance.")
                    }
                    Section("Workspace") {
                        detail("Project path", thread.projectRoot ?? "No project")
                        detail("Computer", store.connections.first { $0.id == thread.connectionId }?.name ?? thread.connectionId)
                        if let connection = store.connections.first(where: { $0.id == thread.connectionId }) {
                            detail("Computer status", connection.health.rawValue)
                        }
                        if let path = workspace?.repositoryRoot { detail("Repository", path) }
                        if let path = workspace?.worktreePath { detail("Worktree", path) }
                        if let branch = workspace?.branch { detail("Branch", branch) }
                        if let staged = workspace?.staged { detail("Staged files", String(staged)) }
                        if let unstaged = workspace?.unstaged { detail("Unstaged files", String(unstaged)) }
                        if let untracked = workspace?.untracked { detail("Untracked files", String(untracked)) }
                        if let pr = workspace?.pr { detail("Pull request", pr) }
                        if let workspaceError { ErrorLine(message: workspaceError) }
                    }
                    Section {
                        if let provider {
                            detail("Provider", provider.name)
                            if let auth = store.providerAuth[provider] {
                                detail("Authentication", auth.phase.rawValue.replacingOccurrences(of: "_", with: " "))
                                if let account = auth.account?.label { detail("Account", account) }
                                if let plan = auth.account?.plan { detail("Reported plan", planLabel(plan)) }
                                if let message = auth.message { Text(message).font(.footnote) }
                            } else { Text("Authentication status not loaded.") }
                        } else {
                            Text("Authentication status is unavailable for this request's provider.")
                        }
                        if let authError { ErrorLine(message: authError) }
                    } header: { Text("Provider account") } footer: {
                        Text("Account status comes from the provider. No quota or billing mode is inferred from the model name.")
                    }
                    Section {
                        Button("Refresh details") { Task { await refresh() } }.disabled(loading)
                        if loading { ProgressView("Loading details…") }
                    }
                } else {
                    Text("This chat is not loaded yet.")
                }
            }
            .navigationTitle("Status details")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.large])
        .sheet(isPresented: $showingSettings) { ChatSettingsSheet(threadId: threadId) }
        .task(id: "\(threadId)-\(provider?.id ?? "")-\(store.attachCount)") { await refresh() }
    }

    private func detail(_ title: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(title).font(.caption).foregroundStyle(Palette.secondary)
            Text(value).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
        }
        .accessibilityElement(children: .combine)
    }
    private func seconds(_ value: Double) -> String { String(format: "%.1f s", value) }

    private func refresh() async {
        loading = true
        workspaceError = nil
        authError = nil
        defer { loading = false }
        do { workspace = try await store.call("thread/workspace", ["threadId": .string(threadId)]) }
        catch { workspace = nil; workspaceError = describe(error) }
        if let provider {
            do { try await store.auth(provider, .status) }
            catch { authError = describe(error) }
        }
    }
}

/// What the request actually used: Auto shows what it resolved to.
func autoEffortLabel(_ request: ModelRequest?) -> String {
    guard let request else { return "Not reported" }
    switch request.autoEffort {
    case "adaptive": return "Auto · model decides"
    case "picked": return "Auto · \(request.thinking?.label ?? "picked")"
    default: return request.thinking?.label ?? "Not reported"
    }
}
