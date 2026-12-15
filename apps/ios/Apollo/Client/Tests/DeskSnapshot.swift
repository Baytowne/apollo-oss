import SwiftUI
import Testing
import UIKit
@testable import Apollo

/// Draws Desk on iPhone from an in-memory core seeded with fixture sessions shaped like the prototype (variant 1), and
/// saves PNGs for a by-eye comparison: a running session, a docked question, the mode menu, the activity sheet, the
/// drawer with nested agents, a new session and dictation in progress. Off unless `APOLLO_DESK_SNAPSHOT` names an output
/// folder (pass it to xcodebuild as `TEST_RUNNER_APOLLO_DESK_SNAPSHOT`). With `APOLLO_DESK_HOLD` set, each screen also
/// stays on the simulator until `<name>.done` appears beside it, so `simctl io screenshot` can capture the real screen.
/// No network or owner data is used: every call is answered by the fixture below.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["APOLLO_DESK_SNAPSHOT"] != nil), .serialized) @MainActor
struct DeskSnapshot {
    @Test func drawsDesk() async throws {
        let folder = try #require(ProcessInfo.processInfo.environment["APOLLO_DESK_SNAPSHOT"])
        let core = DeskCore()
        let store = ApolloStore(idToken: { "fixture-token" }, connect: { _ in DeskSocket(core: core) })
        try store.setCoreURL("ws://127.0.0.1:1")
        let run = Task { await store.run() }
        defer { run.cancel() }
        for _ in 0..<300 where store.link != .online || store.threads.isEmpty || store.connections.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        try #require(store.link == .online)
        for _ in 0..<100 where store.activity.isEmpty { try await Task.sleep(for: .milliseconds(20)) }

        store.open("desk")
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }, store: store, folder: folder, name: "desk-running", wait: 4)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }, store: store, folder: folder, name: "desk-running-full", wait: 3, height: 2000)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, .progress), store: store, folder: folder,
                       name: "desk-running-open", wait: 4)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, .modeMenu), store: store, folder: folder, name: "desk-mode", wait: 3)
        // The activity sheet: details closed and nothing urgent; then opened; then a failing connector's notice, and
        // that notice's section opened (the `.connectors` focus is what tapping it does).
        core.failingConnector = false
        ActivityLayout.saveDetailsOpen(false)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, .activity), store: store, folder: folder, name: "desk-activity", wait: 4)
        ActivityLayout.saveDetailsOpen(true)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, .activity), store: store, folder: folder, name: "desk-activity-open", wait: 4)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, .activity), store: store, folder: folder,
                       name: "desk-activity-open-full", wait: 4, height: 1900)
        ActivityLayout.saveDetailsOpen(false)
        core.failingConnector = true
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, .activity), store: store, folder: folder, name: "desk-activity-urgent", wait: 4)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, [.activity, .connectors]), store: store, folder: folder,
                       name: "desk-activity-urgent-opened", wait: 4)
        ActivityLayout.saveDetailsOpen(false)
        try await draw(NavigationStack { ThreadScreen(threadId: "desk") }.environment(\.deskPreview, [.activity, .nested]), store: store, folder: folder,
                       name: "desk-activity-nested", wait: 4)

        let fake = SnapshotSpeech()
        let dictation = DictationController { fake }
        try await draw(NavigationStack { ThreadScreen(threadId: "desk", dictation: dictation) }, store: store, folder: folder, name: "desk-dictation", wait: 4) {
            dictation.pressDown(text: "")
            dictation.pressUp()
            for _ in 0..<100 where !dictation.machine.isListening { try? await Task.sleep(for: .milliseconds(20)) }
            fake.say()
        }
        dictation.cancel()

        // Send pressed while listening: the take is finishing and Send waits for the last words.
        let slow = SnapshotSpeech(holdEnd: true)
        let finishing = DictationController { slow }
        try await draw(NavigationStack { ThreadScreen(threadId: "desk", dictation: finishing) }, store: store, folder: folder, name: "desk-dictation-sending", wait: 4) {
            finishing.pressDown(text: "")
            finishing.pressUp()
            for _ in 0..<100 where !finishing.machine.isListening { try? await Task.sleep(for: .milliseconds(20)) }
            slow.say()
            finishing.finish(thenSend: {})
        }
        finishing.cancel()

        try await draw(SettingsView(), store: store, folder: folder, name: "desk-settings", wait: 3, height: 1900)

        store.open("harness")
        try await draw(NavigationStack { ThreadScreen(threadId: "harness") }, store: store, folder: folder, name: "desk-question", wait: 4)

        store.open("desk")
        UserDefaults.standard.removeObject(forKey: DeskDrawerState.allPinsKey)
        // No saved grouping: Recents. Then a saved By project choice.
        UserDefaults.standard.removeObject(forKey: WorkGrouping.defaultsKey)
        try await draw(DeskShell(drawerOpen: true), store: store, folder: folder, name: "desk-drawer", wait: 4)
        try await draw(DeskShell(drawerOpen: true), store: store, folder: folder, name: "desk-drawer-full", wait: 4, height: 1900)
        WorkGrouping.save(.projects)
        try await draw(DeskShell(drawerOpen: true), store: store, folder: folder, name: "desk-drawer-projects", wait: 4, height: 1900)
        UserDefaults.standard.removeObject(forKey: WorkGrouping.defaultsKey)
        UserDefaults.standard.set(true, forKey: DeskDrawerState.allPinsKey)
        try await draw(DeskShell(drawerOpen: true), store: store, folder: folder, name: "desk-drawer-all-pins", wait: 4, height: 1900)
        UserDefaults.standard.removeObject(forKey: DeskDrawerState.allPinsKey)

        UserDefaults.standard.removeObject(forKey: DeskDrawerState.lastSessionKey)
        store.startNewChat()
        try await draw(DeskShell(), store: store, folder: folder, name: "desk-new", wait: 3)
    }

    /// One summary per turn (variant A): a finished busy turn collapsed and with its card open, a turn with a failed call
    /// nothing retried and a failed agent, a running turn, and the collapsed line at the largest non-accessibility size.
    @Test func drawsTurnSummaries() async throws {
        let folder = try #require(ProcessInfo.processInfo.environment["APOLLO_DESK_SNAPSHOT"])
        let core = DeskCore(summaries: true)
        let store = ApolloStore(idToken: { "fixture-token" }, connect: { _ in DeskSocket(core: core) })
        try store.setCoreURL("ws://127.0.0.1:1")
        let run = Task { await store.run() }
        defer { run.cancel() }
        for _ in 0..<300 where store.link != .online || store.threads.isEmpty || store.connections.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
        try #require(store.link == .online)

        store.open("busy")
        try await draw(NavigationStack { ThreadScreen(threadId: "busy") }, store: store, folder: folder, name: "sum-finished", wait: 4)
        try await draw(NavigationStack { ThreadScreen(threadId: "busy") }.environment(\.deskPreview, .progress), store: store, folder: folder,
                       name: "sum-finished-open", wait: 4, height: 2300)
        try await draw(NavigationStack { ThreadScreen(threadId: "busy") }.environment(\.dynamicTypeSize, .xxxLarge), store: store, folder: folder,
                       name: "sum-finished-xxxl", wait: 4, height: 1400)
        store.open("broken")
        try await draw(NavigationStack { ThreadScreen(threadId: "broken") }, store: store, folder: folder, name: "sum-failures", wait: 4)
        store.open("live")
        try await draw(NavigationStack { ThreadScreen(threadId: "live") }, store: store, folder: folder, name: "sum-running", wait: 4)
        try await draw(NavigationStack { ThreadScreen(threadId: "live") }.environment(\.deskPreview, .progress), store: store, folder: folder,
                       name: "sum-running-open", wait: 4, height: 1500)
    }

    private func draw(_ view: some View, store: ApolloStore, folder: String, name: String, wait seconds: Double, height: CGFloat? = nil,
                      then act: (@MainActor () async -> Void)? = nil) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.effectiveGeometry.coordinateSpace.bounds
        if let height { window.frame.size.height = height }
        window.overrideUserInterfaceStyle = .dark
        window.rootViewController = UIHostingController(rootView: view.environment(store).preferredColorScheme(.dark).tint(Palette.primary))
        window.makeKeyAndVisible()
        try await Task.sleep(for: .seconds(seconds))
        if let act {
            await act()
            try await Task.sleep(for: .seconds(1.5))
        }
        let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in
            window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        try #require(image.pngData()).write(to: URL(fileURLWithPath: "\(folder)/\(name).png"))
        if ProcessInfo.processInfo.environment["APOLLO_DESK_HOLD"] != nil, height == nil {
            let ready = URL(fileURLWithPath: "\(folder)/\(name).ready")
            let done = URL(fileURLWithPath: "\(folder)/\(name).done")
            try Data().write(to: ready)
            for _ in 0..<150 where !FileManager.default.fileExists(atPath: done.path) { try await Task.sleep(for: .milliseconds(100)) }
        }
        window.isHidden = true
    }
}

/// Speaks the prototype's dictation phrase: settled words, then provisional ones, with some input level.
@MainActor private final class SnapshotSpeech: SpeechRecognizing {
    /// Finishing never ends on its own, so a screenshot can catch Send waiting for the last words.
    var holdEnd = false
    init(holdEnd: Bool = false) { self.holdEnd = holdEnd }
    private var heard: (@MainActor @Sendable (String, Bool) -> Void)?
    private var level: (@MainActor @Sendable (Float) -> Void)?
    private var ended: (@MainActor @Sendable (DictationFailure?) -> Void)?

    func start(heard: @escaping @MainActor @Sendable (String, Bool) -> Void, level: @escaping @MainActor @Sendable (Float) -> Void,
               ended: @escaping @MainActor @Sendable (DictationFailure?) -> Void) async throws {
        self.heard = heard
        self.level = level
        self.ended = ended
    }

    func say() {
        heard?("Also keep the mic on the right of the composer.", true)
        heard?("When I hold it my words should show up", false)
        for value: Float in [0.2, 0.5, 0.8, 0.6, 0.9, 0.4, 0.7, 0.3, 0.6, 0.85, 0.5, 0.35, 0.65, 0.45] { level?(value) }
    }

    func finish() async { if !holdEnd { ended?(nil) } }
    func cancel() async {}
}

// MARK: - Fixture core

private func iso(_ secondsAgo: Double) -> String {
    Date(timeIntervalSinceNow: -secondsAgo).ISO8601Format()
}

private func thread(_ id: String, _ title: String, status: String = "idle", project: String? = nil, parent: String? = nil, pinned: Bool = false,
                    pinOrder: Double? = nil, updated: Double = 60, connection: String = "pc", autonomy: String = "medium",
                    queue: [[String: Any]] = []) -> [String: Any] {
    var t: [String: Any] = [
        "id": id, "title": title, "connectionId": connection, "model": "claude/opus", "mode": "normal", "autonomy": autonomy,
        "status": status, "createdAt": iso(updated + 600), "updatedAt": iso(updated), "pinned": pinned, "queue": queue,
    ]
    t["projectRoot"] = project.map { "D:/Projects/\($0)" } ?? NSNull()
    t["projectLabel"] = project ?? NSNull()
    t["parentThreadId"] = parent ?? NSNull()
    t["lineageKind"] = parent == nil ? NSNull() : "subagent"
    t["usage"] = NSNull()
    if let pinOrder { t["pinOrder_v1"] = pinOrder }
    return t
}

private func base(_ kind: String, _ id: String, _ thread: String, turn: String? = nil) -> [String: Any] {
    ["kind": kind, "id": id, "threadId": thread, "turnId": turn ?? "\(thread)-0"]
}

private func user(_ thread: String, _ text: String, at: Double) -> [String: Any] {
    base("user_message", "\(thread)-u", thread).merging(["text": text, "createdAt": iso(at)]) { $1 }
}

private func says(_ thread: String, _ id: String, _ text: String, at: Double) -> [String: Any] {
    base("assistant_message", id, thread).merging(["text": text, "complete": true, "createdAt": iso(at)]) { $1 }
}

private func tool(_ thread: String, _ id: String, name: String = "bash", title: String, status: String = "completed",
                  input: [String: Any] = [:], output: String? = "ok", content: [[String: Any]] = [], started: Double, ended: Double?) -> [String: Any] {
    base("tool_call", id, thread).merging([
        "toolCallId": "tc-\(id)", "name": name, "title": title, "tier": "exec", "status": status, "input": input, "content": content,
        "output": output ?? NSNull(), "error": NSNull(), "startedAt": iso(started), "endedAt": ended.map(iso) ?? NSNull(),
    ]) { $1 }
}

private func todo(_ thread: String, _ rows: [(String, String)], at: Double) -> [String: Any] {
    let done = rows.filter { $0.0 == "x" }.count
    let output = (["Todos (\(done)/\(rows.count) done):"] + rows.enumerated().map { "\($0.offset + 1). [\($0.element.0)] \($0.element.1)" }).joined(separator: "\n")
    return tool(thread, "\(thread)-todo", name: "todo", title: "todo", output: output, started: at, ended: at)
}

private func request(_ thread: String, _ n: Int, at: Double, input: Double? = nil) -> [String: Any] {
    base("model_request", "\(thread)-req-\(n)", thread).merging([
        "model": "claude/opus", "startedAt": iso(at), "endedAt": iso(at - 2), "error": NSNull(),
        "inputTokens": input ?? NSNull(), "contextWindow": input == nil ? NSNull() : 200_000,
    ]) { $1 }
}

private func turn(_ thread: String, _ status: String, started: Double, ended: Double? = nil) -> [String: Any] {
    ["id": "\(thread)-0", "threadId": thread, "index": 0, "status": status, "startedAt": iso(started),
     "endedAt": ended.map(iso) ?? NSNull(), "error": NSNull()]
}

@MainActor private final class DeskCore {
    var threads: [[String: Any]]
    /// The roblox-studio MCP server reports an error (the activity sheet's urgent notice).
    var failingConnector = true
    var snapshots: [String: [String: Any]] = [:]

    init(summaries: Bool = false) {
        threads = [
            thread("desk", "Claude Code-style redesign", status: "running", project: "Apollo", updated: 20,
                   queue: [["id": "q1", "text": "Also check the drawer on the iPhone mini", "attachmentIds": NSNull()]]),
            thread("voice", "Voice dictation spike", status: "running", project: "Apollo", parent: "desk", updated: 15),
            thread("iphone", "iPhone composer", project: "Apollo", parent: "desk", updated: 200),
            // More agents than the activity sheet shows at once: a failed one, a grandchild and older finished ones.
            thread("speech-docs", "Read the Speech framework docs", status: "running", project: "Apollo", parent: "voice", updated: 12),
            thread("sheet-pass", "Activity sheet pass", status: "error", project: "Apollo", parent: "desk", updated: 300),
            thread("tokens", "Token audit", project: "Apollo", parent: "desk", updated: 400),
            thread("drawer-pass", "Drawer spacing pass", project: "Apollo", parent: "desk", updated: 900),
            thread("chips", "File chip colours", project: "Apollo", parent: "desk", updated: 1500),
            thread("waveform", "Waveform levels", project: "Apollo", parent: "desk", updated: 3000),
            thread("keys", "Hardware keyboard keys", project: "Apollo", parent: "desk", updated: 5000),
            thread("contrast", "Contrast check", project: "Apollo", parent: "desk", updated: 8000),
            thread("ring", "Context ring", project: "Apollo", parent: "desk", updated: 12_000),
            thread("legion", "Legion roster", project: "Pompeii", parent: "province", updated: 5200),
            // Eleven long-lived pins: a running one in its slot, an unread one, one needing the owner past the fifth (so
            // "Show 6 more" turns amber), and one without an order (it sorts last).
            thread("harness", "Harness edits", status: "waiting_approval", project: "Apollo", pinned: true, pinOrder: 6, updated: 120),
            thread("build", "Nightly build", status: "running", project: "Apollo", pinned: true, pinOrder: 1, updated: 30),
            thread("daily", "Daily notes", pinned: true, pinOrder: 4, updated: 20_000, connection: "mac"),
            thread("roadmap", "Pompeii roadmap", project: "Pompeii", pinned: true, pinOrder: 5, updated: 30_000),
            thread("server", "Home server", pinned: true, pinOrder: 7, updated: 40_000, connection: "mac"),
            thread("finance", "Finance", pinned: true, pinOrder: 8, updated: 50_000, connection: "mac"),
            thread("travel", "Travel plans", pinned: true, pinOrder: 9, updated: 60_000, connection: "mac"),
            thread("workouts", "Workout plan", pinned: true, updated: 70_000, connection: "mac"),
            thread("analytics", "Analytics completeness", project: "Apollo", updated: 3600),
            thread("secrets", "Approved browser secrets", project: "Apollo", pinned: true, pinOrder: 0, updated: 7200),
            thread("province", "Province", project: "Pompeii", pinned: true, pinOrder: 2, updated: 5000),
            thread("senate", "Senate voting bug scan", project: "Pompeii", updated: 90_000),
            thread("geo", "Geo Research", pinned: true, pinOrder: 3, updated: 9000, connection: "mac"),
            thread("dam", "Dam audit: Arkansas", updated: 200_000, connection: "mac"),
            // Enough unpinned sessions that Recents shows its first eight and "Show N more".
            thread("release", "Release notes for 0.1", project: "Apollo", updated: 10_000),
            thread("triage", "Bug triage", project: "Pompeii", updated: 14_000),
            thread("docs", "Docs pass", project: "Apollo", updated: 25_000),
            thread("icons", "Icon set", updated: 45_000, connection: "mac"),
            thread("push", "Push setup", project: "Apollo", updated: 110_000),
            thread("usage", "Usage chart", project: "Apollo", updated: 150_000),
            thread("fallback", "Fallback chain", project: "Apollo", updated: 250_000),
        ]
        let reply = """
        Claude Code's desktop look comes down to five choices, and Apollo can take all of them:

        - **Three panes.** Sessions grouped by folder on the left, the chat in the middle, and an activity panel on the right.
        - **A quiet chat.** Apollo's replies have no bubble, and tool work rolls up into one sentence you can open.
        - **A composer with a chin.** Model, effort, permission mode and context sit with the box, not inside the chat.
        - **Voice that types.** Hold the mic and your words stream into the box. Let go and they stay there to edit.
        - **Nested sessions.** Agents a session starts sit under it in the sidebar, each with its own transcript.
        """
        let launch = { (child: String, title: String, at: Double, status: String) -> [String: Any] in
            tool("desk", "call-\(child)", name: "task", title: "task", status: status, input: ["title": title, "task": title, "role": "builder"],
                 output: "Agent thread \(child) started in the background.", started: at, ended: status == "completed" ? at - 1 : nil)
        }
        snapshot("desk", turns: [turn("desk", "running", started: 640)], items: [
            user("desk", "redesign our mobile and desktop harness UI and really harness architecture. remake it closer to claude code: the layout, chat design, composer design and voice to text prompting", at: 640),
            request("desk", 1, at: 630, input: 118_000),
            tool("desk", "d-t1", title: "Get-AppxPackage *Claude*", started: 620, ended: 618),
            tool("desk", "d-t2", name: "read_file", title: "Read assets/v1/c6a992d55.css", started: 617, ended: 616),
            tool("desk", "d-t3", name: "grep", title: "Search en-US.json for “Press and hold”", started: 615, ended: 614),
            tool("desk", "d-t4", name: "read_file", title: "Read ion-dist.asar", started: 613, ended: 612),
            tool("desk", "d-t5", name: "view_image", title: "View claude-code-xqc-02-working.png", started: 611, ended: 610),
            says("desk", "d-a1", reply, at: 600),
            tool("desk", "d-w1", name: "write_file", title: "Write prototype.html", content: [[
                "type": "diff", "path": "D:/Projects/Apollo/docs/design/claude-code-desk/prototype.html", "oldText": "",
                "newText": "<!doctype html>\n<title>Desk</title>\n<main></main>\n",
            ]], started: 590, ended: 589),
            tool("desk", "d-w2", name: "edit_file", title: "Edit Composer.swift", content: [[
                "type": "diff", "path": "D:/Projects/Apollo/apps/ios/Apollo/Views/Composer.swift",
                "oldText": "let radius = 22\nlet send = true\n", "newText": "let radius = 24\nlet send = true\nlet mic = true\nlet row = true\n",
            ]], started: 588, ended: 587),
            launch("voice", "Voice dictation spike", 560, "in_progress"),
            launch("iphone", "iPhone composer", 550, "completed"),
            todo("desk", [("x", "Desktop shell, sidebar and activity panel"), ("~", "Composer, chin and dictation"),
                          (" ", "iPhone drawer and activity sheet"), (" ", "Flip through every variant before you see it")], at: 120),
        ])
        snapshot("voice", turns: [turn("voice", "running", started: 560)], items: [
            user("voice", "Voice dictation spike", at: 560), request("voice", 1, at: 550),
            tool("voice", "voice-t", name: "read_file", title: "Read Dictation.tsx", status: "in_progress", started: 30, ended: nil),
        ])
        snapshot("iphone", turns: [turn("iphone", "completed", started: 550, ended: 200)], items: [
            user("iphone", "iPhone composer", at: 550), request("iphone", 1, at: 540),
            says("iphone", "iphone-a", "The composer pins to the bottom, the mic sits on the right, and model and mode sit on a row inside the box.", at: 200),
        ])
        let question: [String: Any] = base("question_request", "harness-q", "harness").merging([
            "createdAt": iso(120), "requestId": "q1", "question": "Which parts of the iPhone app should the sketches cover?",
            "options": ["Drawer", "Chat screen", "Activity sheet"], "answer": NSNull(), "multiple": true,
        ]) { $1 }
        snapshot("harness", turns: [turn("harness", "running", started: 400)], items: [
            user("harness", "ensure our orchestration practice promotes them working unified", at: 400),
            tool("harness", "h-t1", name: "read_file", title: "Read AGENTS.md", started: 390, ended: 389),
            tool("harness", "h-t2", name: "grep", title: "Search packages for “orchestrate”", started: 388, ended: 387),
            says("harness", "h-a1", "Before I sketch anything, one question so the sketches cover what you use.", at: 380),
            question,
        ], questions: [question])
        if summaries { addSummaries() }
    }

    /// The prototype's turns for the turn summary: a busy finished turn, one with failures, one running.
    private func addSummaries() {
        threads += [
            thread("busy", "Desk polish batch", project: "Apollo", updated: 400),
            thread("broken", "Chat tests", project: "Apollo", updated: 500),
            thread("live", "Screenshots", status: "running", project: "Apollo", updated: 10),
        ]
        func diff(_ path: String, _ old: String, _ new: String) -> [[String: Any]] {
            [["type": "diff", "path": "D:/Projects/Apollo/apps/web/src/\(path)", "oldText": old, "newText": new]]
        }
        let lines = { (n: Int, tag: String) in (0..<n).map { "\(tag) \($0)" }.joined(separator: "\n") + "\n" }
        let agent = { (thread: String, id: String, title: String, status: String, output: String, at: Double) -> [String: Any] in
            tool(thread, id, name: "task", title: "task", status: status, input: ["title": title, "task": title, "role": "builder"],
                 output: output, started: at, ended: status == "in_progress" ? nil : at - 100)
        }
        snapshot("busy", turns: [turn("busy", "completed", started: 900, ended: 499)], items: [
            user("busy", "Run the approved polish batch: reply rhythm, contrast, the new session screen, icons and the composer field. Split the independent passes across agents.", at: 900),
            request("busy", 1, at: 899),
            says("busy", "b-intro", "I'll do the shared CSS, the new session screen and the icons myself, and split the three independent passes across agents.", at: 896),
            todo("busy", [("x", "Reply rhythm and contrast"), ("x", "New session screen and Fallback models"), ("x", "One 16 px icon set"),
                          ("x", "Composer field (agent failed)"), ("x", "Typecheck and chat tests")], at: 895),
            tool("busy", "b-r1", name: "read_file", title: "Read docs/design/claude-code-desk/SPEC.md", input: ["path": "docs/design/claude-code-desk/SPEC.md"], started: 894, ended: 893),
            tool("busy", "b-r2", name: "read_file", title: "Read apps/web/src/styles/desk.css", input: ["path": "apps/web/src/styles/desk.css"], started: 892, ended: 891),
            tool("busy", "b-r3", name: "read_file", title: "Read apps/web/src/views/Chat.tsx", input: ["path": "apps/web/src/views/Chat.tsx"], started: 890, ended: 889),
            tool("busy", "b-s1", name: "grep", title: "Search “reply-prose” in apps/web/src", input: ["pattern": "reply-prose"], started: 888, ended: 887),
            agent("busy", "b-g1", "Sidebar contrast pass", "completed", "Session names now use primary text.", 886),
            agent("busy", "b-g2", "Prose rhythm pass", "completed", "Replies are 15 px on 23 px lines.", 885),
            agent("busy", "b-g3", "Composer field pass", "failed", "Paused at its request budget after 3 failed edits to Composer.tsx.", 884),
            tool("busy", "b-e1", name: "edit_file", title: "Edit desk.css", input: ["path": "apps/web/src/styles/desk.css"],
                 content: diff("styles/desk.css", lines(40, "old"), lines(57, "new")), started: 860, ended: 859),
            tool("busy", "b-e2", name: "edit_file", title: "Edit Chat.tsx", input: ["path": "apps/web/src/views/Chat.tsx"],
                 content: diff("views/Chat.tsx", lines(9, "old"), lines(22, "new")), started: 840, ended: 839),
            tool("busy", "b-e3", name: "write_file", title: "Write NewSession.tsx", input: ["path": "apps/web/src/views/NewSession.tsx"],
                 content: diff("views/NewSession.tsx", "", lines(62, "new")), started: 800, ended: 799),
            tool("busy", "b-e4", name: "edit_file", title: "Edit icons.tsx", input: ["path": "apps/web/src/ui/icons.tsx"],
                 content: diff("ui/icons.tsx", lines(22, "old"), lines(40, "new")), started: 720, ended: 719),
            tool("busy", "b-c1", title: "npm run typecheck -w apps/web", status: "failed", input: ["command": "npm run typecheck -w apps/web"],
                 output: "NewSession.tsx:41 TS2322", started: 600, ended: 590),
            tool("busy", "b-e5", name: "edit_file", title: "Edit NewSession.tsx", input: ["path": "apps/web/src/views/NewSession.tsx"], started: 580, ended: 579),
            tool("busy", "b-c2", title: "npm run typecheck -w apps/web", input: ["command": "npm run typecheck -w apps/web"], started: 575, ended: 537),
            tool("busy", "b-c3", title: "node --test apps/web/dist/test/chat.test.js", input: ["command": "node --test apps/web/dist/test/chat.test.js"], started: 530, ended: 510),
            says("busy", "b-ans", "Four of the five items are in, typechecked, and the 24 chat tests pass.\n\n- **Reply rhythm.** Replies are 15 px on 23 px lines.\n- **Contrast.** Session names use primary text.\n- **Icons.** One 16 px stroke set.\n\n**Not done: the composer field.** Its agent stopped after three failed edits to `Composer.tsx`.", at: 499),
        ])
        snapshot("broken", turns: [turn("broken", "completed", started: 700, ended: 520)], items: [
            user("broken", "Run the chat tests and the iPhone build.", at: 700),
            says("broken", "k-intro", "Running both; an agent takes the iPhone build.", at: 698),
            tool("broken", "k-r1", name: "read_file", title: "Read package.json", input: ["path": "package.json"], started: 697, ended: 696),
            agent("broken", "k-g1", "iPhone build", "failed", "xcodebuild exited 65: no simulator named Desk iOS 16e.", 690),
            tool("broken", "k-c1", title: "node --test apps/web/dist/test/chat.test.js", status: "failed", input: ["command": "node --test apps/web/dist/test/chat.test.js"],
                 output: "2 of 24 tests failed", started: 600, ended: 560),
            says("broken", "k-ans", "Two chat tests fail and the iPhone build agent could not find its simulator.", at: 520),
        ])
        snapshot("live", turns: [turn("live", "running", started: 95)], items: [
            user("live", "Take the desktop and iPhone screenshots, then run the chat tests.", at: 95),
            says("live", "l-intro", "Building first. I'll take the desktop screenshots here while an agent takes the iPhone ones.", at: 93),
            todo("live", [("x", "Build the web app"), ("~", "Desktop screenshots"), ("~", "iPhone screenshots (agent)"), (" ", "Chat tests")], at: 92),
            tool("live", "l-c1", title: "npm run build -w apps/web", input: ["command": "npm run build -w apps/web"], started: 91, ended: 39),
            agent("live", "l-g1", "iPhone screenshots", "in_progress", "", 38),
            tool("live", "l-c2", title: "node scripts/shots.mjs --desktop", status: "in_progress", input: ["command": "node scripts/shots.mjs --desktop"],
                 started: 37, ended: nil),
        ])
    }

    private func snapshot(_ id: String, turns: [[String: Any]], items: [[String: Any]], questions: [[String: Any]] = []) {
        guard let thread = threads.first(where: { $0["id"] as? String == id }) else { return }
        snapshots[id] = ["thread": thread, "turns": turns, "items": items, "pendingApprovals": [Any](), "pendingQuestions": questions, "seq": 1]
    }

    func reply(_ method: String, _ params: [String: JSONValue]) throws -> Data {
        var object: [String: Any] = [:]
        switch method {
        case "hello": object = ["serverVersion": "fixture", "protocolVersion": ApolloProtocol.version, "plugins": [Any](), "seq": 1]
        case "subscribe": object = ["seq": 1]
        case "thread/list": object = ["threads": threads]
        case "thread/get": if case .string(let id)? = params["threadId"], let snapshot = snapshots[id] { object = snapshot }
        case "thread/activity":
            object = ["activity": [["threadId": "iphone", "readSeq": 1, "replySeq": 5, "status": "completed"],
                                   ["threadId": "desk", "readSeq": 1, "replySeq": 3, "status": "completed"],
                                   ["threadId": "geo", "readSeq": 1, "replySeq": 4, "status": "completed"],
                                   ["threadId": "contrast", "readSeq": 1, "replySeq": 2, "status": "completed"]]]
        case "thread/read":
            if case .string(let id)? = params["threadId"], case .int(let through)? = params["throughSeq"] {
                object = ["threadId": id, "readSeq": through, "replySeq": through, "status": "completed"]
            }
        case "thread/workspace":
            object = ["repositoryRoot": "D:/Projects/Apollo", "worktreePath": NSNull(), "branch": "master", "staged": 0, "unstaged": 3, "untracked": 1, "pr": NSNull()]
        case "settings/get":
            object = [
                "settings": ["disabledPlugins": [Any](), "defaultMode": "normal", "defaultAutonomy": "medium"],
                "plugins": [
                    ["id": "model-claude", "state": "active", "error": NSNull(), "version": "1.0.0", "title": "Claude"],
                    ["id": "hindsight-memory", "state": "active", "error": NSNull(), "version": "1.0.0", "title": "Hindsight memory"],
                    ["id": "subagent-redzone", "state": "active", "error": NSNull(), "version": "1.0.0", "title": "Redzone"],
                ],
                "mcpServers": [
                    ["name": "apollo", "transport": "stdio", "state": "ready", "error": NSNull()],
                    failingConnector ? ["name": "roblox-studio", "transport": "stdio", "state": "error", "error": "Studio is not running"]
                        : ["name": "roblox-studio", "transport": "stdio", "state": "ready", "error": NSNull()],
                ],
            ]
        case "models/list":
            object = ["models": [["id": "claude/opus", "displayName": "Opus 5.5", "provider": "claude", "contextWindow": 200_000, "thinkingLevels": ["low", "medium", "high", "max"]]],
                      "default": "claude/opus"]
        case "connections/list":
            object = ["connections": [
                ["id": "pc", "kind": "ssh", "name": "Windows PC", "settings": [String: Any](), "health": "ok", "lastError": NSNull()],
                ["id": "mac", "kind": "local", "name": "Mac mini", "settings": [String: Any](), "health": "ok", "lastError": NSNull()],
            ]]
        case "subagents/list": object = ["threads": [Any]()]
        default: break
        }
        return try JSONSerialization.data(withJSONObject: object)
    }
}

private actor DeskSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: DeskCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: DeskCore) {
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
