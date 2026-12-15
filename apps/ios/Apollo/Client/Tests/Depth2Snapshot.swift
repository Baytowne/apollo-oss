import SwiftUI
import Testing
import UIKit
@testable import Apollo

/// Draws Desk depth 2 on iPhone from the in-memory `Depth2Core`: the Worktree block with changes, the rewind sheet with
/// code available and without, the banner with Undo, the slash list with commands from all three sources, the Commands
/// screen and editor, the Instructions section and editor, and the new session's worktree toggle. Off unless
/// `APOLLO_DESK2_SNAPSHOT` names an output folder (`TEST_RUNNER_APOLLO_DESK2_SNAPSHOT`); with `APOLLO_DESK_HOLD` each
/// screen waits for `<name>.done` so `simctl io screenshot` can capture the real screen. No network or owner data.
@Suite(.enabled(if: ProcessInfo.processInfo.environment["APOLLO_DESK2_SNAPSHOT"] != nil), .serialized) @MainActor
struct Depth2Snapshot {
    @Test func drawsDepth2() async throws {
        let folder = try #require(ProcessInfo.processInfo.environment["APOLLO_DESK2_SNAPSHOT"])
        let only = ProcessInfo.processInfo.environment["APOLLO_DESK2_ONLY"].map { Set($0.split(separator: ",").map(String.init)) }
        let core = Depth2Fixtures.core()
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        try #require(store.link == .online)
        func shot(_ name: String, _ view: some View, wait: Double = 3, then act: (@MainActor () async -> Void)? = nil) async throws {
            guard only?.contains(name) ?? true else { return }
            try await draw(view, store: store, folder: folder, name: name, wait: wait, then: act)
        }

        store.open("wt")
        try await shot("d2-worktree", NavigationStack { ThreadScreen(threadId: "wt") }.environment(\.deskPreview, .activity), wait: 4)
        try await shot("d2-banner", NavigationStack { ThreadScreen(threadId: "wt") }, wait: 3)
        try await shot("d2-slash", NavigationStack { ThreadScreen(threadId: "wt") }.environment(\.deskPreviewDraft, "/re"), wait: 3)
        let opener = try Depth2Fixtures.message(core, "wt", "wt-u1")
        let later = try Depth2Fixtures.message(core, "wt", "wt-u2")
        try await shot("d2-rewind-code", Presenting(base: NavigationStack { ThreadScreen(threadId: "wt") }) {
            RewindSheet(threadId: "wt", message: opener) { _ in }
        }, wait: 4)
        try await shot("d2-rewind-nocode", Presenting(base: NavigationStack { ThreadScreen(threadId: "wt") }) {
            RewindSheet(threadId: "wt", message: later) { _ in }
        }, wait: 4)
        try await shot("d2-commands", NavigationStack { CommandsScreen(threadId: "wt") }, wait: 3)
        try await shot("d2-command-editor", NavigationStack { CommandEditor(threadId: "wt", name: "review", canProject: true) {} }, wait: 3)
        try await shot("d2-command-claude", NavigationStack { CommandEditor(threadId: "wt", name: "refactor", canProject: true) {} }, wait: 3)

        store.open("plain")
        try await shot("d2-instructions", NavigationStack { ThreadScreen(threadId: "plain") }.environment(\.deskPreview, .activity), wait: 4)
        let agents = try D2.decode(InstructionFile.self, D2.instruction("/work/apollo/AGENTS.md", size: 1640, chars: 1640))
        try await shot("d2-instruction-editor", InstructionEditor(threadId: "plain", target: InstructionTarget(file: agents, root: "/work/apollo")) {}, wait: 3)

        // Round 1: the drawer's running rows, Connectors with only added plugins and failing ones, Stop beside Send while typing.
        store.open("busy")
        try await shot("r1-drawer", DeskShell(drawerOpen: true), wait: 4)
        try await shot("r1-connectors", NavigationStack { ThreadScreen(threadId: "busy") }.environment(\.deskPreview, [.activity, .connectors]), wait: 4)
        try await shot("r1-stop", NavigationStack { ThreadScreen(threadId: "busy") }.environment(\.deskPreviewDraft, "Also check the iPhone mini"), wait: 3)

        store.startNewChat(in: ProjectRef(connectionId: "mac", path: "/work/apollo", label: "apollo"))
        store.draft.worktree = true
        try await shot("d2-new-worktree", DeskShell(), wait: 3)
    }

    private func draw(_ view: some View, store: ApolloStore, folder: String, name: String, wait seconds: Double,
                      then act: (@MainActor () async -> Void)? = nil) async throws {
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.effectiveGeometry.coordinateSpace.bounds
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
        if ProcessInfo.processInfo.environment["APOLLO_DESK_HOLD"] != nil {
            let ready = URL(fileURLWithPath: "\(folder)/\(name).ready")
            let done = URL(fileURLWithPath: "\(folder)/\(name).done")
            try Data().write(to: ready)
            for _ in 0..<150 where !FileManager.default.fileExists(atPath: done.path) { try await Task.sleep(for: .milliseconds(100)) }
        }
        window.rootViewController?.dismiss(animated: false)
        window.isHidden = true
    }
}

/// A screen with a sheet presented over it, as the app shows it.
private struct Presenting<Base: View, Sheet: View>: View {
    let base: Base
    @ViewBuilder let sheet: () -> Sheet
    @State private var shown = false

    var body: some View {
        base
            .sheet(isPresented: $shown) { sheet() }
            .task {
                try? await Task.sleep(for: .milliseconds(700))
                shown = true
            }
    }
}

@MainActor enum Depth2Fixtures {
    static func message(_ core: Depth2Core, _ thread: String, _ id: String) throws -> UserMessage {
        let items = core.snapshots[thread]?["items"] as? [[String: Any]] ?? []
        guard let object = items.first(where: { $0["id"] as? String == id }), case .user(let message) = try D2.decode(Item.self, object) else {
            throw CancellationError()
        }
        return message
    }

    static func core() -> Depth2Core {
        let core = Depth2Core()
        let review: [String: Any] = ["name": "review", "arguments": "Views/DeskDrawer.swift rows", "source": "project"]
        core.threads = [
            D2.thread("wt", title: "Drawer polish", worktree: D2.worktree(), lastRewind: D2.rewind(preview: "Give the drawer rows their checklist step back"), updated: 40),
            D2.thread("plain", title: "Instruction files", updated: 400),
            D2.thread("other", title: "Release notes 0.4", project: "/work/site", updated: 4000),
            D2.thread("busy", title: "Composer polish", status: "running", updated: 10),
            D2.thread("busy2", title: "Usage screen", status: "running", project: "/work/site", updated: 20),
        ]
        let todo: [String: Any] = [
            "kind": "tool_call", "id": "busy-todo", "threadId": "busy", "turnId": "busy-t1", "toolCallId": "t", "name": "todo", "title": "todo",
            "tier": "read", "status": "completed", "input": [String: Any](), "content": [Any](), "error": NSNull(), "startedAt": D2.iso(100), "endedAt": D2.iso(100),
            "output": "Todos (3/7 done):\n1. [x] Read the composer\n2. [x] Measure the row\n3. [x] Keep Stop visible\n4. [~] Run the composer tests\n5. [ ] Screenshot at 390 pt\n6. [ ] Check VoiceOver\n7. [ ] Commit",
        ]
        let reading: [String: Any] = [
            "kind": "tool_call", "id": "busy2-read", "threadId": "busy2", "turnId": "busy2-t1", "toolCallId": "t2", "name": "read_file", "title": "Read UsageScreen.swift",
            "tier": "read", "status": "in_progress", "input": [String: Any](), "content": [Any](), "output": NSNull(), "error": NSNull(), "startedAt": D2.iso(5), "endedAt": NSNull(),
        ]
        core.snapshots["busy"] = [
            "turns": [D2.turn("busy", "busy-t1", index: 0, status: "running")],
            "items": [D2.user("busy", "busy-u1", "Keep Stop visible while I type during a run.", turn: "busy-t1"), todo],
            "pendingApprovals": [Any](), "pendingQuestions": [Any](),
        ]
        core.snapshots["busy2"] = [
            "turns": [D2.turn("busy2", "busy2-t1", index: 0, status: "running")],
            "items": [D2.user("busy2", "busy2-u1", "Tidy the usage screen.", turn: "busy2-t1"), reading],
            "pendingApprovals": [Any](), "pendingQuestions": [Any](),
        ]
        core.replies["settings/get"] = { _ in
            ["settings": ["disabledPlugins": [Any](), "defaultMode": "normal", "defaultAutonomy": "medium"],
             "plugins": [
                ["id": "model-anthropic", "state": "active", "error": NSNull(), "version": "1", "title": "Claude API", "builtin": true, "origin_v1": "core"],
                ["id": "model-openai", "state": "disabled", "error": NSNull(), "version": "1", "title": "OpenAI", "builtin": true, "origin_v1": "core"],
                ["id": "model-relay", "state": "error", "error": "No relay key saved", "version": "1", "title": "Model relay", "builtin": true, "origin_v1": "core"],
                ["id": "git-workspaces", "state": "active", "error": NSNull(), "version": "1", "title": "Git workspaces", "origin_v1": "bundled"],
                ["id": "agent-tools", "state": "active", "error": NSNull(), "version": "1", "title": "Agent tools", "origin_v1": "bundled"],
                ["id": "roblox-tools", "state": "active", "error": NSNull(), "version": "0.3", "title": "Roblox tools", "origin_v1": "owner"],
                ["id": "my-notes", "state": "disabled", "error": NSNull(), "version": "0.1", "title": "My notes", "origin_v1": "owner"],
             ],
             "mcpServers": [
                ["name": "apollo", "transport": "stdio", "state": "ready", "error": NSNull()],
                ["name": "roblox-studio", "transport": "stdio", "state": "error", "error": "Studio is not running"],
             ]]
        }
        core.snapshots["wt"] = [
            "turns": [D2.turn("wt", "wt-t1", index: 0), D2.turn("wt", "wt-t2", index: 1)],
            "items": [
                D2.user("wt", "wt-u1", "Make the drawer rows taller and give every row a 44 point target.", turn: "wt-t1"),
                D2.says("wt", "wt-a1", "Done: rows are 44 pt now, with the title and its project on two lines. I changed `DeskDrawer.swift` and its test.", turn: "wt-t1"),
                D2.user("wt", "wt-u2", "Review Views/DeskDrawer.swift for bugs, missing tests and anything that breaks the Desk rules.\n\nFocus: rows", turn: "wt-t2", command: review),
                D2.says("wt", "wt-a2", "Two things worth fixing: the pinned rows skip the unread dot, and the search field has no VoiceOver label.", turn: "wt-t2"),
            ],
            "pendingApprovals": [Any](), "pendingQuestions": [Any](),
        ]
        core.snapshots["plain"] = [
            "turns": [D2.turn("plain", "p-t1", index: 0)],
            "items": [D2.user("plain", "p-u1", "Which instruction files does this project load?", turn: "p-t1"),
                      D2.says("plain", "p-a1", "Four load: the folder above's AGENTS.md, this project's AGENTS.md and .omp/RULES.md, and your profile's rules.", turn: "p-t1")],
            "pendingApprovals": [Any](), "pendingQuestions": [Any](),
        ]
        core.replies["thread/workspace"] = { params in
            params["threadId"]?.text == "wt"
                ? ["repositoryRoot": "/work/.apollo-worktrees/s1", "worktreePath": "/work/.apollo-worktrees/s1", "branch": "apollo/session-s1", "staged": 0, "unstaged": 5, "untracked": 0, "pr": NSNull()]
                : ["repositoryRoot": "/work/apollo", "worktreePath": NSNull(), "branch": "main", "staged": 0, "unstaged": 0, "untracked": 0, "pr": NSNull()]
        }
        core.replies["thread/worktree/status"] = { _ in
            D2.status(files: 5, added: 2, modified: 2, deleted: 1,
                      notes: ["The checkout's HEAD moved since base (4f2a9c1 → 7d1e0b2). Apply still writes only this session's changes."])
        }
        core.replies["thread/worktree/preview"] = { _ in
            ["worktree": D2.worktree(), "resultTree": "r3s", "state": "ready", "conflicts": [Any](), "excluded": [Any](), "sessionCommits": false,
             "blocked": [Any](), "notes": [Any](), "stat": " 5 files changed, 48 insertions(+), 12 deletions(-)",
             "files": [["path": "apps/ios/Apollo/Views/DeskDrawer.swift", "change": "modified", "parent": "unchanged"]]]
        }
        core.replies["thread/rewind/preview"] = { params in
            let base: [String: Any] = ["turnId": "wt-t1", "turnIndex": 0, "text": "", "attachments": [Any]()]
            if params["itemId"]?.text == "wt-u1" {
                return base.merging(["itemId": "wt-u1", "turnsRemoved": 2, "itemsRemoved": 14, "code": [
                    "available": true, "tree": "c0de",
                    "files": [["path": "apps/ios/Apollo/Views/DeskDrawer.swift", "status": "modified"], ["path": "apps/ios/Apollo/Client/DeskSessions.swift", "status": "modified"],
                              ["path": "apps/ios/Apollo/Client/Tests/DeskTests.swift", "status": "modified"], ["path": "apps/ios/Apollo/Views/DrawerRow.swift", "status": "deleted"]],
                ]]) { $1 }
            }
            return base.merging(["itemId": "wt-u2", "turnIndex": 1, "turnsRemoved": 1, "itemsRemoved": 6, "code": [
                "available": false,
                "reason": "Files changed since this session's last reply ended (apps/ios/Apollo/Views/DeskDrawer.swift); rewinding the code would overwrite those changes, so nothing was restored.",
            ]]) { $1 }
        }
        core.replies["commands/list"] = { params in
            if params["threadId"] == nil {
                return ["commands": [D2.command("release-notes", source: "personal", description: "Draft release notes from the commits since a tag", hint: "<tag>")],
                        "shadowed": [Any](), "errors": [Any]()]
            }
            return [
                "commands": [
                    D2.command("frontend:component", description: "Scaffold a SwiftUI component with its test", hint: "<Name>"),
                    D2.command("refactor", source: "claude-project", description: "Refactor for readability without changing behaviour", hint: "<path>", unsupported: ["allowed-tools", "model"]),
                    D2.command("release-notes", source: "personal", description: "Draft release notes from the commits since a tag", hint: "<tag>"),
                    D2.command("rename", description: "Rename a symbol everywhere"),
                    D2.command("review", description: "Review a file for bugs and missing tests", hint: "<file> [focus]", unsupported: ["model"]),
                ],
                "shadowed": [D2.command("review", source: "claude-project", description: "Claude Code's review")],
                "errors": [["path": "/work/apollo/.apollo/commands/huge.md", "error": "larger than 64 KB"]],
            ]
        }
        core.replies["commands/get"] = { params in
            if params["name"]?.text == "refactor" {
                return ["command": D2.command("refactor", source: "claude-project", description: "Refactor for readability without changing behaviour", hint: "<path>", unsupported: ["allowed-tools", "model"]),
                        "body": "Refactor $ARGUMENTS for readability. Keep behaviour the same and run the tests.", "raw": ""]
            }
            return ["command": D2.command("review", description: "Review a file for bugs and missing tests", hint: "<file> [focus]", unsupported: ["model"]),
                    "body": "Review $1 for bugs, missing tests and anything that breaks the Desk rules.\n\nFocus: $2", "raw": ""]
        }
        core.replies["instructions/list"] = { _ in
            ["budgetChars": 20000, "usedChars": 6120, "files": [
                D2.instruction("/work/AGENTS.md", scope: "ancestor", size: 2140, chars: 2140),
                D2.instruction("/work/apollo/AGENTS.md", size: 1640, chars: 1640),
                D2.instruction("/work/apollo/CLAUDE.md", kind: "claude", size: 1640, chars: 0, loaded: false, reason: "duplicate", duplicateOf: "/work/apollo/AGENTS.md", editable: false),
                D2.instruction("/work/apollo/.omp/RULES.md", size: 980, chars: 980),
                D2.instruction("/Users/bay/.apollo/knowledge/AGENTS.md", scope: "user", size: nil, chars: 1360, location: "core", editable: false),
            ]]
        }
        core.replies["instructions/read"] = { _ in
            ["path": "/work/apollo/AGENTS.md", "exists": true, "truncated": false, "text": """
            # Apollo

            - `packages/protocol/src/index.ts` and `packages/plugin-sdk/src/types.ts` are the contract; keep every consumer (core, web, desktop, iOS) in step.
            - Check desktop/web and iPhone separately. Never call a proposal, held build or mock-tested UI deployed or seen.
            - Preserve unrelated changes in this shared working tree; inspect files before editing.
            - A build or source sync is not a deployment; publishing and restarts keep their own authorization.

            Build: `npm run build`, `npm run typecheck`.
            """]
        }
        return core
    }
}
