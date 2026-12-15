import Foundation

/// Desk depth 2's calls (`thread/worktree/*`, `thread/rewind*`, `commands/*`, `thread/command/run`, `instructions/*`).
/// Each answer that carries the session's new state is folded in at once; the core's own events follow.
extension ApolloStore {
    // MARK: Worktrees

    /// `thread/create { worktree_v1: true }` happens in `create(worktree:)`; this moves an idle session into one.
    @discardableResult
    func createWorktree(_ threadId: String) async throws -> SessionWorktree {
        let result: WorktreeCreated = try await call("thread/worktree/create", ["threadId": .string(threadId)])
        revive(result.thread)
        return result.worktree
    }

    func worktreeStatus(_ threadId: String) async throws -> WorktreeStatus {
        try await call("thread/worktree/status", ["threadId": .string(threadId)])
    }

    func worktreePreview(_ threadId: String) async throws -> WorktreePreview {
        try await call("thread/worktree/preview", ["threadId": .string(threadId)])
    }

    func applyWorktree(_ threadId: String, resultTree: String) async throws -> WorktreeApplied {
        let result: WorktreeApplied = try await call("thread/worktree/apply", ["threadId": .string(threadId), "resultTree": .string(resultTree)])
        revive(result.thread)
        return result
    }

    func undoWorktree(_ threadId: String) async throws -> WorktreeUndone {
        let result: WorktreeUndone = try await call("thread/worktree/undo", ["threadId": .string(threadId)])
        revive(result.thread)
        return result
    }

    func removeWorktree(_ threadId: String, discard: Bool) async throws -> WorktreeRemoved {
        var params: [String: JSONValue] = ["threadId": .string(threadId)]
        if discard { params["discard"] = .bool(true) }
        let result: WorktreeRemoved = try await call("thread/worktree/remove", params)
        revive(result.thread)
        return result
    }

    // MARK: Rewind

    func rewindPreview(_ threadId: String, itemId: String) async throws -> RewindPreview {
        try await call("thread/rewind/preview", ["threadId": .string(threadId), "itemId": .string(itemId)])
    }

    /// The core re-sends the conversation (thread/deleted, then thread/created); the open session stays open.
    func rewind(_ threadId: String, itemId: String, mode: RewindMode) async throws -> RewindDone {
        let result: RewindDone = try await call("thread/rewind", ["threadId": .string(threadId), "itemId": .string(itemId), "mode": .string(mode.rawValue)])
        revive(result.thread)
        return result
    }

    /// Undoes the newest rewind in place, or with `asFork` opens the conversation from before `rewindId` as a new
    /// session (and opens it).
    func undoRewind(_ threadId: String, rewindId: String? = nil, asFork: Bool = false) async throws -> RewindUndone {
        var params: [String: JSONValue] = ["threadId": .string(threadId)]
        if let rewindId { params["rewindId"] = .string(rewindId) }
        if asFork { params["asFork"] = .bool(true) }
        let result: RewindUndone = try await call("thread/rewind/undo", params)
        revive(result.thread)
        if asFork { open(result.thread.id) }
        return result
    }

    func rewinds(_ threadId: String) async throws -> [RewindSummary] {
        let list: RewindList = try await call("thread/rewind/list", ["threadId": .string(threadId)])
        return list.rewinds
    }

    // MARK: Commands

    /// Commands for a session's project and computer; without a session, for a picked computer and folder (the
    /// new-session screen), else personal ones only.
    func commands(_ threadId: String?, where place: CommandWhere? = nil) async throws -> CommandList {
        try await call("commands/list", commandScopeParams(threadId: threadId, where: place))
    }

    /// One command: the one that wins `name`, or with `source` the one from that source (a hidden one).
    func command(_ name: String, threadId: String?, source: CommandSource? = nil, where place: CommandWhere? = nil) async throws -> CommandDetail {
        var params = commandScopeParams(threadId: threadId, where: place)
        params["name"] = .string(name)
        if let source { params["source"] = .string(source.rawValue) }
        return try await call("commands/get", params)
    }

    /// Saves the draft; a move between Project and Personal then deletes the old file.
    func saveCommand(_ draft: CommandDraft, threadId: String?) async throws -> CommandInfo {
        let saved: CommandSaved = try await call("commands/save", draft.saveParams(threadId: threadId))
        if let old = draft.moveDelete(threadId: threadId) {
            let _: Ack = try await call("commands/delete", old)
        }
        return saved.command
    }

    func deleteCommand(_ draft: CommandDraft, threadId: String?) async throws {
        guard let params = draft.deleteParams(threadId: threadId) else { return }
        let _: Ack = try await call("commands/delete", params)
    }

    /// Expands a command in the core and sends it: a turn on an idle session, else the queue.
    @discardableResult
    func runCommand(_ threadId: String, _ invocation: CommandInvocation, attachmentIds: [String] = []) async throws -> CommandRan {
        try await call("thread/command/run", invocation.params(threadId: threadId, attachmentIds: attachmentIds))
    }

    // MARK: Instructions

    func instructions(_ threadId: String) async throws -> InstructionList {
        try await call("instructions/list", ["threadId": .string(threadId)])
    }

    /// One listed file, or with no path the project's AGENTS.md (which may not exist yet).
    func readInstruction(_ threadId: String, path: String?) async throws -> InstructionText {
        var params: [String: JSONValue] = ["threadId": .string(threadId)]
        if let path { params["path"] = .string(path) }
        return try await call("instructions/read", params)
    }

    func saveInstruction(_ threadId: String, path: String?, text: String) async throws -> InstructionSaved {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "text": .string(text)]
        if let path { params["path"] = .string(path) }
        return try await call("instructions/save", params)
    }
}
