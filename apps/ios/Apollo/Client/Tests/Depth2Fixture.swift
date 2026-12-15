import Foundation
@testable import Apollo

/// An in-memory core for Desk depth 2 tests and screenshots: answers every call from `replies` (or the defaults
/// below), records what was sent, and pushes events on demand. No network or owner data.
@MainActor final class Depth2Core {
    var threads: [[String: Any]] = []
    var snapshots: [String: [String: Any]] = [:]
    /// Per-method answers; a closure sees the params.
    var replies: [String: ([String: JSONValue]) throws -> Any] = [:]
    private(set) var calls: [(method: String, params: [String: JSONValue])] = []
    fileprivate var sinks: [AsyncStream<EventEnvelope>.Continuation] = []
    private(set) var seq = 1

    func count(_ method: String) -> Int { calls.filter { $0.method == method }.count }
    func last(_ method: String) -> [String: JSONValue]? { calls.last { $0.method == method }?.params }

    func socket() -> any RPCChannel { Depth2Socket(core: self) }

    /// Sends one event to every open socket, as the core's next seq.
    func push(_ event: [String: Any], threadId: String) throws {
        seq += 1
        let object: [String: Any] = ["seq": seq, "threadId": threadId, "at": "2026-12-11T15:00:00.000Z", "event": event]
        let envelope = try JSONDecoder().decode(EventEnvelope.self, from: JSONSerialization.data(withJSONObject: object))
        for sink in sinks { sink.yield(envelope) }
    }

    func reply(_ method: String, _ params: [String: JSONValue]) throws -> Data {
        calls.append((method, params))
        if let answer = replies[method] { return try JSONSerialization.data(withJSONObject: try answer(params)) }
        var object: [String: Any] = [:]
        switch method {
        case "hello": object = ["serverVersion": "fixture", "protocolVersion": ApolloProtocol.version, "plugins": [Any](), "seq": seq]
        case "subscribe": object = ["seq": seq]
        case "thread/list": object = ["threads": threads]
        case "thread/get":
            if case .string(let id)? = params["threadId"], var snapshot = snapshots[id] {
                snapshot["seq"] = seq
                if let thread = threads.first(where: { $0["id"] as? String == id }) { snapshot["thread"] = thread }
                object = snapshot
            } else {
                throw RPCError(code: .notFound, message: "no such thread")
            }
        case "thread/activity": object = ["activity": [Any]()]
        case "thread/read":
            if case .string(let id)? = params["threadId"], case .int(let through)? = params["throughSeq"] {
                object = ["threadId": id, "readSeq": through, "replySeq": through, "status": "completed"]
            }
        case "thread/workspace":
            object = ["repositoryRoot": "/work/apollo", "worktreePath": NSNull(), "branch": "main", "staged": 0, "unstaged": 0, "untracked": 0, "pr": NSNull()]
        case "settings/get":
            object = ["settings": ["disabledPlugins": [Any](), "defaultMode": "normal", "defaultAutonomy": "medium"], "plugins": [Any](), "mcpServers": [Any]()]
        case "models/list":
            object = ["models": [["id": "claude/opus", "displayName": "Opus 5.5", "provider": "claude", "contextWindow": 200_000, "thinkingLevels": ["low", "high"]]],
                      "default": "claude/opus"]
        case "connections/list":
            object = ["connections": [["id": "mac", "kind": "local", "name": "Mac mini", "settings": [String: Any](), "health": "ok", "lastError": NSNull()]]]
        case "commands/list": object = ["commands": [Any](), "shadowed": [Any](), "errors": [Any]()]
        case "subagents/list": object = ["threads": [Any]()]
        default: break
        }
        return try JSONSerialization.data(withJSONObject: object)
    }
}

private actor Depth2Socket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: Depth2Core
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: Depth2Core) {
        let (events, sink) = AsyncStream.makeStream(of: EventEnvelope.self)
        self.events = events
        self.sink = sink
        self.core = core
        Task { @MainActor in core.sinks.append(sink) }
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

// MARK: - Fixture JSON

enum D2 {
    static func iso(_ secondsAgo: Double) -> String { Date(timeIntervalSinceNow: -secondsAgo).ISO8601Format() }

    static func worktree(id: String = "s1", applied: [String: Any]? = nil) -> [String: Any] {
        [
            "id": id, "branch": "apollo/session-\(id)", "worktree": "/work/.apollo-worktrees/\(id)", "repoRoot": "/work/apollo",
            "checkoutRoot": "/work/apollo", "baseHead": "4f2a9c1e88d07b3a", "baseTree": "9e0d", "carried": 2,
            "excluded": [Any](), "excludedCount": 0, "ignoredCount": 1, "createdAt": iso(3600), "applied": applied ?? NSNull(),
        ]
    }

    static func rewind(id: String = "r1", mode: String = "both", preview: String = "Make the drawer rows taller", undone: Bool = false) -> [String: Any] {
        ["id": id, "at": iso(120), "mode": mode, "itemId": "u2", "preview": preview, "turnsRemoved": 2, "backupTree": "b4ck",
         "undoneAt": undone ? iso(60) : NSNull()]
    }

    static func thread(_ id: String, title: String = "Drawer polish", status: String = "idle", project: String? = "/work/apollo",
                       worktree: [String: Any]? = nil, lastRewind: [String: Any]? = nil, queue: [[String: Any]] = [],
                       updated: Double = 60) -> [String: Any] {
        var t: [String: Any] = [
            "id": id, "title": title, "connectionId": "mac", "model": "claude/opus", "mode": "normal", "autonomy": "medium",
            "status": status, "createdAt": iso(updated + 600), "updatedAt": iso(updated), "pinned": false, "queue": queue,
            "projectRoot": project ?? NSNull(), "projectLabel": project.map { ($0 as NSString).lastPathComponent } ?? NSNull(),
            "parentThreadId": NSNull(), "lineageKind": NSNull(), "usage": NSNull(),
        ]
        if let worktree {
            t["worktree_v1"] = worktree
            t["projectRoot"] = worktree["worktree"]
        }
        if let lastRewind { t["lastRewind_v1"] = lastRewind }
        return t
    }

    static func user(_ thread: String, _ id: String, _ text: String, turn: String, steered: Bool = false, command: [String: Any]? = nil) -> [String: Any] {
        var m: [String: Any] = ["kind": "user_message", "id": id, "threadId": thread, "turnId": turn, "text": text, "createdAt": iso(300)]
        if steered { m["steered"] = true }
        if let command { m["command_v1"] = command }
        return m
    }

    static func says(_ thread: String, _ id: String, _ text: String, turn: String) -> [String: Any] {
        ["kind": "assistant_message", "id": id, "threadId": thread, "turnId": turn, "text": text, "complete": true, "createdAt": iso(280)]
    }

    static func turn(_ thread: String, _ id: String, index: Int, status: String = "completed") -> [String: Any] {
        ["id": id, "threadId": thread, "index": index, "status": status, "startedAt": iso(400 - Double(index) * 60),
         "endedAt": status == "running" ? NSNull() : iso(390 - Double(index) * 60), "error": NSNull()]
    }

    static func status(files: Int = 4, added: Int = 1, modified: Int = 2, deleted: Int = 1, state: String = "ready", conflicts: [String] = [],
                       blocked: [String] = [], notes: [String] = [], unapplied: Bool = true, worktree: [String: Any] = worktree()) -> [String: Any] {
        ["worktree": worktree, "state": state, "files": files, "added": added, "modified": modified, "deleted": deleted,
         "conflicts": conflicts, "blocked": blocked, "notes": notes, "unapplied": unapplied]
    }

    static func command(_ name: String, source: String = "project", description: String? = nil, hint: String? = nil, unsupported: [String] = []) -> [String: Any] {
        let editable = source == "project" || source == "personal"
        let dir = source == "personal" ? "/core/.apollo/commands" : source == "project" ? "/work/apollo/.apollo/commands" : "/work/apollo/.claude/commands"
        return ["name": name, "description": description ?? NSNull(), "argumentHint": hint ?? NSNull(), "source": source,
                "path": "\(dir)/\(name.replacingOccurrences(of: ":", with: "/")).md", "location": source == "personal" ? "core" : "thread",
                "editable": editable, "unsupported": unsupported]
    }

    static func instruction(_ path: String, scope: String = "project", kind: String = "apollo", size: Int? = 1200, chars: Int = 1200,
                            truncated: Bool = false, loaded: Bool = true, reason: String? = nil, duplicateOf: String? = nil,
                            location: String = "thread", editable: Bool = true) -> [String: Any] {
        var f: [String: Any] = ["path": path, "scope": scope, "kind": kind, "size": size ?? NSNull(), "chars": chars, "truncated": truncated,
                                "loaded": loaded, "location": location, "editable": editable]
        if let reason { f["reason"] = reason }
        if let duplicateOf { f["duplicateOf"] = duplicateOf }
        return f
    }

    static func decode<T: Decodable>(_ type: T.Type, _ object: Any) throws -> T {
        try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: object))
    }
}

/// A store attached to `core` through its real connection loop, once threads and connections arrived.
@MainActor func depth2Store(_ core: Depth2Core) async throws -> (ApolloStore, Task<Void, Never>) {
    let store = ApolloStore(idToken: { "fixture-token" }, manualCore: { nil }, connect: { _ in core.socket() })
    // The socket ignores the address: whichever core URL this simulator has saved, nothing leaves the process.
    let run = Task { await store.run() }
    for _ in 0..<300 where store.link != .online || store.connections.isEmpty || store.threads.count < core.threads.count {
        try await Task.sleep(for: .milliseconds(20))
    }
    return (store, run)
}

@MainActor func d2Eventually(_ condition: @MainActor () -> Bool, timeout: Duration = .seconds(3)) async throws -> Bool {
    let clock = ContinuousClock()
    let end = clock.now + timeout
    while !condition() {
        if clock.now > end { return false }
        try await Task.sleep(for: .milliseconds(20))
    }
    return true
}
