import SwiftUI
import Testing
import UIKit
@testable import Apollo

/// Draws Home, a chat with its work strip, and the Work view from an in-memory core seeded with fixture chats, and saves
/// PNGs for a by-eye check of the redesign in the simulator (sign-in is not possible there). Off unless
/// `APOLLO_REDESIGN_SNAPSHOT` names an output folder (pass it to xcodebuild as `TEST_RUNNER_APOLLO_REDESIGN_SNAPSHOT`).
/// No network or owner data is used: every call is answered by the fixture below.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["APOLLO_REDESIGN_SNAPSHOT"] != nil), .serialized) @MainActor
struct RedesignSnapshot {
    @Test func drawsHomeChatAndWork() async throws {
        let folder = try #require(ProcessInfo.processInfo.environment["APOLLO_REDESIGN_SNAPSHOT"])
        let core = SnapshotCore()
        let store = ApolloStore(idToken: { "fixture-token" }, connect: { _ in SnapshotSocket(core: core) })
        try store.setCoreURL("ws://127.0.0.1:1")
        let run = Task { await store.run() }
        defer { run.cancel() }
        for _ in 0..<300 where store.link != .online || store.threads.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        try #require(store.link == .online)

        try await draw(DeskDrawer(close: {}, newSession: {}, present: { _ in }, redzone: { _ in }), store: store, to: "\(folder)/home.png", wait: 4)
        store.open("province")
        UserDefaults.standard.set(true, forKey: "apollo.panel.live-work.province")
        try await draw(NavigationStack { ThreadScreen(threadId: "province") }, store: store, to: "\(folder)/chat-strip.png", wait: 5)
        // The whole transcript too, so the folded tool-run pill and the agent group's header show.
        try await draw(NavigationStack { ThreadScreen(threadId: "province") }, store: store, to: "\(folder)/chat-agents.png", wait: 4, height: 1600)
        store.open("pills")
        try await draw(NavigationStack { ThreadScreen(threadId: "pills") }, store: store, to: "\(folder)/chat-pills.png", wait: 4)
        // A Markdown table with long wrapping cells, a long prompt, a finished turn's work, an agent running and the next
        // turn thinking: the shapes the owner's own chats showed broken.
        store.open("geo")
        try await draw(NavigationStack { ThreadScreen(threadId: "geo") }, store: store, to: "\(folder)/chat-table.png", wait: 5)
        try await draw(NavigationStack { ThreadScreen(threadId: "geo") }, store: store, to: "\(folder)/chat-table-full.png", wait: 4, height: 2600)
        try await draw(NavigationStack { NewChatView(browseProjects: {}) }, store: store, to: "\(folder)/new-chat.png", wait: 2)
        try await draw(WorkView(rootId: "province"), store: store, to: "\(folder)/work.png", wait: 4)
        try await draw(WorkView(rootId: "province", segment: .checklist), store: store, to: "\(folder)/work-checklist.png", wait: 2)
        try await draw(WorkView(rootId: "province", segment: .changes), store: store, to: "\(folder)/work-changes.png", wait: 3)
        UserDefaults.standard.removeObject(forKey: "apollo.panel.live-work.province")
    }

    private func draw(_ view: some View, store: ApolloStore, to path: String, wait seconds: Double, height: CGFloat? = nil) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.effectiveGeometry.coordinateSpace.bounds
        if let height { window.frame.size.height = height }
        window.overrideUserInterfaceStyle = .dark
        window.rootViewController = UIHostingController(rootView: view.environment(store).preferredColorScheme(.dark))
        window.makeKeyAndVisible()
        try await Task.sleep(for: .seconds(seconds))
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try #require(image.pngData()).write(to: URL(fileURLWithPath: path))
        window.isHidden = true
    }
}

// MARK: - Fixture core

private func iso(_ secondsAgo: Double) -> String {
    Date(timeIntervalSinceNow: -secondsAgo).ISO8601Format()
}

private func thread(_ id: String, _ title: String, status: String = "idle", project: String? = nil, parent: String? = nil,
                    pinned: Bool = false, updated: Double = 60, created: Double = 3600) -> [String: Any] {
    var t: [String: Any] = [
        "id": id, "title": title, "connectionId": "pc", "model": "claude/opus", "mode": "normal", "autonomy": "low",
        "status": status, "createdAt": iso(created), "updatedAt": iso(updated), "pinned": pinned,
    ]
    t["projectRoot"] = project.map { "D:/Projects/\($0)" } ?? NSNull()
    t["projectLabel"] = project ?? NSNull()
    t["parentThreadId"] = parent ?? NSNull()
    t["lineageKind"] = parent == nil ? NSNull() : "subagent"
    t["usage"] = NSNull()
    return t
}

private func turn(_ thread: String, _ status: String, started: Double, ended: Double? = nil, error: String? = nil) -> [String: Any] {
    ["id": "\(thread)-0", "threadId": thread, "index": 0, "status": status, "startedAt": iso(started),
     "endedAt": ended.map(iso) ?? NSNull(), "error": error ?? NSNull()]
}

private func base(_ kind: String, _ id: String, _ thread: String) -> [String: Any] {
    ["kind": kind, "id": id, "threadId": thread, "turnId": "\(thread)-0"]
}

private func user(_ thread: String, _ text: String, at: Double) -> [String: Any] {
    base("user_message", "\(thread)-u", thread).merging(["text": text, "createdAt": iso(at)]) { $1 }
}

private func says(_ thread: String, _ id: String, _ text: String, at: Double) -> [String: Any] {
    base("assistant_message", id, thread).merging(["text": text, "complete": true, "createdAt": iso(at)]) { $1 }
}

private func tool(_ thread: String, _ id: String, name: String = "bash", title: String, status: String = "completed",
                  input: [String: Any] = [:], output: String? = "ok", started: Double, ended: Double?) -> [String: Any] {
    base("tool_call", id, thread).merging([
        "toolCallId": "tc-\(id)", "name": name, "title": title, "tier": "exec", "status": status, "input": input, "content": [],
        "output": output ?? NSNull(), "error": NSNull(), "startedAt": iso(started), "endedAt": ended.map(iso) ?? NSNull(),
    ]) { $1 }
}

private func todo(_ thread: String, _ rows: [(String, String)], at: Double) -> [String: Any] {
    let done = rows.filter { $0.0 == "x" }.count
    let output = (["Todos (\(done)/\(rows.count) done):"] + rows.enumerated().map { "\($0.offset + 1). [\($0.element.0)] \($0.element.1)" }).joined(separator: "\n")
    return tool(thread, "\(thread)-todo", name: "todo", title: "todo", output: output, started: at, ended: at)
}

private func request(_ thread: String, _ n: Int, at: Double) -> [String: Any] {
    base("model_request", "\(thread)-req-\(n)", thread).merging([
        "model": "claude/opus", "startedAt": iso(at), "endedAt": iso(at - 2), "error": NSNull(),
    ]) { $1 }
}

@MainActor private final class SnapshotCore {
    let threads: [[String: Any]]
    var snapshots: [String: [String: Any]] = [:]

    init() {
        let pompeii = "Pompeii", apollo = "Apollo"
        threads = [
            thread("harness", "Harness Edits", status: "waiting_approval", project: apollo, updated: 120),
            thread("ship", "Ship the lane fix", status: "waiting_approval", project: pompeii, updated: 540),
            thread("province", "Province", project: pompeii, updated: 30, created: 7200),
            thread("legion", "Subagent: legion-path", status: "running", parent: "province", updated: 20, created: 2460),
            thread("wall", "Subagent: wall-guard", status: "running", parent: "province", updated: 10, created: 2400),
            thread("lines", "Subagent: lines", parent: "province", updated: 300, created: 2300),
            thread("coord", "Subagent: coordinator", parent: "province", updated: 900, created: 2200),
            thread("route", "Subagent: route-audit", status: "running", parent: "legion", updated: 15, created: 120),
            thread("source", "Source tab speed", status: "running", project: apollo, updated: 40),
            thread("custom", "Custom API usage", project: apollo, updated: 86_400 + 3600),
            thread("resets", "Claude resets", project: apollo, pinned: true, updated: 2 * 86_400),
            thread("stopgap", "Live-game stopgap scripts", project: pompeii, updated: 4 * 86_400),
            thread("github", "GitHub for agents?", updated: 9 * 86_400),
            thread("pills", "Harness tools", project: apollo, updated: 10 * 86_400),
            thread("geo", "Little Rock–Sherwood geohazard risk", status: "running", project: apollo, updated: 25, created: 4000),
            thread("geo-scout", "Subagent: parcel-scout", status: "running", parent: "geo", updated: 12, created: 2500),
        ]
        let table = """
        ## F. Could not reach

        | Source | Result |
        |---|---|
        | Arkansas Business, "Developer Pays $450K for Sites in Sherwood's 'Next Hot Area'" (6 Jul 2026, mentions Deere Development) | blocked (Cloudflare challenge) |
        | arcountydata.com parcel/deed pages | blocked; no anonymous access |
        | Bing, DuckDuckGo | no usable results for the parcel numbers |
        | Google News RSS (Kellogg mine / Kellogg Acres / Millers Glen) | nothing relevant after 2019 |
        | Planning Commission minutes PDFs | scanned images; OCR on the copies failed |
        | Encyclopedia of Arkansas "Gravel Ridge" entry; Arkansas Gazette 19 Sep 1888 clipping (an image) | not read |
        | MSHA, EPA, BLM databases | not searched |

        Downloaded packets and extracted text are in `/research/geohazard/`.
        """
        let second = { (item: [String: Any], id: String) -> [String: Any] in item.merging(["id": id, "turnId": "geo-1"]) { $1 } }
        let diff = { (id: String, path: String, old: String, new: String, at: Double) -> [String: Any] in
            tool("geo", id, name: "edit_file", title: "Edit \(path)", started: at, ended: at - 1)
                .merging(["content": [["type": "diff", "path": "/research/geohazard/\(path)", "oldText": old, "newText": new]]]) { $1 }
        }
        snapshot("geo", turns: [turn("geo", "completed", started: 3000, ended: 2400),
                                ["id": "geo-1", "threadId": "geo", "index": 1, "status": "running", "startedAt": iso(90),
                                 "endedAt": NSNull(), "error": NSNull()]], items: [
            user("geo", "Research geohazard risk for the Little Rock–Sherwood parcels: subsidence, old gravel and bauxite mining, flood zones and karst. Check the state geological survey, ADEQ mining permits, county parcel records and local news, then write up what you found and what you could not reach, with sources.", at: 3000),
            says("geo", "geo-a1", "I'll start with the Arkansas Geological Survey and ADEQ, then the county records.", at: 2990),
            tool("geo", "geo-t1", name: "web_fetch", title: "Fetch geology.arkansas.gov/geohazards", started: 2985, ended: 2980),
            tool("geo", "geo-t2", name: "web_fetch", title: "Fetch adeq.state.ar.us/mining", started: 2979, ended: 2970),
            tool("geo", "geo-t3", title: "pdftotext minutes-2024-*.pdf", started: 2969, ended: 2900),
            diff("geo-d1", "notes.md", "# Notes\n", "# Notes\nAGS: land subsidence page\nADEQ: 2 permits near Kellogg\n", 2899),
            diff("geo-d2", "sources.md", "", "AGS\nADEQ\nPulaski County\n", 2898),
            diff("geo-d3", "report.md", "# Report\n", "# Report\n## A. Subsidence\n## F. Could not reach\n", 2897),
            diff("geo-d4", "parcels.csv", "id\n", "id\n12-001\n12-002\n12-003\n", 2896),
            tool("geo", "call-geo-scout", name: "task", title: "task", input: ["title": "parcel-scout", "task": "parcel-scout", "role": "fast_scout"],
                 output: "Agent thread geo-scout started in the background.", started: 2500, ended: 2499),
            says("geo", "geo-a2", table, at: 2400),
            second(user("geo", "Can you also check the 1888 Gazette clipping?", at: 90), "geo-u2"),
        ])
        snapshot("geo-scout", turns: [turn("geo-scout", "running", started: 2500)], items: [
            user("geo-scout", "parcel-scout", at: 2500), request("geo-scout", 1, at: 2490),
            tool("geo-scout", "geo-scout-t", name: "web_fetch", title: "Fetch Pulaski County plat images", status: "in_progress", started: 60, ended: nil),
        ])
        snapshot("pills", turns: [turn("pills", "completed", started: 900, ended: 700)], items: [
            user("pills", "fail fast on the Studio tool calls", at: 900),
            says("pills", "pills-a1", "Doing both: fail-fast on the Studio tool calls, and a BRIEF rewrite so the agents work off one shared branch.", at: 890),
            tool("pills", "pills-t1", name: "read_file", title: "Read BRIEF.md", started: 888, ended: 887),
            tool("pills", "pills-t2", name: "read_file", title: "Read studio.ts", started: 886, ended: 885),
            tool("pills", "pills-t3", title: "npm test", started: 884, ended: 860),
            tool("pills", "pills-t4", name: "write_file", title: "Write BRIEF.md", started: 858, ended: 857),
            tool("pills", "pills-t5", title: "studio-probe --id live", started: 856, ended: 850),
            says("pills", "pills-a2", "Tools verified: live ids answer in 0.1 s, a stale id fails in 0.04 s with exit 2.", at: 849),
            tool("pills", "pills-t6", title: "studio-probe --id stale", started: 848, ended: 846),
            tool("pills", "pills-t7", title: "git push origin main", status: "failed", output: "rejected", started: 845, ended: 841),
            says("pills", "pills-a3", "The push was rejected; origin moved. I'll rebase first.", at: 700),
        ])
        let question: [String: Any] = base("question_request", "harness-q", "harness").merging([
            "createdAt": iso(120), "requestId": "q1", "question": "Which parts of the iPhone app should the sketches cover?",
            "options": ["Home", "Chat screen", "Work view"], "answer": NSNull(), "expiresAt": iso(-3000), "multiple": true,
        ]) { $1 }
        let approval: [String: Any] = base("approval_request", "ship-ap", "ship").merging([
            "createdAt": iso(540), "requestId": "a1", "toolName": "bash", "tier": "exec", "title": "$ git push origin main",
            "content": [["type": "terminal", "command": "git push origin main", "output": "", "exitCode": NSNull()]],
            "decision": NSNull(), "expiresAt": iso(-3000),
        ]) { $1 }
        snapshot("harness", turns: [turn("harness", "running", started: 400)],
                 items: [user("harness", "ensure our orchestration practice promotes them working unified", at: 400), question],
                 questions: [question])
        snapshot("ship", turns: [turn("ship", "running", started: 600)], items: [user("ship", "push it", at: 600), approval], approvals: [approval])
        snapshot("source", turns: [turn("source", "running", started: 360)], items: [
            user("source", "speed up the source tab", at: 360),
            todo("source", [("x", "Profile the tab"), ("x", "Cache file stats"), ("x", "Batch git calls"), ("~", "Run web tests"),
                            (" ", "Fix regressions"), (" ", "Measure again"), (" ", "Write it up")], at: 200),
            tool("source", "source-npm", title: "npm test --workspace web", status: "in_progress", started: 90, ended: nil),
        ])
        let launch = { (child: String, title: String, role: String, at: Double, status: String) -> [String: Any] in
            tool("province", "call-\(child)", name: "task", title: "task", status: status,
                 input: ["title": title, "task": title, "role": role],
                 output: "Agent thread \(child) started in the background.", started: at, ended: status == "completed" ? at - 1 : nil)
        }
        snapshot("province", turns: [turn("province", "completed", started: 2500, ended: 2100)], items: [
            user("province", "set pompeii to its proper repo", at: 2500),
            says("province", "p-a1", "Moved this chat to Windows PC at D:/Projects/Pompeii. main is 11 ahead of origin; nothing committed.", at: 2490),
            tool("province", "p-t1", title: "git status", started: 2488, ended: 2487),
            tool("province", "p-t2", title: "git log --oneline -11", started: 2486, ended: 2484),
            tool("province", "p-t3", title: "git fetch origin", started: 2483, ended: 2470),
            tool("province", "p-t4", name: "edit_file", title: "Edit NpcCore/Patrol.luau", started: 2469, ended: 2468).merging(["content": [[
                "type": "diff", "path": "D:/Projects/Pompeii/NpcCore/Patrol.luau",
                "oldText": "local Patrol = {}\nPatrol.speed = 12\nreturn Patrol\n",
                "newText": "local Patrol = {}\nPatrol.speed = 14\nPatrol.recentre = true\nreturn Patrol\n",
            ]]]) { $1 },
            todo("province", [("x", "Merge lines, props, tavern into integration"), ("x", "Sync integration to Studio Edit"),
                              ("x", "Start batch2 Play"), ("~", "Run each handoff recipe, screenshot"),
                              (" ", "Write results R1 for 4 workers"), (" ", "Stop Play, merge pending handoffs"), (" ", "Push")], at: 2465),
            launch("legion", "legion-path", "builder", 2460, "in_progress"),
            launch("wall", "wall-guard", "builder", 2400, "in_progress"),
            launch("lines", "lines", "builder", 2300, "completed"),
            launch("coord", "coordinator", "plan", 2200, "completed"),
            says("province", "p-a2", "Integration is at 80d9663. Three handoffs are pending merge; I will push once you approve.", at: 2100),
        ])
        snapshot("legion", turns: [turn("legion", "running", started: 2460)], items: [
            user("legion", "legion-path", at: 2460), request("legion", 1, at: 2450), request("legion", 2, at: 1200),
            tool("legion", "call-route", name: "task", title: "task", status: "in_progress", input: ["task": "route-audit", "role": "fast_scout"],
                 output: "Agent thread route started in the background.", started: 120, ended: nil),
            todo("legion", [("x", "Read the snap probe"), ("~", "Re-centring routes from the snap probe"), (" ", "Verify in Play")], at: 700),
        ])
        snapshot("wall", turns: [turn("wall", "running", started: 2400)], items: [
            user("wall", "wall-guard", at: 2400), request("wall", 1, at: 2390),
            tool("wall", "wall-t", title: "Wall fight probe 3, reading the screenshot", status: "in_progress", started: 240, ended: nil),
        ])
        snapshot("route", turns: [turn("route", "running", started: 120)], items: [
            user("route", "route-audit", at: 120), tool("route", "route-t", name: "read_file", title: "Read audit_legion.luau", status: "in_progress", started: 30, ended: nil),
        ])
        snapshot("lines", turns: [turn("lines", "completed", started: 2300, ended: 300)], items: [
            user("lines", "lines", at: 2300), request("lines", 1, at: 2290), says("lines", "lines-a", "DONE.md written, 3 handoffs.", at: 300),
        ])
        snapshot("coord", turns: [turn("coord", "error", started: 2200, ended: 900, error: "model usage limit")], items: [
            user("coord", "coordinator", at: 2200), request("coord", 1, at: 2190),
        ])
    }

    private func snapshot(_ id: String, turns: [[String: Any]], items: [[String: Any]], approvals: [[String: Any]] = [], questions: [[String: Any]] = []) {
        guard let thread = threads.first(where: { $0["id"] as? String == id }) else { return }
        snapshots[id] = ["thread": thread, "turns": turns, "items": items, "pendingApprovals": approvals, "pendingQuestions": questions, "seq": 1]
    }

    func reply(_ method: String, _ params: [String: JSONValue]) throws -> Data {
        var object: [String: Any] = [:]
        switch method {
        case "hello": object = ["serverVersion": "fixture", "protocolVersion": ApolloProtocol.version, "plugins": [Any](), "seq": 1]
        case "subscribe": object = ["seq": 1]
        case "thread/list": object = ["threads": threads]
        case "thread/get": if case .string(let id)? = params["threadId"], let snapshot = snapshots[id] { object = snapshot }
        case "models/list": object = ["models": [Any]()]
        case "connections/list": object = ["connections": [Any]()]
        case "subagents/list": object = ["threads": [Any](), "failed_v1": ["coord"]]
        default: break
        }
        return try JSONSerialization.data(withJSONObject: object)
    }
}

private actor SnapshotSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: SnapshotCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: SnapshotCore) {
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
