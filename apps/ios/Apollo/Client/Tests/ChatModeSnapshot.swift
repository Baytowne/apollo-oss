import SwiftUI
import Testing
import UIKit
@testable import Apollo

/// Draws Home on its Chat side and a Chat thread (visible reasoning, a folded tool-run line opened and closed) from an
/// in-memory core seeded with fixture chats, and saves PNGs for a by-eye check. Off unless `APOLLO_CHATMODE_SNAPSHOT`
/// names an output folder (pass it to xcodebuild as `TEST_RUNNER_APOLLO_CHATMODE_SNAPSHOT`). No network or owner data:
/// every call is answered by the fixture below.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["APOLLO_CHATMODE_SNAPSHOT"] != nil), .serialized) @MainActor
struct ChatModeSnapshot {
    @Test func drawsChatHomeAndThread() async throws {
        let folder = try #require(ProcessInfo.processInfo.environment["APOLLO_CHATMODE_SNAPSHOT"])
        let saved = UserDefaults.standard.string(forKey: ChatMode.surfaceKey)
        defer {
            if let saved { UserDefaults.standard.set(saved, forKey: ChatMode.surfaceKey) }
            else { UserDefaults.standard.removeObject(forKey: ChatMode.surfaceKey) }
        }
        let core = ChatSnapshotCore()
        let store = ApolloStore(idToken: { "fixture-token" }, connect: { _ in ChatSnapshotSocket(core: core) })
        try store.setCoreURL("ws://127.0.0.1:1")
        let run = Task { await store.run() }
        defer { run.cancel() }
        for _ in 0..<300 where store.link != .online || store.threads.isEmpty || store.models.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        try #require(store.link == .online)

        store.homeSurface = .chat
        try await draw(DeskDrawer(close: {}, newSession: {}, present: { _ in }, redzone: { _ in }), store: store, to: "\(folder)/home-chat.png", wait: 3)
        store.homeSurface = .work
        try await draw(DeskDrawer(close: {}, newSession: {}, present: { _ in }, redzone: { _ in }), store: store, to: "\(folder)/home-work.png", wait: 2)
        store.homeSurface = .chat
        store.open("dinner")
        try await draw(NavigationStack { ThreadScreen(threadId: "dinner") }, store: store, to: "\(folder)/chat-thread.png", wait: 4)
        store.draft = NewChatDraft(surface: .chat)
        try await draw(NavigationStack { NewChatView(browseProjects: {}) }, store: store, to: "\(folder)/chat-new.png", wait: 2)
        // Nothing was created, sent or changed while drawing.
        #expect(!core.methods.contains { ["thread/create", "thread/update", "thread/prompt"].contains($0) })
    }

    private func draw(_ view: some View, store: ApolloStore, to path: String, wait seconds: Double) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.effectiveGeometry.coordinateSpace.bounds
        window.overrideUserInterfaceStyle = .dark
        window.rootViewController = UIHostingController(rootView: view.environment(store).preferredColorScheme(.dark))
        window.makeKeyAndVisible()
        try await Task.sleep(for: .seconds(seconds))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try #require(image.pngData()).write(to: URL(fileURLWithPath: path))
        print("CHATMODE_SHOT \(path)")
        window.isHidden = true
    }
}

// MARK: - Fixture core

private func iso(_ secondsAgo: Double) -> String { Date(timeIntervalSinceNow: -secondsAgo).ISO8601Format() }

private func thread(_ id: String, _ title: String, surface: String? = "chat", status: String = "idle", parent: String? = nil,
                    project: String? = nil, updated: Double = 60) -> [String: Any] {
    var t: [String: Any] = [
        "id": id, "title": title, "connectionId": "local", "model": "claude/fable", "thinking": "auto", "mode": "normal",
        "autonomy": "medium", "status": status, "createdAt": iso(7200), "updatedAt": iso(updated), "usage": NSNull(),
    ]
    t["projectRoot"] = project.map { "D:/Projects/\($0)" } ?? NSNull()
    t["projectLabel"] = project ?? NSNull()
    t["parentThreadId"] = parent ?? NSNull()
    t["lineageKind"] = parent == nil ? NSNull() : "subagent"
    if let surface, parent == nil { t["surface_v1"] = surface }
    return t
}

private func base(_ kind: String, _ id: String, _ thread: String) -> [String: Any] {
    ["kind": kind, "id": id, "threadId": thread, "turnId": "\(thread)-0"]
}

private func tool(_ thread: String, _ id: String, name: String, title: String, status: String = "completed", at: Double) -> [String: Any] {
    base("tool_call", id, thread).merging([
        "toolCallId": "tc-\(id)", "name": name, "title": title, "tier": "read", "status": status, "input": [String: Any](), "content": [Any](),
        "output": "ok", "error": NSNull(), "startedAt": iso(at), "endedAt": iso(at - 1),
    ]) { $1 }
}

@MainActor private final class ChatSnapshotCore {
    let threads: [[String: Any]] = [
        thread("dinner", "Dinner for six on Friday", updated: 40),
        thread("trip", "Weekend in Austin", status: "running", updated: 20),
        thread("trip-agent", "Subagent: hotel-scout", status: "waiting_approval", parent: "trip", updated: 15),
        thread("gift", "Birthday gift ideas", updated: 86_400 + 3600),
        thread("pompeii", "Patrol re-centring", surface: nil, project: "Pompeii", updated: 30),
        thread("apollo", "Chat mode on iPhone", surface: "work", status: "running", project: "Apollo", updated: 10),
    ]
    private(set) var methods: [String] = []

    private var dinner: [String: Any] {
        let id = "dinner"
        let items: [[String: Any]] = [
            base("user_message", "d-u", id).merging(["text": "Plan a dinner for six on Friday. One guest is vegetarian.", "attachments": NSNull(), "createdAt": iso(900)]) { $1 },
            base("reasoning", "d-r", id).merging(["text": "Six people, one vegetarian: a shared main that works without meat is easier than two menus. I'll check what's in season and a couple of recipes.", "complete": true, "attachments": NSNull()]) { $1 },
            tool(id, "d-t1", name: "WebSearch", title: "seasonal vegetables November", at: 880),
            tool(id, "d-t2", name: "WebFetch", title: "Fetch recipe: roasted squash lasagne", at: 875),
            tool(id, "d-t3", name: "WebFetch", title: "Fetch recipe: mushroom bourguignon", at: 870),
            tool(id, "d-t4", name: "mcp__apollo__memory", title: "memory list", at: 865),
            base("assistant_message", "d-a", id).merging(["text": "Here's a menu that works for everyone:\n\n- **Starter:** burrata with roasted grapes\n- **Main:** roasted squash and sage lasagne (vegetarian), with a green salad\n- **Dessert:** pear and almond tart\n\nShop Thursday; the lasagne can be built that night and baked Friday.", "complete": true, "attachments": NSNull(), "createdAt": iso(860)]) { $1 },
        ]
        let thread = threads.first { $0["id"] as? String == id }!
        return ["thread": thread, "turns": [["id": "\(id)-0", "threadId": id, "index": 0, "status": "completed", "startedAt": iso(900), "endedAt": iso(855), "error": NSNull()]],
                "items": items, "pendingApprovals": [Any](), "pendingQuestions": [Any](), "seq": 1]
    }

    func reply(_ method: String, _ params: [String: JSONValue]) throws -> Data {
        methods.append(method)
        var object: [String: Any] = [:]
        switch method {
        case "hello": object = ["serverVersion": "fixture", "protocolVersion": ApolloProtocol.version, "plugins": [Any](), "seq": 1]
        case "subscribe": object = ["seq": 1]
        case "thread/list": object = ["threads": threads]
        case "thread/get":
            if case .string(let id)? = params["threadId"] {
                object = id == "dinner" ? dinner : ["thread": threads.first { $0["id"] as? String == id } ?? [:], "turns": [Any](), "items": [Any](),
                                                    "pendingApprovals": [Any](), "pendingQuestions": [Any](), "seq": 1]
            }
        case "models/list":
            object = ["models": [["id": "claude/fable", "provider": "claude", "contextWindow": 1_000_000, "thinkingLevels": ["low", "medium", "high"], "displayName": "Fable 5.1"]],
                      "default": "claude/fable"]
        case "connections/list":
            object = ["connections": [["id": "local", "kind": "local", "name": "Mac mini", "settings": [String: Any](), "health": "ok", "lastError": NSNull()]]]
        case "subagents/list": object = ["threads": [Any]()]
        default: break
        }
        return try JSONSerialization.data(withJSONObject: object)
    }
}

private actor ChatSnapshotSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: ChatSnapshotCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: ChatSnapshotCore) {
        let (events, sink) = AsyncStream.makeStream(of: EventEnvelope.self)
        self.events = events; self.sink = sink; self.core = core
    }

    func start() {}

    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        guard !closed else { throw RPCError.disconnected }
        let data = try await core.reply(method, params)
        return try JSONDecoder().decode(R.self, from: data)
    }

    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func close() {
        closed = true
        sink.finish()
        for waiter in waiters { waiter.resume() }
        waiters = []
    }
}
