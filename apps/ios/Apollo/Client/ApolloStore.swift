import Foundation
import Observation

/// A folder a chat can run in: a path on one connection.
struct ProjectRef: Hashable, Identifiable, Sendable {
    let connectionId: String
    let path: String
    let label: String

    var id: String { "\(connectionId):\(path)" }
}

/// The new-chat composer's choices, held here so Projects can set the folder without clearing typed text.
struct NewChatDraft: Equatable {
    enum ProjectChoice: Equatable {
        /// The folder of the most recently active chat.
        case latest
        case none
        case project(ProjectRef)
    }

    /// Which side the first send creates the chat on; Chat ignores `project` and `connectionId`.
    var surface: ThreadSurface = .work
    /// No project until the owner picks one: a remembered folder can be gone (an unmounted drive).
    var project: ProjectChoice = .none
    var connectionId: String?
    var model: String?
    var thinking: ThinkingLevel = .auto
    var fallbackChain: [ModelFallback] = []
    /// The permission mode the first send sets; nil keeps the server's default for the new chat.
    var permission: PermissionMode?
    /// Desk: the first send starts the session in its own Git worktree (Work in a project folder only).
    var worktree = false
    var text = ""
}

/// Server-owned state for the app: one subscribed socket to the Apollo core, folded by event `seq`.
/// The core's store is the source of truth; a lost socket is reported as offline, never as a finished turn.
@MainActor @Observable
final class ApolloStore {
    static let shared = ApolloStore()

    enum LinkState: Equatable {
        case offline
        case connecting
        case online
        /// The core refused this owner's fresh sign-in token, or the sign-in session ended: nothing is sent until
        /// `retry()` or a new sign-in.
        case rejected(String)

        var label: String {
            switch self {
            case .offline: "Offline"
            case .connecting: "Connecting…"
            case .online: "Connected"
            case .rejected: "Access refused"
            }
        }
    }

    private(set) var link: LinkState = .offline {
        didSet {
            switch link {
            case .offline, .connecting: if disconnectedSince == nil { disconnectedSince = .now }
            case .online, .rejected: disconnectedSince = nil
            }
        }
    }
    /// When the link stopped being open while the loop kept trying: the drop, or the first connect of this run. Nil
    /// while online or refused; a fresh run (foreground, sign-in, another core) starts it over, `retry()` keeps it.
    private(set) var disconnectedSince: Date?
    @ObservationIgnored private var keepsOutageClock = false
    private(set) var server: ServerInfo?
    private(set) var threads: [String: ChatThread] = [:]
    private(set) var models: [ModelInfo] = []
    private(set) var defaultModel: String?
    private(set) var connections: [Connection] = []
    /// Each provider account as the core last reported it (`plugin/<pluginId>/auth/*`); absent until checked.
    private(set) var providerAuth: [ProviderAccount: ProviderAuthState] = [:]
    /// `model-openrouter`'s further API-key providers as the core last listed them; empty until read, or when this
    /// core has no catalog.
    private(set) var catalogProviders: [CatalogProvider] = []
    /// Each catalog provider's key account by id, as the core last reported it; absent until checked.
    private(set) var catalogAuth: [String: ProviderAuthState] = [:]
    /// Provider marks by provider id (`providers/logos`); a provider asked about with no mark draws a monogram.
    var providerLogos: [String: ProviderLogo] = [:]
    /// Providers already asked about, so each is asked once per server.
    @ObservationIgnored var askedLogos: Set<String> = []
    /// Claude Design & artifacts' sign-in (Claude chats) as the core last reported it; absent until checked.
    private(set) var designAuth: [DesignConnection: ProviderAuthState] = [:]
    /// Plugins disabled in the latest settings snapshot; enablement changes apply live on the server.
    private(set) var disabledPlugins: Set<String>?
    /// Increments after each attach; open chats reload their snapshot if the attach reset them.
    private(set) var attachCount = 0
    /// Increments to restart the connection loop (server change, retry after a refusal).
    private(set) var runNonce = 0
    /// The open chat; nil shows the new-chat composer.
    var selection: String? {
        didSet { if selection != composerFocusThreadId { composerFocusThreadId = nil } }
    }
    @ObservationIgnored private var composerFocusThreadId: String?
    /// A session whose activity sheet should open on its Worktree block (a refused delete offered it); the session
    /// screen takes it once.
    var revealWorktree: String?
    var draft = NewChatDraft()
    /// Home's Chat | Work switch, kept on this phone. Opening a chat moves it to that chat's side.
    var homeSurface: ThreadSurface = ChatMode.savedSurface() {
        didSet { if homeSurface != oldValue { ChatMode.save(homeSurface) } }
    }
    /// Changes whenever a fresh new-chat composer should replace the current one.
    private(set) var draftID = 0
    /// Called once per newly folded event (live or replayed), after the store reflects it. Push uses it for Live Activities.
    @ObservationIgnored var onEvent: (@MainActor (EventEnvelope) -> Void)?

    @ObservationIgnored private var socket: (any RPCChannel)?
    /// The live socket's re-hello while it runs; every call the core refused meanwhile waits for this one.
    @ObservationIgnored private var reauth: (socket: any RPCChannel, task: Task<Void, any Error>)?
    /// Counts finished re-hellos, so a call refused before one finished is sent again without another.
    @ObservationIgnored private var sessions = 0
    /// Auth calls sent per provider account, so only the newest one's answer is kept.
    @ObservationIgnored private var authCalls: [ProviderAccount: Int] = [:]
    @ObservationIgnored private var catalogAuthCalls: [String: Int] = [:]
    @ObservationIgnored private var designAuthCalls: [DesignConnection: Int] = [:]
    /// Catalog reads sent, so only the newest one's answer is kept.
    @ObservationIgnored private var catalogCalls = 0
    /// Settings reads and writes sent, so only the newest one's plugin list is kept.
    @ObservationIgnored private var switchCalls = 0
    private let idToken: @MainActor () async throws -> String
    /// The saved manual connection (core address and its config token), which takes the sign-in's place when present.
    private let manualCore: @MainActor () -> ManualCore?
    private let connect: @MainActor (URL) -> any RPCChannel
    /// What the live socket says hello with: read with its address, so a later save never sends that token elsewhere.
    @ObservationIgnored private var liveTarget: Target?
    @ObservationIgnored private var transcripts: [String: Transcript] = [:]
    /// Chats that open on their latest page, and its size (`load(latestTurns:)`).
    @ObservationIgnored private var pageSizes: [String: Int] = [:]
    /// The older page on its way per chat, so a second ask waits for it instead of sending another.
    @ObservationIgnored private var olderLoads: [String: (transcript: Transcript, task: Task<Void, Never>)] = [:]
    @ObservationIgnored private var readReceipts: [String: Int] = [:]
    /// Highest folded seq: the `subscribe { after }` cursor.
    @ObservationIgnored private(set) var lastSeq = 0
    /// Seq of the latest thread event per thread, to merge `thread/list` replies that crossed live events.
    @ObservationIgnored private var threadSeq: [String: Int] = [:]
    /// Threads deleted since the last resync, so a crossed `thread/list` reply cannot resurrect them.
    @ObservationIgnored private var tombstones: Set<String> = []
    /// Seq of each chat's latest `artifact/published`, so an open Artifacts sheet reads its list again (observed).
    private(set) var artifactSeq: [String: Int] = [:]
    /// Each session's read cursors (`thread/activity`), folded from `thread/read` and finished turns: the drawer's
    /// unread dots and a chat's "New" rule.
    private(set) var activity: [String: ReadCursor] = [:]

    func isUnread(_ threadId: String) -> Bool { activity[threadId]?.unread ?? false }
    /// The mode a new Work chat starts in (`defaultMode` and `defaultAutonomy` in the core's settings); nil until read.
    private(set) var defaultPermission: PermissionMode?

    /// The app uses the defaults; tests substitute the sign-in token, the manual connection and an in-memory core.
    init(
        idToken: @escaping @MainActor () async throws -> String = { try await BayIDAuth.shared.idToken() },
        manualCore: @escaping @MainActor () -> ManualCore? = { ManualConnection.shared.current },
        connect: @escaping @MainActor (URL) -> any RPCChannel = { RPCSocket(url: $0) }
    ) {
        self.idToken = idToken
        self.manualCore = manualCore
        self.connect = connect
    }

    // MARK: - Configuration

    static let coreURLKey = "apollo.coreURL"

    /// The core this phone talks to: the manual connection's address when one is saved, else the sign-in's core.
    var coreURLString: String {
        manualCore()?.url.absoluteString ?? signInCoreURLString
    }

    private var signInCoreURLString: String {
        UserDefaults.standard.string(forKey: Self.coreURLKey)
            ?? Bundle.main.object(forInfoDictionaryKey: "ApolloCoreURL") as? String
            ?? ""
    }

    /// Where to connect and what `hello` proves there, read together: the manual pair, or the sign-in's core and token.
    private struct Target: Sendable {
        let url: URL
        let manual: ManualCore?
    }

    private func target() throws -> Target {
        if let manual = manualCore() { return Target(url: manual.url, manual: manual) }
        return Target(url: try Self.verifiedCoreURL(signInCoreURLString), manual: nil)
    }

    /// A remote owner id_token must never travel over a plaintext WebSocket.
    private static func verifiedCoreURL(_ text: String) throws -> URL {
        guard let url = URL(string: text), let scheme = url.scheme?.lowercased(), let host = url.host()?.lowercased(),
              scheme == "wss" || (scheme == "ws" && ["localhost", "127.0.0.1", "::1"].contains(host)) else {
            throw RPCError(code: .invalidParams, message: "Use wss:// for a remote Apollo server; ws:// is only for this device.")
        }
        return url
    }

    /// Points the app at another core: everything folded from the old one is dropped.
    func setCoreURL(_ text: String) throws {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        _ = try Self.verifiedCoreURL(trimmed)
        UserDefaults.standard.set(trimmed, forKey: Self.coreURLKey)
        reconnectFresh()
    }

    /// Another core or credential: drops everything folded from the old one and connects again.
    func reconnectFresh() {
        reset()
        runNonce += 1
    }

    // MARK: - Derived lists

    /// Pinned chats, most recently active first. Subagent chats are reached from their parent chat only.
    var pinnedThreads: [ChatThread] {
        threads.values.filter { $0.isPinned && !$0.isSubagent }.sorted(by: PinOrder.precedes)
    }

    /// Unpinned chats, most recently active first; a pinned chat never repeats here, and subagents never show.
    var recentThreads: [ChatThread] {
        threads.values.filter { !$0.isPinned && !$0.isSubagent }.sorted { $0.updatedAt > $1.updatedAt }
    }

    /// Folders recent chats ran in, most recent first; folders only subagent chats used never show.
    var projects: [ProjectRef] {
        var seen = Set<String>()
        return threads.values.filter { !$0.isSubagent }.sorted { $0.updatedAt > $1.updatedAt }.compactMap { thread in
            guard let root = thread.homeRoot else { return nil }
            let project = ProjectRef(connectionId: thread.connectionId, path: root, label: thread.projectLabel ?? lastPathComponent(root))
            return seen.insert(project.id).inserted ? project : nil
        }
    }

    // MARK: - Connection loop

    /// Keeps one authenticated, subscribed socket open until cancelled, reconnecting with jittered backoff.
    func run() async {
        if !keepsOutageClock { disconnectedSince = nil }
        keepsOutageClock = false
        var attempt = 0
        while !Task.isCancelled {
            let target: Target
            do {
                target = try self.target()
            } catch {
                link = .rejected(error.localizedDescription)
                return
            }
            let socket = connect(target.url)
            self.socket = socket
            liveTarget = target
            link = .connecting
            for transcript in transcripts.values { transcript.prepareForReconnect() }
            await socket.start()
            // Only the current socket folds events; a superseded one may still drain after a reset.
            let pump = Task { for await envelope in socket.events where self.socket === socket { self.apply(envelope) } }
            var refusal: String?
            do {
                try await withTaskCancellationHandler {
                    try await attach(socket, target)
                    attempt = 0
                    link = .online
                    attachCount += 1
                    refresh()
                    // The open conversation hydrates from a current snapshot at once, even if its view stayed
                    // mounted. Every other cached transcript stays empty until a view on screen loads it again
                    // (each keys its load on the attach or on an empty transcript), so a reconnect never refetches
                    // every chat opened this session ahead of the one on screen.
                    if let id = selection, transcripts[id] != nil {
                        Task {
                            guard self.socket === socket, self.link == .online else { return }
                            await self.load(id)
                        }
                    }
                    await socket.waitClosed()
                } onCancel: {
                    Task { await socket.close() }
                }
            } catch {
                refusal = Self.refusal(error)
                if refusal == nil { rpcLog.info("attach failed: \(error.localizedDescription, privacy: .public)") }
            }
            await socket.close()
            await pump.value
            // A newer run (after a restart or scene change) owns the store from here.
            guard self.socket === socket else { return }
            self.socket = nil
            liveTarget = nil
            if Task.isCancelled {
                link = .offline
                return
            }
            // Refused at hello, or by a live call's re-hello (which already reported it): reconnecting will not help.
            if let refusal { link = .rejected(refusal) }
            if case .rejected = link { return }
            link = .offline
            do {
                try await Task.sleep(for: Self.backoff(attempt))
            } catch {
                return
            }
            attempt += 1
        }
    }

    /// Restarts the connection loop now: after a refusal, or to skip the backoff while the core isn't answering.
    func retry() {
        keepsOutageClock = true
        runNonce += 1
    }

    private static func backoff(_ attempt: Int) -> Duration {
        let ceiling = min(15_000.0, 500 * pow(2, Double(attempt)))
        return .milliseconds(Int(ceiling / 2 + Double.random(in: 0...(ceiling / 2))))
    }

    /// Says hello with the target's manual token when it has one, else with a fresh sign-in token. The manual token goes
    /// nowhere else, and a refusal's message never repeats it.
    private func hello(_ socket: any RPCChannel, _ target: Target) async throws -> ServerInfo {
        guard let manual = target.manual else {
            let token = try await idToken()
            return try await socket.call("hello", ["protocolVersion": .int(ApolloProtocol.version), "token": .string(token), "client": Self.clientInfo])
        }
        do {
            return try await socket.call("hello", ["protocolVersion": .int(ApolloProtocol.version), "token": .string(manual.token), "client": Self.clientInfo])
        } catch let error as RPCError where error.message.contains(manual.token) {
            throw RPCError(code: error.code, message: error.message.replacingOccurrences(of: manual.token, with: "<token>"))
        }
    }

    /// What this client is, for the core's device context: the iPhone app, with no filesystem an agent's tools can reach.
    static var clientInfo: JSONValue { .object([
        "app": .string("ios"),
        "timeZone": .string(TimeZone.current.identifier),
        "os": .string("ios"),
        "version": .string(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"),
    ]) }

    /// Why the core or sign-in turned this owner away for good, or nil for an outage worth retrying.
    private static func refusal(_ error: any Error) -> String? {
        if let error = error as? RPCError, error.code == .unauthorized { return error.message }
        if let error = error as? BayIDAuthError, error == .notSignedIn || error == .sessionEnded { return error.message }
        return nil
    }

    /// hello, then subscribe from the cursor; replayed events reach `apply` through the socket's stream.
    private func attach(_ socket: any RPCChannel, _ target: Target) async throws {
        let info = try await hello(socket, target)
        guard self.socket === socket else { throw CancellationError() }
        server = info
        // First attach starts at the head: thread/list and thread/get carry everything before it.
        if lastSeq == 0 { resync(to: info.seq) }
        for _ in 0..<5 {
            let after = lastSeq
            do {
                // Transcripts drop replayed events while reconnecting and reload by snapshot, so the catch-up replay
                // leaves transcript items out; thread, turn, request and read events still arrive in order.
                let _: Cursor = try await socket.call("subscribe", ["after": .int(after), "omitItemReplay_v1": .bool(true)])
                return
            } catch let error as RPCError where error.code == .staleCursor {
                resync(to: info.seq)
            } catch let error as RPCError where error.code == .historyGap {
                try await replay(socket, after: after, head: info.seq)
            }
        }
        throw RPCError(code: .historyGap, message: "Could not attach to the Apollo event stream.")
    }

    /// Pages `events/replay` across a gap; if the core cannot serve it either, resync from the head.
    private func replay(_ socket: any RPCChannel, after: Int, head: Int) async throws {
        var cursor = after
        do {
            while true {
                let page: ReplayPage = try await socket.call("events/replay", ["after": .int(cursor), "limit": .int(500)])
                for envelope in page.events { apply(envelope) }
                if page.done || page.nextAfter <= cursor { return }
                cursor = page.nextAfter
            }
        } catch let error as RPCError where error.code == .historyGap || error.code == .staleCursor {
            resync(to: head)
        }
    }

    /// The core cannot serve our cursor: forget folded state and continue from `seq`.
    private func resync(to seq: Int) {
        lastSeq = seq
        readReceipts = [:]
        threads = [:]
        threadSeq = [:]
        tombstones = []
        for transcript in transcripts.values { transcript.reset() }
    }

    private func refresh() {
        Task { await refreshThreads() }
        Task { await refreshModels() }
        Task { await refreshConnections() }
        Task { await refreshCatalog() }
        Task { await refreshActivity() }
    }

    /// The server's defaults for a new chat's mode and access; the new-session screen reads them when it shows.
    func refreshDefaults() async {
        do {
            let snapshot: DefaultsSnapshot = try await call("settings/get")
            defaultPermission = PermissionMode(mode: snapshot.settings.defaultMode ?? .normal, autonomy: snapshot.settings.defaultAutonomy ?? .medium)
        } catch {
            rpcLog.error("settings/get (defaults) failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Every session's read cursors; a core without `thread/activity` leaves the drawer without unread dots.
    func refreshActivity() async {
        do {
            let list: ActivityList = try await call("thread/activity")
            for entry in list.activity {
                activity[entry.threadId] = (activity[entry.threadId] ?? ReadCursor()).merged(ReadCursor(readSeq: entry.readSeq, replySeq: entry.replySeq))
            }
        } catch {
            rpcLog.error("thread/activity failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func refreshThreads() async {
        let requestedAt = lastSeq
        do {
            let list: ThreadList = try await call("thread/list")
            applyThreadList(list.threads, requestedAt: requestedAt)
        } catch {
            rpcLog.error("thread/list failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func refreshModels() async {
        do {
            let list: ModelList = try await call("models/list")
            models = list.models
            defaultModel = list.default
        } catch {
            rpcLog.error("models/list failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    func refreshConnections() async {
        do {
            let list: ConnectionList = try await call("connections/list")
            connections = list.connections
        } catch {
            rpcLog.error("connections/list failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Clears everything folded from the core (sign-out or a server change).
    func reset() {
        let old = socket
        socket = nil
        liveTarget = nil
        reauth = nil
        Task { await old?.close() }
        link = .offline
        disconnectedSince = nil
        server = nil
        threads = [:]
        models = []
        defaultModel = nil
        connections = []
        providerAuth = [:]
        authCalls = authCalls.mapValues { $0 + 1 }
        catalogProviders = []
        catalogAuth = [:]
        providerLogos = [:]
        askedLogos = []
        catalogAuthCalls = catalogAuthCalls.mapValues { $0 + 1 }
        designAuth = [:]
        designAuthCalls = designAuthCalls.mapValues { $0 + 1 }
        catalogCalls += 1
        disabledPlugins = nil
        switchCalls += 1
        transcripts = [:]
        activity = [:]
        pageSizes = [:]
        olderLoads = [:]
        readReceipts = [:]
        lastSeq = 0
        threadSeq = [:]
        tombstones = []
        for held in redrawing.values { held.close.cancel() }
        redrawing = [:]
        selection = nil
        draft = NewChatDraft()
        draftID += 1
    }

    // MARK: - Calls

    /// Calls a core method on the live socket. With no live socket (a notification action that woke the app
    /// in the background, or a moment of reconnecting) it opens a short-lived authenticated socket for the call.
    /// Only a call the core refused as unauthorized is ever sent twice: the core checks the session before running
    /// any method, so that call never ran. A lost reply is thrown, never resent: that call may have run.
    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue] = [:]) async throws -> R {
        if case .rejected(let reason) = link { throw RPCError(code: .unauthorized, message: reason) }
        if let socket, let target = liveTarget, link == .online {
            let session = sessions
            do {
                return try await socket.call(method, params)
            } catch let error as RPCError where error.code == .unauthorized {
                // The session behind this socket expired: hello again, unless a re-hello finished after this was sent.
                if sessions == session { try await reauthenticate(socket, target) }
                do {
                    return try await socket.call(method, params)
                } catch let again as RPCError where again.code == .unauthorized {
                    refuse(socket, again.message)
                    throw again
                }
            }
        }
        let target = try self.target()
        let transient = connect(target.url)
        await transient.start()
        do {
            _ = try await hello(transient, target)
            let result: R = try await transient.call(method, params)
            await transient.close()
            return result
        } catch {
            await transient.close()
            throw error
        }
    }

    /// Says hello again on the live socket with a fresh sign-in token, once for every call the core refused meanwhile.
    /// Without a fresh session the link never stays online: a refusal stops reconnecting, and an outage (sign-in
    /// unreachable after the token expired) drops this socket so the loop reconnects with backoff.
    private func reauthenticate(_ socket: any RPCChannel, _ target: Target) async throws {
        if let reauth, reauth.socket === socket { return try await reauth.task.value }
        let task = Task {
            defer { if reauth?.socket === socket { reauth = nil } }
            do {
                let info = try await hello(socket, target)
                guard self.socket === socket else { throw RPCError.disconnected }
                server = info
                sessions += 1
            } catch {
                if let refusal = Self.refusal(error) {
                    refuse(socket, refusal)
                } else if self.socket === socket, link == .online {
                    link = .offline
                    await socket.close()
                }
                throw error
            }
        }
        reauth = (socket, task)
        try await task.value
    }

    /// The core refused this owner on the live socket: say so and close it, so the loop stops instead of reconnecting.
    private func refuse(_ socket: any RPCChannel, _ reason: String) {
        guard self.socket === socket else { return }
        link = .rejected(reason)
        Task { await socket.close() }
    }

    // MARK: - Folding

    /// Folds one event; anything at or below the cursor was already folded.
    func apply(_ envelope: EventEnvelope) {
        guard envelope.seq > lastSeq else { return }
        lastSeq = envelope.seq
        switch envelope.event {
        case .threadRead(let id, let throughSeq):
            readReceipts[id] = max(readReceipts[id] ?? 0, throughSeq)
            activity[id] = (activity[id] ?? ReadCursor()).merged(ReadCursor(readSeq: throughSeq))
        case .backgroundUpdated:
            // Durable background work has no iPhone surface; its chat's own events carry what it did.
            return
        case .threadCreated(let thread):
            threadSeq[thread.id] = envelope.seq
            // `thread/reset` and `thread/rewind` re-send a session under its own id: thread/deleted, then this. A live
            // thread/created is newer than any tombstone, so the session comes back (and reloads if it was open).
            revive(thread)
        case .threadUpdated(let thread):
            threadSeq[thread.id] = envelope.seq
            merge(thread)
        case .threadDeleted(let id):
            if selection == id { hold(id) } else { remove(id) }
        case .connectionsChanged:
            Task { await refreshConnections() }
        case .unsupported(let type):
            // Not folded into the transcript: the publish's own tool call is the card there.
            if type == "artifact/published", let id = envelope.threadId { artifactSeq[id] = envelope.seq }
        default:
            if case .turnEnded(let turn) = envelope.event, turn.status == .completed || turn.status == .error {
                activity[turn.threadId] = (activity[turn.threadId] ?? ReadCursor()).merged(ReadCursor(replySeq: envelope.seq))
            }
            if let id = envelope.event.threadId ?? envelope.threadId { transcripts[id]?.apply(envelope) }
        }
        onEvent?(envelope)
    }

    /// `thread/list` is authoritative for which threads exist, except where live events crossed the reply:
    /// newer local copies, threads created after the request, and threads deleted since.
    func applyThreadList(_ list: [ChatThread], requestedAt: Int) {
        var next: [String: ChatThread] = [:]
        for thread in list where !tombstones.contains(thread.id) {
            if let local = threads[thread.id], local.updatedAt > thread.updatedAt {
                next[thread.id] = local
            } else {
                next[thread.id] = thread
            }
        }
        for (id, thread) in threads where next[id] == nil && (threadSeq[id] ?? 0) > requestedAt {
            next[id] = thread
        }
        threads = next
    }

    private func merge(_ thread: ChatThread) {
        guard !tombstones.contains(thread.id) else { return }
        if let current = threads[thread.id], current.updatedAt > thread.updatedAt { return }
        threads[thread.id] = thread
    }

    /// How long the open session waits after its `thread/deleted` for the `thread/created` that re-sends it (reset,
    /// rewind) before it closes as deleted.
    @ObservationIgnored var redrawGrace: Duration = .milliseconds(1500)
    /// Open sessions deleted a moment ago and waiting to be re-sent: the page size to reload with, and the close timer.
    @ObservationIgnored private var redrawing: [String: (page: Int?, close: Task<Void, Never>)] = [:]

    /// The open session's `thread/deleted`: it stays open with an empty transcript for `redrawGrace`, so a re-send
    /// (`thread/created` for the same id) reloads it in place; otherwise it closes as a deleted session does.
    private func hold(_ id: String) {
        let page = pageSizes[id]
        redrawing[id]?.close.cancel()
        let held = transcripts[id]
        remove(id, keepOpen: true)
        // The same Transcript stays with the open screen, emptied, so the reload lands where it is looking.
        if let held {
            held.reset()
            transcripts[id] = held
        }
        let grace = redrawGrace
        let close = Task { [weak self] in
            try? await Task.sleep(for: grace)
            guard !Task.isCancelled, let self, self.redrawing[id] != nil else { return }
            self.redrawing[id] = nil
            self.transcripts[id] = nil
            if self.selection == id { self.selection = nil }
        }
        redrawing[id] = (page, close)
    }

    /// A session the core sent again (`thread/created` after its `thread/deleted`, or a rewind's own result): it is
    /// listed again, and if it was open it reloads in place.
    func revive(_ thread: ChatThread) {
        tombstones.remove(thread.id)
        merge(thread)
        guard let held = redrawing.removeValue(forKey: thread.id) else { return }
        held.close.cancel()
        if let page = held.page { pageSizes[thread.id] = page }
        let transcript = transcript(for: thread.id)
        if transcript.phase != .empty { transcript.reset() }
        Task { await load(thread.id, latestTurns: held.page) }
    }

    private func remove(_ id: String, keepOpen: Bool = false) {
        tombstones.insert(id)
        threads[id] = nil
        threadSeq[id] = nil
        transcripts[id] = nil
        pageSizes[id] = nil
        olderLoads[id] = nil
        readReceipts[id] = nil
        activity[id] = nil
        if !keepOpen {
            redrawing.removeValue(forKey: id)?.close.cancel()
            if selection == id { selection = nil }
        }
    }

    // MARK: - Threads

    /// The transcript for a thread, created empty on first use.
    func transcript(for threadId: String) -> Transcript {
        if let transcript = transcripts[threadId] { return transcript }
        let transcript = Transcript(threadId: threadId)
        transcripts[threadId] = transcript
        return transcript
    }

    /// Turns a chat screen opens on; older ones load a page at a time from the top of the conversation.
    static let historyPage = 20

    /// Loads a thread's snapshot unless its transcript is already live; events that cross it are buffered.
    /// `latestTurns` opens a long chat on its newest turns (`thread/get { turnLimit_v1 }`); a transcript loaded that way
    /// reloads the same way after a reconnect, reaching back as far as the pages already shown. Without it the whole
    /// chat loads, as agent cards and stats need. A core without pages answers with the whole chat either way.
    func load(_ threadId: String, latestTurns: Int? = nil) async {
        let transcript = transcript(for: threadId)
        switch transcript.phase {
        case .ready, .loading: return
        case .empty, .failed: break
        }
        guard link == .online else { return }
        if let latestTurns { pageSizes[threadId] = latestTurns }
        var params: [String: JSONValue] = ["threadId": .string(threadId)]
        if let page = pageSizes[threadId] {
            params["turnLimit_v1"] = .int(page)
            if let from = transcript.oldestTurnIndex { params["fromTurnIndex_v1"] = .int(from) }
        }
        transcript.beginLoad()
        let generation = transcript.loadGeneration
        do {
            let snapshot: ThreadSnapshot = try await call("thread/get", params)
            guard transcript.loadGeneration == generation else { return }
            merge(snapshot.thread)
            transcript.applySnapshot(snapshot)
            // An agent's own chat shows its whole run's stats: page in the rest when it opened as a page.
            if snapshot.thread.isSubagent, transcript.hasOlder {
                pageSizes[threadId] = nil
                _ = await loadAllHistory(threadId)
            }
        } catch let error as RPCError where error.code == .notFound {
            guard transcript.loadGeneration == generation else { return }
            transcript.failLoad("This chat no longer exists.")
            remove(threadId)
        } catch {
            guard transcript.loadGeneration == generation else { return }
            transcript.failLoad(error.localizedDescription)
        }
    }

    /// Puts the page of turns before the oldest one shown in front of it, as settled history. One request at a time per
    /// chat: a second ask waits for the one on its way. A reply that crosses a reconnect, a resync or a deleted chat is
    /// dropped; nothing retries on its own.
    func loadOlder(_ threadId: String, turns: Int = historyPage) async {
        if let running = olderLoads[threadId], running.transcript === transcripts[threadId] { return await running.task.value }
        guard link == .online, let transcript = transcripts[threadId], let before = transcript.history.beforeTurnIndex,
              let generation = transcript.beginOlder() else { return }
        let task = Task {
            do {
                let page: ThreadSnapshot = try await self.call("thread/get", [
                    "threadId": .string(threadId), "turnLimit_v1": .int(turns), "beforeTurnIndex_v1": .int(before),
                ])
                guard self.transcripts[threadId] === transcript else { return }
                transcript.applyOlder(page, generation: generation)
            } catch {
                guard self.transcripts[threadId] === transcript else { return }
                transcript.failOlder(describe(error), generation: generation)
            }
        }
        olderLoads[threadId] = (transcript, task)
        await task.value
        if olderLoads[threadId]?.task == task { olderLoads[threadId] = nil }
    }

    /// Pages back to the start of the chat, for what needs all of it (Review Changes, Copy as Markdown, an agent's
    /// stats). Each step is one bounded request; it stops at the start, on a failure, on a reconnect or on a page that
    /// brings nothing older. True once the whole chat is held.
    @discardableResult
    func loadAllHistory(_ threadId: String) async -> Bool {
        while let transcript = transcripts[threadId], transcript.phase == .ready, transcript.hasOlder {
            let before = transcript.history.beforeTurnIndex
            await loadOlder(threadId, turns: 200)
            guard transcripts[threadId] === transcript, transcript.olderError == nil, transcript.phase == .ready,
                  !transcript.hasOlder || transcript.history.beforeTurnIndex != before else { return false }
        }
        return transcripts[threadId].map { $0.phase == .ready && !$0.hasOlder } ?? false
    }

    /// Called by the foreground conversation view after its snapshot/completion is rendered.
    /// Merely fetching a transcript (including background notification work) never marks it read.
    func markRead(_ threadId: String) async {
        guard link == .online, let transcript = transcripts[threadId], transcript.phase == .ready else { return }
        let through = transcript.readThrough
        guard through > (readReceipts[threadId] ?? 0) else { return }
        let nonce = runNonce
        do {
            let result: ThreadActivity = try await call("thread/read", [
                "threadId": .string(threadId), "throughSeq": .int(through),
            ])
            guard nonce == runNonce, transcripts[threadId] === transcript, result.threadId == threadId else { return }
            readReceipts[threadId] = max(readReceipts[threadId] ?? 0, result.readSeq)
            activity[threadId] = (activity[threadId] ?? ReadCursor()).merged(ReadCursor(readSeq: result.readSeq, replySeq: result.replySeq))
        } catch {
            rpcLog.error("thread/read failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Opens a chat by id (drawer, Projects, or a notification).
    func open(_ threadId: String, focusComposer: Bool = false) {
        composerFocusThreadId = focusComposer ? threadId : nil
        selection = threadId
    }

    /// A first-send handoff may restore focus once; ordinary navigation never opens the keyboard.
    func takeComposerFocus(_ threadId: String) -> Bool {
        guard selection == threadId, composerFocusThreadId == threadId else { return false }
        composerFocusThreadId = nil
        return true
    }

    /// A new chat starts on Home's side; one started in a project folder is Work, and Home follows it there.
    func startNewChat(in project: ProjectRef? = nil) {
        selection = nil
        draft = NewChatDraft(surface: project == nil ? homeSurface : .work)
        if let project {
            draft.project = .project(project)
            homeSurface = .work
        }
        draftID += 1
    }

    /// Sets the new chat's folder, keeping whatever was typed. A folder makes it a Work chat.
    func chooseProject(_ project: ProjectRef) {
        selection = nil
        draft.project = .project(project)
        draft.surface = .work
        homeSurface = .work
    }

    /// The new chat's kind from its place menu: Chat, or Work (on no project until one is picked). The next new chat
    /// starts on the same kind.
    func chooseSurface(_ surface: ThreadSurface) {
        draft.surface = surface
        if surface == .chat { draft.project = .none }
        homeSurface = surface
    }

    /// The side the open chat lists on, so the next new chat defaults to it (a notification or link can open either).
    func followSurface(of threadId: String) {
        guard let thread = threads[threadId] else { return }
        let side = ChatMode.surface(of: thread, in: threads)
        if homeSurface != side { homeSurface = side }
    }

    /// The first send created `threadId`: show it and start the next new chat from a clean draft.
    func finishDraft(opening threadId: String, focusComposer: Bool = false) {
        draft = NewChatDraft(surface: homeSurface)
        draftID += 1
        open(threadId, focusComposer: focusComposer)
    }

    /// A Chat chat (`surface: .chat`) ignores `connectionId` and `projectRoot`: the core runs it on its own connection.
    func create(surface: ThreadSurface = .work, connectionId: String?, projectRoot: String?, model: String?, title: String, thinking: ThinkingLevel = .auto, fallbackChain: [ModelFallback] = [], worktree: Bool = false) async throws -> ChatThread {
        let params = ChatMode.createParams(surface: surface, connectionId: connectionId, projectRoot: projectRoot, model: model, title: title,
                                           thinking: thinking, fallbackChain: fallbackChain, worktree: worktree)
        let result: ThreadResult = try await call("thread/create", params)
        merge(result.thread)
        return result.thread
    }

    /// Moves a Chat thread to Work in the chosen folder, one way; Home follows it to the Work side.
    func moveToWork(_ threadId: String, connectionId: String, projectRoot: String?) async throws {
        let moved = try await update(threadId, ChatMode.moveToWorkFields(connectionId: connectionId, projectRoot: projectRoot))
        if !moved.isChat { homeSurface = .work }
    }

    @discardableResult
    func update(_ threadId: String, _ fields: [String: JSONValue]) async throws -> ChatThread {
        var params = fields
        params["threadId"] = .string(threadId)
        let result: ThreadResult = try await call("thread/update", params)
        merge(result.thread)
        return result.thread
    }

    func setPinned(_ threadId: String, _ pinned: Bool) async throws {
        try await update(threadId, ["pinned": .bool(pinned)])
    }

    /// Writes the pins' new order: one `thread/update { pinOrder_v1 }` for each pin whose place changed.
    func reorderPins(_ ids: [String]) async throws {
        let current = Dictionary(threads.values.map { ($0.id, $0.pinOrder_v1) }, uniquingKeysWith: { first, _ in first })
        for (id, order) in PinOrder.writes(ids, current: current) {
            try await update(id, ["pinOrder_v1": .number(order)])
        }
    }

    /// `directive` starts a guided interview (`guided-goal` or `guided-plan`).
    func prompt(_ threadId: String, text: String, attachmentIds: [String] = [], directive: String? = nil) async throws {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
        if !attachmentIds.isEmpty { params["attachmentIds"] = .array(attachmentIds.map(JSONValue.string)) }
        if let directive { params["directive"] = .string(directive) }
        let _: TurnStarted = try await call("thread/prompt", params)
    }

    /// Queues a message for after the running turn; on an idle chat the core starts it at once.
    func enqueue(_ threadId: String, text: String, attachmentIds: [String] = []) async throws {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
        if !attachmentIds.isEmpty { params["attachmentIds"] = .array(attachmentIds.map(JSONValue.string)) }
        let _: QueueAdded = try await call("thread/queue/add", params)
    }

    /// A message already gone from the queue counts as removed.
    func dequeue(_ threadId: String, queuedId: String) async throws {
        do {
            let _: Ack = try await call("thread/queue/remove", ["threadId": .string(threadId), "queuedId": .string(queuedId)])
        } catch let error as RPCError where error.code == .notFound {}
    }

    /// Moves a queued message into the running turn as a steer. Not found means the run ended and already started it,
    /// or it was steered in already: delivered, not a failure.
    func steerQueued(_ threadId: String, queuedId: String) async throws {
        do {
            let _: SteeredItem = try await call("thread/queue/steer", ["threadId": .string(threadId), "queuedId": .string(queuedId)])
        } catch let error as RPCError where error.code == .notFound {}
    }

    /// Decides a plan proposal; `note` goes with `refine`.
    func resolvePlan(_ plan: PlanProposal, _ decision: PlanDecision, note: String? = nil) async throws {
        var params: [String: JSONValue] = ["threadId": .string(plan.threadId), "itemId": .string(plan.id), "decision": .string(decision.rawValue)]
        if decision == .refine, let note { params["note"] = .string(note) }
        let _: Ack = try await call("plan/resolve", params)
    }

    /// `op` is set, pause, resume or drop; `objective` goes with set.
    func goal(_ threadId: String, op: String, objective: String? = nil) async throws {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "op": .string(op)]
        if let objective { params["objective"] = .string(objective) }
        let result: ThreadResult = try await call("thread/goal", params)
        merge(result.thread)
    }

    /// `op` is start, resume or stop; `text` is the idea a start begins from. Returns the core's notice, if any.
    func autoresearch(_ threadId: String, op: String, text: String? = nil) async throws -> String? {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "op": .string(op)]
        if let text { params["text"] = .string(text) }
        let result: AutoresearchResult = try await call("thread/autoresearch", params)
        merge(result.thread)
        return result.notice
    }

    /// A side question answered from the chat's context; nothing is added to the chat.
    func btw(_ threadId: String, text: String) async throws -> String {
        let result: BtwAnswer = try await call("thread/btw", ["threadId": .string(threadId), "text": .string(text)])
        return result.answer
    }

    func steer(_ threadId: String, text: String, attachmentIds: [String] = []) async throws {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
        if !attachmentIds.isEmpty { params["attachmentIds"] = .array(attachmentIds.map(JSONValue.string)) }
        let _: SteeredItem = try await call("thread/steer", params)
    }

    /// Forks the whole chat, or only its folded history through the end of `turnId` (`thread/fork { throughTurnId }`).
    func fork(_ threadId: String, through turnId: String? = nil) async throws -> ChatThread {
        var params: [String: JSONValue] = ["threadId": .string(threadId)]
        if let turnId { params["throughTurnId"] = .string(turnId) }
        let result: ThreadResult = try await call("thread/fork", params)
        merge(result.thread)
        open(result.thread.id)
        return result.thread
    }

    func compact(_ threadId: String) async throws {
        let _: Compacted = try await call("thread/compact", ["threadId": .string(threadId)])
    }

    func abort(_ threadId: String) async throws {
        let pressedAt = Date.now.formatted(.iso8601)
        let _: Ack = try await call("thread/abort", ["threadId": .string(threadId), "pressedAt": .string(pressedAt)])
    }

    func reset(_ threadId: String) async throws {
        let _: ThreadResult = try await call("thread/reset", ["threadId": .string(threadId)])
    }

    /// The files that differ between a checkpoint (a turn's, or a bare `tree` such as a restore's backup) and the
    /// chat's working tree now. Reads only.
    func previewCheckpoint(threadId: String, turnId: String? = nil, tree: String? = nil) async throws -> CheckpointPreview {
        try await call("thread/checkpoint/preview", Self.checkpointParams(threadId: threadId, turnId: turnId, tree: tree))
    }

    /// Puts the chat's working tree back to a checkpoint. The core saves the tree it replaces first (`backupTree`), so
    /// restoring that tree undoes this; it refuses while the chat runs.
    func restoreCheckpoint(threadId: String, turnId: String? = nil, tree: String? = nil) async throws -> CheckpointRestore {
        try await call("thread/checkpoint/restore", Self.checkpointParams(threadId: threadId, turnId: turnId, tree: tree))
    }

    nonisolated static func checkpointParams(threadId: String, turnId: String?, tree: String?) -> [String: JSONValue] {
        var params: [String: JSONValue] = ["threadId": .string(threadId)]
        if let turnId { params["turnId"] = .string(turnId) }
        if let tree { params["tree"] = .string(tree) }
        return params
    }

    func delete(_ threadId: String) async throws {
        let _: Ack = try await call("thread/delete", ["threadId": .string(threadId)])
        remove(threadId)
    }

    /// Answers exactly `request`: its own threadId and requestId, nothing matched by tool or position.
    /// The card changes only when the core's `approval/resolved` for that requestId arrives.
    func resolve(_ request: ApprovalRequest, _ decision: ApprovalDecision, reason: String? = nil) async throws {
        var params: [String: JSONValue] = [
            "threadId": .string(request.threadId),
            "requestId": .string(request.requestId),
            "decision": .string(decision.rawValue),
        ]
        if decision == .deny, let reason, !reason.isEmpty { params["reason"] = .string(reason) }
        do {
            let _: Ack = try await call("approval/resolve", params)
        } catch let error as RPCError where error.code == .requestExpired {
            transcripts[request.threadId]?.markExpired(request.requestId)
            throw error
        }
    }

    /// Answers exactly `question` (its own threadId and requestId) with an offered option or the owner's own text,
    /// plus, on a multiple-choice question, the ticked `choices`. The card changes only when the core's
    /// `question/answered` for that requestId arrives.
    func answer(_ question: QuestionRequest, choosing choices: Set<String> = [], with text: String = "") async throws {
        guard let params = question.resolution(text, choosing: choices) else {
            throw RPCError(code: .invalidParams, message: question.refusal)
        }
        do {
            let _: Ack = try await call("question/resolve", params)
        } catch let error as RPCError where error.code == .requestExpired || error.code == .notFound {
            // Answered or expired already, or not a question of this chat: nothing was chosen.
            transcripts[question.threadId]?.markExpired(question.requestId)
            throw error
        }
    }

    func upload(name: String, mimeType: String, data: Data) async throws -> AttachmentInfo {
        try await call("attachment/put", ["name": .string(name), "mimeType": .string(mimeType), "dataBase64": .string(data.base64EncodedString())])
    }

    // MARK: - Connections

    func listDirectory(_ connectionId: String, path: String?) async throws -> DirListing {
        try await call("connections/listDir", ["connectionId": .string(connectionId), "path": .optional(path)])
    }

    func createConnection(kind: ConnectionKind, name: String, settings: [String: JSONValue]) async throws {
        let _: ConnectionResult = try await call("connections/create", ["kind": .string(kind.rawValue), "name": .string(name), "settings": .object(settings)])
        await refreshConnections()
    }

    func updateConnection(_ id: String, name: String, settings: [String: JSONValue]?) async throws {
        var params: [String: JSONValue] = ["connectionId": .string(id), "name": .string(name)]
        if let settings { params["settings"] = .object(settings) }
        let _: ConnectionResult = try await call("connections/update", params)
        await refreshConnections()
    }

    func deleteConnection(_ id: String) async throws {
        let _: Ack = try await call("connections/delete", ["connectionId": .string(id)])
        await refreshConnections()
    }

    func testConnection(_ id: String) async throws -> ConnectionTestResult {
        let result: ConnectionTestResult = try await call("connections/test", ["connectionId": .string(id)])
        await refreshConnections()
        return result
    }

    // MARK: - Provider accounts

    /// Runs one of `provider`'s `auth/*` calls and keeps the state the core answers with, unless a later call for the
    /// same account was sent meanwhile (a poll crossing a cancel must not revive its flow). A sign-in or sign-out the
    /// core confirmed refreshes the model list at once, so that provider's models appear or leave without a restart.
    @discardableResult
    func auth(_ provider: ProviderAccount, _ request: ProviderAuthCall) async throws -> ProviderAuthState {
        try await auth(provider, in: \.providerAuth, tickets: \.authCalls, method: "plugin/\(provider.pluginId)/auth/\(request.name)", scope: provider.authScope, request,
                       tooOld: "This server's \(provider.name) plugin is too old to sign in. Update Apollo on the server's computer.")
    }

    /// The same for one catalog provider: its `auth/*` calls carry exactly its own `provider`, so a key saved or
    /// removed here leaves every other account as it was.
    @discardableResult
    func auth(_ provider: CatalogProvider, _ request: ProviderAuthCall) async throws -> ProviderAuthState {
        try await auth(provider.id, in: \.catalogAuth, tickets: \.catalogAuthCalls, method: "plugin/\(CatalogProvider.pluginId)/auth/\(request.name)", scope: provider.authScope, request,
                       tooOld: "This Apollo server is too old to keep a \(provider.name) key. Update Apollo on the server's computer.")
    }

    /// The same for Claude Design & artifacts' sign-in: Claude chats' calls go to `claude-agent`'s `design/*`. A call
    /// it lacks (a sign-out or a key) is never sent. Claude Design brings no models, so nothing here refreshes them.
    @discardableResult
    func auth(_ connection: DesignConnection, _ request: ProviderAuthCall) async throws -> ProviderAuthState {
        guard let method = connection.method(request) else {
            throw RPCError(code: .invalidParams, message: "\(connection.title) can't \(request.name) here.")
        }
        return try await auth(connection, in: \.designAuth, tickets: \.designAuthCalls, method: method, scope: [:], request,
                              tooOld: "This Apollo server is too old for Claude Design sign-in. Update Apollo on the server's computer.",
                              refreshesModels: false)
    }

    private func auth<Key: Hashable>(
        _ key: Key, in states: ReferenceWritableKeyPath<ApolloStore, [Key: ProviderAuthState]>,
        tickets: ReferenceWritableKeyPath<ApolloStore, [Key: Int]>, method: String, scope: [String: JSONValue],
        _ request: ProviderAuthCall, tooOld: String, refreshesModels: Bool = true
    ) async throws -> ProviderAuthState {
        self[keyPath: tickets][key, default: 0] += 1
        let ticket = self[keyPath: tickets][key]
        let state: ProviderAuthState
        do {
            state = try await call(method, request.params.merging(scope) { $1 })
        } catch let error as RPCError where error.code == .pluginUnavailable {
            // No active plugin serves this provider; Settings explains which case from the core's plugin list.
            state = ProviderAuthState(phase: .unavailable, account: nil, flow: nil, message: nil)
        } catch let error as RPCError where error.message.hasPrefix("unknown rpc: ") {
            state = ProviderAuthState(phase: .unavailable, account: nil, flow: nil, message: tooOld)
        }
        guard self[keyPath: tickets][key] == ticket else { return state }
        let wasConnected = self[keyPath: states][key]?.phase == .connected
        self[keyPath: states][key] = state
        if refreshesModels, (state.phase == .connected) != wasConnected { await refreshModels() }
        return state
    }

    /// Reads `model-openrouter`'s catalog of further key providers; a failed read (an older core, the plugin off)
    /// keeps what was known. Listing a provider chooses nothing: its models arrive only once its key is saved.
    func refreshCatalog() async {
        catalogCalls += 1
        let ticket = catalogCalls
        do {
            let list: CatalogList = try await call("plugin/\(CatalogProvider.pluginId)/catalog/list")
            if catalogCalls == ticket { catalogProviders = list.providers }
        } catch {
            rpcLog.error("catalog/list failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Reads which plugins the core's settings keep off; a failed read keeps what was known.
    func refreshPluginSwitches() async {
        switchCalls += 1
        let ticket = switchCalls
        do {
            let current: PluginSwitches = try await call("settings/get")
            if switchCalls == ticket { disabledPlugins = Set(current.settings.disabledPlugins) }
        } catch {
            rpcLog.error("settings/get failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Takes a plugin off the core's disabled list; a current core starts it before answering, an older one at its next
    /// restart.
    func enablePlugin(_ pluginId: String) async throws {
        switchCalls += 1
        let ticket = switchCalls
        let current: PluginSwitches = try await call("settings/get")
        let disabled = current.settings.disabledPlugins.filter { $0 != pluginId }
        let updated: PluginSwitches = try await call("settings/update", ["patch": .object(["disabledPlugins": .array(disabled.map(JSONValue.string))])])
        if switchCalls == ticket { disabledPlugins = Set(updated.settings.disabledPlugins) }
    }
}

extension QuestionRequest {
    /// Same bound the core enforces on a written answer, in Unicode scalars as the core counts.
    static let maxAnswer = 8000

    /// Any number of options may be ticked together.
    var allowsMultiple: Bool { multiple == true }

    /// `question/resolve` params, trimmed as the core trims text; nil when the core would refuse them, so nothing it
    /// would refuse is ever sent. Single choice: `answer` is the tapped option or the owner's own text and `choices`
    /// is ignored. Multiple choice: `answers` are the ticked offered options in option order and `answer` the written
    /// text, each only when present, and at least one is required.
    func resolution(_ text: String, choosing choices: Set<String> = []) -> [String: JSONValue]? {
        let written = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard written.unicodeScalars.count <= Self.maxAnswer else { return nil }
        var params: [String: JSONValue] = ["threadId": .string(threadId), "requestId": .string(requestId)]
        if !written.isEmpty { params["answer"] = .string(written) }
        if allowsMultiple {
            let ticked = options.filter(choices.contains)
            guard !ticked.isEmpty || !written.isEmpty else { return nil }
            if !ticked.isEmpty { params["answers"] = .array(ticked.map(JSONValue.string)) }
        } else if written.isEmpty {
            return nil
        }
        return params
    }

    /// Whether Submit can send: the same rule as `resolution`.
    func canSubmit(_ text: String, choosing choices: Set<String>) -> Bool { resolution(text, choosing: choices) != nil }

    /// Why `resolution` refused.
    var refusal: String {
        allowsMultiple ? "Choose at least one option or write an answer of up to \(Self.maxAnswer) characters."
            : "Write an answer of 1–\(Self.maxAnswer) characters."
    }

    /// Everything the owner chose: ticked options in option order, then any written text.
    var chosenAnswers: [String] {
        var all = answers ?? []
        if let answer, !answer.isEmpty, !all.contains(answer) { all.append(answer) }
        return all
    }

    /// The transcript's line for this question: what was chosen, still waiting, or closed with no answer.
    func summary(open: Bool) -> String {
        let chosen = chosenAnswers
        if !chosen.isEmpty { return "Answered \(chosen.map { "“\($0)”" }.joined(separator: ", ")) · \(question)" }
        // Closed with nothing chosen: its turn ended without an answer (questions no longer expire).
        return open ? "Waiting for your answer · \(question)" : "No answer · \(question)"
    }
}

/// Last path component for POSIX or Windows paths.
func lastPathComponent(_ path: String) -> String {
    path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
}
