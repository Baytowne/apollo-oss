import SwiftUI

/// Claude Design & artifacts' one sign-in: Claude chats through Claude Code's own tools. Other models reach artifacts
/// through Apollo's artifact tool and sign in to nothing here. The flow lives on the core: Sign In asks for one,
/// Claude's page shows a code, and the pasted code is sent once and cleared here whatever the core answers. At the
/// flow's expiry its link and code leave this screen. Claude Design brings no models.
struct ClaudeDesignScreen: View {
    @Environment(ApolloStore.self) private var store

    var body: some View {
        Form {
            ForEach(DesignConnection.allCases) { connection in
                DesignConnectionSections(connection: connection)
            }
            Section {} footer: {
                VStack(alignment: .leading, spacing: 8) {
                    Text(DesignConnection.footer)
                    if DesignConnection.standaloneOpen() { Text(DesignConnection.closingNote) }
                }
            }
        }
        .navigationTitle("Claude Design & artifacts")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            for connection in DesignConnection.allCases { _ = try? await store.auth(connection, .status) }
        }
    }
}

/// The Claude Design sign-in: its status, Sign In, the pasted code while a flow waits, and Cancel. Claude Code's
/// sign-in has no sign-out here; its access is revoked on Claude's side.
private struct DesignConnectionSections: View {
    let connection: DesignConnection
    @Environment(ApolloStore.self) private var store
    @State private var code = SignInCodeField()
    @State private var busy = false
    @State private var error: String?
    @State private var openFailure: String?
    /// The flow whose expiry passed on this screen: its link and code leave.
    @State private var expiredFlow: String?

    private var state: ProviderAuthState? { store.designAuth[connection] }
    private var plugin: PluginSummary? { store.server?.plugins.first { $0.id == connection.pluginId } }
    private var flow: ProviderAuthState.Flow? { state?.phase == .pending ? state?.flow : nil }
    private var account: ProviderAuthState.Account? {
        switch state?.phase {
        case .connected?, .needsReauth?, .error?: state?.account
        default: nil
        }
    }
    private var clock: Date {
        guard let flow, expiredFlow == flow.id else { return .now }
        return max(.now, flow.expires)
    }
    private var link: SignInLink? {
        guard let flow else { return nil }
        return expiredFlow == flow.id ? .expired : connection.signInLink(flow, at: .now)
    }

    var body: some View {
        Section {
            LabeledContent("Status", value: providerSummary(state, plugin: plugin, switchedOff: store.disabledPlugins?.contains(connection.pluginId),
                                                            link: store.link, failed: error != nil, now: clock))
            if let label = account?.label { LabeledContent("Account", value: label) }
            if let flow, let link {
                switch link {
                case .open:
                    TextField("Code", text: $code.text, prompt: Text("Paste the code from Claude").foregroundStyle(rowSecondary))
                        .font(code.text.isEmpty ? Font.body : Font.body.monospaced())
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .submitLabel(.done)
                        .onSubmit { submitCode(flow) }
                        .disabled(busy)
                        .accessibilityIdentifier("design.\(connection.rawValue).code")
                    if let openFailure { ErrorLine(message: openFailure) }
                case .expired:
                    Label("This sign-in link expired at \(flow.expires, style: .time). Start again for a new one.", systemImage: "clock.badge.exclamationmark")
                case .untrusted:
                    Label("This sign-in link isn't from Claude, so Apollo won't open it. Start again for a new one.", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(Palette.danger)
                }
            }
            actions
            if let error { ErrorLine(message: error) }
        } header: {
            Text(connection.title)
        } footer: {
            if let footer { Text(footer) }
        }
        .task(id: store.attachCount) { await check() }
        .task(id: flow?.id) { await expire() }
        // A pasted code, and a page that did not open, belong to exactly one flow.
        .onChange(of: flow?.id) {
            code = SignInCodeField()
            openFailure = nil
        }
        if let flow, let link { flowActions(flow, link) }
    }

    @ViewBuilder private var actions: some View {
        switch state?.phase {
        case .signedOut?, .error?, .needsReauth?:
            actionButton(state?.phase == .needsReauth ? "Sign In Again" : "Sign In", id: "signIn") { await perform(.start) }
        case .connected?:
            EmptyView()
        case .unavailable?:
            actionButton("Check Again", id: "check") { await perform(.status) }
        case .pending?:
            if flow == nil { actionButton("Check Again", id: "check") { await perform(.status) } }
        case nil:
            if error != nil { actionButton("Check Again", id: "check") { await perform(.status) } }
        }
    }

    /// The core's own words first; then how this sign-in stands.
    private var footer: String? {
        // There is no sign-out here, so where to revoke this access always shows once connected.
        if state?.phase == .connected { return "\(state?.message ?? connection.blurb) \(DesignConnection.revokeNote())" }
        if let message = state?.message { return message }
        switch state?.phase {
        case .pending?:
            guard let flow, case .open? = link else { return nil }
            return "Open Claude's sign-in page and authorize Claude Design, then paste the code Claude shows. This link works until \(flow.expires.formatted(date: .omitted, time: .shortened))."
        default: return connection.blurb
        }
    }

    /// A pending flow's one step forward and a quiet cancel, on the screen's own ground.
    @ViewBuilder private func flowActions(_ flow: ProviderAuthState.Flow, _ link: SignInLink) -> some View {
        Section {
            switch link {
            case .open:
                if code.hasCode {
                    forward("Submit Code", id: "submitCode") { submitCode(flow) }
                    quiet("Open Claude Sign-In", id: "open") { await openSignIn(flow) }
                } else {
                    forward("Open Claude Sign-In", id: "open") { await openSignIn(flow) }
                }
            case .expired, .untrusted:
                forward("Start Again", id: "restart") { await restart(flow) }
            }
            quiet("Cancel", id: "cancel") { await perform(.cancel(flowId: flow.id)) }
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
        .accessibilityIdentifier("design.\(connection.rawValue).\(id)")
    }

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
        .accessibilityIdentifier("design.\(connection.rawValue).\(id)")
        .modifier(FlowActionRow())
    }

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
        .foregroundStyle(Palette.secondary)
        .opacity(busy ? 0.5 : 1)
        .disabled(busy)
        .accessibilityIdentifier("design.\(connection.rawValue).\(id)")
        .modifier(FlowActionRow())
    }

    /// Opens the flow's page only if it is, at this moment, on Claude's own sign-in hosts and before its expiry.
    private func openSignIn(_ flow: ProviderAuthState.Flow) async {
        openFailure = nil
        guard expiredFlow != flow.id else { return }
        switch connection.signInLink(flow, at: .now) {
        case .open(let url):
            if !(await UIApplication.shared.open(url)) { openFailure = "Couldn't open Claude's sign-in page. Try again." }
        case .expired:
            expiredFlow = flow.id
            code = SignInCodeField()
        case .untrusted:
            break
        }
    }

    /// Sends the pasted code once, trimmed, and empties the field whatever Claude answers. A code for a flow this
    /// screen no longer offers is dropped unsent.
    private func submitCode(_ flow: ProviderAuthState.Flow) {
        guard code.hasCode, !busy else { return }
        var offered = false
        if expiredFlow != flow.id, case .open = connection.signInLink(flow, at: .now) { offered = true }
        openFailure = nil
        guard let pasted = code.take(offered: offered) else { return }
        Task { await perform(.code(flowId: flow.id, code: pasted)) }
    }

    private func check() async {
        do {
            try await store.auth(connection, .status)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    private func perform(_ request: ProviderAuthCall) async {
        busy = true
        openFailure = nil
        defer { busy = false }
        do {
            try await store.auth(connection, request)
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// Ends exactly this flow, then asks for a new one, unless the core still has one pending.
    private func restart(_ flow: ProviderAuthState.Flow) async {
        busy = true
        openFailure = nil
        defer { busy = false }
        do {
            let ended = try await store.auth(connection, .cancel(flowId: flow.id))
            if ended.phase != .pending { try await store.auth(connection, .start) }
            error = nil
        } catch {
            self.error = describe(error)
        }
    }

    /// At the core's expiresAt the flow's link and code stop working, so they leave this screen then.
    private func expire() async {
        guard let flow else { return }
        let left = flow.expires.timeIntervalSinceNow
        if left > 0 { do { try await Task.sleep(for: .seconds(left)) } catch { return } }
        expiredFlow = flow.id
        code = SignInCodeField()
    }
}
