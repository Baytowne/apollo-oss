import SwiftUI

/// The composer's model chip (the model, and its effort when one is set); it opens Chat Settings. While a run is busy
/// the change applies to the next turn, which VoiceOver says.
struct ModelChip: View {
    @Environment(ApolloStore.self) private var store
    let model: String?
    let effort: ThinkingLevel?
    var nextTurn = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text(title)
                .lineLimit(1)
                .font(.subheadline)
                .foregroundStyle(Palette.secondary)
                .padding(.horizontal, 9)
                .frame(height: 32)
                .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("\(nextTurn ? "Next turn model" : "Model"): \(title)")
        .accessibilityHint("Opens chat settings")
        .accessibilityIdentifier("composer.model")
    }

    private var title: String {
        guard let model, !model.isEmpty else { return "Model" }
        let name = modelName(model, in: store.models)
        let choices = effortChoices(model: model, models: store.models)
        if choices.count < 2 || (effort ?? .auto) == .auto { return name }
        return "\(name) · \((effort ?? .auto).label)"
    }
}

/// How one chat runs, in one sheet: model, effort, workspace, mode, access and context. A new chat sets model and
/// effort; its folder sits under the greeting and the rest follow the server defaults until the chat exists.
struct ChatSettingsSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    /// nil edits the new-chat draft.
    let threadId: String?
    @State private var error: String?
    @State private var notice: String?
    @State private var confirmingCompact = false
    @State private var compacting = false
    /// Folder browsing for "move this chat", pushed onto this sheet's own stack.
    @State private var path: [ProjectRoute] = []

    private var thread: ChatThread? { threadId.flatMap { store.threads[$0] } }
    private var busy: Bool { thread?.isBusy ?? false }

    private var model: String? {
        if let thread { return thread.model }
        return store.draft.model ?? store.defaultModel ?? store.models.first(where: { $0.provider != "anthropic" })?.id
    }

    private var effort: ThinkingLevel {
        thread.map { $0.thinking ?? .auto } ?? store.draft.thinking
    }

    private var levels: [ThinkingLevel] {
        effortChoices(model: model, models: store.models)
    }

    /// The chat's latest recorded request, for what Auto resolved to; nil for a new chat.
    private var requestDetails: AgentRequestDetails? {
        guard let thread else { return nil }
        let transcript = store.transcript(for: thread.id)
        return AgentRequestDetails(thread: thread, items: transcript.items, turns: transcript.turns)
    }

    var body: some View {
        NavigationStack(path: $path) {
            Form {
                Section {
                    NavigationLink {
                        ModelChooser(selected: model, subtitle: thread?.displayTitle,
                                     effort: Binding(get: { effort }, set: { setEffort($0) }),
                                     effortDetails: requestDetails) { choose($0) }
                    } label: {
                        LabeledContent("Model", value: model.map { modelName($0, in: store.models) } ?? "None")
                    }
                    .accessibilityIdentifier("settings.model")
                    if levels.count > 1 || effort != .auto {
                        Picker("Effort", selection: Binding(get: { effort }, set: { setEffort($0) })) {
                            ForEach(levels, id: \.self) { level in
                                Text(level.label).tag(level)
                            }
                        }
                        .disabled(levels.count < 2)
                        .accessibilityIdentifier("settings.effort")
                    }
                    NavigationLink {
                        FallbackEditor(threadId: threadId)
                    } label: {
                        LabeledContent("Fallback models", value: String(thread.map { $0.fallbackChain_v1?.count ?? 0 } ?? store.draft.fallbackChain.count))
                    }
                } header: {
                    Text(busy ? "Next turn" : "Model")
                } footer: {
                    if busy {
                        Text("Saved model, effort and fallback changes apply to the next turn. This turn keeps its captured settings.")
                    } else if store.models.isEmpty {
                        Text("No models are available yet. Open Model to sign in to a provider.")
                    } else if levels.count < 2 {
                        Text("This model has no effort settings; it uses its own default.")
                    }
                }
                // A Chat thread has no workspace (Move to Work in the thread menu picks one), sets its access from the
                // thread menu and shows no context stats: model, effort, mode and summarizing remain.
                if let thread, !ThreadChrome(thread).workspaceSettings {
                    Section {
                        behavior(thread)
                        Button("Summarize Older Context") { confirmingCompact = true }
                            .disabled(busy || compacting)
                    } header: {
                        Text("Behavior")
                    } footer: {
                        behaviorFooter(thread)
                    }
                }
                if let thread, ThreadChrome(thread).workspaceSettings {
                    Section {
                        Menu {
                            ForEach(store.projects) { project in
                                Button(project.label) { move(thread, to: project) }
                            }
                            Button("No Project", systemImage: "bubble.left") {
                                perform { try await store.update(thread.id, ["projectRoot": .null]) }
                            }
                            Divider()
                            ForEach(store.connections) { connection in
                                Button("Browse \(connection.name)…", systemImage: "folder") {
                                    path = [.folder(connectionId: connection.id, path: nil)]
                                }
                            }
                        } label: {
                            LabeledContent("Project", value: thread.projectRoot == nil ? "None" : thread.projectLabel ?? thread.projectRoot.map(lastPathComponent) ?? "")
                        }
                        .disabled(busy)
                        if thread.projectRoot == nil, store.connections.count > 1 {
                            Picker("Computer", selection: Binding(get: { thread.connectionId }, set: { id in
                                perform { try await store.update(thread.id, ["connectionId": .string(id)]) }
                            })) {
                                ForEach(store.connections) { connection in
                                    Text(connection.name).tag(connection.id)
                                }
                            }
                            .disabled(busy)
                        }
                    } header: {
                        Text("Workspace")
                    } footer: {
                        Text(busy ? "The workspace can change after this turn finishes." : "Moving a chat keeps its history and clears its “Allow for Chat” approvals.")
                    }
                    Section {
                        behavior(thread)
                    } header: {
                        Text("Behavior")
                    } footer: {
                        behaviorFooter(thread)
                    }
                    Section {
                        LabeledContent("Context", value: contextLine(thread))
                        if let cost = thread.usage?.costUsd {
                            LabeledContent("Last request", value: cost.formatted(.currency(code: "USD")))
                        }
                        Button {
                            confirmingCompact = true
                        } label: {
                            HStack {
                                Text("Summarize Older Context")
                                if compacting {
                                    Spacer()
                                    ProgressView()
                                }
                            }
                        }
                        .disabled(busy || compacting)
                    } header: {
                        Text("Context")
                    } footer: {
                        Text(notice ?? "Summarizing uses model tokens. The full chat stays visible.")
                    }
                }
                if let notice { Section { Text(notice).font(.footnote) } }
                if let error {
                    Section { ErrorLine(message: error) }
                }
            }
            .navigationTitle(threadId == nil ? "New Chat" : "Chat Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", role: .close) { dismiss() }
                }
            }
            .navigationDestination(for: ProjectRoute.self) { route in
                switch route {
                case .folder(let connectionId, let folder):
                    FolderLevel(connectionId: connectionId, path: folder) { project in
                        if let thread { move(thread, to: project) }
                    }
                case .changes(let project):
                    ProjectChangesView(project: project)
                case .chats:
                    EmptyView()
                }
            }
            .confirmationDialog("Summarize older context?", isPresented: $confirmingCompact, titleVisibility: .visible) {
                Button("Summarize with Model") { compact() }
            } message: {
                Text("This uses model tokens. The full chat remains visible.")
            }
        }
        .presentationDetents([.medium, .large])
    }

    /// The composer's one permission picker, and Orchestrate, which runs on top of any non-plan mode.
    @ViewBuilder private func behavior(_ thread: ChatThread) -> some View {
        let mode = PermissionMode(mode: thread.mode, autonomy: thread.autonomy)
        Picker("Permission mode", selection: Binding(get: { mode }, set: { next in
            perform { try await store.update(thread.id, next.fields(current: thread.mode)) }
        })) {
            ForEach(PermissionMode.order) { option in
                Text(option.label).tag(option)
            }
        }
        .accessibilityIdentifier("settings.permissionMode")
        Toggle("Orchestrate", isOn: Binding(get: { thread.mode == .orchestrate }, set: { on in
            perform { try await store.update(thread.id, ["mode": .string(on ? ThreadMode.orchestrate.rawValue : ThreadMode.normal.rawValue)]) }
        }))
        .disabled(thread.mode == .plan)
    }

    private func behaviorFooter(_ thread: ChatThread) -> some View {
        let mode = PermissionMode(mode: thread.mode, autonomy: thread.autonomy)
        let orchestrate = thread.mode == .orchestrate ? " \(ThreadMode.orchestrate.detail)" : thread.mode == .plan ? " Orchestrate is available outside Plan mode." : ""
        return Text([mode.detail, mode.longDetail].compactMap(\.self).joined(separator: " ") + orchestrate)
    }

    /// Last provider request only; a model switch never reuses stale context usage.
    private func contextLine(_ thread: ChatThread) -> String {
        let info = contextInfo(thread, model: store.models.first { $0.id == thread.model })
        guard let limit = info.limitTokens, limit > 0 else { return "Unknown" }
        guard let used = info.usedTokens else { return "Up to \(tokenCount(limit))" }
        return "\(tokenCount(used)) of \(tokenCount(limit))"
    }

    private func move(_ thread: ChatThread, to project: ProjectRef) {
        perform {
            try await store.update(thread.id, ["connectionId": .string(project.connectionId), "projectRoot": .string(project.path)])
            path = []
        }
    }

    private func choose(_ chosen: String) {
        let supported = store.models.first { $0.id == chosen }?.thinkingLevels ?? []
        guard let thread else {
            store.draft.model = chosen
            if store.draft.thinking != .auto && !supported.contains(store.draft.thinking) {
                store.draft.thinking = .auto
                notice = "The selected model uses Auto effort because it does not offer the previous effort."
            }
            return
        }
        var patch: [String: JSONValue] = ["model": .string(chosen)]
        if let thinking = thread.thinking, thinking != .auto, !supported.contains(thinking) {
            patch["thinking"] = .string(ThinkingLevel.auto.rawValue)
            notice = "The selected model uses Auto effort because it does not offer the previous effort."
        }
        perform { try await store.update(thread.id, patch) }
    }

    private func setEffort(_ level: ThinkingLevel) {
        guard let thread else {
            store.draft.thinking = level
            return
        }
        perform { try await store.update(thread.id, ["thinking": .string(level.rawValue)]) }
    }

    private func compact() {
        guard let threadId, !compacting else { return }
        compacting = true
        error = nil
        notice = nil
        Task {
            defer { compacting = false }
            do {
                try await store.compact(threadId)
                notice = "Older context summarized. The full chat remains."
            } catch {
                self.error = describe(error)
            }
        }
    }

    private func perform(_ action: @escaping @MainActor () async throws -> Void) {
        error = nil
        Task {
            do {
                try await action()
            } catch {
                self.error = describe(error)
            }
        }
    }
}

/// Every provider's models at once, under each provider's mark, name and kind (subscription, API key, this Mac), the
/// selected one ticked green. The glass field searches all of them by name, id, provider or tag. With an effort
/// binding, the levels that model offers sit under the list as a glass segmented control, with what Auto last did;
/// choosing then keeps the screen so effort can follow. The provider accounts follow the models, each opening its
/// own screen; with no models they lead, with how to get some.
struct ModelChooser: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let selected: String?
    /// The chat's title under "Model"; nil for none.
    var subtitle: String? = nil
    /// The chosen model's effort and where it saves; nil keeps the list alone and leaves on a choice.
    var effort: Binding<ThinkingLevel>? = nil
    /// What the chat's latest request did with Auto, and on which model.
    var effortDetails: AgentRequestDetails? = nil
    let choose: (String) -> Void
    @State private var query = ""
    @State private var variants = false
    /// The row tapped here, shown ticked before the chat's own state comes back.
    @State private var picked: String?
    @FocusState private var searching: Bool

    private var current: String? { picked ?? selected }

    private var catalog: ModelPickerCatalog {
        ModelPickerCatalog(models: store.models, catalog: store.catalogProviders, selected: current, defaultModel: store.defaultModel)
    }

    /// `ModelInfo.provider` headings, subscriptions first; catalog providers under their own names, plans with the
    /// subscriptions.
    private var headings: ModelHeadings { ModelHeadings(catalog: store.catalogProviders) }

    /// Plans first, then local models, then the popular API providers, then the rest by name (web `providerOrder`).
    private var providers: [String] {
        let catalog = self.catalog
        return ProviderOrder.sorted(Set(catalog.providers), isPlan: { headings.isSubscription($0) }, name: { catalog.providerName($0) })
    }

    /// A typed search spans every provider: each provider's matches under its mark and name, best first.
    private func results(_ q: String) -> [ModelPickerCatalog.Group] {
        catalog.groups(query: q, variants: variants)
    }

    var body: some View {
        let catalog = self.catalog
        let q = query.trimmingCharacters(in: .whitespaces)
        let parsed = q
        let found = results(parsed)
        let hidden = catalog.hiddenVariants()
        List {
            ForEach(found) { group in
                Section {
                    ForEach(group.models) { row($0, catalog: catalog) }
                } header: {
                    HStack(spacing: 8) {
                        ProviderMarkView(provider: group.provider, name: catalog.providerName(group.provider), size: 16)
                        Text("\(group.name) · \(group.kind.rawValue)")
                        Spacer()
                        if !q.isEmpty { Text("\(group.models.count)").monospacedDigit() }
                    }
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.glassSecondary)
                    .textCase(nil)
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(.isHeader)
                }
            }
            if !store.models.isEmpty, hidden > 0 || variants {
                Section {
                    Toggle(variants ? "Showing every variant" : "Show every variant (\(hidden) more)", isOn: $variants)
                        .foregroundStyle(Palette.glassSecondary)
                }
            }
            // A search narrows the models only, and the accounts come back once it clears.
            if q.isEmpty || store.models.isEmpty {
                Section {
                    ForEach(ProviderAccount.setupAccounts) { ProviderRow(provider: $0) }
                    if !store.catalogProviders.isEmpty {
                        NavigationLink {
                            CatalogProvidersScreen(valueColor: Palette.glassSecondary)
                        } label: {
                            LabeledContent("More Providers") {
                                Text(catalogSummary(store.catalogProviders, models: store.models)).foregroundStyle(Palette.glassSecondary)
                            }
                        }
                        .accessibilityIdentifier("model.moreProviders")
                    }
                } header: {
                    if store.models.isEmpty {
                        Text("Sign in to \(ProviderAccount.modelAccounts.filter { !$0.usesKey }.map(\.name).formatted(.list(type: .or))), or add an OpenRouter key, to choose a model.")
                            .font(.subheadline)
                            .foregroundStyle(Palette.glassSecondary)
                            .textCase(nil)
                    } else {
                        Text("Providers")
                    }
                }
            }
        }
        .overlay {
            if !store.models.isEmpty, !q.isEmpty, found.isEmpty {
                ContentUnavailableView.search(text: query)
            }
        }
        .safeAreaBar(edge: .top, spacing: 0) {
            if !store.models.isEmpty { searchField }
        }
        .safeAreaBar(edge: .bottom, spacing: 0) {
            if let effort { effortBar(effort) }
        }
        // Rows scrolling under the effort bar fade out behind a hard edge, so its labels stay legible.
        .scrollEdgeEffectStyle(effort == nil ? .automatic : .hard, for: .bottom)
        // Marks for every heading, each provider asked about once per server.
        .task(id: providers) { await store.loadLogos(providers + store.models.compactMap(\.provider) + ProviderAccount.setupAccounts.map { $0.modelProvider ?? $0.rawValue }) }
        .onChange(of: store.models.isEmpty) { _, empty in
            if empty { query = "" }
        }
        .onChange(of: selected) { _, now in if now == picked { picked = nil } }
        .refreshable { await store.refreshModels() }
        .scrollDismissesKeyboard(.interactively)
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let subtitle {
                ToolbarItem(placement: .principal) {
                    VStack(spacing: 0) {
                        Text("Model").font(.headline)
                        Text(subtitle).font(.caption).foregroundStyle(Palette.glassSecondary).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    /// The glass search field above the list. It stays put as results change, so the list never jumps under it.
    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass")
                .foregroundStyle(Palette.glassSecondary)
                .accessibilityHidden(true)
            TextField("", text: $query, prompt: Text("Search models, providers, tags").foregroundStyle(Palette.glassSecondary))
                .focused($searching)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .foregroundStyle(Palette.primary)
                .accessibilityIdentifier("model.search")
            if !query.isEmpty {
                Button { query = "" } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(Palette.glassSecondary)
                        .frame(width: 44, height: 44)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.leading, 14)
        .frame(minHeight: 44)
        .glassEffect(.regular.interactive(), in: .rect(cornerRadius: 16))
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
    }

    private func effortBar(_ effort: Binding<ThinkingLevel>) -> some View {
        let levels = effortChoices(model: current, models: store.models)
        let caption = EffortControl.caption(details: effortDetails, effort: effort.wrappedValue, model: current)
        return VStack(spacing: 8) {
            if levels.count > 1 {
                Picker("Effort", selection: effort) {
                    ForEach(levels, id: \.self) { level in
                        Text(EffortControl.shortLabel(level)).tag(level)
                    }
                }
                .pickerStyle(.segmented)
                .padding(4)
                .glassEffect(.regular, in: .rect(cornerRadius: 14))
                .accessibilityIdentifier("model.effort")
                if let caption {
                    Text(caption).font(.caption).foregroundStyle(Palette.glassSecondary)
                }
            } else if current != nil {
                Text("This model has no effort settings; it uses its own default.")
                    .font(.caption)
                    .foregroundStyle(Palette.glassSecondary)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 8)
    }

    private func row(_ model: ModelInfo, catalog: ModelPickerCatalog) -> some View {
        let isSelected = model.id == current
        return Button {
            picked = model.id
            choose(model.id)
            if effort == nil { dismiss() }
        } label: {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(ModelPickerCatalog.label(model))
                        .font(.body.weight(isSelected ? .semibold : .regular))
                        .foregroundStyle(Palette.primary)
                    let tags = catalog.tags(model)
                    if !tags.isEmpty {
                        Text(tags.joined(separator: " · ")).font(.footnote).foregroundStyle(Palette.glassSecondary).lineLimit(2)
                    }
                }
                Spacer(minLength: 8)
                if isSelected {
                    Image(systemName: "checkmark")
                        .font(.body.weight(.semibold))
                        .foregroundStyle(Palette.added)
                        .accessibilityLabel("Selected")
                }
            }
            .frame(minHeight: 44)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityHint(model.id)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

/// One provider account under the models, in Settings' words, opening its own screen. Asked when it shows and again
/// after every reconnect, so it never claims to be still checking.
private struct ProviderRow: View {
    @Environment(ApolloStore.self) private var store
    let provider: ProviderAccount
    @State private var failed = false

    var body: some View {
        NavigationLink {
            ProviderFromModels(provider: provider)
        } label: {
            ProviderStatusRow(provider: provider, failed: failed, valueColor: Palette.glassSecondary)
        }
        .accessibilityIdentifier("model.provider.\(provider.rawValue)")
        .task(id: store.attachCount) {
            do {
                try await store.auth(provider, .status)
                failed = false
            } catch {
                failed = true
            }
            if store.server?.plugins.contains(where: { $0.id == provider.pluginId && $0.state == "disabled" }) == true {
                await store.refreshPluginSwitches()
            }
        }
    }
}

/// A provider's own screen opened from the models: once that account's models arrive, as a finished sign-in brings
/// them, it goes back to choosing one.
private struct ProviderFromModels: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let provider: ProviderAccount

    var body: some View {
        ProviderScreen(provider: provider, valueColor: Palette.glassSecondary)
            .onChange(of: store.models.contains { $0.provider == provider.modelProvider }) { had, has in
                if has, !had { dismiss() }
            }
    }
}

extension Palette {
    /// Secondary text on the Model sheet. At its medium height the sheet is Liquid Glass with lighter cells than the
    /// app's grouped lists, where the usual secondary gray falls under 4.5:1.
    static let glassSecondary = Color(white: 0.75)
}

extension ThreadMode {
    /// The web composer's mode names and descriptions (`MODES`).
    var label: String {
        switch self {
        case .plan: "Plan mode"
        case .normal: "Normal mode"
        case .orchestrate: "Orchestrate mode"
        }
    }

    var detail: String {
        switch self {
        case .plan: "Read-only: Apollo investigates, asks what it can't find out, then proposes a step-by-step plan you approve, refine or keep working on."
        case .normal: "Every tool your access level allows."
        case .orchestrate: "Every tool your access level allows; Apollo splits the work across subagents, checks each step and keeps going until it's done."
        }
    }
}
