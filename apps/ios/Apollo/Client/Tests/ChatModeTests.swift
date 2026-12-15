import Foundation
import Testing
@testable import Apollo

// Chat mode on iPhone: the thread surface on the wire, Home's Chat | Work filter (child lineage included), the params a
// Chat chat is created and moved to Work with, the folded tool-run lines and their words, and what a Chat thread hides.
// Fixtures follow the core's shapes (`packages/protocol`), as in HomeInboxTests.

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }
private func at(_ s: Int) -> String { String(format: "2026-11-16T10:%02d:%02d.000Z", s / 60, s % 60) }

/// `surface`: nil omits the field, as every chat from before Chat mode does.
private func thread(_ id: String, surface: String? = nil, parent: String? = nil, lineage: String? = nil, status: String = "idle",
                    title: String? = nil, updated: Int = 2) throws -> ChatThread {
    let kind = lineage ?? (parent == nil ? nil : "subagent")
    let side = surface.map { #","surface_v1":\#(json($0))"# } ?? ""
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":\#(json(title ?? "Chat \(id)")),"projectRoot":null,"projectLabel":null,"connectionId":"local","model":"m","mode":"normal","autonomy":"medium","status":"\#(status)","createdAt":"\#(at(1))","updatedAt":"\#(at(updated))","usage":null,"parentThreadId":\#(parent.map(json) ?? "null"),"lineageKind":\#(kind.map(json) ?? "null")\#(side)}"#)
}

private func item(_ body: String, id: String, turn: String = "t1") throws -> Item {
    try decode(Item.self, #"{"id":"\#(id)","threadId":"c","turnId":"\#(turn)",\#(body)}"#)
}
private func user(_ id: String, turn: String = "t1") throws -> Item {
    try item(#""kind":"user_message","text":"hi","attachments":null,"steered":null,"directive":null,"createdAt":"\#(at(2))""#, id: id, turn: turn)
}
private func says(_ id: String, turn: String = "t1") throws -> Item {
    try item(#""kind":"assistant_message","text":"Here you go.","complete":true,"attachments":null,"createdAt":"\#(at(6))""#, id: id, turn: turn)
}
private func thought(_ id: String, _ text: String = "Let me look that up.", complete: Bool = true) throws -> Item {
    try item(#""kind":"reasoning","text":\#(json(text)),"complete":\#(complete),"attachments":null"#, id: id)
}
private func tool(_ id: String, _ name: String, status: String = "completed", turn: String = "t1") throws -> Item {
    try item(#""kind":"tool_call","toolCallId":"tc-\#(id)","name":\#(json(name)),"title":\#(json(name)),"tier":"read","status":"\#(status)","input":{},"content":[],"output":"ok","error":null,"startedAt":"\#(at(3))","endedAt":"\#(at(4))""#, id: id, turn: turn)
}
private func call(_ name: String, status: String = "completed") throws -> ToolCall {
    guard case .tool(let call) = try tool("x-\(name)-\(status)", name, status: status) else { throw CancellationError() }
    return call
}
private func approval(_ id: String) throws -> Item {
    try item(#""kind":"approval_request","createdAt":"\#(at(5))","requestId":"r-\#(id)","toolName":"bash","tier":"exec","title":"$ ls","content":[],"decision":"allow_once","expiresAt":"\#(at(59))""#, id: id)
}
private func turn(_ id: String, _ status: String = "completed") throws -> Turn {
    try decode(Turn.self, #"{"id":"\#(id)","threadId":"c","index":0,"status":"\#(status)","startedAt":"\#(at(1))","endedAt":null,"error":null}"#)
}

private func ids(_ inbox: HomeInbox) -> [String] { (inbox.needsYou + inbox.working + inbox.recent).map(\.id).sorted() }

struct ChatModeTests {
    // MARK: Surface on the wire

    @Test func surfaceDecodesAndOmissionIsWork() throws {
        #expect(try thread("old").surface == .work)
        #expect(try thread("old").surface_v1 == nil)
        #expect(try thread("w", surface: "work").surface == .work)
        #expect(try thread("c", surface: "chat").surface == .chat)
        #expect(try thread("c", surface: "chat").isChat)
        // A side a newer core invents reads as Work, and a malformed one never drops the thread.
        #expect(try thread("n", surface: "lounge").surface == .work)
        let odd = try decode(ChatThread.self, #"{"id":"o","title":"","projectRoot":null,"projectLabel":null,"connectionId":"l","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":null,"updatedAt":"\#(at(1))","usage":null,"parentThreadId":null,"lineageKind":null,"surface_v1":7}"#)
        #expect(odd.surface == .work)
    }

    // MARK: Lineage and Home filtering

    @Test func agentsAndForksFollowTheirRootChat() throws {
        let threads = try [
            thread("chat", surface: "chat"),
            thread("kid", parent: "chat"),
            thread("grandkid", parent: "kid"),
            thread("fork", parent: "chat", lineage: "fork"),
            thread("work"),
            thread("workKid", surface: "chat", parent: "work"),
            thread("orphan", surface: "chat", parent: "missing"),
            thread("loopA", parent: "loopB"),
            thread("loopB", surface: "chat", parent: "loopA"),
        ]
        let byId = Dictionary(uniqueKeysWithValues: threads.map { ($0.id, $0) })
        func side(_ id: String) -> ThreadSurface { ChatMode.surface(of: byId[id]!, in: byId) }
        #expect(side("chat") == .chat)
        #expect(side("kid") == .chat)
        #expect(side("grandkid") == .chat)
        #expect(side("fork") == .chat)
        #expect(side("work") == .work)
        // The root decides, whatever a child's own field says.
        #expect(side("workKid") == .work)
        // A parent this phone has not listed ends the walk at the child.
        #expect(side("orphan") == .chat)
        // A cycle ends instead of spinning.
        #expect([ThreadSurface.chat, .work].contains(side("loopA")))
    }

    @Test func homeListsOnlyTheSelectedSide() throws {
        let threads = try [
            thread("chat", surface: "chat", title: "Dinner ideas"),
            thread("chatKid", parent: "chat", status: "waiting_approval"),
            thread("chatFork", parent: "chat", lineage: "fork", title: "Dinner ideas (fork)"),
            thread("legacy", title: "Dinner party repo"),
            thread("work", surface: "work", status: "running"),
            thread("workKid", parent: "work", status: "running"),
        ]
        let chat = HomeInbox.make(threads: threads, surface: .chat)
        #expect(ids(chat) == ["chat", "chatFork"])
        // The chat's agent waits on Alex, so the chat sits in Needs you on its own side only.
        #expect(chat.needsYou.map(\.id) == ["chat"])
        let work = HomeInbox.make(threads: threads, surface: .work)
        #expect(ids(work) == ["legacy", "work"])
        #expect(work.needsYou.isEmpty && work.working.map(\.id) == ["work"])
        // Search keeps to the side too.
        #expect(ids(HomeInbox.make(threads: threads, surface: .chat, query: "dinner")) == ["chat", "chatFork"])
        #expect(ids(HomeInbox.make(threads: threads, surface: .work, query: "dinner")) == ["legacy"])
        // No side: everything, as before.
        #expect(ids(HomeInbox.make(threads: threads)) == ["chat", "chatFork", "legacy", "work"])
    }

    @Test func savedSurfaceReadsOnlyKnownSides() throws {
        let defaults = try #require(UserDefaults(suiteName: "chat-mode-tests-\(UUID().uuidString)"))
        #expect(ChatMode.savedSurface(defaults) == .work)
        ChatMode.save(.chat, defaults)
        #expect(ChatMode.savedSurface(defaults) == .chat)
        #expect(defaults.string(forKey: ChatMode.surfaceKey) == "chat")
        defaults.set("lounge", forKey: ChatMode.surfaceKey)
        #expect(ChatMode.savedSurface(defaults) == .work)
    }

    // MARK: RPC params

    @Test func chatCreateSendsNoConnectionOrAccess() {
        let fallback = [ModelFallback(model: "codex/gpt-6-luna", thinking: .low)]
        let params = ChatMode.createParams(surface: .chat, connectionId: "pc", projectRoot: "D:/Projects/Apollo", model: "claude/fable",
                                           title: "Dinner ideas", thinking: .high, fallbackChain: fallback)
        #expect(params["connectionId"] == nil)
        #expect(params["autonomy"] == nil)
        #expect(params["surface_v1"] == .string("chat"))
        #expect(params["projectRoot"] == .null)
        #expect(params["model"] == .string("claude/fable"))
        #expect(params["thinking"] == .string("high"))
        #expect(params["title"] == .string("Dinner ideas"))
        #expect(params["autoTitle"] == .bool(true))
        #expect(params["fallbackChain_v1"] == .array([.object(["model": .string("codex/gpt-6-luna"), "thinking": .string("low")])]))
        #expect(Set(params.keys) == ["surface_v1", "projectRoot", "model", "thinking", "title", "autoTitle", "fallbackChain_v1"])
    }

    @Test func workCreateIsUnchanged() {
        let params = ChatMode.createParams(surface: .work, connectionId: "pc", projectRoot: "D:/Projects/Apollo", model: nil, title: "Fix it")
        #expect(params == [
            "connectionId": .string("pc"), "projectRoot": .string("D:/Projects/Apollo"), "title": .string("Fix it"), "autoTitle": .bool(true),
        ])
        #expect(ChatMode.createParams(surface: .work, connectionId: "pc", projectRoot: nil, model: "", title: "x")["projectRoot"] == .null)
    }

    @Test func moveToWorkIsOneWayWithTheChosenPlace() {
        #expect(ChatMode.moveToWorkFields(connectionId: "pc", projectRoot: "D:/Projects/Apollo") == [
            "surface_v1": .string("work"), "connectionId": .string("pc"), "projectRoot": .string("D:/Projects/Apollo"),
        ])
        // A computer with no project names the folder as null, never omitted (omitted keeps the old one).
        #expect(ChatMode.moveToWorkFields(connectionId: "mac", projectRoot: nil) == [
            "surface_v1": .string("work"), "connectionId": .string("mac"), "projectRoot": .null,
        ])
    }

    /// The access levels are the permission modes now (Desk): every level has its mode, in order.
    @Test func accessChoicesCoverEveryLevelInOrder() {
        #expect(PermissionMode.order.compactMap(\.autonomy) == Autonomy.allCases)
        #expect(PermissionMode.auto.label == "Auto" && PermissionMode.auto.autonomy == .medium)
        #expect(!PermissionMode.order.contains { $0.label == "Unrestricted" })
    }

    @Test func retiredUnrestrictedReadsAsFullAccess() throws {
        #expect(try decode([Autonomy].self, #"["max","high","bogus"]"#) == [.high, .high, .off])
    }

    @Test func approvalReasonIsOptionalAndDecodes() throws {
        let base = #""id":"i","createdAt":"t","threadId":"th","turnId":"u","requestId":"r","toolName":"bash","tier":"exec","title":"git commit","content":[],"decision":null,"expiresAt":"t""#
        #expect(try decode(ApprovalRequest.self, "{\(base)}").reason == nil)
        #expect(try decode(ApprovalRequest.self, #"{"# + base + #","reason":"Make a commit: “x”"}"#).reason == "Make a commit: “x”")
    }

    // MARK: Run summaries

    @Test func runSummariesReadLikeTheWeb() throws {
        func text(_ names: [String]) throws -> String { ChatRunSummary(try names.map { try call($0) }).text }
        #expect(try text(["web_search", "web_fetch", "WebFetch"]) == "Searched the web and read 2 pages")
        #expect(try text(["mcp__apollo__read_file", "Read", "view_image"]) == "Read 3 files")
        #expect(try text(["mcp__apollo__browser_open"]) == "Read 1 page")
        #expect(try text(["frobnicate", "frobnicate", "spline", "zap"]) == "Used 4 tools")
        // Other tools go last, whatever came first.
        #expect(try text(["frobnicate", "bash", "bash"]) == "Ran 2 commands and used 1 tool")
        #expect(try text(["web_search", "read_file", "bash", "edit_file", "write_file", "task"]) == "Searched the web, read 1 file, ran 1 command and 3 more")
        #expect(try text(["task", "task", "wait_subagent", "todo", "memory"]) == "Ran 2 agents, checked on agents, updated the checklist and 1 more")
        #expect(try text(["command_wait"]) == "Checked on a command")
        #expect(try text(["fal_image_generate", "image_generate"]) == "Made 2 images")
        #expect(try text([]) == "Used no tools")
    }

    @Test func runSummaryCountsRunningAndFailedCalls() throws {
        let summary = ChatRunSummary(try [call("bash", status: "failed"), call("bash", status: "denied"), call("read_file", status: "in_progress"), call("grep")])
        #expect(summary.text == "Ran 2 commands, read 1 file and searched files")
        #expect(summary.running)
        #expect(summary.failed == 2)
        #expect(!ChatRunSummary(try [call("grep"), call("grep", status: "failed")]).running)
    }

    // MARK: Folding

    @Test func chatFoldsToolsAndAgentsAndShowsReasoning() throws {
        let items = try [
            user("u1"), thought("r1"), tool("a", "web_search"), tool("b", "web_fetch"), tool("k", "task"), tool("c", "read_file"),
            says("m1"), approval("ap1"), thought("empty", "  "), tool("d", "bash"),
            user("u2", turn: "t2"), tool("e", "bash", turn: "t2"),
        ]
        let sections = TurnSection.build(items: items, turns: try [turn("t1"), turn("t2")], expired: [], openQuestions: [])
        // Work keeps its own fold: one run with the thought, the agent group at its launch.
        #expect(sections[0].parts.map(\.id) == ["u1", "run:r1", "agents:t1", "run:c", "m1", "run:ap1"])
        let chat = sections.map { $0.chatFolded() }
        // Reasoning shows on its own; tools and the agent group share one line until a message or request splits it;
        // an empty finished thought is dropped; a new turn starts a new line.
        #expect(chat[0].parts.map(\.id) == ["u1", "r1", "chatrun:a", "m1", "run:ap1", "chatrun:d"])
        #expect(chat[1].parts.map(\.id) == ["u2", "chatrun:e"])
        guard case .chatRun(let run) = chat[0].parts[2] else { Issue.record("expected a run line"); return }
        #expect(run.calls.map(\.id) == ["a", "b", "k", "c"])
        #expect(run.parts.map(\.id) == ["a", "b", "agents:t1", "c"])
        #expect(run.summary.text == "Searched the web, read 1 page, ran 1 agent and 1 more")
        guard case .thinking(let reasoning) = chat[0].parts[1] else { Issue.record("expected visible reasoning"); return }
        #expect(reasoning.text == "Let me look that up.")
        // The approval keeps its Work line.
        guard case .run(let request) = chat[0].parts[4], case .approval = request.steps.first else { Issue.record("expected the request line"); return }
    }

    @Test func chatRowsAnchorOnTheLastCallAndTrackWork() throws {
        let items = try [user("u1"), tool("a", "grep"), tool("b", "bash", status: "in_progress")]
        let sections = TurnSection.build(items: items, turns: try [turn("t1", "running")], expired: [], openQuestions: [])
        let chat = sections.map { $0.chatFolded() }
        // A call still running already shows the turn is working, so no extra working row.
        #expect(!chat[0].isWorking)
        let rows = TrajectoryRow.rows(chat)
        #expect(rows.map(\.id) == ["u1", "chatrun:a"])
        #expect(rows.last?.anchor == "b")
        #expect(rows.last?.live == true)
        // Once the calls finish and nothing else shows, the working row returns.
        let done = TurnSection.build(items: try [user("u1"), tool("a", "grep")], turns: try [turn("t1", "running")], expired: [], openQuestions: [])
        #expect(done[0].chatFolded().isWorking)
        // A thought still streaming counts as visible work.
        let thinking = TurnSection.build(items: try [user("u1"), thought("r1", "Hm", complete: false)], turns: try [turn("t1", "running")], expired: [], openQuestions: [])
        #expect(!thinking[0].chatFolded().isWorking)
    }

    // MARK: Chrome

    @Test func chatThreadsHideWorkChrome() throws {
        let chat = ThreadChrome(try thread("c", surface: "chat"))
        #expect(chat.foldsToolRuns && chat.moveToWork)
        #expect(!chat.workView && !chat.artifactsButton && !chat.changesRow && !chat.statusRow && !chat.workspaceLabel && !chat.workspaceSettings)
        for work in [ThreadChrome(try thread("w")), ThreadChrome(try thread("w", surface: "work")), ThreadChrome(nil)] {
            #expect(!work.foldsToolRuns && !work.moveToWork)
            #expect(work.workView && work.artifactsButton && work.changesRow && work.statusRow && work.workspaceLabel && work.workspaceSettings)
        }
    }
}

/// The store's side of the switch. Serialized: it writes the phone's saved side, which is restored afterwards.
@Suite(.serialized) @MainActor
struct ChatModeStoreTests {
    private func envelope(_ seq: Int, _ thread: ChatThread, json body: String) throws -> EventEnvelope {
        try decode(EventEnvelope.self, #"{"seq":\#(seq),"threadId":"\#(thread.id)","at":"\#(at(1))","event":{"type":"thread/created","thread":\#(body)}}"#)
    }

    private func withSavedSurface(_ body: () throws -> Void) rethrows {
        let saved = UserDefaults.standard.string(forKey: ChatMode.surfaceKey)
        defer {
            if let saved { UserDefaults.standard.set(saved, forKey: ChatMode.surfaceKey) }
            else { UserDefaults.standard.removeObject(forKey: ChatMode.surfaceKey) }
        }
        try body()
    }

    @Test func newChatsStartOnHomesSideAndAFolderMeansWork() {
        withSavedSurface {
            let store = ApolloStore(idToken: { "fixture" }, connect: { _ in fatalError("no socket in this test") })
            store.homeSurface = .chat
            #expect(UserDefaults.standard.string(forKey: ChatMode.surfaceKey) == "chat")
            store.startNewChat()
            #expect(store.draft.surface == .chat)
            store.startNewChat(in: ProjectRef(connectionId: "pc", path: "D:/Projects/Apollo", label: "Apollo"))
            #expect(store.draft.surface == .work)
            #expect(store.homeSurface == .work)
            store.homeSurface = .chat
            store.startNewChat()
            store.chooseProject(ProjectRef(connectionId: "pc", path: "D:/Projects/Pompeii", label: "Pompeii"))
            #expect(store.draft.surface == .work && store.homeSurface == .work)
            #expect(ApolloStore(idToken: { "fixture" }, connect: { _ in fatalError("no socket in this test") }).homeSurface == .work)
        }
    }

    @Test func openingAChatFollowsItsSide() throws {
        try withSavedSurface {
            let store = ApolloStore(idToken: { "fixture" }, connect: { _ in fatalError("no socket in this test") })
            let body = { (id: String, extra: String) in
                #"{"id":"\#(id)","title":"t","projectRoot":null,"projectLabel":null,"connectionId":"local","model":"m","mode":"normal","autonomy":"medium","status":"idle","createdAt":"\#(at(1))","updatedAt":"\#(at(2))","usage":null\#(extra)}"#
            }
            let chat = body("chat", #","surface_v1":"chat","parentThreadId":null,"lineageKind":null"#)
            let kid = body("kid", #","parentThreadId":"chat","lineageKind":"subagent""#)
            let work = body("work", #","parentThreadId":null,"lineageKind":null"#)
            for (seq, json) in [chat, kid, work].enumerated() {
                let thread = try decode(ChatThread.self, json)
                store.apply(try envelope(seq + 1, thread, json: json))
            }
            store.homeSurface = .work
            // A notification for the chat's agent opens it on the Chat side.
            store.followSurface(of: "kid")
            #expect(store.homeSurface == .chat)
            store.followSurface(of: "work")
            #expect(store.homeSurface == .work)
            // An unknown chat leaves the switch alone.
            store.followSurface(of: "missing")
            #expect(store.homeSurface == .work)
        }
    }
}
