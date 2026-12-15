import SwiftUI

/// Signs in, then keeps the core connection alive while the app is not in the background.
struct RootView: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase

    private var auth: BayIDAuth { .shared }

    private struct ConnectionKey: Equatable {
        let signedIn: Bool
        let foreground: Bool
        let nonce: Int
    }

    /// Signed in, or a manual connection (core address and token) is saved; the manual one is used when both are.
    private var connected: Bool { auth.signedIn || ManualConnection.shared.saved != nil }

    var body: some View {
        Group {
            if connected {
                DeskShell()
            } else {
                SignInView()
            }
        }
        .background(Palette.canvas.ignoresSafeArea())
        .task(id: ConnectionKey(signedIn: connected, foreground: scenePhase != .background, nonce: store.runNonce)) {
            guard connected, scenePhase != .background else { return }
            await store.run()
        }
        .onChange(of: connected) { _, connected in
            if !connected { store.reset() }
        }
    }
}

/// The sheets the drawer and the shell open.
enum ShellSheet: Identifiable, Equatable {
    case projects, connections, settings, usage
    case artifacts(String)

    var id: String {
        switch self {
        case .projects: "projects"
        case .connections: "connections"
        case .settings: "settings"
        case .usage: "usage"
        case .artifacts(let id): "artifacts:\(id)"
        }
    }
}

/// Desk on iPhone (SPEC: iPhone): one session at a time under its top bar, with the sessions drawer sliding in from the
/// left over a scrim (the menu button, or a swipe from the left edge). The app opens on the session open last, while it
/// still exists, else on a new session; anything waiting on the owner marks the menu button and leads the drawer.
/// Notifications, links and agent rows open sessions through `store.selection`, as before; an agent opened from its
/// parent offers Back to it.
struct DeskShell: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var sheet: ShellSheet?
    @State private var redzoneRoot: String?
    @State private var pushRemovalFailed = false
    @State private var drawerOpen: Bool
    @State private var drag: CGFloat = 0
    /// The sessions opened in a row from a parent (HomeNavigation's stack), for Back.
    @State private var trail: [ChatRoute] = []
    @State private var launched = false

    init(drawerOpen: Bool = false) {
        _drawerOpen = State(initialValue: drawerOpen)
    }

    private struct Route: Equatable {
        let selection: String?
        let draftID: Int
        let project: NewChatDraft.ProjectChoice
    }

    var body: some View {
        GeometryReader { proxy in
            let width = min(proxy.size.width * 0.86, 360)
            let shown = drawerOpen ? max(0, width + min(0, drag)) : max(0, min(width, drag))
            ZStack(alignment: .leading) {
                main
                    .safeAreaInset(edge: .top, spacing: 0) { CoreOutageBanner() }
                    .accessibilityHidden(drawerOpen)
                // A swipe from the left edge opens the drawer.
                Color.clear
                    .frame(width: 20)
                    .contentShape(.rect)
                    .gesture(edgeSwipe(width: width))
                    .accessibilityHidden(true)
                if shown > 0 {
                    Color.black.opacity(0.5 * Double(shown / width))
                        .ignoresSafeArea()
                        .onTapGesture { setDrawer(false) }
                        .accessibilityLabel("Close sessions")
                        .accessibilityAddTraits(.isButton)
                        .accessibilityAction { setDrawer(false) }
                    DeskDrawer(close: { setDrawer(false) }, newSession: newChat, present: present, redzone: presentRedzone)
                        .frame(width: width)
                        .background(Palette.drawer.ignoresSafeArea())
                        .shadow(color: .black.opacity(0.5), radius: 20, x: 10)
                        .offset(x: shown - width)
                        .gesture(closeSwipe(width: width))
                        .accessibilityAddTraits(.isModal)
                        .accessibilityAction(.escape) { setDrawer(false) }
                }
            }
        }
        .apolloPushViewing(store.selection)
        .onChange(of: Route(selection: store.selection, draftID: store.draftID, project: store.draft.project)) { old, new in
            let draft = new.selection == nil && store.server != nil && (old.draftID != new.draftID || old.project != new.project)
            let agent = new.selection.flatMap { store.threads[$0]?.isSubagent } ?? false
            trail = HomeNavigation.path(current: trail, selection: new.selection, newDraft: draft, isAgent: agent)
            if let id = new.selection { UserDefaults.standard.set(id, forKey: DeskDrawerState.lastSessionKey) }
            else if draft { UserDefaults.standard.removeObject(forKey: DeskDrawerState.lastSessionKey) }
            endEditing()
        }
        // Launch: the session open last, once the list says it still exists.
        .onChange(of: store.threads.isEmpty, initial: true) { _, empty in
            guard !launched, !empty else { return }
            launched = true
            guard store.selection == nil, store.draft.text.isEmpty else { return }
            let saved = UserDefaults.standard.string(forKey: DeskDrawerState.lastSessionKey)
            if let id = DeskDrawerState.launchSelection(saved: saved, threads: store.threads) { store.open(id) }
        }
        .sheet(item: $sheet) { sheet in
            switch sheet {
            case .projects: ProjectsView()
            case .connections: ConnectionsView()
            case .settings: SettingsView()
            case .usage: NavigationStack { UsageScreen() }
            case .artifacts(let id): ArtifactsSheet(threadId: id)
            }
        }
        .fullScreenCover(isPresented: Binding(get: { redzoneRoot != nil }, set: { if !$0 { redzoneRoot = nil } })) {
            if let redzoneRoot { RedzoneScreen(rootId: redzoneRoot) }
        }
        .alert("Phone alerts may continue", isPresented: $pushRemovalFailed) {
            Button("Stay Signed In", role: .cancel) { ApolloPush.shared.activate() }
            Button("Sign Out Anyway", role: .destructive) { Task { await BayIDAuth.shared.signOut() } }
        } message: {
            Text("Apollo couldn't reach the server to remove this phone. Local alerts will stop, but the server may try to send them for up to 30 days.")
        }
    }

    @ViewBuilder private var main: some View {
        NavigationStack {
            Group {
                if case .rejected(let message) = store.link {
                    refused(message)
                } else if let id = store.selection {
                    ThreadScreen(threadId: id).id(id)
                } else {
                    NewChatView(browseProjects: { present(.projects) }).id(store.draftID)
                }
            }
            .background(Palette.canvas.ignoresSafeArea())
        }
        .environment(\.openDrawer, { setDrawer(true) })
        .environment(\.deskBack, back)
    }

    /// Back to the session this agent was opened from.
    private var back: DeskBack? {
        guard trail.count >= 2, case .chat(let previous) = trail[trail.count - 2], let parent = store.threads[previous] else { return nil }
        return DeskBack(title: parent.displayTitle) { store.open(previous) }
    }

    private func present(_ next: ShellSheet) {
        endEditing()
        setDrawer(false)
        sheet = next
    }

    private func presentRedzone(_ root: String) {
        setDrawer(false)
        redzoneRoot = root
    }

    private func setDrawer(_ open: Bool) {
        if open { endEditing() }
        withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 1)) {
            drawerOpen = open
            drag = 0
        }
    }

    private func edgeSwipe(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .onChanged { value in
                guard !drawerOpen, ChatBackSwipe.accepts(startX: value.startLocation.x, horizontal: value.translation.width,
                                                         vertical: value.translation.height, opening: true) else { return }
                drag = value.translation.width
            }
            .onEnded { value in
                let open = ChatBackSwipe.completes(startX: value.startLocation.x, horizontal: value.translation.width, vertical: value.translation.height,
                                                   predicted: value.predictedEndTranslation.width, opening: true)
                setDrawer(open)
            }
    }

    private func closeSwipe(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10)
            .onChanged { value in
                guard ChatBackSwipe.accepts(startX: 0, horizontal: value.translation.width, vertical: value.translation.height, opening: false) else { return }
                drag = value.translation.width
            }
            .onEnded { value in
                let close = ChatBackSwipe.completes(startX: 0, horizontal: value.translation.width, vertical: value.translation.height,
                                                    predicted: value.predictedEndTranslation.width, opening: false)
                setDrawer(!close)
            }
    }

    private func newChat() {
        endEditing()
        store.startNewChat()
        setDrawer(false)
    }

    /// A refused manual token says so and offers to forget it; Try Again sends the same token once, never in a loop.
    private func refused(_ message: String) -> some View {
        let manual = ManualConnection.shared.saved != nil
        return ContentUnavailableView {
            Label(manual ? "Apollo Refused This Token" : "Apollo Refused This Account", systemImage: "lock")
        } description: {
            Text(manual ? "\(message)\n\n\(ManualConnection.refusedHint)" : message)
        } actions: {
            Button("Try Again") { store.retry() }
                .buttonStyle(PrimaryButtonStyle())
            if manual {
                Button("Forget Connection") { store.forgetManualConnection(.shared) }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("refused.manualForget")
            } else {
                Button("Sign Out") {
                    Task {
                        if await ApolloPush.shared.unregister() { await BayIDAuth.shared.signOut() }
                        else { pushRemovalFailed = true }
                    }
                }
                    .buttonStyle(.glass)
            }
        }
        .navigationTitle("Apollo")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// Above every screen once the core hasn't answered for `CoreOutage.threshold`, gone the moment the link opens. Retry
/// skips the backoff; the rescue page opens in Safari, which reaches the core's machine without this app's stuck socket.
private struct CoreOutageBanner: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.openURL) private var openURL

    var body: some View {
        // Ticks once a second only while the link is down; nothing redraws while it is open.
        if let since = store.disconnectedSince, store.link == .connecting || store.link == .offline {
            TimelineView(.periodic(from: since, by: 1)) { context in
                if CoreOutage.isUnresponsive(link: store.link, since: since, now: context.date) {
                    card(since: since, now: context.date)
                }
            }
        }
    }

    private func card(since: Date, now: Date) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Apollo's core isn't responding", systemImage: "exclamationmark.triangle")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Palette.primary)
            Text(CoreOutage.label(since: since, now: now))
                .font(.footnote.monospacedDigit())
                .foregroundStyle(Palette.secondary)
            HStack(spacing: 10) {
                Button("Retry") { store.retry() }
                    .buttonStyle(PrimaryButtonStyle())
                if let rescue = RescueLink.url(forCore: store.coreURLString) {
                    Button("Open rescue page") { openURL(rescue) }
                        .buttonStyle(.glass)
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.raised, in: .rect(cornerRadius: 16))
        .overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Palette.hairline, lineWidth: 1))
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("core.unresponsive")
    }
}

/// Sign-in when this build has one, with a token connection beside it; a build without a sign-in connects by token only.
struct SignInView: View {
    @State private var busy = false
    @State private var connectingByToken = false
    @ScaledMetric(relativeTo: .largeTitle) private var markSize = 104

    private var auth: BayIDAuth { .shared }

    var body: some View {
        VStack(spacing: 18) {
            Spacer()
            ApolloMark()
                .stroke(Palette.primary.opacity(0.9), style: StrokeStyle(lineWidth: 1.5, lineCap: .round))
                .frame(width: markSize, height: markSize)
                .accessibilityHidden(true)
            Text("Apollo")
                .font(.largeTitle.weight(.semibold))
                .foregroundStyle(Palette.primary)
            Text(auth.config.configured ? "Sign in with \(auth.config.name) to continue." : "Connect to your Apollo core with its address and token.")
                .font(.body)
                .foregroundStyle(Palette.secondary)
                .multilineTextAlignment(.center)
            Spacer()
            if let error = auth.error {
                ErrorLine(message: error)
            }
            if let error = ManualConnection.shared.error {
                ErrorLine(message: error)
            }
            if auth.config.configured {
                signInButton
                Button("Connect with a Token") { connectingByToken = true }
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("signIn.manual")
            } else {
                Button { connectingByToken = true } label: {
                    Text("Connect with a Token").frame(maxWidth: .infinity)
                }
                .buttonStyle(PrimaryButtonStyle())
                .accessibilityIdentifier("signIn.manual")
            }
        }
        .padding(24)
        .frame(maxWidth: 480)
        .frame(maxWidth: .infinity)
        .background(Palette.canvas.ignoresSafeArea())
        .sheet(isPresented: $connectingByToken) {
            NavigationStack {
                ManualConnectScreen()
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel", role: .cancel) { connectingByToken = false }
                        }
                    }
            }
        }
    }

    private var signInButton: some View {
        Button {
            busy = true
            Task {
                defer { busy = false }
                do {
                    try await auth.signIn()
                } catch is CancellationError {
                    // Dismissing the sign-in sheet is not an error.
                } catch {
                    // BayIDAuth reports failures through `error`.
                }
            }
        } label: {
            HStack(spacing: 8) {
                if busy { ProgressView().tint(.black) }
                Text("Sign In with \(auth.config.name)")
            }
            .frame(maxWidth: .infinity)
        }
        .buttonStyle(PrimaryButtonStyle())
        .disabled(busy)
    }
}
