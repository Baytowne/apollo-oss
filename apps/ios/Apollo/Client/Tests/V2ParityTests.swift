import Foundation
import Testing
@testable import Apollo

// Apollo v2 parity: turn checkpoints (protocol, live fold, Work rows), Work Home's Projects grouping, and the native
// tool-card presentation. Fixtures follow the core's shapes (`packages/protocol/src/index.ts`).

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func at(_ s: Int) -> String { String(format: "2026-10-10T10:%02d:%02d.000Z", s / 60, s % 60) }
private func json(_ s: String) -> String { String(data: try! JSONEncoder().encode(s), encoding: .utf8)! }

private var utc: Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC")!
    return calendar
}

// MARK: - Checkpoints

private func checkpointJSON(tree: String = "a1b2c3d4e5f6", restoredAt: String? = nil) -> String {
    let restored = restoredAt.map { #","restoredAt":"\#($0)""# } ?? ""
    return #"{"tree":"\#(tree)","head":"0123456789ab","branch":"main","capturedAt":"\#(at(5))","ref":"refs/apollo/checkpoints/t1/u0"\#(restored)}"#
}

private func turnJSON(_ index: Int, status: String = "completed", checkpoint: String? = nil) -> String {
    let cp = checkpoint.map { #","checkpoint":\#($0)"# } ?? ""
    return #"{"id":"u\#(index)","threadId":"t1","index":\#(index),"status":"\#(status)","startedAt":"\#(at(index))","endedAt":null,"error":null\#(cp)}"#
}

private func envelope(_ seq: Int, _ event: String) throws -> EventEnvelope {
    try decode(EventEnvelope.self, #"{"seq":\#(seq),"threadId":"t1","at":"\#(at(0))","event":\#(event)}"#)
}

private func snapshot(seq: Int, turns: [String], items: [String] = []) throws -> ThreadSnapshot {
    let thread = #"{"id":"t1","title":"Chat","projectRoot":"D:/Projects/apollo","projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"\#(at(0))","updatedAt":"\#(at(0))","usage":null}"#
    return try decode(ThreadSnapshot.self, #"{"thread":\#(thread),"turns":[\#(turns.joined(separator: ","))],"items":[\#(items.joined(separator: ","))],"pendingApprovals":[],"seq":\#(seq)}"#)
}

private func user(_ id: String, turn: String, _ text: String, source: String? = nil) -> String {
    let from = source.map { #","source":"\#($0)""# } ?? ""
    return #"{"kind":"user_message","id":"\#(id)","threadId":"t1","turnId":"\#(turn)","text":\#(json(text)),"attachments":null,"steered":null,"directive":null\#(from)}"#
}

@MainActor
struct CheckpointTests {
    @Test func turnsDecodeTheirCheckpointAndOlderTurnsHaveNone() throws {
        let turn = try decode(Turn.self, turnJSON(0, checkpoint: checkpointJSON()))
        #expect(turn.checkpoint == TurnCheckpoint(tree: "a1b2c3d4e5f6", head: "0123456789ab", branch: "main", capturedAt: at(5),
                                                  ref: "refs/apollo/checkpoints/t1/u0", restoredAt: nil))
        #expect(try decode(Turn.self, turnJSON(1)).checkpoint == nil)
        // The core sends null for a turn outside a Git project, and null head/branch on a detached or empty repository.
        let bare = try decode(Turn.self, turnJSON(2, checkpoint: "null"))
        #expect(bare.checkpoint == nil)
        let detached = try decode(TurnCheckpoint.self, #"{"tree":"t","head":null,"branch":null,"capturedAt":"\#(at(1))","ref":"r","restoredAt":null}"#)
        #expect(detached.head == nil && detached.branch == nil && detached.restoredAt == nil)
    }

    @Test func checkpointEventDecodesWithItsThread() throws {
        let event = try decode(ApolloEvent.self, #"{"type":"turn/checkpoint","threadId":"t1","turnId":"u0","checkpoint":\#(checkpointJSON())}"#)
        guard case .turnCheckpoint("t1", "u0", let checkpoint) = event else { Issue.record("event: \(event)"); return }
        #expect(checkpoint.tree == "a1b2c3d4e5f6")
        #expect(event.threadId == "t1")
    }

    @Test func liveCheckpointsUpdateTheirTurnInPlace() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot(seq: 1, turns: [turnJSON(0)]))
        let before = transcript.revision
        transcript.apply(try envelope(2, #"{"type":"turn/checkpoint","threadId":"t1","turnId":"u0","checkpoint":\#(checkpointJSON())}"#))
        #expect(transcript.turns.count == 1)
        #expect(transcript.turns[0].checkpoint?.tree == "a1b2c3d4e5f6")
        #expect(transcript.revision != before)
        // A turn payload without its checkpoint (turn/ended) keeps the folded one.
        transcript.apply(try envelope(3, #"{"type":"turn/ended","turn":\#(turnJSON(0))}"#))
        #expect(transcript.turns[0].checkpoint?.tree == "a1b2c3d4e5f6")
        // A restore re-sends the same checkpoint stamped restoredAt.
        transcript.apply(try envelope(4, #"{"type":"turn/checkpoint","threadId":"t1","turnId":"u0","checkpoint":\#(checkpointJSON(restoredAt: at(40)))}"#))
        #expect(transcript.turns[0].checkpoint?.restoredAt == at(40))
        // A checkpoint for a turn not held changes nothing and adds no turn.
        transcript.apply(try envelope(5, #"{"type":"turn/checkpoint","threadId":"t1","turnId":"elsewhere","checkpoint":\#(checkpointJSON())}"#))
        #expect(transcript.turns.map(\.id) == ["u0"])
    }

    @Test func checkpointEventsBufferedDuringLoadFoldAfterTheSnapshot() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        transcript.apply(try envelope(3, #"{"type":"turn/checkpoint","threadId":"t1","turnId":"u1","checkpoint":\#(checkpointJSON(tree: "ffff000"))}"#))
        transcript.applySnapshot(try snapshot(seq: 2, turns: [turnJSON(0), turnJSON(1, status: "running")]))
        #expect(transcript.turns.first { $0.id == "u1" }?.checkpoint?.tree == "ffff000")
    }

    @Test func rowsListNewestFirstWithTheOwnersPrompt() throws {
        let transcript = Transcript(threadId: "t1")
        transcript.beginLoad()
        let agentMessage = "[Agent message from \"Scout\" (id t2)]\nhello"
        transcript.applySnapshot(try snapshot(seq: 1, turns: [
            turnJSON(0, checkpoint: checkpointJSON(tree: "aaaaaaa111")),
            turnJSON(1),
            turnJSON(2, checkpoint: checkpointJSON(tree: "ccccccc333")),
        ], items: [
            user("m0", turn: "u0", "Fix   the\nlogin bug"),
            user("m2", turn: "u2", agentMessage, source: "chat_send"),
        ]))
        let rows = CheckpointRow.rows(turns: transcript.turns, items: transcript.items)
        #expect(rows.map(\.turnId) == ["u2", "u0"])
        #expect(rows.map(\.title) == ["Before Turn 3", "Before Turn 1"])
        #expect(rows.map(\.shortTree) == ["ccccccc", "aaaaaaa"])
        #expect(rows[1].prompt == "Fix the login bug")
        #expect(rows[1].shortHead == "0123456")
        #expect(rows[1].checkpoint.branch == "main")
    }

    @Test func promptsAreBoundedToOneLine() {
        let long = String(repeating: "word ", count: 60)
        let message = try! decode(Item.self, user("m", turn: "u0", long))
        let turn = try! decode(Turn.self, turnJSON(0, checkpoint: checkpointJSON()))
        let row = CheckpointRow.rows(turns: [turn], items: [message]).first
        #expect(row?.prompt?.count == CheckpointRow.promptLimit)
        #expect(row?.prompt?.hasSuffix("…") == true)
    }

    @Test func captureTimeReadsInTheOwnersCalendar() {
        let now = parseISODate(at(30))!
        let time = CheckpointRow.time(at(5), now: now, calendar: utc, locale: Locale(identifier: "en_US_POSIX"))
        // ICU may put a narrow no-break space before the day period.
        #expect(time?.replacingOccurrences(of: "\u{202F}", with: " ") == "today 10:00 AM")
        #expect(CheckpointRow.time("not a date", now: now) == nil)
    }

    @Test func previewAndRestoreRepliesDecode() throws {
        let preview = try decode(CheckpointPreview.self, #"{"tree":"abc","files":[{"path":"src/a.ts","status":"modified"},{"path":"new.txt","status":"added"},{"path":"gone.md","status":"deleted"}]}"#)
        #expect(preview.files.map { CheckpointFileStatus($0).letter } == ["M", "A", "D"])
        #expect(CheckpointFileStatus(CheckpointDiffFile(path: "x", status: "renamed")) == .other)
        let restore = try decode(CheckpointRestore.self, #"{"ok":true,"tree":"abc","backupTree":"bak","restored":["src/a.ts","gone.md"],"removed":["new.txt"]}"#)
        #expect(restore.backupTree == "bak")
        #expect(checkpointRestoreSummary(restore) == "2 restored, 1 removed")
        let noop = CheckpointRestore(ok: true, tree: "abc", backupTree: "bak", restored: [], removed: [])
        #expect(checkpointRestoreSummary(noop) == "Working tree already matched")
    }

    @Test func checkpointCallsNameTheTurnOrTheTree() {
        #expect(ApolloStore.checkpointParams(threadId: "t1", turnId: "u0", tree: nil) == ["threadId": .string("t1"), "turnId": .string("u0")])
        #expect(ApolloStore.checkpointParams(threadId: "t1", turnId: nil, tree: "bak") == ["threadId": .string("t1"), "tree": .string("bak")])
    }
}

// MARK: - Work Home projects

private func chat(_ id: String, status: String = "idle", project: String? = nil, label: String? = nil, connection: String = "conn-1",
                  pinned: Bool = false, updated: Int = 2, surface: String? = nil, parent: String? = nil) throws -> ChatThread {
    let root = project.map { json("D:/Projects/\($0)") } ?? "null"
    let side = surface.map { #","surface_v1":"\#($0)""# } ?? ""
    let lineage = parent == nil ? "null" : json("subagent")
    return try decode(ChatThread.self, #"{"id":"\#(id)","title":"Chat \#(id)","projectRoot":\#(root),"projectLabel":\#(label.map(json) ?? "null"),"connectionId":"\#(connection)","model":"m","mode":"normal","autonomy":"low","status":"\#(status)","createdAt":"\#(at(1))","updatedAt":"\#(at(updated))","usage":null,"parentThreadId":\#(parent.map(json) ?? "null"),"lineageKind":\#(lineage),"pinned":\#(pinned)\#(side)}"#)
}

private func home(_ threads: [ChatThread], surface: ThreadSurface = .work, query: String = "", grouping: WorkGrouping = .projects) -> HomeInbox {
    HomeInbox.make(threads: threads, surface: surface, query: query, grouping: grouping, now: parseISODate(at(30))!, calendar: utc,
                   locale: Locale(identifier: "en_US_POSIX"))
}

struct HomeProjectGroupingTests {
    @Test func workChatsGroupUnderProjectsByLatestActivity() throws {
        let threads = [
            try chat("old-apollo", project: "apollo", updated: 3),
            try chat("new-apollo", project: "apollo", updated: 20),
            try chat("pompeii", project: "pompeii", updated: 15),
            try chat("loose", updated: 25),
            try chat("pinned-apollo", project: "apollo", pinned: true, updated: 4),
        ]
        let inbox = home(threads)
        #expect(inbox.recent.isEmpty)
        // Projects by latest activity, then General (chats with no project) last, as on the desktop rail.
        #expect(inbox.projects.map(\.title) == ["apollo", "pompeii", "General"])
        #expect(inbox.projects.map(\.key) == ["conn-1:D:/Projects/apollo", "conn-1:D:/Projects/pompeii", HomeProjectGroup.noProject])
        // Inside a folder: pinned first, then newest, as Recent orders them.
        #expect(inbox.projects[0].rows.map(\.id) == ["pinned-apollo", "new-apollo", "old-apollo"])
        #expect(!inbox.isEmpty)
    }

    @Test func needsYouAndWorkingStayRankedAboveTheFolders() throws {
        let threads = [
            try chat("asking", status: "waiting_approval", project: "apollo", updated: 9),
            try chat("running", status: "running", project: "apollo", updated: 8),
            try chat("idle", project: "apollo", updated: 7),
        ]
        let inbox = home(threads)
        #expect(inbox.needsYou.map(\.id) == ["asking"])
        #expect(inbox.working.map(\.id) == ["running"])
        #expect(inbox.projects.count == 1)
        #expect(inbox.projects[0].rows.map(\.id) == ["idle"])
    }

    @Test func labelsNameTheFolderAndConnectionsKeepSameRootsApart() throws {
        let threads = [
            try chat("a", project: "site", label: "Website", updated: 5),
            try chat("b", project: "site", connection: "conn-2", updated: 6),
        ]
        let groups = home(threads).projects
        #expect(groups.map(\.title) == ["site", "Website"])
        #expect(groups.map(\.key) == ["conn-2:D:/Projects/site", "conn-1:D:/Projects/site"])
    }

    @Test func searchRecentModeAndTheChatSideStayFlat() throws {
        let threads = [
            try chat("a", project: "apollo", updated: 5),
            try chat("b", project: "pompeii", updated: 6),
            try chat("c", updated: 7, surface: "chat"),
        ]
        let searched = home(threads, query: "pompeii")
        #expect(searched.projects.isEmpty)
        #expect(searched.recent.map(\.id) == ["b"])
        let recent = home(threads, grouping: .recent)
        #expect(recent.projects.isEmpty)
        #expect(recent.recent.map(\.id) == ["b", "a"])
        let chatSide = home(threads, surface: .chat)
        #expect(chatSide.projects.isEmpty)
        #expect(chatSide.recent.map(\.id) == ["c"])
        // The unified Home (no side) folds Chat and Work together, the Chat thread under General.
        let unified = HomeInbox.make(threads: threads, surface: nil, grouping: .projects, now: parseISODate(at(30))!, calendar: utc,
                                     locale: Locale(identifier: "en_US_POSIX"))
        #expect(unified.recent.isEmpty)
        #expect(unified.projects.map(\.title) == ["pompeii", "apollo", "General"])
        #expect(unified.projects.last?.rows.map(\.id) == ["c"])
    }

    @Test func agentsNeverListInAFolder() throws {
        let threads = [
            try chat("root", project: "apollo", updated: 5),
            try chat("child", project: "apollo", updated: 9, parent: "root"),
        ]
        #expect(home(threads).projects.flatMap(\.rows).map(\.id) == ["root"])
    }

    @Test func groupingAndFoldedFoldersAreSaved() throws {
        let suite = "apollo.tests.grouping.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        // No saved choice: Recents (the drawer's default since the calm pass); a saved choice is kept either way.
        #expect(WorkGrouping.saved(defaults) == .recent)
        WorkGrouping.save(.projects, defaults)
        #expect(WorkGrouping.saved(defaults) == .projects)
        WorkGrouping.save(.recent, defaults)
        #expect(WorkGrouping.saved(defaults) == .recent)
        #expect(defaults.string(forKey: "apollo.ios.workGrouping") == "recent")
        #expect(WorkGrouping.savedCollapsed(defaults).isEmpty)
        WorkGrouping.saveCollapsed(["conn-1:D:/Projects/apollo", HomeProjectGroup.noProject], defaults)
        #expect(WorkGrouping.savedCollapsed(defaults) == ["conn-1:D:/Projects/apollo", HomeProjectGroup.noProject])
    }
}

// MARK: - Native tool cards

private func tool(_ name: String, input: String, content: String = "[]", output: String? = nil) throws -> ToolCall {
    let item = try decode(Item.self, #"{"kind":"tool_call","id":"c","threadId":"t","turnId":"u","name":"\#(name)","title":"\#(name)","tier":"read","status":"completed","input":\#(input),"content":\#(content),"output":\#(output.map(json) ?? "null"),"error":null}"#)
    guard case .tool(let call) = item else { throw CancellationError() }
    return call
}

struct ToolPresentationTests {
    @Test func toolNamesLoseTheirPrefixAndMapProviderNames() {
        #expect(canonicalToolName("mcp__apollo__read_file") == "read_file")
        #expect(canonicalToolName("Read") == "read_file")
        #expect(canonicalToolName("Edit") == "edit_file")
        #expect(canonicalToolName("Write") == "write_file")
        #expect(canonicalToolName("Bash") == "bash")
        #expect(canonicalToolName("shell") == "bash")
        #expect(canonicalToolName("LS") == "list_dir")
        #expect(canonicalToolName("memory") == "memory")
    }

    @Test func editsShowTheirDiffNotTheirInput() throws {
        // With diff content the card shows that content; the input is not repeated.
        let recorded = try tool("edit_file", input: #"{"path":"/src/a.swift","old_string":"a","new_string":"b"}"#,
                                content: #"[{"type":"diff","path":"/src/a.swift","oldText":"a\n","newText":"b\n"}]"#)
        let p = ToolPresentation(recorded)
        #expect(p.kind == .edit)
        #expect(p.header == "/src/a.swift")
        #expect(p.inputDiff == nil)
        #expect(p.params.isEmpty)
        // A provider's Edit without diff content still reads as a diff, from its own old and new text.
        let native = try tool("Edit", input: #"{"file_path":"/src/b.swift","old_string":"let a = 1","new_string":"let a = 2"}"#)
        #expect(ToolPresentation(native).inputDiff == ToolPresentation.InputDiff(path: "/src/b.swift", oldText: "let a = 1", newText: "let a = 2"))
    }

    @Test func writesShowTheWrittenText() throws {
        let call = try tool("write_file", input: #"{"path":"/notes.md","content":"Notes:\nhello"}"#)
        let p = ToolPresentation(call)
        #expect(p.kind == .edit)
        #expect(p.written == "Notes:\nhello")
        #expect(p.header == "/notes.md")
    }

    @Test func commandsShowADollarStripAndTheirSettingsAsChips() throws {
        let bash = try tool("bash", input: #"{"command":"npm test","cwd":"apps/web","description":"run tests"}"#,
                            content: #"[{"type":"terminal","command":"npm test","output":"ok","exitCode":0}]"#)
        let p = ToolPresentation(bash)
        #expect(p.kind == .command)
        #expect(p.header == "$ npm test")
        #expect(p.params == [ToolParam(key: "cwd", value: "apps/web")])
        let argv = try tool("shell", input: #"{"command":["git","status","--short"]}"#)
        #expect(ToolPresentation(argv).header == "$ git status --short")
        let script = try tool("command_start", input: #"{"script":{"interpreter":"python","source":"print(1)\nprint(2)"}}"#)
        #expect(ToolPresentation(script).header == "$ python print(1)")
        // No command in the input: the recorded terminal frame names it.
        let frameOnly = try tool("bash", input: "{}", content: #"[{"type":"terminal","command":"ls","output":"","exitCode":0}]"#)
        #expect(ToolPresentation(frameOnly).header == "$ ls")
    }

    @Test func longOutputKeepsItsLastLines() {
        let output = (1...250).map(String.init).joined(separator: "\n")
        let bounded = ToolPresentation.bounded(output, limit: 200)
        let lines = bounded.split(separator: "\n", omittingEmptySubsequences: false)
        #expect(lines.count == 201)
        #expect(lines.first == "… 50 earlier lines (Raw shows all)")
        #expect(lines[1] == "51")
        #expect(lines.last == "250")
        #expect(ToolPresentation.bounded("short") == "short")
    }

    @Test func readsShowTheirFileAndRange() throws {
        let call = try tool("read_file", input: #"{"path":"/src/a.swift","offset":12}"#,
                            content: #"[{"type":"text","text":"12\tlet a = 1\n13\tlet b = 2"}]"#)
        let p = ToolPresentation(call)
        #expect(p.kind == .read)
        #expect(p.header == "/src/a.swift:12–13")
        #expect(p.params.isEmpty)
    }

    @Test func searchesShowTheirPatternWhereAndFilters() throws {
        let grep = try tool("grep", input: #"{"pattern":"TODO","path":"src","glob":"*.ts","maxResults":50}"#)
        let p = ToolPresentation(grep)
        #expect(p.kind == .search)
        #expect(p.header == "“TODO” in src")
        #expect(p.params == [ToolParam(key: "glob", value: "*.ts"), ToolParam(key: "maxResults", value: "50")])
        let list = try tool("list_dir", input: #"{"path":"apps/ios"}"#)
        #expect(ToolPresentation(list).header == "apps/ios")
        #expect(ToolPresentation(list).kind == .search)
    }

    @Test func otherToolsShowBoundedOneLineChips() throws {
        let long = String(repeating: "x", count: 200)
        let call = try tool("memory", input: #"{"op":"remember","text":"line one\nline two","scope":null,"ids":["a","b"],"blob":"\#(long)"}"#)
        let p = ToolPresentation(call)
        #expect(p.kind == .generic)
        #expect(p.params.map(\.key) == ["blob", "ids", "op", "text"])
        #expect(p.params.first { $0.key == "text" }?.value == "line one ⏎ line two")
        #expect(p.params.first { $0.key == "ids" }?.value == #"["a","b"]"#)
        let blob = p.params.first { $0.key == "blob" }?.value
        #expect(blob?.count == ToolPresentation.chipLimit)
        #expect(blob?.hasSuffix("…") == true)
    }
}
