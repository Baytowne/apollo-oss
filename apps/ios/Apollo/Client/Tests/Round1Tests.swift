import Foundation
import Testing
@testable import Apollo

// Round-1 design decisions (11 Dec 2026, "all recommended"): the drawer's running rows say their step and checklist
// count, and the activity sheet's Connectors leaves out healthy built-in plugins.

@Suite struct Round1Tests {
    private func tool(_ thread: String, _ id: String, name: String, title: String, status: String) throws -> Item {
        try D2.decode(Item.self, [
            "kind": "tool_call", "id": id, "threadId": thread, "turnId": "\(thread)-0", "toolCallId": "tc-\(id)", "name": name, "title": title,
            "tier": "read", "status": status, "input": [String: Any](), "content": [Any](), "output": NSNull(), "error": NSNull(),
            "startedAt": D2.iso(30), "endedAt": status == "in_progress" ? NSNull() : D2.iso(29),
        ])
    }

    private func todo(_ thread: String, _ marks: [String]) throws -> Item {
        let done = marks.filter { $0 == "x" }.count
        let output = (["Todos (\(done)/\(marks.count) done):"] + marks.enumerated().map { "\($0.offset + 1). [\($0.element)] Step \($0.offset + 1)" }).joined(separator: "\n")
        return try D2.decode(Item.self, [
            "kind": "tool_call", "id": "\(thread)-todo", "threadId": thread, "turnId": "\(thread)-0", "toolCallId": "t", "name": "todo", "title": "todo",
            "tier": "read", "status": "completed", "input": [String: Any](), "content": [Any](), "output": output, "error": NSNull(),
            "startedAt": D2.iso(40), "endedAt": D2.iso(40),
        ])
    }

    private func runningTurn(_ thread: String) throws -> Turn {
        try D2.decode(Turn.self, D2.turn(thread, "\(thread)-0", index: 0, status: "running"))
    }

    @Test func aRunningSessionsDrawerRowShowsItsStepAndChecklistCount() throws {
        let threads = [try D2.decode(ChatThread.self, D2.thread("run", status: "running")),
                       try D2.decode(ChatThread.self, D2.thread("tool", status: "running")),
                       try D2.decode(ChatThread.self, D2.thread("idle"))]
        let states: [String: AgentTranscriptState] = [
            "run": AgentTranscriptState(items: [try todo("run", ["x", "x", "x", "~", " ", " ", " "])], turns: [try runningTurn("run")], loaded: true),
            "tool": AgentTranscriptState(items: [try tool("tool", "t1", name: "read_file", title: "Read Composer.swift", status: "in_progress")],
                                         turns: [try runningTurn("tool")], loaded: true),
        ]
        let inbox = HomeInbox.make(threads: threads, surface: nil) { states[$0] ?? AgentTranscriptState() }
        let subtitles = inbox.runningSubtitles
        #expect(subtitles["run"] == "Step 4 · 3 of 7 steps")
        // No checklist: the step alone, no count and no clock.
        #expect(subtitles["tool"] == "Read Composer.swift")
        #expect(subtitles["idle"] == nil)
        #expect(subtitles.values.allSatisfy { !$0.contains("min") && !$0.contains("left") })
    }

    @Test func connectorsListAddedPluginsAndAnyFailingOneButNotHealthyBuiltIns() throws {
        let plugins = try D2.decode([PluginSummary].self, [
            ["id": "model-anthropic", "state": "active", "error": NSNull(), "version": "1", "builtin": true],
            ["id": "model-openai", "state": "disabled", "error": NSNull(), "version": "1", "builtin": true],
            ["id": "model-relay", "state": "error", "error": "relay key missing", "version": "1", "builtin": true],
            ["id": "git-workspaces", "state": "active", "error": NSNull(), "version": "1"],
            ["id": "my-plugin", "state": "active", "error": NSNull(), "version": "0.1"],
        ])
        let visible = ConnectorsSnapshot.visible(plugins)
        #expect(visible.shown.map(\.id) == ["model-relay", "git-workspaces", "my-plugin"])
        #expect(visible.hidden == 2 && !visible.knowsOrigin)
        #expect(ConnectorsSnapshot.hiddenNote(2, knowsOrigin: false) == "2 built-in plugins not listed: all working.")
    }

    @Test func connectorsListOnlyThePluginsTheOwnerAddedOnOrOffAndAnyFailingOne() throws {
        let plugins = try D2.decode([PluginSummary].self, [
            ["id": "model-anthropic", "state": "active", "error": NSNull(), "version": "1", "builtin": true, "origin_v1": "core"],
            ["id": "model-relay", "state": "error", "error": "relay key missing", "version": "1", "builtin": true, "origin_v1": "core"],
            ["id": "git-workspaces", "state": "active", "error": NSNull(), "version": "1", "origin_v1": "bundled"],
            ["id": "phone-call", "state": "disabled", "error": NSNull(), "version": "1", "origin_v1": "bundled"],
            ["id": "my-plugin", "state": "active", "error": NSNull(), "version": "0.1", "origin_v1": "owner"],
            ["id": "my-off-plugin", "state": "disabled", "error": NSNull(), "version": "0.1", "origin_v1": "owner"],
        ])
        #expect(plugins[4].origin_v1 == "owner")
        let visible = ConnectorsSnapshot.visible(plugins)
        #expect(visible.shown.map(\.id) == ["model-relay", "my-plugin", "my-off-plugin"])
        #expect(visible.hidden == 3 && visible.knowsOrigin)
        #expect(ConnectorsSnapshot.hiddenNote(3, knowsOrigin: true) == "3 plugins that come with Apollo not listed.")
        #expect(ConnectorsSnapshot.hiddenNote(1, knowsOrigin: true) == "1 plugin that comes with Apollo not listed.")
    }
}
