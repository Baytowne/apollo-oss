import Foundation
import Testing
@testable import Apollo

// Desk depth 2 on iPhone: decoding the new optional fields, the worktree block, rewind, commands and instruction files.

@Suite struct Depth2DecodingTests {
    @Test func aThreadWithoutTheNewFieldsStillDecodes() throws {
        let thread = try D2.decode(ChatThread.self, D2.thread("t1"))
        #expect(thread.worktree_v1 == nil)
        #expect(thread.lastRewind_v1 == nil)
    }

    @Test func aThreadWithAWorktreeAndARewindDecodesBoth() throws {
        let applied: [String: Any] = ["resultTree": "abc", "at": D2.iso(10), "files": 3]
        let thread = try D2.decode(ChatThread.self, D2.thread("t1", worktree: D2.worktree(applied: applied), lastRewind: D2.rewind()))
        #expect(thread.worktree_v1?.branch == "apollo/session-s1")
        #expect(thread.worktree_v1?.applied?.files == 3)
        #expect(thread.projectRoot == "/work/.apollo-worktrees/s1")
        #expect(thread.lastRewind_v1?.mode == .both)
        #expect(thread.lastRewind_v1?.turnsRemoved == 2)
        #expect(thread.lastRewind_v1?.undoneAt == nil)
    }

    @Test func nullOrUnreadableNewFieldsReadAsNoneWithoutDroppingTheThread() throws {
        var object = D2.thread("t1")
        object["worktree_v1"] = NSNull()
        object["lastRewind_v1"] = NSNull()
        #expect(try D2.decode(ChatThread.self, object).worktree_v1 == nil)
        // A shape a newer core might send: never makes the thread (and its cards) vanish.
        object["worktree_v1"] = "somewhere"
        object["lastRewind_v1"] = ["id": 4]
        let thread = try D2.decode(ChatThread.self, object)
        #expect(thread.id == "t1" && thread.worktree_v1 == nil && thread.lastRewind_v1 == nil)
    }

    @Test func messagesAndQueuedMessagesCarryTheirCommandOrNone() throws {
        let command: [String: Any] = ["name": "review", "arguments": "src/a.ts", "source": "project"]
        let plain = try D2.decode(Item.self, D2.user("t1", "u1", "hello", turn: "x"))
        let sent = try D2.decode(Item.self, D2.user("t1", "u2", "Review src/a.ts carefully", turn: "x", command: command))
        guard case .user(let plainMessage) = plain, case .user(let commandMessage) = sent else { Issue.record("not user messages"); return }
        #expect(plainMessage.command_v1 == nil)
        #expect(commandMessage.command_v1 == SentCommand(name: "review", arguments: "src/a.ts", source: .project))
        #expect(commandMessage.text == "Review src/a.ts carefully")

        let queued = try D2.decode(QueuedMessage.self, ["id": "q1", "text": "Expanded", "command_v1": ["name": "a:b", "arguments": "", "source": "claude-project"], "createdAt": D2.iso(1)])
        let bare = try D2.decode(QueuedMessage.self, ["id": "q2", "text": "Plain", "createdAt": D2.iso(1)])
        #expect(queued.command_v1?.label == "/a:b")
        #expect(queued.command_v1?.source == .claudeProject)
        #expect(bare.command_v1 == nil)
        // An unknown source reads leniently instead of dropping the message.
        let future = try D2.decode(QueuedMessage.self, ["id": "q3", "text": "x", "command_v1": ["name": "n", "arguments": "", "source": "plugin-x"]])
        #expect(future.command_v1?.source == .personal)
    }

    @Test func aRewindPreviewDecodesBothCodeShapes() throws {
        let base: [String: Any] = ["itemId": "u1", "turnId": "t", "turnIndex": 1, "text": "Hi", "attachments": [Any](), "turnsRemoved": 3, "itemsRemoved": 41]
        var yes = base
        yes["code"] = ["available": true, "tree": "abc", "files": [["path": "a.ts", "status": "modified"]]]
        var no = base
        no["code"] = ["available": false, "reason": "No checkpoint."]
        #expect(try D2.decode(RewindPreview.self, yes).code.files.count == 1)
        let refused = try D2.decode(RewindPreview.self, no)
        #expect(refused.code.available == false && refused.code.reason == "No checkpoint." && refused.code.files.isEmpty)
    }
}

@Suite struct WorktreeBlockTests {
    private func thread(status: String = "idle", applied: Bool = false) throws -> ChatThread {
        let a: [String: Any]? = applied ? ["resultTree": "abc", "at": D2.iso(10), "files": 4] : nil
        return try D2.decode(ChatThread.self, D2.thread("t1", status: status, worktree: D2.worktree(applied: a)))
    }

    private func status(_ args: (files: Int, state: String, blocked: [String], unapplied: Bool) = (4, "ready", [], true)) throws -> WorktreeStatus {
        try D2.decode(WorktreeStatus.self, D2.status(files: args.files, state: args.state, blocked: args.blocked, unapplied: args.unapplied))
    }

    @Test func beforeTheStatusArrivesOnlyReviewAndRemoveRun() throws {
        let model = WorktreeBlockModel(thread: try thread(), status: nil)
        #expect(model.summary == "Checking changes…")
        #expect(model.blocked(.review) == nil && model.blocked(.remove) == nil)
        #expect(model.blocked(.apply) != nil)
        #expect(model.blocked(.undo) == "Nothing applied to undo.")
        // Unknown work counts as unapplied, so Remove asks before discarding.
        #expect(model.removeDiscards)
    }

    @Test func changesCanBeAppliedWhenIdleAndNothingBlocks() throws {
        let model = WorktreeBlockModel(thread: try thread(), status: try status())
        #expect(model.summary == "4 files changed")
        #expect(model.countsLabel == "1 added, 2 modified, 1 deleted")
        #expect(model.blocked(.apply) == nil)
        #expect(model.removeMessage.contains("refs/apollo/sessions/s1/discarded"))
    }

    @Test func aRunningSessionWaitsForEveryActionButReview() throws {
        let model = WorktreeBlockModel(thread: try thread(status: "running", applied: true), status: try status())
        for action in [WorktreeBlockModel.Action.apply, .undo, .remove] { #expect(model.blocked(action) == "Available when the run ends.") }
        #expect(model.blocked(.review) == nil)
    }

    @Test func theCoresBlockedReasonsAreWhatApplySays() throws {
        let model = WorktreeBlockModel(thread: try thread(), status: try status((4, "ready", ["The checkout changed a.ts since base."], true)))
        #expect(model.blocked(.apply) == "The checkout changed a.ts since base.")
    }

    @Test func appliedAndInterruptedStatesOfferUndo() throws {
        let done: [String: Any] = ["resultTree": "abc", "at": D2.iso(10), "files": 4]
        let applied = WorktreeBlockModel(thread: try thread(applied: true),
                                         status: try D2.decode(WorktreeStatus.self, D2.status(state: "applied", unapplied: false, worktree: D2.worktree(applied: done))))
        #expect(applied.stateLine == "Applied to the checkout (4 files).")
        #expect(applied.blocked(.undo) == nil)
        #expect(!applied.removeDiscards)
        let interrupted = WorktreeBlockModel(thread: try thread(), status: try status((4, "applying", [], true)))
        #expect(interrupted.blocked(.apply) == "Undo the interrupted apply first.")
        #expect(interrupted.blocked(.undo) == nil)
        let empty = WorktreeBlockModel(thread: try thread(), status: try status((0, "ready", [], false)))
        #expect(empty.summary == "No changes yet" && empty.blocked(.apply) == "Nothing to apply yet.")
    }

    @Test func resultsAreSaidInPlainWords() throws {
        let t = D2.thread("t1")
        let applied = try D2.decode(WorktreeApplied.self, ["status": "applied", "resultTree": "r", "written": ["a", "b"], "skippedSame": ["c"], "mismatched": ["d.ts"], "thread": t])
        #expect(WorktreeBlockModel.applied(applied) == "Applied 2 files to the checkout. Nothing was committed. 1 file already matched. Changed during the write, check by hand: d.ts.")
        let nothing = try D2.decode(WorktreeApplied.self, ["status": "nothing_to_apply", "resultTree": "r", "written": [Any](), "skippedSame": [Any](), "mismatched": [Any](), "thread": t])
        #expect(WorktreeBlockModel.applied(nothing).hasPrefix("Nothing to apply"))
        let removed = try D2.decode(WorktreeRemoved.self, ["worktree": "/w", "branchDeleted": true, "keptRefs": ["refs/apollo/sessions/s1/discarded"], "thread": t])
        #expect(WorktreeBlockModel.removed(removed) == "Worktree removed. The session works in /work/apollo again. The work stays recoverable as refs/apollo/sessions/s1/discarded.")
    }

    @Test func previewFilesSayHowTheyStandAgainstTheCheckout() throws {
        #expect(WorktreeBlockModel.describe(WorktreeFile(path: "a", change: "modified", parent: "drifted")) == "Modified · conflicts with the checkout")
        #expect(WorktreeBlockModel.describe(WorktreeFile(path: "a", change: "added", parent: "unchanged")) == "Added")
    }

    @Test func aWorktreeSessionListsWithItsProject() throws {
        let threads = [try D2.decode(ChatThread.self, D2.thread("wt", worktree: D2.worktree(), updated: 10)),
                       try D2.decode(ChatThread.self, D2.thread("plain", updated: 20))]
        #expect(threads[0].homeRoot == "/work/apollo" && threads[0].projectRoot == "/work/.apollo-worktrees/s1")
        let folders = DeskSessions.make(threads: threads, query: "", grouping: .projects) { _ in false }.folders
        #expect(folders.count == 1)
        #expect(folders.first?.place?.path == "/work/apollo")
    }

    @Test func theTopBarShowsTheWorktreeBranch() throws {
        #expect(sessionSubtitle(project: "apollo", branch: "apollo/session-s1", computer: "Mac mini") == "apollo · apollo/session-s1 · Mac mini")
        #expect(sessionSubtitle(project: "apollo", branch: nil, computer: "Mac mini") == "apollo · Mac mini")
    }

    @Test func newSessionsAskForAWorktreeOnlyInAProjectFolder() {
        let work = ChatMode.createParams(surface: .work, connectionId: "mac", projectRoot: "/work/apollo", model: nil, title: "x", worktree: true)
        #expect(work["worktree_v1"] == .bool(true))
        let noFolder = ChatMode.createParams(surface: .work, connectionId: "mac", projectRoot: nil, model: nil, title: "x", worktree: true)
        #expect(noFolder["worktree_v1"] == nil)
        let chat = ChatMode.createParams(surface: .chat, connectionId: nil, projectRoot: nil, model: nil, title: "x", worktree: true)
        #expect(chat["worktree_v1"] == nil)
        #expect(ChatMode.createParams(surface: .work, connectionId: "mac", projectRoot: "/p", model: nil, title: "x")["worktree_v1"] == nil)
    }

    @Test @MainActor func applyPassesThePreviewsResultTreeAndRemoveSendsDiscard() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1", worktree: D2.worktree())]
        core.replies["thread/worktree/apply"] = { _ in ["status": "applied", "resultTree": "tree-9", "written": ["a.ts"], "skippedSame": [Any](), "mismatched": [Any](), "thread": core.threads[0]] }
        core.replies["thread/worktree/remove"] = { _ in ["worktree": "/w", "branchDeleted": true, "keptRefs": [Any](), "thread": D2.thread("t1")] }
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        _ = try await store.applyWorktree("t1", resultTree: "tree-9")
        #expect(core.last("thread/worktree/apply")?["resultTree"] == .string("tree-9"))
        _ = try await store.removeWorktree("t1", discard: true)
        #expect(core.last("thread/worktree/remove")?["discard"] == .bool(true))
        // The answer's thread is folded at once: the session is back in its checkout.
        #expect(store.threads["t1"]?.worktree_v1 == nil)
        _ = try await store.removeWorktree("t1", discard: false)
        #expect(core.last("thread/worktree/remove")?["discard"] == nil)
    }
}

@Suite struct RewindTests {
    private func preview(available: Bool, files: Int = 4) throws -> RewindPreview {
        var code: [String: Any] = ["available": available]
        if available {
            code["tree"] = "abc"
            code["files"] = (0..<files).map { ["path": "f\($0).ts", "status": "modified"] }
        } else {
            code["reason"] = "Files changed since this session's last reply ended (a.ts); rewinding the code would overwrite those changes, so nothing was restored."
        }
        return try D2.decode(RewindPreview.self, ["itemId": "u1", "turnId": "t", "turnIndex": 1, "text": "Hi", "attachments": [Any](),
                                                  "turnsRemoved": 3, "itemsRemoved": 41, "code": code])
    }

    @Test func threeChoicesSayWhatEachDoesWithThePreviewsNumbers() throws {
        let choices = RewindChoice.choices(try preview(available: true))
        #expect(choices.map(\.mode) == [.both, .conversation, .code])
        #expect(choices.filter { !$0.enabled }.isEmpty)
        #expect(choices[0].detail == "Removes 3 turns and 41 items. Restores 4 files.")
        #expect(choices[1].detail == "Removes 3 turns and 41 items. Files stay as they are.")
        #expect(choices[2].detail == "Restores 4 files. The conversation stays.")
    }

    @Test func withoutCodeTheTwoCodeChoicesAreDisabledWithTheCoresReason() throws {
        let choices = RewindChoice.choices(try preview(available: false))
        #expect(!choices[0].enabled && !choices[2].enabled)
        #expect(choices[1].enabled)
        #expect(choices[0].detail == "Removes 3 turns and 41 items. Puts the files back.")
        #expect(choices[0].disabledReason?.hasPrefix("Files changed since this session's last reply ended") == true)
        #expect(choices[2].disabledReason == choices[0].disabledReason)
    }

    @Test func rewindIsOfferedOnTheOwnersOpeningMessagesOnly() throws {
        func message(_ steered: Bool, source: String? = nil) throws -> UserMessage {
            var object = D2.user("t1", "u1", "hi", turn: "x", steered: steered)
            if let source { object["source"] = source }
            guard case .user(let m) = try D2.decode(Item.self, object) else { throw CancellationError() }
            return m
        }
        #expect(RewindEntry.of(try message(false), busy: false) == .enabled)
        #expect(RewindEntry.of(try message(false), busy: true) == .disabled("Available when the run ends"))
        #expect(RewindEntry.of(try message(true), busy: false) == .hidden)
        #expect(RewindEntry.of(try message(false, source: "chat_send"), busy: false) == .hidden)
    }

    @Test func theBannerAndTheResultSayWhatHappened() throws {
        let summary = try D2.decode(RewindSummary.self, D2.rewind(preview: "Make the drawer rows taller and give every row a 44 point target please\nsecond line"))
        #expect(summary.bannerText == "Rewound to “Make the drawer rows taller and give every row…”")
        let done = try D2.decode(RewindDone.self, ["rewind": D2.rewind(), "text": "Make it taller", "attachments": [Any](), "thread": D2.thread("t1"),
                                                   "code": ["tree": "a", "backupTree": "b", "restored": ["a.ts", "b.ts"], "removed": [Any]()]])
        #expect(RewindChoice.done(done) == "Rewound 2 turns. Restored 2 files. Your message is back in the composer.")
    }

    @Test @MainActor func theOpenSessionStaysOpenAndReloadsAcrossDeletedThenCreated() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1"), D2.thread("other", title: "Other")]
        core.snapshots["t1"] = ["thread": core.threads[0], "turns": [D2.turn("t1", "turn-1", index: 0), D2.turn("t1", "turn-2", index: 1)],
                                "items": [D2.user("t1", "u1", "First", turn: "turn-1"), D2.says("t1", "a1", "One", turn: "turn-1"),
                                          D2.user("t1", "u2", "Second", turn: "turn-2"), D2.says("t1", "a2", "Two", turn: "turn-2")],
                                "pendingApprovals": [Any](), "pendingQuestions": [Any]()]
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        store.open("t1")
        await store.load("t1", latestTurns: 20)
        #expect(store.transcript(for: "t1").items.count == 4)
        let gets = core.count("thread/get")

        // The rewind re-sends the conversation: the core now holds only the first turn.
        core.threads[0] = D2.thread("t1", lastRewind: D2.rewind())
        core.snapshots["t1"]?["turns"] = [D2.turn("t1", "turn-1", index: 0)]
        core.snapshots["t1"]?["items"] = [D2.user("t1", "u1", "First", turn: "turn-1"), D2.says("t1", "a1", "One", turn: "turn-1")]
        try core.push(["type": "thread/deleted", "threadId": "t1"], threadId: "t1")
        try core.push(["type": "thread/created", "thread": core.threads[0]], threadId: "t1")

        #expect(try await d2Eventually { core.count("thread/get") > gets && store.transcript(for: "t1").phase == .ready })
        #expect(store.selection == "t1")
        #expect(store.threads["t1"]?.lastRewind_v1?.id == "r1")
        #expect(store.transcript(for: "t1").items.count == 2)
        // Long after the grace, still open.
        try await Task.sleep(for: store.redrawGrace + .milliseconds(200))
        #expect(store.selection == "t1")
    }

    @Test @MainActor func aRealDeleteStillClosesTheOpenSession() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1")]
        core.snapshots["t1"] = ["thread": core.threads[0], "turns": [Any](), "items": [Any](), "pendingApprovals": [Any]()]
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        store.redrawGrace = .milliseconds(100)
        store.open("t1")
        try core.push(["type": "thread/deleted", "threadId": "t1"], threadId: "t1")
        #expect(try await d2Eventually { store.threads["t1"] == nil })
        #expect(try await d2Eventually { store.selection == nil })
    }

    @Test @MainActor func aSessionNotOpenComesBackInTheListAfterItsReSend() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1"), D2.thread("t2")]
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        store.open("t2")
        try core.push(["type": "thread/deleted", "threadId": "t1"], threadId: "t1")
        try core.push(["type": "thread/created", "thread": D2.thread("t1")], threadId: "t1")
        #expect(try await d2Eventually { store.threads["t1"] != nil })
        #expect(store.selection == "t2")
    }

    @Test @MainActor func undoAsForkOpensTheRestoredSession() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1")]
        core.replies["thread/rewind/undo"] = { params in
            ["rewind": D2.rewind(undone: true), "thread": D2.thread("fork-1", title: "Drawer polish (before rewind)"), "code": NSNull()]
        }
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        store.open("t1")
        _ = try await store.undoRewind("t1", rewindId: "r1", asFork: true)
        #expect(core.last("thread/rewind/undo") == ["threadId": .string("t1"), "rewindId": .string("r1"), "asFork": .bool(true)])
        #expect(store.selection == "fork-1")
        #expect(store.threads["fork-1"] != nil)
    }
}

/// A decoded command, for suites that test the slash list and copying.
fileprivate func cmdInfo(_ name: String, source: String = "project", hint: String? = nil) throws -> CommandInfo {
    try D2.decode(CommandInfo.self, D2.command(name, source: source, hint: hint))
}

@Suite struct CommandTests {
    private func info(_ name: String, source: String = "project", hint: String? = nil) throws -> CommandInfo {
        try D2.decode(CommandInfo.self, D2.command(name, source: source, hint: hint))
    }

    @Test func theSlashListHoldsBuiltInsAndCommandFilesWithClashesMarked() throws {
        let commands = [try info("review"), try info("frontend:component", source: "personal"), try info("plan", source: "claude-project")]
        let all = SlashEntry.filter("", commands: commands)
        #expect(all.count == SlashCommand.all.count + 3)
        let plan = SlashEntry.filter("plan", commands: commands)
        #expect(plan.first == .builtin(SlashCommand.all.first { $0.name == "plan" }!))
        #expect(plan.contains(.custom(commands[2], shadowedBy: "plan")))
        #expect(SlashEntry.filter("front", commands: commands) == [.custom(commands[1], shadowedBy: nil)])
        // A namespaced name keeps the list open while it is typed.
        #expect(SlashCommand.query("/frontend:comp") == "frontend:comp")
        #expect(SlashCommand.query("/frontend:comp ") == nil)
    }

    @Test func sendingACommandLineRunsItWithTheTextAfterTheName() throws {
        let commands = [try info("review", hint: "<file>"), try info("frontend:component")]
        let run = try #require(CommandInvocation.parse("  /review src/a.ts  \"the drawer\" ", commands: commands))
        #expect(run == CommandInvocation(name: "review", arguments: "src/a.ts  \"the drawer\""))
        #expect(run.params(threadId: "t1", attachmentIds: ["att-1"]) == [
            "threadId": .string("t1"), "name": .string("review"), "arguments": .string("src/a.ts  \"the drawer\""), "attachmentIds": .array([.string("att-1")]),
        ])
        #expect(CommandInvocation.parse("/frontend:component", commands: commands)?.params(threadId: "t1", attachmentIds: []) == [
            "threadId": .string("t1"), "name": .string("frontend:component"),
        ])
        // A built-in wins; an unknown name or a path is an ordinary message.
        #expect(CommandInvocation.parse("/plan", commands: [try info("plan")]) == nil)
        #expect(CommandInvocation.parse("/nope x", commands: commands) == nil)
        #expect(CommandInvocation.parse("/Users/x/file", commands: commands) == nil)
    }

    @Test func theChipShowsNameAndArguments() {
        #expect(SentCommand(name: "review", arguments: "src/a.ts", source: .project).label == "/review src/a.ts")
        #expect(SentCommand(name: "a:b", arguments: "", source: .claudePersonal).label == "/a:b")
        #expect(CommandSource.claudePersonal.label == "Claude Code")
    }

    @Test @MainActor func runCommandSendsCommandRun() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1", status: "running")]
        core.replies["thread/command/run"] = { _ in ["turnId": NSNull(), "queued": ["id": "q1", "text": "Expanded", "command_v1": ["name": "review", "arguments": "a.ts", "source": "project"]], "text": "Expanded"] }
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        let ran = try await store.runCommand("t1", CommandInvocation(name: "review", arguments: "a.ts"))
        #expect(ran.queued?.command_v1?.label == "/review a.ts")
        #expect(core.last("thread/command/run") == ["threadId": .string("t1"), "name": .string("review"), "arguments": .string("a.ts")])
    }

    @Test func unsupportedKeysArePlainWarnings() {
        #expect(unsupportedWarning("model") == "model: is ignored: Apollo can't switch the model for one message.")
        #expect(unsupportedWarning("shell lines (!`…`)").hasPrefix("Shell lines"))
        #expect(unsupportedWarning("color") == "color: is ignored: Apollo doesn't use it.")
    }

    @Test func theScreenGroupsBySourceAndNamesWhatIsHidden() throws {
        let list = try D2.decode(CommandList.self, [
            "commands": [D2.command("review"), D2.command("deploy", source: "personal"), D2.command("lint", source: "claude-personal")],
            "shadowed": [D2.command("review", source: "claude-project")],
            "errors": [["path": "/work/apollo/.apollo/commands/bad.md", "error": "larger than 64 KB"]],
        ])
        let groups = CommandGroups(list)
        #expect(groups.groups.map(\.source) == [.project, .personal, .claudePersonal])
        #expect(groups.shadowed.first?.winner?.source == .project)
    }
}

@Suite struct CommandEditorTests {
    private func detail(_ name: String, source: String) throws -> CommandDetail {
        try D2.decode(CommandDetail.self, ["command": D2.command(name, source: source, description: "Reviews a file", hint: "<file>"),
                                           "body": "Review $1 for bugs.", "raw": "---\ndescription: Reviews a file\n---\nReview $1 for bugs."])
    }

    @Test func aNewCommandSavesWithoutPreviousName() {
        var draft = CommandDraft()
        draft.name = "review"
        draft.scope = .project
        draft.body = "Review $ARGUMENTS"
        #expect(draft.canSave)
        let params = draft.saveParams(threadId: "t1")
        #expect(params["previousName"] == nil)
        #expect(params["scope"] == .string("project") && params["name"] == .string("review") && params["threadId"] == .string("t1"))
        #expect(draft.deleteParams(threadId: "t1") == nil)
    }

    @Test func renamingInTheSameScopePassesPreviousName() throws {
        var draft = CommandDraft(try detail("review", source: "project"))
        #expect(draft.original?.name == "review" && draft.scope == .project)
        draft.name = "code:review"
        #expect(draft.saveParams(threadId: "t1")["previousName"] == .string("review"))
        #expect(draft.moveDelete(threadId: "t1") == nil)
        // Saving under the same name is not a rename.
        draft.name = "review"
        #expect(draft.saveParams(threadId: "t1")["previousName"] == nil)
    }

    @Test func movingBetweenScopesSavesAnewThenDeletesTheOld() throws {
        var draft = CommandDraft(try detail("review", source: "project"))
        draft.scope = .personal
        #expect(draft.saveParams(threadId: "t1")["previousName"] == nil)
        #expect(draft.moveDelete(threadId: "t1") == ["scope": .string("project"), "name": .string("review"), "threadId": .string("t1")])
    }

    @Test func deleteNamesTheOpenedCommandAndScope() throws {
        let draft = CommandDraft(try detail("deploy", source: "personal"))
        #expect(draft.deleteParams(threadId: nil) == ["scope": .string("personal"), "name": .string("deploy")])
    }

    @Test func namesFollowTheCoresRule() {
        var draft = CommandDraft()
        draft.body = "x"
        for good in ["review", "frontend:component", "a.b-c_d", "a:b:c:d"] {
            draft.name = good
            #expect(draft.nameProblem == nil, "\(good)")
        }
        for bad in ["", "-x", "a b", "a:b:c:d:e", "x.md", "a::b", "a/b"] {
            draft.name = bad
            #expect(draft.nameProblem != nil, "\(bad)")
        }
        draft.name = "ok"
        draft.body = "  \n"
        #expect(!draft.canSave)
    }

    @Test func claudeCodeCommandsOpenReadOnlyAndCopyAsApollos() throws {
        let claude = try detail("lint", source: "claude-project")
        #expect(!claude.command.editable)
        #expect(CommandDraft(claude).original == nil)
        let copy = CommandDraft.copy(claude, scope: .project)
        #expect(copy.saveParams(threadId: "t1") == [
            "threadId": .string("t1"), "scope": .string("project"), "name": .string("lint"), "body": .string("Review $1 for bugs."),
            "description": .string("Reviews a file"), "argumentHint": .string("<file>"),
        ])
    }

    @Test func hiddenCommandsAreListedAfterTheWinnersAndOnlyOpen() throws {
        let commands = [try cmdInfo("ship"), try cmdInfo("standup", source: "personal")]
        let hidden = [try cmdInfo("ship", source: "claude-project"), try cmdInfo("standup", source: "claude-personal")]
        let all = SlashEntry.filter("shi", commands: commands, shadowed: hidden)
        #expect(all == [SlashEntry.custom(commands[0], shadowedBy: nil), SlashEntry.hidden(hidden[0], winner: commands[0])])
        #expect(Set(SlashEntry.filter("", commands: commands, shadowed: hidden).map(\.id)).count == SlashCommand.all.count + 4)
        // Typing the name runs the winner: a hidden command is never an invocation of its own.
        #expect(CommandInvocation.parse("/ship a.ts", commands: commands) == CommandInvocation(name: "ship", arguments: "a.ts"))
    }

    @Test func theScopeIsTheSessionElseThePickedFolderElsePersonal() {
        #expect(commandScopeParams(threadId: "t1", where: CommandWhere(connectionId: "c1", projectRoot: "/r")) == ["threadId": .string("t1")])
        #expect(commandScopeParams(threadId: nil, where: CommandWhere(connectionId: "c1", projectRoot: "/r")) == ["connectionId": .string("c1"), "projectRoot": .string("/r")])
        #expect(commandScopeParams(threadId: nil, where: CommandWhere(connectionId: "c1", projectRoot: nil)) == ["connectionId": .string("c1")])
        #expect(commandScopeParams(threadId: nil, where: nil) == [:])
    }

    @Test func copyingNeverReplacesTheOwnersOwnAndCanTakeAnotherName() throws {
        let taken = [try cmdInfo("review"), try cmdInfo("review", source: "claude-project")]
        #expect(CommandDraft.copyClash("review", scope: .project, taken: taken) == "Not copied: a project command named /review already exists. Change the name to copy it under another one.")
        #expect(CommandDraft.copyClash("review", scope: .personal, taken: taken) == nil)
        #expect(CommandDraft.copyClash("review:claude", scope: .project, taken: taken) == nil)
        let copy = CommandDraft.copy(try detail("review", source: "claude-project"), scope: .project, as: " review:claude ")
        #expect(copy.saveParams(threadId: "t1")["name"] == .string("review:claude"))
    }

    @Test @MainActor func aHiddenCommandIsFetchedByItsSourceAndThePickedFolderIsListed() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1")]
        core.replies["commands/get"] = { params in ["command": D2.command(params["name"]?.text ?? "", source: params["source"]?.text ?? "project"), "body": "b", "raw": "b"] }
        core.replies["commands/list"] = { _ in ["commands": [D2.command("review")], "shadowed": [D2.command("review", source: "claude-project")], "errors": []] }
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        let hidden = try await store.command("review", threadId: "t1", source: .claudeProject)
        #expect(hidden.command.source == .claudeProject)
        #expect(core.last("commands/get") == ["threadId": .string("t1"), "name": .string("review"), "source": .string("claude-project")])
        let place = CommandWhere(connectionId: "c1", projectRoot: "/work/apollo")
        let list = try await store.commands(nil, where: place)
        #expect(list.shadowed.map(\.source) == [.claudeProject])
        #expect(core.last("commands/list") == ["connectionId": .string("c1"), "projectRoot": .string("/work/apollo")])
        _ = try await store.command("review", threadId: nil, source: .claudeProject, where: place)
        #expect(core.last("commands/get") == ["connectionId": .string("c1"), "projectRoot": .string("/work/apollo"), "name": .string("review"), "source": .string("claude-project")])
        // Without a source or a place, as before.
        _ = try await store.command("review", threadId: nil)
        #expect(core.last("commands/get") == ["name": .string("review")])
    }

    @Test @MainActor func saveRenameAndDeleteReachTheCore() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1")]
        core.replies["commands/save"] = { params in ["command": D2.command(params["name"]?.text ?? "", source: params["scope"]?.text ?? "project")] }
        core.replies["commands/delete"] = { _ in ["ok": true, "path": "/x.md"] }
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        var draft = CommandDraft(try detail("review", source: "project"))
        draft.name = "check"
        let saved = try await store.saveCommand(draft, threadId: "t1")
        #expect(saved.name == "check")
        #expect(core.last("commands/save")?["previousName"] == .string("review"))
        #expect(core.count("commands/delete") == 0)
        draft = CommandDraft(try detail("review", source: "project"))
        draft.scope = .personal
        _ = try await store.saveCommand(draft, threadId: "t1")
        #expect(core.last("commands/delete") == ["scope": .string("project"), "name": .string("review"), "threadId": .string("t1")])
        try await store.deleteCommand(CommandDraft(try detail("deploy", source: "personal")), threadId: nil)
        #expect(core.last("commands/delete") == ["scope": .string("personal"), "name": .string("deploy")])
    }
}

@Suite struct InstructionsTests {
    private func list(_ files: [[String: Any]], used: Int = 4210, budget: Int = 20000) throws -> InstructionList {
        try D2.decode(InstructionList.self, ["files": files, "budgetChars": budget, "usedChars": used])
    }

    @Test func eachFileSaysItsScopeAndWhetherItLoaded() throws {
        let l = try list([
            D2.instruction("/work/AGENTS.md", scope: "ancestor"),
            D2.instruction("/work/apollo/AGENTS.md"),
            D2.instruction("/work/apollo/CLAUDE.md", kind: "claude", loaded: false, reason: "duplicate", duplicateOf: "/work/apollo/AGENTS.md", editable: false),
            D2.instruction("/work/apollo/docs/RULES.md", scope: "import", truncated: true),
            D2.instruction("/work/apollo/.omp/RULES.md", loaded: false, reason: "budget"),
            D2.instruction("/core/rules/AGENTS.md", scope: "user", location: "core", editable: false),
        ])
        let root = "/work/apollo"
        #expect(l.files.map { relativePath($0.path, to: root) } == ["/work/AGENTS.md", "AGENTS.md", "CLAUDE.md", "docs/RULES.md", ".omp/RULES.md", "/core/rules/AGENTS.md"])
        #expect(l.files.map(\.scopeLabel) == ["Folder above", "Project", "Project · Claude Code", "Imported by @path", "Project", "Your profile"])
        #expect(l.files[1].statusLabel(root: root) == "Loaded · 1,200 chars")
        #expect(l.files[2].statusLabel(root: root) == "Same as AGENTS.md")
        #expect(l.files[3].statusLabel(root: root) == "Truncated to 1,200 chars")
        #expect(l.files[4].statusLabel(root: root) == "Not loaded: over the budget")
        #expect(l.budgetLabel == "4,210 of 20,000 characters")
        #expect(!l.needsAgents(projectRoot: root))
    }

    @Test func aProjectWithoutAgentsOffersToCreateIt() throws {
        let l = try list([D2.instruction("/work/apollo/CLAUDE.md", kind: "claude", editable: false)])
        #expect(l.needsAgents(projectRoot: "/work/apollo"))
        #expect(!l.needsAgents(projectRoot: nil))
        // Windows paths compare without case and either slash.
        let windows = try list([D2.instruction("D:/Projects/Apollo/AGENTS.md")])
        #expect(!windows.needsAgents(projectRoot: "d:\\projects\\Apollo"))
    }

    @Test func readOnlyFilesSayWhy() throws {
        let files = try list([
            D2.instruction("/work/apollo/CLAUDE.md", kind: "claude", editable: false),
            D2.instruction("/core/rules/AGENTS.md", scope: "user", location: "core", editable: false),
            D2.instruction("/work/apollo/AGENTS.md"),
        ]).files
        #expect(InstructionTarget(file: files[0], root: "/work/apollo").readOnlyReason == "Claude Code's file, read here for compatibility.")
        #expect(InstructionTarget(file: files[1], root: "/work/apollo").readOnlyReason?.contains("imports from your profile") == true)
        let editable = InstructionTarget(file: files[2], root: "/work/apollo")
        #expect(editable.editable && editable.readOnlyReason == nil && editable.title == "AGENTS.md")
        #expect(InstructionTarget(createAgentsIn: "/work/apollo").path == nil)
    }

    @Test func theCoresReadOnlyReasonWinsAndItsAbsenceStillDecodes() throws {
        var claude = D2.instruction("/work/apollo/.claude/CLAUDE.md", kind: "claude", editable: false)
        claude["readOnlyReason_v1"] = "This is Claude Code's file. Apollo reads it for compatibility but never edits it."
        let files = try list([claude, D2.instruction("/work/apollo/CLAUDE.md", kind: "claude", editable: false)]).files
        #expect(files[0].readOnlyReason_v1 == "This is Claude Code's file. Apollo reads it for compatibility but never edits it.")
        #expect(InstructionTarget(file: files[0], root: "/work/apollo").readOnlyReason == "This is Claude Code's file. Apollo reads it for compatibility but never edits it.")
        // An older core sends no reason: the field is nil and the file still opens read-only with the app's own words.
        #expect(files[1].readOnlyReason_v1 == nil)
        #expect(InstructionTarget(file: files[1], root: "/work/apollo").readOnlyReason == "Claude Code's file, read here for compatibility.")
        #expect(!InstructionTarget(file: files[1], root: "/work/apollo").editable)
    }

    @Test @MainActor func creatingAgentsSavesWithoutAPathAndSavingAFileNamesIt() async throws {
        let core = Depth2Core()
        core.threads = [D2.thread("t1")]
        core.replies["instructions/save"] = { params in
            ["path": params["path"]?.text ?? "/work/apollo/AGENTS.md", "created": params["path"] == nil, "size": 12, "note": "Saved. Applies from the next message."]
        }
        core.replies["instructions/read"] = { _ in ["path": "/work/apollo/AGENTS.md", "text": "", "exists": false, "truncated": false] }
        let (store, run) = try await depth2Store(core)
        defer { run.cancel() }
        let read = try await store.readInstruction("t1", path: nil)
        #expect(!read.exists && core.last("instructions/read") == ["threadId": .string("t1")])
        let created = try await store.saveInstruction("t1", path: nil, text: "# Rules\n")
        #expect(created.created && core.last("instructions/save") == ["threadId": .string("t1"), "text": .string("# Rules\n")])
        let saved = try await store.saveInstruction("t1", path: "/work/apollo/.omp/RULES.md", text: "x")
        #expect(!saved.created && core.last("instructions/save")?["path"] == .string("/work/apollo/.omp/RULES.md"))
        #expect(saved.note == "Saved. Applies from the next message.")
    }
}
