import SwiftUI

/// Settings, grouped as one native list on the canvas: the signed-in account, then models and what they cost and
/// memory; then the machines, plugins, host and Claude Design & artifacts; then this phone's alerts; then Sign out. Every row opens
/// the screen that already owns it, and its value is only what the core or the phone reported (none when unread).
struct SettingsView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var signingOut = false
    @State private var removalFailed = false
    @State private var claudeKey: ClaudeKeyState = .checking
    /// Accounts whose status check failed this time, so their row never claims to be still checking.
    @State private var uncheckedProviders: Set<ProviderAccount> = []
    /// A Claude Design & artifacts status check failed this time.
    @State private var designUnchecked = false
    /// The owner's model roles; nil until loaded, and on an older core that has none (the row stays hidden).
    @State private var modelRoles: [ModelRole]?
    @State private var summary = SettingsSummaryState()
    @AppStorage(DictationSettings.sendOnReleaseKey) private var sendOnRelease = false

    private var auth: BayIDAuth { .shared }

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if auth.signedIn {
                        NavigationLink(value: SettingsRoute.account) {
                            SettingsAccountCard(name: auth.displayName)
                        }
                        .accessibilityIdentifier("settings.account")
                    } else {
                        // Connected by token only: Host status holds the address and Forget.
                        NavigationLink(value: SettingsRoute.server) {
                            SettingsValueRow(title: "Token connection", value: ManualConnection.shared.saved?.url.host())
                        }
                        .accessibilityIdentifier("settings.manualConnection")
                    }
                }
                .settingsCard()
                Section {
                    NavigationLink(value: SettingsRoute.providers) {
                        SettingsValueRow(title: "Providers & Models", value: store.defaultModel.map { modelName($0, in: store.models) })
                    }
                    .accessibilityIdentifier("settings.providers")
                    if let roles = modelRoles {
                        NavigationLink(value: SettingsRoute.modelRoles) {
                            SettingsValueRow(title: "Model roles", value: SettingsValues.modelRoles(roles))
                        }
                        .accessibilityIdentifier("settings.modelRoles")
                    }
                    NavigationLink(value: SettingsRoute.usage) {
                        SettingsValueRow(title: "Usage", value: SettingsValues.resets(summary.usableResets), tint: Palette.approval)
                    }
                    .accessibilityIdentifier("settings.usage")
                    NavigationLink(value: SettingsRoute.analytics) {
                        SettingsValueRow(title: "Analytics")
                    }
                    .accessibilityIdentifier("settings.analytics")
                    // Apollo's own automatic memory policy.
                    NavigationLink(value: SettingsRoute.memory) {
                        SettingsValueRow(title: "Memory", value: SettingsValues.memory(summary.memory))
                    }
                    .accessibilityIdentifier("settings.memory")
                }
                .settingsCard()
                Section {
                    NavigationLink(value: SettingsRoute.connections) {
                        SettingsConnectionsRow(connections: store.connections)
                    }
                    .accessibilityIdentifier("settings.connections")
                    if store.server != nil {
                        NavigationLink(value: SettingsRoute.plugins) {
                            SettingsValueRow(title: "Plugins", value: SettingsValues.plugins(store.server?.plugins, disabled: store.disabledPlugins))
                        }
                        .accessibilityIdentifier("settings.plugins")
                    }
                    // Desk: personal commands (a session's project commands are in its + menu's Edit Commands).
                    NavigationLink(value: SettingsRoute.commands) {
                        SettingsValueRow(title: "Commands")
                    }
                    .accessibilityIdentifier("settings.commands")
                    NavigationLink(value: SettingsRoute.server) {
                        SettingsValueRow(title: "Host status", value: store.server?.serverVersion ?? store.link.label)
                    }
                    .accessibilityIdentifier("settings.server")
                    // Claude Design & artifacts brings no models: its one sign-in (Claude chats) sits one step down.
                    NavigationLink(value: SettingsRoute.claudeDesign) {
                        SettingsValueRow(title: "Claude Design & artifacts", value: SettingsValues.design(store.designAuth) ?? (designUnchecked ? "Couldn't check" : nil))
                    }
                    .accessibilityIdentifier("settings.claudeDesign")
                }
                .settingsCard()
                // The composer's dictation, kept on this phone.
                Section {
                    Toggle("Send when I let go", isOn: $sendOnRelease)
                        .tint(Palette.accent)
                        .accessibilityIdentifier("settings.dictation.sendOnRelease")
                } header: {
                    Text("Dictation")
                } footer: {
                    Text("Releasing a held mic sends what you said once it's at least \(DictationSettings.sendOnReleaseWords) words; a shorter take stays in the box. A quick tap still listens until the next tap, and Send while dictating always sends.")
                }
                .settingsCard()
                Section {
                    // iOS owns the permission; its own Notifications page is where it changes.
                    Button {
                        if let url = URL(string: UIApplication.openNotificationSettingsURLString) { openURL(url) }
                    } label: {
                        HStack(spacing: 8) {
                            SettingsValueRow(title: "Phone alerts", value: SettingsValues.alerts(summary.alerts))
                            Image(systemName: "arrow.up.forward")
                                .font(.footnote.weight(.semibold))
                                .foregroundStyle(Palette.secondary)
                                .accessibilityHidden(true)
                        }
                    }
                    .accessibilityHint("Opens this app's notification settings")
                    .accessibilityIdentifier("settings.alerts")
                }
                .settingsCard()
                Section {
                    if auth.signedIn {
                        Button(role: .destructive) {
                            signOut()
                        } label: {
                            HStack {
                                Text("Sign out")
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(Palette.danger)
                                if signingOut {
                                    Spacer()
                                    ProgressView()
                                }
                            }
                            .frame(minHeight: 36)
                        }
                        .disabled(signingOut)
                        .accessibilityIdentifier("settings.bayIdSignOut")
                    } else {
                        Button(role: .destructive) {
                            store.forgetManualConnection(.shared)
                        } label: {
                            Text("Forget connection")
                                .font(.body.weight(.medium))
                                .foregroundStyle(Palette.danger)
                                .frame(minHeight: 36)
                        }
                        .accessibilityIdentifier("settings.manualForget")
                    }
                } footer: {
                    Text("Apollo \(Self.version)")
                }
                .settingsCard()
            }
            .settingsList()
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done", role: .close) { dismiss() }
                }
            }
            .task { await loadClaudeKeyStatus() }
            .task(id: store.attachCount) { modelRoles = try? await store.loadModelRoles() }
            .task(id: store.attachCount) { await summary.load(store) }
            // On open, and again after every reconnect; a spendable reset is read once the accounts answered.
            .task(id: store.attachCount) {
                await checkProviders()
                await summary.loadResets(store)
            }
            .navigationDestination(for: ProviderAccount.self) { ProviderScreen(provider: $0) }
            .navigationDestination(for: SettingsRoute.self) { route in
                switch route {
                case .account: AccountScreen(signingOut: signingOut, signOut: signOut)
                case .providers: ProvidersSettingsScreen(uncheckedProviders: uncheckedProviders, claudeKey: claudeKey)
                case .claudeKey: ClaudeKeyScreen(state: $claudeKey)
                case .server: ServerScreen()
                case .moreProviders: CatalogProvidersScreen()
                case .claudeDesign: ClaudeDesignScreen()
                case .modelRoles: ModelRolesScreen(roles: $modelRoles)
                case .usage: UsageScreen()
                case .analytics: AnalyticsScreen()
                case .memory: MemorySettingsScreen()
                case .connections: ConnectionsList()
                case .plugins: PluginsScreen()
                case .commands: CommandsScreen(threadId: nil)
                }
            }
            .alert("Phone alerts may continue", isPresented: $removalFailed) {
                Button("Stay Signed In", role: .cancel) { ApolloPush.shared.activate() }
                Button("Sign Out Anyway", role: .destructive) { Task { await auth.signOut() } }
            } message: {
                Text("Apollo couldn't reach the server to remove this phone. Local alerts will stop, but the server may try to send them for up to 30 days.")
            }
        }
    }

    /// Removes this phone's alerts first; if the server cannot be reached, asks before signing out anyway.
    private func signOut() {
        signingOut = true
        Task {
            let removed = await ApolloPush.shared.unregister()
            signingOut = false
            if removed { await auth.signOut() }
            else { removalFailed = true }
        }
    }

    private func checkProviders() async {
        for provider in ProviderAccount.allCases {
            do {
                try await store.auth(provider, .status)
                uncheckedProviders.remove(provider)
            } catch {
                uncheckedProviders.insert(provider)
            }
        }
        // A provider plugin the core started turned off reads the settings: still off, or on and waiting for a restart.
        let stopped = ProviderAccount.allCases.contains { provider in
            store.server?.plugins.contains { $0.id == provider.pluginId && $0.state == "disabled" } == true
        }
        if stopped { await store.refreshPluginSwitches() }
        await store.refreshCatalog()
        var designFailed = false
        for connection in DesignConnection.allCases {
            do { try await store.auth(connection, .status) } catch { designFailed = true }
        }
        designUnchecked = designFailed
    }

    /// Only whether a key is saved; the key itself is never read back.
    private func loadClaudeKeyStatus() async {
        do {
            let status: KeyStatus = try await store.call("claude/key/status")
            claudeKey = status.configured ? .saved : .notSet
        } catch let error as RPCError where error.code == .unknown || error.code == .notFound {
            claudeKey = .unsupported
        } catch {
            claudeKey = .failed(describe(error))
        }
    }

    fileprivate static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "?"
        let build = info?["CFBundleVersion"] as? String ?? "?"
        return "\(short) (\(build))"
    }
}

private enum SettingsRoute: Hashable {
    case account, providers, claudeKey, server, moreProviders, claudeDesign, modelRoles, usage, analytics, memory, connections, plugins, commands
}

/// Settings > Providers & Models: every account that brings models (and the image provider), the catalog's further
/// key providers, and the optional Claude API key. Its statuses are the ones Settings checked on open.
private struct ProvidersSettingsScreen: View {
    @Environment(ApolloStore.self) private var store
    let uncheckedProviders: Set<ProviderAccount>
    let claudeKey: ClaudeKeyState

    var body: some View {
        List {
            Section {
                ForEach(ProviderAccount.setupAccounts) { provider in
                    NavigationLink(value: provider) {
                        ProviderStatusRow(provider: provider, failed: uncheckedProviders.contains(provider))
                    }
                    .accessibilityIdentifier("settings.provider.\(provider.rawValue)")
                }
                // The catalog's further key providers, plans and API keys, one searchable step down.
                if !store.catalogProviders.isEmpty {
                    NavigationLink(value: SettingsRoute.moreProviders) {
                        LabeledContent("More Providers", value: catalogSummary(store.catalogProviders, models: store.models))
                    }
                    .accessibilityIdentifier("settings.moreProviders")
                }
                NavigationLink(value: SettingsRoute.claudeKey) {
                    LabeledContent("Claude API Key", value: claudeKey.label)
                }
                .accessibilityIdentifier("settings.claudeKey")
            } header: {
                Text("Models")
                    .task(id: store.models.count) { await store.loadLogos(ProviderAccount.allCases.map { $0.modelProvider ?? $0.rawValue }) }
            } footer: {
                Text("Sign-ins and keys stay on your Apollo server; this phone never receives them back. API keys, the optional Claude API key included, are billed by their provider apart from any subscription.")
            }
            .settingsCard()
            Section("Images") {
                ForEach(ProviderAccount.allCases.filter { $0.modelProvider == nil }) { provider in
                    NavigationLink(value: provider) {
                        ProviderStatusRow(provider: provider, failed: uncheckedProviders.contains(provider))
                    }
                    .accessibilityIdentifier("settings.provider.\(provider.rawValue)")
                }
            }
            .settingsCard()
        }
        .settingsList()
        .navigationTitle("Providers & Models")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Settings > the account card: who this phone signs in as, the app's version, and signing out.
private struct AccountScreen: View {
    let signingOut: Bool
    let signOut: () -> Void

    private var auth: BayIDAuth { .shared }

    var body: some View {
        List {
            Section {
                LabeledContent(auth.config.name, value: auth.displayName ?? "Signed in")
                LabeledContent("This iPhone", value: "Signed in")
                LabeledContent("Apollo", value: SettingsView.version)
            }
            .settingsCard()
            Section {
                Button(role: .destructive, action: signOut) {
                    HStack {
                        Text("Sign Out of \(auth.config.name)")
                        if signingOut {
                            Spacer()
                            ProgressView()
                        }
                    }
                }
                .disabled(signingOut)
            } footer: {
                Text("Signing out first removes this phone's alerts from your Apollo server.")
            }
            .settingsCard()
        }
        .settingsList()
        .navigationTitle("Account")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// What the server says about the optional Claude API key; never the key itself.
private enum ClaudeKeyState: Equatable {
    case checking, saved, notSet, unsupported
    case failed(String)

    var label: String {
        switch self {
        case .checking: "Checking…"
        case .saved: "Saved"
        case .notSet: "Not set"
        case .unsupported: "Not supported"
        case .failed: "Couldn't check"
        }
    }
}

/// The optional Claude API key: billed by Anthropic apart from the Claude subscription, sent once and never shown again.
private struct ClaudeKeyScreen: View {
    @Environment(ApolloStore.self) private var store
    @Binding var state: ClaudeKeyState
    @State private var key = ""
    @State private var saving = false
    @State private var message: String?
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                LabeledContent("Key", value: state == .unsupported ? "Not supported by this server" : state.label)
                if state != .unsupported {
                    SecureField(state == .saved ? "Replace key" : "Anthropic API key", text: $key)
                        .textContentType(.password)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button {
                        save()
                    } label: {
                        HStack {
                            Text("Save Key")
                            if saving {
                                Spacer()
                                ProgressView()
                            }
                        }
                    }
                    .disabled(key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || saving)
                }
            } footer: {
                VStack(alignment: .leading, spacing: 6) {
                    if let problem = error ?? failure {
                        Text(problem).foregroundStyle(Palette.danger)
                    }
                    Text(state == .unsupported
                        ? "This Apollo server can't keep a Claude API key. Update Apollo on the server's computer to add one."
                        : message ?? "Billed by Anthropic separately from your Claude subscription. To use included Max credits, create the key in the Console organization linked to your plan, and keep no payment method or auto-reload there to avoid paid overage. Apollo uses it only when you pick a Claude API model and never switches to it on its own.")
                }
            }
        }
        .navigationTitle("Claude API Key")
        .navigationBarTitleDisplayMode(.inline)
    }

    private var failure: String? {
        guard case .failed(let reason) = state else { return nil }
        return reason
    }

    /// Sends the key once, then forgets it here; the server keeps it private and only ever reports "Saved".
    private func save() {
        let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                let result: KeyStatus = try await store.call("claude/key/set", ["key": .string(trimmed)])
                key = ""
                state = result.configured ? .saved : .notSet
                message = result.requiresRestart == true
                    ? "Saved. Restart the Apollo server to load and validate this key. API models appear only if Anthropic accepts it."
                    : "Saved."
            } catch {
                self.error = describe(error)
            }
        }
    }
}

/// Host status: the Apollo server this phone talks to, its connection, its release, its address and its plugins.
private struct ServerScreen: View {
    @Environment(ApolloStore.self) private var store
    @State private var address = ""
    @State private var addressError: String?

    var body: some View {
        Form {
            Section {
                LabeledContent("Status", value: store.link.label)
                if let server = store.server {
                    LabeledContent("Core", value: "\(server.serverVersion) · protocol \(server.protocolVersion)")
                }
            }
            if let manual = ManualConnection.shared.saved {
                // The saved pair is replaced only as a whole, by Forget then Connect with a Token.
                Section {
                    LabeledContent("Address", value: manual.url.absoluteString)
                    Button("Forget Connection", role: .destructive) { store.forgetManualConnection(.shared) }
                        .accessibilityIdentifier("server.manualForget")
                } header: {
                    Text("Token connection")
                } footer: {
                    if let error = ManualConnection.shared.error {
                        Text(error).foregroundStyle(Palette.danger)
                    } else {
                        Text(BayIDAuth.shared.signedIn
                            ? "Forgetting removes the token from this iPhone and reconnects with your sign-in."
                            : "Forgetting removes the token from this iPhone.")
                    }
                }
            } else {
                Section {
                    TextField("wss://host:8443/rpc", text: $address)
                        .font(.callout.monospaced())
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    if address.trimmingCharacters(in: .whitespaces) != store.coreURLString {
                        Button("Connect to This Server") {
                            do {
                                try store.setCoreURL(address)
                                addressError = nil
                            } catch {
                                addressError = describe(error)
                            }
                        }
                    }
                } header: {
                    Text("Address")
                } footer: {
                    if let addressError {
                        Text(addressError).foregroundStyle(Palette.danger)
                    } else {
                        Text("Changing servers clears chats shown from the current one.")
                    }
                }
                Section {
                    NavigationLink("Connect with a Token") { ManualConnectScreen() }
                        .accessibilityIdentifier("server.manualConnect")
                } footer: {
                    Text("Use the core's own token instead of the sign-in.")
                }
            }
            if store.server != nil {
                Section {
                    NavigationLink("Plugins") { PluginsScreen() }
                        .accessibilityIdentifier("server.plugins")
                } footer: {
                    Text("Add plugins from folders on the Apollo server's computer, review what they can reach, and change their settings.")
                }
            }
        }
        .navigationTitle("Host status")
        .navigationBarTitleDisplayMode(.inline)
        .onAppear { address = store.coreURLString }
    }
}
