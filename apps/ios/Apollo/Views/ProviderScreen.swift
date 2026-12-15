import SwiftUI

/// One provider account: its official sign-in or write-only API key, who is signed in, and the models it unlocks. The
/// sign-in flow lives on the core, so leaving this screen or the app and coming back picks it up again. While it waits
/// on the provider's page the core is asked again every 3 seconds, only while this screen shows and the app is active.
/// At the flow's expiry its link and code leave this screen, whatever the core has said by then. A key is sent once and
/// cleared here whatever the core answers; the core never sends it back.
struct ProviderScreen: View {
    let provider: ProviderAccount
    /// Secondary text where this screen sits on lighter cells (the Model sheet); nil keeps the list's own gray.
    var valueColor: Color?
    @Environment(ApolloStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var code = ""
    /// A key provider's pasted API key until it is sent.
    @State private var key = ""
    @State private var busy = false
    @State private var error: String?
    /// Why the provider's page did not open; it stays until the next action or flow, whatever the polling reads.
    @State private var openFailure: String?
    @State private var confirmingSignOut = false
    /// The flow whose expiry passed on this screen: its link and code leave, and it reads as expired until the core
    /// reports something else.
    @State private var expiredFlow: String?
    /// Your model server's saved address (`compatBaseUrl`), nil until read, and the one being typed.
    @State private var address: String?
    @State private var addressDraft = ""

    private var state: ProviderAuthState? { store.providerAuth[provider] }
    private var plugin: PluginSummary? { store.server?.plugins.first { $0.id == provider.pluginId } }
    /// Whether the core's settings keep this provider's plugin off; nil until read. `plugin` is what the core started
    /// with, so a `disabled` plugin the settings no longer keep off is waiting for a restart, not turned off.
    private var switchedOff: Bool? { store.disabledPlugins?.contains(provider.pluginId) }
    /// The sign-in to finish, while the core says one is pending.
    private var flow: ProviderAuthState.Flow? { state?.phase == .pending ? state?.flow : nil }
    /// Who is signed in, while the core vouches for an account: connected, expired, or one Apollo cannot use (a
    /// ChatGPT workspace plan is an error that keeps its account).
    private var account: ProviderAuthState.Account? {
        switch state?.phase {
        case .connected?, .needsReauth?, .error?: state?.account
        default: nil
        }
    }
    private var models: [ModelInfo] {
        store.models.filter { $0.provider == provider.modelProvider }
            .sorted { modelLabel($0.id).localizedStandardCompare(modelLabel($1.id)) == .orderedAscending }
    }
    private var hasCode: Bool { !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasKey: Bool { !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// A key can be added or replaced once the core has said how this account stands, and no sign-in is pending.
    private var takesKey: Bool {
        guard provider.usesKey else { return false }
        switch state?.phase {
        case .signedOut?, .connected?, .needsReauth?, .error?: return true
        default: return false
        }
    }
    /// The model server's address is set here, unless the plugin serving it isn't running at all.
    private var takesAddress: Bool {
        provider == .compatible && address != nil && !(state?.phase == .unavailable && plugin?.state != "active")
    }
    private var addressValue: String { addressDraft.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The clock the status reads: past the flow's expiry once this screen saw it pass.
    private var clock: Date {
        guard let flow, expiredFlow == flow.id else { return .now }
        return max(.now, flow.expires)
    }

    /// A pending flow's poll and expiry follow its id, and start over when the app comes back.
    private struct FlowKey: Equatable {
        let flow: String?
        let active: Bool
    }

    var body: some View {
        Form {
            Section {
                row("Status", providerSummary(state, plugin: plugin, switchedOff: switchedOff, link: store.link, failed: error != nil, keyed: provider.usesKey, now: clock))
                if let account {
                    if let label = account.label { row("Account", label) }
                    if let plan = account.plan { row("Plan", planLabel(plan)) }
                }
                actions
            } footer: {
                if let footer { Text(footer) }
            }
            if takesAddress { addressSections }
            if takesKey { keySections }
            if let flow { flowSections(flow) }
            // A keyless model server lists models while it reads as "No key".
            if provider.modelProvider != nil, state?.phase == .connected || !models.isEmpty { modelsSection }
            if let error {
                Section { ErrorLine(message: error) }
            }
        }
        .navigationTitle(provider.name)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await check()
            await store.refreshModels()
        }
        .task { await store.refreshModels() }
        // On open, and again after every reconnect, which may follow a restart. A plugin the core started turned off
        // reads the settings too: they say whether it is still off or waits for that restart.
        .task(id: store.attachCount) {
            await check()
            if plugin?.state == "disabled" { await store.refreshPluginSwitches() }
            if provider == .compatible { await loadAddress() }
        }
        .task(id: FlowKey(flow: flow?.id, active: scenePhase == .active)) { await poll() }
        .task(id: FlowKey(flow: flow?.id, active: scenePhase == .active)) { await expire() }
        // A pasted code, and a page that did not open, belong to exactly one flow.
        .onChange(of: flow?.id) {
            code = ""
            openFailure = nil
        }
    }

    @ViewBuilder private var actions: some View {
        if takesKey {
            // A key is added or replaced below; a saved one, even rejected, can be removed.
            if state?.phase == .connected || state?.phase == .needsReauth { signOutButton }
        } else {
            subscriptionActions
        }
    }

    @ViewBuilder private var subscriptionActions: some View {
        switch state?.phase {
        case .signedOut?, .error?:
            // An account Apollo cannot use is replaced by another (signing in to the same one repeats the error), or
            // signed out.
            actionButton(account == nil ? "Sign In with \(provider.name)" : "Use Another Account", id: "provider.signIn") { await perform(.start) }
            if account != nil { signOutButton }
        case .needsReauth?:
            actionButton("Sign In Again", id: "provider.signIn") { await perform(.start) }
        case .connected?:
            signOutButton
        case .unavailable?:
            if plugin?.state == "disabled", switchedOff == true {
                actionButton("Turn On \(provider.name)", id: "provider.turnOn") { await turnOn() }
            }
            actionButton("Check Again", id: "provider.check") { await perform(.status) }
        case .pending?:
            if flow == nil { actionButton("Check Again", id: "provider.check") { await perform(.status) } }
        case nil:
            if error != nil { actionButton("Check Again", id: "provider.check") { await perform(.status) } }
        }
    }

    /// Asks first, in a centered alert with room for the whole warning: signing out can reach beyond Apollo (Claude
    /// Code's sign-out is shared on its host), and a removed key still works at its provider.
    private var signOutButton: some View {
        Button(provider.signOutAction, role: .destructive) { confirmingSignOut = true }
            .disabled(busy)
            .accessibilityIdentifier("provider.signOut")
            .alert(provider.signOutTitle, isPresented: $confirmingSignOut) {
                Button(provider.signOutAction, role: .destructive) { Task { await perform(.logout) } }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(provider.signOutWarning)
            }
    }

    /// The core's own words first; otherwise how to get this account working.
    private var footer: String? {
        if let message = state?.message, flow == nil { return message }
        switch state?.phase {
        case .unavailable?: return recovery
        case .pending?: return nil
        default: return provider.blurb
        }
    }

    private var recovery: String {
        switch plugin?.state {
        case nil:
            provider.usesKey
                ? "This Apollo server doesn't have the \(provider.name) plugin. Update Apollo on the server's computer to add it."
                : "This Apollo server doesn't include \(provider.name) sign-in. Update Apollo on the server's computer."
        case "disabled"?:
            stopped
        case "error"?:
            "\(provider.name) couldn't start on the server: \(firstLine(plugin?.error)). Restart the Apollo server to try again."
        default:
            "\(provider.name) isn't running on the Apollo server. Restart the server to load it."
        }
    }

    /// A plugin the core started turned off: still off in its settings, or turned on since but not answering yet (a
    /// current core starts it at once; an older one at its next restart).
    private var stopped: String {
        switch switchedOff {
        case true?: "\(provider.name) is turned off on this Apollo server."
        case false?: "\(provider.name) is turned on but isn't running yet. Check again, or restart the Apollo server."
        case nil: "\(provider.name) isn't running on this Apollo server."
        }
    }

    /// A pending flow: its code or code field first, then one filled step forward and a quiet cancel below the cells.
    @ViewBuilder private func flowSections(_ flow: ProviderAuthState.Flow) -> some View {
        let link: SignInLink = expiredFlow == flow.id ? .expired : provider.signInLink(flow, at: .now)
        Section {
            switch link {
            case .open:
                switch flow.mode {
                case .device:
                    if let userCode = flow.userCode {
                        Text(userCode)
                            .font(.title2.monospaced().weight(.semibold))
                            .foregroundStyle(Palette.primary)
                            .textSelection(.enabled)
                            .padding(.vertical, 6)
                            .accessibilityIdentifier("provider.userCode")
                    }
                case .code:
                    // The prompt is prose; only the pasted code is set in mono.
                    TextField("Code", text: $code, prompt: Text(provider == .antigravity ? "Paste the full callback URL" : "Paste the code from \(provider.name)").foregroundStyle(valueColor ?? rowSecondary))
                        .font(code.isEmpty ? Font.body : Font.body.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit { submitCode(flow) }
                        .disabled(busy)
                        .accessibilityIdentifier("provider.code")
                }
                if let openFailure { ErrorLine(message: openFailure) }
            case .expired:
                Label("This sign-in link expired at \(flow.expires, style: .time). Start again for a new one.", systemImage: "clock.badge.exclamationmark")
            case .untrusted:
                Label("This sign-in link isn't from \(provider.name), so Apollo won't open it. Start again for a new one.", systemImage: "exclamationmark.triangle")
                    .foregroundStyle(Palette.danger)
            }
        } header: {
            Text(link.heading)
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if let message = state?.message {
                    Text(message).foregroundStyle(Palette.danger)
                }
                if case .open = link {
                    Text("\(provider.instructions(flow)) This link works until \(flow.expires, style: .time).")
                }
            }
        }
        Section {
            switch link {
            case .open:
                // Claude's code flow moves forward from opening its page to submitting the code once one is entered.
                if flow.mode == .code, hasCode {
                    forward("Submit Code", id: "provider.submitCode") { submitCode(flow) }
                    quiet("Open \(provider.name) Sign-In", id: "provider.open") { await openSignIn(flow) }
                } else {
                    forward(flow.mode == .device && flow.userCode != nil ? "Copy Code & Open \(provider.name)" : "Open \(provider.name) Sign-In", id: "provider.open") {
                        await openSignIn(flow)
                    }
                }
            case .expired, .untrusted:
                forward("Start Again", id: "provider.restart") { await restart(flow) }
            }
            quiet("Cancel Sign-In", id: "provider.cancel") { await perform(.cancel(flowId: flow.id)) }
        }
    }

    /// Your model server's address: typed here, checked here, saved in the plugin's settings on the core.
    @ViewBuilder private var addressSections: some View {
        Section {
            TextField("Address", text: $addressDraft, prompt: Text("http://localhost:11434/v1").foregroundStyle(valueColor ?? rowSecondary))
                .font(addressDraft.isEmpty ? Font.body : Font.body.monospaced())
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit { Task { await saveAddress() } }
                .disabled(busy)
                .accessibilityIdentifier("provider.address")
        } header: {
            Text("Server Address")
        } footer: {
            Text("Any OpenAI-compatible server: Ollama or LM Studio on the Apollo server's computer, or a hosted provider's API address.")
        }
        if addressValue != address {
            Section {
                forward(addressValue.isEmpty ? "Disconnect Server" : "Connect Server", id: "provider.saveAddress") { await saveAddress() }
            }
        }
    }

    /// A key provider's key field, the provider's own page for making one, then one filled step to send it.
    @ViewBuilder private var keySections: some View {
        Section {
            SecureField("API Key", text: $key, prompt: Text(provider.keyPrompt(replacing: state?.phase == .connected)).foregroundStyle(valueColor ?? rowSecondary))
                .textContentType(.password)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit { Task { await saveKey() } }
                .disabled(busy)
                .accessibilityIdentifier("provider.key")
            if let page = provider.keyPage {
                Link("Get a Key from \(provider.name)", destination: page)
                    .accessibilityIdentifier("provider.keyPage")
            }
        } header: {
            Text(state?.phase == .connected ? "Replace Key" : "API Key")
        } footer: {
            Text("It goes to your Apollo server once. Apollo never shows it again.")
        }
        if hasKey {
            Section {
                forward("Save Key", id: "provider.saveKey") { await saveKey() }
            }
        }
    }

    private var modelsSection: some View {
        Section("Models") {
            if models.isEmpty {
                Text("\(provider.name) lists no models yet. Pull down to refresh.")
                    .foregroundStyle(valueColor ?? Palette.secondary)
            } else {
                ForEach(models) { model in
                    LabeledContent(modelLabel(model.id)) {
                        if let window = model.contextWindow, window > 0 { detail("Up to \(tokenCount(window)) tokens") }
                    }
                }
            }
        }
    }

    private func row(_ title: String, _ value: String) -> some View {
        LabeledContent(title) { detail(value) }
    }

    /// A value beside its label, in the lifted gray where this screen was given one.
    @ViewBuilder private func detail(_ text: String) -> some View {
        if let valueColor {
            Text(text).foregroundStyle(valueColor)
        } else {
            Text(text)
        }
    }

    private func actionButton(_ title: String, id: String, action: @escaping @MainActor () async -> Void) -> some View {
        Button {
            Task { await action() }
        } label: {
            HStack {
                Text(title)
                if busy {
                    Spacer()
                    ProgressView()
                }
            }
        }
        .disabled(busy)
        .accessibilityIdentifier(id)
    }

    /// A flow's one step forward: the app's filled capsule, edge to edge with the cells above it.
    private func forward(_ title: String, id: String, action: @escaping @MainActor () async -> Void) -> some View {
        Button {
            Task { await action() }
        } label: {
            HStack(spacing: 8) {
                if busy { ProgressView().tint(.black) }
                Text(title)
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(PrimaryButtonStyle())
        .disabled(busy)
        .accessibilityIdentifier(id)
        .modifier(FlowActionRow())
    }

    /// Every other flow step: quiet text under the forward one.
    private func quiet(_ title: String, id: String, action: @escaping @MainActor () async -> Void) -> some View {
        Button {
            Task { await action() }
        } label: {
            Text(title)
                .font(.subheadline.weight(.medium))
                .frame(maxWidth: .infinity, minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .foregroundStyle(valueColor ?? Palette.secondary)
        .opacity(busy ? 0.5 : 1)
        .disabled(busy)
        .accessibilityIdentifier(id)
        .modifier(FlowActionRow())
    }

    /// Opens the flow's page only if it is, at this moment, on the provider's own sign-in hosts and before its expiry;
    /// a device code is copied first, ready to paste there. Past the expiry it turns the flow expired instead.
    private func openSignIn(_ flow: ProviderAuthState.Flow) async {
        openFailure = nil
        guard expiredFlow != flow.id else { return }
        switch provider.signInLink(flow, at: .now) {
        case .open(let url):
            let copied = flow.mode == .device ? flow.userCode : nil
            if let copied { UIPasteboard.general.string = copied }
            let opened = await UIApplication.shared.open(url)
            guard !opened else { return }
            openFailure = copied == nil
                ? "Couldn't open \(provider.name)'s sign-in page. Try again."
                : "Couldn't open \(provider.name)'s sign-in page. Your code is copied; try again."
        case .expired:
            expiredFlow = flow.id
            code = ""
        case .untrusted:
            break
        }
    }

    /// Sends the pasted code once, verbatim but trimmed, and forgets it here whatever Claude answers. A code for a flow
    /// this screen no longer offers, expired or off the provider's own pages, is dropped unsent.
    private func submitCode(_ flow: ProviderAuthState.Flow) {
        let pasted = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pasted.isEmpty, !busy else { return }
        code = ""
        openFailure = nil
        guard expiredFlow != flow.id, case .open = provider.signInLink(flow, at: .now) else { return }
        Task { await perform(.code(flowId: flow.id, code: pasted)) }
    }

    /// Reads the saved address; a draft being typed stays.
    private func loadAddress() async {
        do {
            let current: PluginSettingsSnapshot = try await store.call("settings/get")
            let saved = current.settings.pluginSettings[provider.pluginId]?["compatBaseUrl"]?.text ?? ""
            if addressDraft.isEmpty || addressDraft == address { addressDraft = saved }
            address = saved
        } catch {
            self.error = describe(error)
        }
    }

    /// Saves the typed address, or none to disconnect, then asks how the server stands and what it lists. An address
    /// Apollo would refuse is never sent.
    private func saveAddress() async {
        let value = addressValue
        guard !busy, address != nil, value != address else { return }
        if !value.isEmpty, let problem = modelServerAddressProblem(value) {
            error = problem
            return
        }
        busy = true
        defer { busy = false }
        do {
            let saved = try await store.updatePluginSettings(provider.pluginId) { $0.merging(["compatBaseUrl": .string(value)]) { $1 } }
            address = saved.settings.pluginSettings[provider.pluginId]?["compatBaseUrl"]?.text ?? value
            addressDraft = address ?? ""
            try await store.auth(provider, .status)
            await store.refreshModels()
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Sends the pasted key once, trimmed, and forgets it here whatever the provider answers.
    private func saveKey() async {
        let pasted = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pasted.isEmpty, !busy else { return }
        key = ""
        await perform(.key(pasted))
    }

    /// Asks the core for this account's state; a failure keeps the last state and says why.
    private func check() async {
        do {
            try await store.auth(provider, .status)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// One user action; its controls stay disabled until the core answers.
    private func perform(_ request: ProviderAuthCall) async {
        busy = true
        openFailure = nil
        defer { busy = false }
        do {
            try await store.auth(provider, request)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Ends exactly this flow, then asks for a new one, so the core cannot hand the old one back. A sign-in the core
    /// still has pending after the cancel (another device's, or one already finishing) shows instead.
    private func restart(_ flow: ProviderAuthState.Flow) async {
        busy = true
        openFailure = nil
        defer { busy = false }
        do {
            let ended = try await store.auth(provider, .cancel(flowId: flow.id))
            if ended.phase != .pending { try await store.auth(provider, .start) }
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Turns the plugin on in the core's settings, then asks how the account stands: a current core starts the plugin
    /// before answering.
    private func turnOn() async {
        busy = true
        defer { busy = false }
        do {
            try await store.enablePlugin(provider.pluginId)
            try await store.auth(provider, .status)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Every 3 seconds until the flow ends or expires; never alongside an action, never while offline. A flow still
    /// pending after that, when a read crossed its expiry or none ran, is read once more for how the core ended it;
    /// offline, the check after reconnecting does that.
    private func poll() async {
        guard scenePhase == .active, let flow else { return }
        while Date() < flow.expires.addingTimeInterval(3) {
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard !busy, store.link == .online else { continue }
            await check()
            guard self.flow?.id == flow.id else { return }
        }
        guard !Task.isCancelled, !busy, store.link == .online, self.flow?.id == flow.id else { return }
        await check()
    }

    /// At the core's expiresAt the flow's link and code stop working, so they leave this screen then, with any pasted
    /// code, even while offline or while a poll is still on its way.
    private func expire() async {
        guard let flow else { return }
        let left = flow.expires.timeIntervalSinceNow
        if left > 0 { do { try await Task.sleep(for: .seconds(left)) } catch { return } }
        expiredFlow = flow.id
        code = ""
    }
}

/// One account and its state in a list (Settings, Model). A pending sign-in reads "Sign-in expired" from its expiresAt
/// by this device's clock, redrawn right then even while the core is silent.
struct ProviderStatusRow: View {
    @Environment(ApolloStore.self) private var store
    let provider: ProviderAccount
    /// The last status check failed, so the row never claims to be still checking.
    let failed: Bool
    /// The value's gray where the row sits on lighter cells; nil keeps the list's own.
    var valueColor: Color?
    /// The pending flow's expiry, once it passed while this row showed.
    @State private var passed: Date?

    private var state: ProviderAuthState? { store.providerAuth[provider] }
    private var expiry: Date? { state?.phase == .pending ? state?.flow?.expires : nil }

    var body: some View {
        let summary = providerSummary(
            state,
            plugin: store.server?.plugins.first(where: { $0.id == provider.pluginId }),
            switchedOff: store.disabledPlugins?.contains(provider.pluginId),
            link: store.link,
            failed: failed,
            keyed: provider.usesKey,
            now: max(.now, passed ?? .distantPast)
        )
        LabeledContent {
            if let valueColor {
                Text(summary).foregroundStyle(valueColor)
            } else {
                Text(summary)
            }
        } label: {
            ProviderNameLabel(provider: provider.modelProvider ?? provider.rawValue, name: provider.name)
        }
        .task(id: expiry) {
            guard let expiry else { return }
            let left = expiry.timeIntervalSinceNow
            if left > 0 { do { try await Task.sleep(for: .seconds(left)) } catch { return } }
            passed = expiry
        }
    }
}

/// An account's state at a glance, or why there is none yet. Only the core's auth state says connected, and only the
/// core's settings (`switchedOff`, nil until read) say a plugin it started turned off is still off. A pending sign-in
/// reads as expired from its expiresAt by `now`, whatever the core last said; the plan has its own row.
@MainActor
func providerSummary(_ state: ProviderAuthState?, plugin: PluginSummary?, switchedOff: Bool?, link: ApolloStore.LinkState, failed: Bool, keyed: Bool = false, now: Date = .now) -> String {
    guard let state else { return failed ? "Couldn't check" : link == .online ? "Checking…" : link.label }
    switch state.phase {
    case .signedOut: return keyed ? "No key" : "Not signed in"
    case .pending:
        guard let flow = state.flow, now >= flow.expires else { return "Waiting for sign-in" }
        return "Sign-in expired"
    case .connected: return keyed ? "Key saved" : "Connected"
    case .needsReauth: return keyed ? "Key rejected" : "Sign in again"
    case .unavailable:
        guard let plugin else { return "Not installed" }
        // A running plugin that can't serve this account yet: a missing app on the server or no server address.
        guard plugin.state == "disabled" else { return plugin.state == "active" ? "Not set up" : "Unavailable" }
        return switchedOff == true ? "Turned off" : "Not running"
    case .error: return state.account == nil ? "Error" : "Can't use this account"
    }
}

/// The grouped list's value gray: 5.3:1 on its cells, where the field placeholder gray falls far short.
let rowSecondary = Color(white: 0.625)

/// A flow action stands on the screen's own ground, outside the grouped cells and edge to edge with them.
struct FlowActionRow: ViewModifier {
    func body(content: Content) -> some View {
        content
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 4, leading: 0, bottom: 4, trailing: 0))
    }
}

private extension SignInLink {
    var heading: String {
        switch self {
        case .open: "Finish Signing In"
        case .expired: "Sign-In Expired"
        case .untrusted: "Untrusted Sign-In Link"
        }
    }
}

private func firstLine(_ text: String?) -> String {
    text?.split(whereSeparator: \.isNewline).first.map(String.init) ?? "unknown error"
}

extension ProviderAccount {
    /// The provider's own app that holds the sign-in on the server; a key provider is reached directly.
    var runtime: String {
        switch self {
        case .claude: "Claude Code"
        case .chatgpt: "Codex"
        case .cursor: "Cursor CLI"
        case .grok: "xAI"
        case .antigravity: "Google Antigravity"
        case .openrouter, .opencode, .opencodeGo, .compatible, .fal: name
        }
    }

    /// Shown before any sign-in, so a limit the provider's account must meet, or what a key costs, is known first.
    var blurb: String {
        switch self {
        case .claude: "Uses your Claude subscription through the official \(runtime) on your Apollo server."
        case .chatgpt: "Uses your ChatGPT plan through OpenAI's official \(runtime) on your Apollo server. Apollo supports personal ChatGPT plans only."
        case .cursor: "Uses your Cursor plan through the official \(runtime) on your Apollo server. Most models need a paid Cursor plan."
        case .grok: "Uses your SuperGrok or X Premium+ subscription with Apollo’s own xAI sign-in. Apollo handles tool calls and approvals directly; no Grok CLI is needed."
        case .antigravity: "Uses your Antigravity account through the official Antigravity CLI on the computer that runs Apollo. Sign in with Google; no separately billed Gemini API key is used."
        case .openrouter: "Adds models from many AI companies with an OpenRouter API key. It isn't a subscription: OpenRouter charges your credits there for every message."
        case .opencode: "Uses your OpenCode API key for pay-as-you-go models and, with a Go subscription, the OpenCode Go models. Pay-as-you-go use is charged to your OpenCode credits."
        case .opencodeGo: "Uses your OpenCode Go subscription through the same OpenCode API key."
        case .compatible: "Connects your own OpenAI-compatible model server, such as Ollama or LM Studio, or a hosted provider's API. A local server may need no key; a hosted provider may charge for what you use."
        case .fal: "Lets your chats create images and videos with your fal API key. It isn't a subscription: fal charges your account for generations."
        }
    }

    func keyPrompt(replacing: Bool) -> String {
        if replacing { return "Paste a new key to replace it" }
        return self == .compatible ? "Paste the server's API key, if it needs one" : "Paste your \(name) API key"
    }

    /// A device flow without a code (Cursor) only needs approving on the provider's page.
    func instructions(_ flow: ProviderAuthState.Flow) -> String {
        if self == .antigravity { return "Open Google’s sign-in page. On another device, copy the full localhost callback address your browser ends on and paste it here, even if that page could not open." }
        let steps = switch flow.mode {
        case .code: "Open the sign-in page and authorize \(runtime), then paste the code \(name) shows."
        case .device where flow.userCode == nil: "Open the sign-in page and approve the sign-in. This screen updates when you finish."
        case .device: "Open the sign-in page and enter this code. This screen updates when you finish."
        }
        return self == .chatgpt ? "\(steps) Sign in with a personal ChatGPT account." : steps
    }

    var signOutAction: String { usesKey ? "Remove Key" : "Sign Out" }

    /// Shared CLI sign-outs name their effect up front; app-owned OAuth sign-outs affect Apollo only.
    var signOutTitle: String {
        switch self {
        case .claude: "Sign out every Claude Code app sharing this sign-in?"
        case .chatgpt: "Sign out of ChatGPT?"
        case .antigravity: "Sign out of Antigravity in Apollo?"
        case .cursor: "Sign out every \(runtime) sharing this sign-in?"
        case .grok: "Sign out of Grok in Apollo?"
        case .openrouter, .opencode, .opencodeGo, .fal: "Remove your \(name) key?"
        case .compatible: "Remove this server's key?"
        }
    }

    /// Claude's text is its plugin owner's, verbatim and whole.
    var signOutWarning: String {
        switch self {
        case .claude:
            "Apollo uses Claude Code's own sign-out. It revokes this host's Claude sign-in at Anthropic and deletes the saved sign-in that every Claude Code app on the host shares under the same user account, including the claude terminal app, editor extensions and other Claude Agent SDK apps. They all stay signed out until someone signs in again. Claude sign-ins on your other devices are not affected."
        case .chatgpt:
            "This signs out only Apollo's own ChatGPT sign-in on the server; Codex used elsewhere on that computer keeps its own. Apollo offers no ChatGPT models until you sign in again."
        case .antigravity:
            "This signs out the Antigravity CLI on the server, which other apps using it share; the Antigravity app keeps its own sign-in. Your Apollo chats stay."
        case .cursor:
            "Apollo uses the \(runtime)'s own sign-out. It signs out every \(runtime) on the server that runs under the same user account, and they all stay signed out until someone signs in again. Apollo offers no \(name) models until then."
        case .grok:
            "This removes only Apollo’s saved Grok sign-in on the server. Your Grok CLI and other apps stay signed in, and your Apollo chats stay."
        case .openrouter:
            "Apollo deletes the key saved on your server, and OpenRouter models leave until you add one again. The key still works at OpenRouter; delete it there if you no longer need it."
        case .opencode, .opencodeGo:
            "Apollo deletes only the \(name) key saved on your server, and its models leave until you add one again. Your other OpenCode key stays. This does not cancel a subscription or revoke the key at OpenCode."
        case .fal:
            "Apollo deletes the key saved on your server, and chats can't create images or videos with fal until you add one again. The key still works at fal; delete it there if you no longer need it."
        case .compatible:
            "Apollo deletes the key saved on your server. The server address stays, and a server that needs no key keeps working."
        }
    }
}

// MARK: - Catalog providers

/// The catalog's further key providers, searchable by name or id: plans with the subscriptions, then API keys. Opened
/// from Settings and from the Model sheet. Each row asks its own provider how its key stands, on open and after every
/// reconnect; listing a provider saves, chooses and changes nothing.
struct CatalogProvidersScreen: View {
    /// Secondary text where this screen sits on lighter cells (the Model sheet); nil keeps the list's own gray.
    var valueColor: Color?
    @Environment(ApolloStore.self) private var store
    @State private var query = ""
    /// Providers whose status check failed this time, so their row never claims to be still checking.
    @State private var unchecked: Set<String> = []

    /// By name or id, or by any of its models (name, id, or a tag such as "vision", "free", "1M"); providers with a
    /// saved key's models first, then the popular ones, then the rest by name.
    private var matches: [CatalogProvider] {
        let q = query.trimmingCharacters(in: .whitespaces)
        let parsed = ModelQuery(q)
        let live = Set(store.models.compactMap(\.provider))
        let shown = store.catalogProviders.filter { p in
            if q.isEmpty { return true }
            if parsed.tags.isEmpty, parsed.minContext == nil, p.name.localizedStandardContains(q) || p.id.localizedStandardContains(q) { return true }
            return store.models.contains { $0.provider == p.id && parsed.score($0, label: $0.rowLabel ?? modelLabel($0.id), detail: "", providerName: p.name, plan: p.plan) > 0 }
        }
        func rank(_ p: CatalogProvider) -> (Int, Int) { (live.contains(p.id) ? 0 : 1, ProviderOrder.popular.firstIndex(of: p.id) ?? 99) }
        return shown.enumerated().sorted { a, b in
            let x = rank(a.element), y = rank(b.element)
            return x != y ? x < y : a.element.name.localizedStandardCompare(b.element.name) == .orderedAscending
        }.map(\.element)
    }

    var body: some View {
        let shown = matches
        Form {
            ForEach([true, false], id: \.self) { plan in
                let rows = shown.filter { $0.plan == plan }
                if !rows.isEmpty {
                    Section {
                        ForEach(rows) { provider in
                            NavigationLink {
                                CatalogProviderScreen(provider: provider, valueColor: valueColor)
                            } label: {
                                CatalogStatusRow(provider: provider, failed: unchecked.contains(provider.id), valueColor: valueColor)
                            }
                            .accessibilityIdentifier("provider.catalog.\(provider.id)")
                        }
                    } header: {
                        Text(plan ? "Subscription Plans" : "API Keys")
                    } footer: {
                        if !plan || !shown.contains(where: { !$0.plan }) {
                            Text("Each provider keeps its own key on your Apollo server, apart from every other. Its models appear only once its key is saved, and Apollo never picks one for you.")
                        }
                    }
                }
            }
        }
        .overlay {
            if store.catalogProviders.isEmpty {
                ContentUnavailableView("No More Providers", systemImage: "key", description: Text("This Apollo server lists no other providers. Pull down to check again."))
            } else if shown.isEmpty {
                ContentUnavailableView.search(text: query)
            }
        }
        .searchable(text: $query, prompt: "Search providers, models, vision…")
        .task(id: store.catalogProviders.map(\.id)) { await store.loadLogos(store.catalogProviders.map(\.id)) }
        .refreshable {
            await store.refreshCatalog()
            await checkAll()
        }
        .navigationTitle("More Providers")
        .navigationBarTitleDisplayMode(.inline)
        // On open, and again after every reconnect, which may follow a restart.
        .task(id: store.attachCount) {
            await store.refreshCatalog()
            await checkAll()
        }
    }

    /// Asks every listed provider at once; each answer lands in its own row as it arrives.
    private func checkAll() async {
        let checks = store.catalogProviders.map { provider in
            Task { () -> String? in
                do {
                    try await store.auth(provider, .status)
                    return nil
                } catch {
                    return provider.id
                }
            }
        }
        var failed: Set<String> = []
        for check in checks {
            if let id = await check.value { failed.insert(id) }
        }
        unchecked = failed
    }
}

/// One catalog provider and how its key stands, in a list.
struct CatalogStatusRow: View {
    @Environment(ApolloStore.self) private var store
    let provider: CatalogProvider
    let failed: Bool
    var valueColor: Color?

    var body: some View {
        let summary = providerSummary(
            store.catalogAuth[provider.id],
            plugin: store.server?.plugins.first(where: { $0.id == CatalogProvider.pluginId }),
            switchedOff: store.disabledPlugins?.contains(CatalogProvider.pluginId),
            link: store.link,
            failed: failed,
            keyed: true
        )
        LabeledContent {
            if let valueColor {
                Text(summary).foregroundStyle(valueColor)
            } else {
                Text(summary)
            }
        } label: {
            ProviderNameLabel(provider: provider.id, name: provider.name)
        }
    }
}

/// One catalog provider's write-only API key: how it stands, the provider's own page for making one, a field to save
/// or replace it, and its removal. The key is sent once and cleared here whatever the core answers; the core never
/// sends it back. Saving or removing it touches only this provider's account, and chooses no model.
struct CatalogProviderScreen: View {
    let provider: CatalogProvider
    var valueColor: Color?
    @Environment(ApolloStore.self) private var store
    @State private var key = ""
    @State private var busy = false
    @State private var error: String?
    @State private var confirmingRemoval = false

    private var state: ProviderAuthState? { store.catalogAuth[provider.id] }
    private var plugin: PluginSummary? { store.server?.plugins.first { $0.id == CatalogProvider.pluginId } }
    private var switchedOff: Bool? { store.disabledPlugins?.contains(CatalogProvider.pluginId) }
    private var models: [ModelInfo] {
        store.models.filter { $0.provider == provider.id }
            .sorted { label($0).localizedStandardCompare(label($1)) == .orderedAscending }
    }
    private var hasKey: Bool { !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    /// A key can be added or replaced once the core has said how this account stands.
    private var takesKey: Bool {
        switch state?.phase {
        case .signedOut?, .connected?, .needsReauth?, .error?: true
        default: false
        }
    }

    var body: some View {
        Form {
            Section {
                row("Status", providerSummary(state, plugin: plugin, switchedOff: switchedOff, link: store.link, failed: error != nil, keyed: true))
                if let label = state?.account?.label { row("Account", label) }
                if let plan = state?.account?.plan { row("Plan", planLabel(plan)) }
                if state?.phase == .connected || state?.phase == .needsReauth {
                    removeButton
                } else if state?.phase == .unavailable {
                    if plugin?.state == "disabled", switchedOff == true {
                        actionButton("Turn On Provider Plugin", id: "provider.turnOn") { await turnOn() }
                    }
                    actionButton("Check Again", id: "provider.check") { await perform(.status) }
                } else if state == nil, error != nil {
                    actionButton("Check Again", id: "provider.check") { await perform(.status) }
                }
            } footer: {
                Text(state?.message ?? (state?.phase == .unavailable ? recovery : provider.blurb))
            }
            if takesKey { keySections }
            if state?.phase == .connected || !models.isEmpty { modelsSection }
            if let error {
                Section { ErrorLine(message: error) }
            }
        }
        .navigationTitle(provider.name)
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await check()
            await store.refreshModels()
        }
        .task(id: store.attachCount) {
            await check()
            if plugin?.state == "disabled" { await store.refreshPluginSwitches() }
        }
    }

    private var recovery: String {
        switch plugin?.state {
        case nil: "This Apollo server can't keep a \(provider.name) key. Update Apollo on the server's computer to add it."
        case "disabled"?:
            switch switchedOff {
            case true?: "The plugin that keeps \(provider.name) keys is turned off on this Apollo server."
            case false?: "The plugin that keeps \(provider.name) keys is turned on but isn't running yet. Check again, or restart the Apollo server."
            case nil: "The plugin that keeps \(provider.name) keys isn't running on this Apollo server."
            }
        case "error"?: "The plugin that keeps \(provider.name) keys couldn't start on the server: \(firstLine(plugin?.error)). Restart the Apollo server to try again."
        default: "The plugin that keeps \(provider.name) keys isn't running on the Apollo server. Restart the server to load it."
        }
    }

    /// Asks first, in a centered alert: a removed key still works at its provider.
    private var removeButton: some View {
        Button("Remove Key", role: .destructive) { confirmingRemoval = true }
            .disabled(busy)
            .accessibilityIdentifier("provider.signOut")
            .alert(provider.signOutTitle, isPresented: $confirmingRemoval) {
                Button("Remove Key", role: .destructive) { Task { await perform(.logout) } }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(provider.signOutWarning)
            }
    }

    /// The key field, the provider's own page for making one, then one filled step to send it.
    @ViewBuilder private var keySections: some View {
        Section {
            SecureField("API Key", text: $key, prompt: Text(state?.phase == .connected ? "Paste a new key to replace it" : "Paste your \(provider.name) API key").foregroundStyle(valueColor ?? rowSecondary))
                .textContentType(.password)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.done)
                .onSubmit { Task { await saveKey() } }
                .disabled(busy)
                .accessibilityIdentifier("provider.key")
            if let page = provider.keyPage {
                Link("Get a Key from \(provider.name)", destination: page)
                    .accessibilityIdentifier("provider.keyPage")
            }
        } header: {
            Text(state?.phase == .connected ? "Replace Key" : "API Key")
        } footer: {
            Text("It goes to your Apollo server once. Apollo never shows it again.")
        }
        if hasKey {
            Section {
                Button {
                    Task { await saveKey() }
                } label: {
                    HStack(spacing: 8) {
                        if busy { ProgressView().tint(.black) }
                        Text("Save Key")
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(busy)
                .accessibilityIdentifier("provider.saveKey")
                .modifier(FlowActionRow())
            }
        }
    }

    private var modelsSection: some View {
        Section("Models") {
            if models.isEmpty {
                Text("\(provider.name) lists no models yet. Pull down to refresh.")
                    .foregroundStyle(valueColor ?? Palette.secondary)
            } else {
                ForEach(models) { model in
                    LabeledContent(label(model)) {
                        if let window = model.contextWindow, window > 0 { detail("Up to \(tokenCount(window)) tokens") }
                    }
                }
            }
        }
    }

    private func label(_ model: ModelInfo) -> String { model.displayName ?? modelLabel(model.id) }

    private func row(_ title: String, _ value: String) -> some View {
        LabeledContent(title) { detail(value) }
    }

    @ViewBuilder private func detail(_ text: String) -> some View {
        if let valueColor {
            Text(text).foregroundStyle(valueColor)
        } else {
            Text(text)
        }
    }

    private func actionButton(_ title: String, id: String, action: @escaping @MainActor () async -> Void) -> some View {
        Button {
            Task { await action() }
        } label: {
            HStack {
                Text(title)
                if busy {
                    Spacer()
                    ProgressView()
                }
            }
        }
        .disabled(busy)
        .accessibilityIdentifier(id)
    }

    /// Sends the pasted key once, trimmed, and forgets it here whatever the provider answers.
    private func saveKey() async {
        let pasted = key.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pasted.isEmpty, !busy else { return }
        key = ""
        await perform(.key(pasted))
    }

    private func check() async {
        do {
            try await store.auth(provider, .status)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// One user action; its controls stay disabled until the core answers.
    private func perform(_ request: ProviderAuthCall) async {
        busy = true
        defer { busy = false }
        do {
            try await store.auth(provider, request)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func turnOn() async {
        busy = true
        defer { busy = false }
        do {
            try await store.enablePlugin(CatalogProvider.pluginId)
            try await store.auth(provider, .status)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }
}
