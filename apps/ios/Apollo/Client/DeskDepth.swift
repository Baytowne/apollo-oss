import Foundation

// Desk depth 2 on iPhone: per-session worktrees, rewind, commands and project instruction files. Wire types follow the
// `Desk` section of `packages/protocol/src/index.ts`; every field a newer core might reshape decodes leniently, and the
// plain-words logic each screen shows lives here so it can be tested without a view.

// MARK: - Wire types: worktrees

/// `Thread.worktree_v1`: a session's own Git worktree.
struct SessionWorktree: Decodable, Equatable, Sendable {
    struct Excluded: Decodable, Equatable, Sendable {
        let path: String
        let reason: String
    }
    struct Applied: Decodable, Equatable, Sendable {
        let resultTree: String
        let at: String
        let files: Int
    }
    let id: String
    let branch: String
    /// Absolute worktree folder on the thread's connection.
    let worktree: String
    /// The checkout's repository top, where apply writes.
    let repoRoot: String
    /// The project folder before the worktree; removing the worktree returns the session to it.
    let checkoutRoot: String
    let baseHead: String
    var baseTree: String? = nil
    var carried: Int? = nil
    var excludedCount: Int? = nil
    var ignoredCount: Int? = nil
    var createdAt: String? = nil
    @Lenient var applied: Applied? = nil
}

/// One file of a worktree preview.
struct WorktreeFile: Decodable, Equatable, Sendable, Identifiable {
    let path: String
    /// added, modified or deleted.
    let change: String
    /// unchanged, drifted (a conflict with the checkout) or same (the checkout already has it).
    let parent: String
    var id: String { path }
}

/// `thread/worktree/preview`.
struct WorktreePreview: Decodable, Equatable, Sendable {
    let worktree: SessionWorktree
    let resultTree: String
    let state: String
    let files: [WorktreeFile]
    let conflicts: [String]
    var excluded: [SessionWorktree.Excluded]? = nil
    var sessionCommits: Bool? = nil
    let blocked: [String]
    let notes: [String]
    var stat: String? = nil
}

/// `thread/worktree/status`: the preview in counts.
struct WorktreeStatus: Decodable, Equatable, Sendable {
    let worktree: SessionWorktree
    let state: String
    let files: Int
    let added: Int
    let modified: Int
    let deleted: Int
    let conflicts: [String]
    let blocked: [String]
    let notes: [String]
    let unapplied: Bool
}

struct WorktreeCreated: Decodable, Sendable {
    let thread: ChatThread
    let worktree: SessionWorktree
}

struct WorktreeApplied: Decodable, Sendable {
    /// applied or nothing_to_apply.
    let status: String
    let resultTree: String
    let written: [String]
    let skippedSame: [String]
    let mismatched: [String]
    let thread: ChatThread
}

struct WorktreeUndone: Decodable, Sendable {
    let restored: [String]
    let alreadyBefore: [String]
    let mismatched: [String]
    let thread: ChatThread
}

struct WorktreeRemoved: Decodable, Sendable {
    let worktree: String
    let branchDeleted: Bool
    let keptRefs: [String]
    var removedIgnored: [String]? = nil
    let thread: ChatThread
}

// MARK: - Wire types: rewind

enum RewindMode: String, WireEnum, CaseIterable, Identifiable {
    case both, conversation, code
    /// An unknown mode reads as the safest description: the conversation only.
    static let fallback = RewindMode.conversation
    var id: String { rawValue }

    var title: String {
        switch self {
        case .both: "Code and conversation"
        case .conversation: "Conversation only"
        case .code: "Code only"
        }
    }
}

/// `Thread.lastRewind_v1` and `thread/rewind/list`: one rewind.
struct RewindSummary: Decodable, Equatable, Sendable, Identifiable {
    let id: String
    let at: String
    let mode: RewindMode
    let itemId: String
    /// First 200 characters of the message rewound to.
    let preview: String
    let turnsRemoved: Int
    let backupTree: String?
    let undoneAt: String?
    var recoveredAs: String? = nil
}

/// `thread/rewind/preview`'s `code`: whether files can go back, and if not, why.
struct RewindCode: Decodable, Equatable, Sendable {
    let available: Bool
    let reason: String?
    let tree: String?
    let files: [CheckpointDiffFile]
}

extension RewindCode {
    private enum Key: String, CodingKey { case available, reason, tree, files }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        available = (try? c.decode(Bool.self, forKey: .available)) ?? false
        reason = try? c.decode(String.self, forKey: .reason)
        tree = try? c.decode(String.self, forKey: .tree)
        files = (try? c.decode([CheckpointDiffFile].self, forKey: .files)) ?? []
    }
}

/// `thread/rewind/preview`: what a rewind to a message would do. Nothing changes.
struct RewindPreview: Decodable, Equatable, Sendable {
    let itemId: String
    let turnId: String
    let turnIndex: Int
    let text: String
    let attachments: [AttachmentInfo]
    let turnsRemoved: Int
    let itemsRemoved: Int
    let code: RewindCode
}

struct RewindCodeResult: Decodable, Equatable, Sendable {
    let restored: [String]
    let removed: [String]
}

/// `thread/rewind`: the message's text and attachments go back in the composer.
struct RewindDone: Decodable, Sendable {
    let rewind: RewindSummary
    let text: String
    let attachments: [AttachmentInfo]
    let thread: ChatThread
    let code: RewindCodeResult?
}

/// `thread/rewind/undo`.
struct RewindUndone: Decodable, Sendable {
    let rewind: RewindSummary
    let thread: ChatThread
    let code: RewindCodeResult?
}

struct RewindList: Decodable, Sendable {
    let rewinds: [RewindSummary]
}

// MARK: - Wire types: commands

enum CommandSource: String, WireEnum, CaseIterable {
    case project, personal, claudeProject = "claude-project", claudePersonal = "claude-personal"
    /// A source a newer core adds reads as personal for labels only; editing still follows `editable`.
    static let fallback = CommandSource.personal

    /// The slash list's short label.
    var label: String {
        switch self {
        case .project: "Project"
        case .personal: "Personal"
        case .claudeProject, .claudePersonal: "Claude Code"
        }
    }

    /// The Commands screen's group title.
    var group: String {
        switch self {
        case .project: "Project"
        case .personal: "Personal"
        case .claudeProject: "Claude Code · project"
        case .claudePersonal: "Claude Code · personal"
        }
    }

    var isClaude: Bool { self == .claudeProject || self == .claudePersonal }
}

/// A reusable prompt kept as a Markdown file.
struct CommandInfo: Decodable, Equatable, Sendable, Identifiable {
    let name: String
    let description: String?
    let argumentHint: String?
    let source: CommandSource
    let path: String
    /// thread or core.
    let location: String
    let editable: Bool
    let unsupported: [String]
    var id: String { "\(source.rawValue):\(name)" }
}

/// `UserMessageItem.command_v1` and `QueuedMessage.command_v1`.
struct SentCommand: Decodable, Equatable, Sendable {
    let name: String
    let arguments: String
    let source: CommandSource

    /// "/name arguments".
    var label: String { arguments.isEmpty ? "/\(name)" : "/\(name) \(arguments)" }
}

struct CommandErrorEntry: Decodable, Equatable, Sendable, Identifiable {
    let path: String
    let error: String
    var id: String { path }
}

/// Where commands are read before a session exists: the new-session screen's computer and picked folder.
struct CommandWhere: Hashable, Sendable {
    let connectionId: String
    let projectRoot: String?
}

/// `commands/list` and `commands/get` scope: the session, else a picked computer and folder, else personal only.
func commandScopeParams(threadId: String?, where place: CommandWhere?) -> [String: JSONValue] {
    if let threadId { return ["threadId": .string(threadId)] }
    guard let place else { return [:] }
    var params: [String: JSONValue] = ["connectionId": .string(place.connectionId)]
    if let root = place.projectRoot { params["projectRoot"] = .string(root) }
    return params
}

/// `commands/list`.
struct CommandList: Decodable, Equatable, Sendable {
    let commands: [CommandInfo]
    let shadowed: [CommandInfo]
    let errors: [CommandErrorEntry]

    static let empty = CommandList(commands: [], shadowed: [], errors: [])
}

/// `commands/get`.
struct CommandDetail: Decodable, Sendable {
    let command: CommandInfo
    let body: String
    let raw: String
}

struct CommandSaved: Decodable, Sendable {
    let command: CommandInfo
}

struct CommandRan: Decodable, Sendable {
    let turnId: String?
    let queued: QueuedMessage?
    let text: String
}

// MARK: - Wire types: instructions

/// One instruction file a thread's agent reads, in prompt order.
struct InstructionFile: Decodable, Equatable, Sendable, Identifiable {
    let path: String
    /// project, ancestor, import or user.
    let scope: String
    /// apollo or claude.
    let kind: String
    let size: Int?
    let chars: Int
    let truncated: Bool
    let loaded: Bool
    var reason: String? = nil
    var duplicateOf: String? = nil
    let location: String
    let editable: Bool
    /// Why `editable` is false, in the core's words (`readOnlyReason_v1`); absent from older cores and editable files.
    var readOnlyReason_v1: String? = nil
    var id: String { "\(location):\(path)" }
}

struct InstructionList: Decodable, Equatable, Sendable {
    let files: [InstructionFile]
    let budgetChars: Int
    let usedChars: Int
}

struct InstructionText: Decodable, Sendable {
    let path: String
    let text: String
    let exists: Bool
    let truncated: Bool
}

struct InstructionSaved: Decodable, Sendable {
    let path: String
    let created: Bool
    let size: Int
    let note: String
}

// MARK: - Plain words

/// "3 files", "1 file".
func plural(_ n: Int, _ one: String, _ many: String? = nil) -> String {
    "\(n) \(n == 1 ? one : many ?? one + "s")"
}

/// Up to `limit` paths, then "and N more".
func listedPaths(_ paths: [String], limit: Int = 4) -> String {
    guard paths.count > limit else { return paths.joined(separator: ", ") }
    return paths.prefix(limit).joined(separator: ", ") + " and \(paths.count - limit) more"
}

/// `path` relative to `root` when it sits inside it (either slash, any case on a drive path), else unchanged.
func relativePath(_ path: String, to root: String?) -> String {
    guard let root, !root.isEmpty else { return path }
    func norm(_ s: String) -> String {
        let slashed = s.replacingOccurrences(of: "\\", with: "/")
        return slashed.hasSuffix("/") ? String(slashed.dropLast()) : slashed
    }
    let p = norm(path), r = norm(root)
    let drive = r.range(of: #"^[A-Za-z]:"#, options: .regularExpression) != nil
    let matches = drive ? p.lowercased().hasPrefix(r.lowercased() + "/") : p.hasPrefix(r + "/")
    return matches ? String(p.dropFirst(r.count + 1)) : path
}

// MARK: - Worktree block

/// What the activity sheet's Worktree block shows and which of its actions can run now, from the session and its last
/// `thread/worktree/status`.
struct WorktreeBlockModel: Equatable {
    enum Action: Equatable { case review, apply, undo, remove }

    let worktree: SessionWorktree
    let status: WorktreeStatus?
    let busy: Bool

    init(thread: ChatThread, status: WorktreeStatus?) {
        worktree = status?.worktree ?? thread.worktree_v1!
        // A status read for an earlier worktree of this session is not this one's.
        self.status = status?.worktree.id == thread.worktree_v1?.id ? status : nil
        busy = thread.isBusy
    }

    /// "4 files changed" (the block shows +added ~modified −deleted beside it), or what is known before the status arrives.
    var summary: String {
        guard let status else { return "Checking changes…" }
        return status.files == 0 ? "No changes yet" : "\(plural(status.files, "file")) changed"
    }

    /// The counts in words, for VoiceOver.
    var countsLabel: String? {
        guard let status, status.files > 0 else { return nil }
        return "\(status.added) added, \(status.modified) modified, \(status.deleted) deleted"
    }

    /// The state in words: applied, interrupted, or nothing.
    var stateLine: String? {
        switch status?.state {
        case "applied":
            if let applied = worktree.applied { return "Applied to the checkout (\(plural(applied.files, "file")))." }
            return "Applied to the checkout."
        case "applying": return "An apply was interrupted. Undo apply first, then apply again."
        case "undoing": return "An undo was interrupted. Run Undo apply again."
        case "discarded": return "This worktree's work was discarded."
        default: return nil
        }
    }

    /// Why an action is not offered right now; nil when it can run.
    func blocked(_ action: Action) -> String? {
        switch action {
        case .review:
            return nil
        case .apply:
            if busy { return "Available when the run ends." }
            guard let status else { return "Checking changes…" }
            if status.state == "applying" || status.state == "undoing" { return "Undo the interrupted apply first." }
            if status.files == 0 { return "Nothing to apply yet." }
            if !status.blocked.isEmpty { return status.blocked.joined(separator: " ") }
            return nil
        case .undo:
            if busy { return "Available when the run ends." }
            let pending = worktree.applied != nil || status?.state == "applied" || status?.state == "applying" || status?.state == "undoing"
            return pending ? nil : "Nothing applied to undo."
        case .remove:
            return busy ? "Available when the run ends." : nil
        }
    }

    /// Unapplied work that removing the worktree would drop (kept as a ref).
    var removeDiscards: Bool { status?.unapplied ?? true }

    /// The confirm's message for Remove.
    var removeMessage: String {
        if removeDiscards {
            return "This worktree has work that isn't applied to the checkout. Removing it discards that work from the session; Apollo keeps it recoverable as a Git ref (refs/apollo/sessions/\(worktree.id)/discarded). The session goes back to \(worktree.checkoutRoot)."
        }
        return "The session goes back to working in \(worktree.checkoutRoot). Nothing unapplied is lost."
    }

    static func applied(_ result: WorktreeApplied) -> String {
        if result.status == "nothing_to_apply" { return "Nothing to apply: the checkout already matches this worktree." }
        var parts = ["Applied \(plural(result.written.count, "file")) to the checkout. Nothing was committed."]
        if !result.skippedSame.isEmpty { parts.append("\(plural(result.skippedSame.count, "file")) already matched.") }
        if !result.mismatched.isEmpty { parts.append("Changed during the write, check by hand: \(listedPaths(result.mismatched)).") }
        return parts.joined(separator: " ")
    }

    static func undone(_ result: WorktreeUndone) -> String {
        var parts = ["Put back \(plural(result.restored.count, "file")) in the checkout."]
        if !result.alreadyBefore.isEmpty { parts.append("\(plural(result.alreadyBefore.count, "file")) already matched.") }
        if !result.mismatched.isEmpty { parts.append("Changed during the write, check by hand: \(listedPaths(result.mismatched)).") }
        return parts.joined(separator: " ")
    }

    static func removed(_ result: WorktreeRemoved) -> String {
        var parts = ["Worktree removed. The session works in \(result.thread.projectRoot ?? "its folder") again."]
        if !result.keptRefs.isEmpty { parts.append("The work stays recoverable as \(result.keptRefs.joined(separator: ", ")).") }
        return parts.joined(separator: " ")
    }

    /// A preview file's change and how it stands against the checkout.
    static func describe(_ file: WorktreeFile) -> String {
        let change = ["added": "Added", "modified": "Modified", "deleted": "Deleted"][file.change] ?? file.change.capitalized
        switch file.parent {
        case "drifted": return "\(change) · conflicts with the checkout"
        case "same": return "\(change) · checkout already has it"
        default: return change
        }
    }
}

/// The open session's subtitle: project, the worktree branch when it has one, and the computer.
func sessionSubtitle(project: String?, branch: String?, computer: String?) -> String {
    [project, branch, computer].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
}

/// A failed `thread/delete` of a session that works in its own worktree: the core's reason, and whether opening the
/// Worktree block helps.
struct DeleteRefusal: Equatable, Identifiable {
    let threadId: String
    let title: String
    let reason: String
    let worktree: Bool
    var id: String { threadId }
}

// MARK: - Rewind

/// One of the rewind sheet's three choices, said with the preview's numbers.
struct RewindChoice: Equatable, Identifiable {
    let mode: RewindMode
    let detail: String
    /// Why it cannot run; nil when it can.
    let disabledReason: String?
    var id: String { mode.rawValue }
    var enabled: Bool { disabledReason == nil }

    static func choices(_ preview: RewindPreview) -> [RewindChoice] {
        let conversation = "Removes \(plural(preview.turnsRemoved, "turn")) and \(plural(preview.itemsRemoved, "item"))"
        let files = preview.code.files.count
        let code = !preview.code.available ? "Puts the files back" : files == 0 ? "No files differ from then" : "Restores \(plural(files, "file"))"
        let codeReason = preview.code.available ? nil : (preview.code.reason ?? "The files can't be put back.")
        return [
            RewindChoice(mode: .both, detail: "\(conversation). \(code).", disabledReason: codeReason),
            RewindChoice(mode: .conversation, detail: "\(conversation). Files stay as they are.", disabledReason: nil),
            RewindChoice(mode: .code, detail: "\(code). The conversation stays.", disabledReason: codeReason),
        ]
    }

    /// What happened, for the notice under the chat.
    static func done(_ result: RewindDone) -> String {
        var parts: [String] = []
        if result.rewind.mode != .code { parts.append("Rewound \(plural(result.rewind.turnsRemoved, "turn")).") }
        if let code = result.code {
            parts.append("Restored \(plural(code.restored.count, "file"))\(code.removed.isEmpty ? "" : ", removed \(code.removed.count)").")
        }
        if result.rewind.mode != .code { parts.append("Your message is back in the composer.") }
        return parts.joined(separator: " ")
    }
}

/// Where the long-press menu's "Rewind to here" stands for one of the owner's messages.
enum RewindEntry: Equatable {
    /// A message sent into a running reply: nothing to go back to just before it.
    case hidden
    case disabled(String)
    case enabled

    static func of(_ message: UserMessage, busy: Bool) -> RewindEntry {
        if message.steered == true || message.source == "chat_send" { return .hidden }
        return busy ? .disabled("Available when the run ends") : .enabled
    }
}

extension RewindSummary {
    /// "Rewound to “first words…”".
    var bannerText: String {
        let line = preview.split(whereSeparator: \.isNewline).first.map(String.init) ?? preview
        let short = line.count > 48 ? String(line.prefix(47)).trimmingCharacters(in: .whitespaces) + "…" : line
        return "Rewound to “\(short)”"
    }

    var modeLabel: String { mode.title }
}

// MARK: - Commands in the slash list

/// A row of the slash list: one of the composer's built-in commands, or a command file.
enum SlashEntry: Identifiable, Equatable {
    case builtin(SlashCommand)
    /// `shadowedBy` names the built-in that runs instead: tapping it opens the command to rename it.
    case custom(CommandInfo, shadowedBy: String?)
    /// A command file another one of the same name hides (`commands/list` `shadowed`): tapping it opens it, never runs it.
    case hidden(CommandInfo, winner: CommandInfo?)

    var id: String {
        switch self {
        case .builtin(let c): "b:\(c.name)"
        case .custom(let c, _): "c:\(c.name)"
        case .hidden(let c, _): "h:\(c.source.rawValue):\(c.name)"
        }
    }

    var name: String {
        switch self {
        case .builtin(let c): c.name
        case .custom(let c, _): c.name
        case .hidden(let c, _): c.name
        }
    }

    /// Built-ins first in their own order, then command files by name, then the hidden ones; prefix matches before
    /// substring matches.
    static func filter(_ query: String, builtins: [SlashCommand] = SlashCommand.all, commands: [CommandInfo], shadowed: [CommandInfo] = []) -> [SlashEntry] {
        let names = Set(builtins.map(\.name))
        let all: [SlashEntry] = builtins.map(SlashEntry.builtin)
            + commands.map { SlashEntry.custom($0, shadowedBy: names.contains($0.name.lowercased()) ? $0.name.lowercased() : nil) }
            + shadowed.map { lost in SlashEntry.hidden(lost, winner: commands.first { $0.name == lost.name }) }
        let q = query.lowercased()
        return all.filter { $0.name.lowercased().hasPrefix(q) } + all.filter { !$0.name.lowercased().hasPrefix(q) && $0.name.lowercased().contains(q) }
    }
}

/// `/name rest` typed in the composer that names a command file (and no built-in), as `thread/command/run` params.
struct CommandInvocation: Equatable {
    let name: String
    let arguments: String

    /// nil when the text is not a slash line, names a built-in (which wins a clash), or names no known command.
    static func parse(_ text: String, commands: [CommandInfo], builtins: [SlashCommand] = SlashCommand.all) -> CommandInvocation? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = trimmed.firstMatch(of: /^\/([\w.:-]+)(?:\s+([\s\S]*))?$/) else { return nil }
        let name = String(match.1)
        guard !builtins.contains(where: { $0.name == name.lowercased() }), commands.contains(where: { $0.name == name }) else { return nil }
        return CommandInvocation(name: name, arguments: (match.2.map(String.init) ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
    }

    func params(threadId: String, attachmentIds: [String]) -> [String: JSONValue] {
        var params: [String: JSONValue] = ["threadId": .string(threadId), "name": .string(name)]
        if !arguments.isEmpty { params["arguments"] = .string(arguments) }
        if !attachmentIds.isEmpty { params["attachmentIds"] = .array(attachmentIds.map(JSONValue.string)) }
        return params
    }
}

// MARK: - Commands screen

/// An `unsupported` entry as a plain warning.
func unsupportedWarning(_ key: String) -> String {
    switch key.lowercased() {
    case "model": return "model: is ignored: Apollo can't switch the model for one message."
    case "effort": return "effort: is ignored: Apollo can't switch the effort for one message."
    case "allowed-tools": return "allowed-tools: is ignored: Apollo's permission mode decides what runs."
    default:
        if key.hasPrefix("shell lines") { return "Shell lines (!`…`) are sent as text; Apollo doesn't run them first." }
        if key.hasPrefix("file references") { return "File references (@path) are sent as text; Apollo doesn't attach those files." }
        return "\(key): is ignored: Apollo doesn't use it."
    }
}

/// The Commands screen's groups, by source in precedence order.
struct CommandGroups: Equatable {
    struct Group: Equatable, Identifiable {
        let source: CommandSource
        let commands: [CommandInfo]
        var id: String { source.rawValue }
    }
    let groups: [Group]
    /// Losers of a name clash, each with the command that wins.
    let shadowed: [(command: CommandInfo, winner: CommandInfo?)]

    init(_ list: CommandList) {
        groups = CommandSource.allCases.compactMap { source in
            let commands = list.commands.filter { $0.source == source }.sorted { $0.name < $1.name }
            return commands.isEmpty ? nil : Group(source: source, commands: commands)
        }
        shadowed = list.shadowed.map { lost in (lost, list.commands.first { $0.name == lost.name }) }
    }

    static func == (a: CommandGroups, b: CommandGroups) -> Bool {
        a.groups == b.groups && a.shadowed.map(\.command) == b.shadowed.map(\.command)
    }
}

/// The command editor's fields and what Save, rename and Delete send.
struct CommandDraft: Equatable {
    enum Scope: String, CaseIterable, Identifiable {
        case project, personal
        var id: String { rawValue }
        var label: String { self == .project ? "Project" : "Personal" }
    }

    var name = ""
    var scope: Scope = .personal
    var description = ""
    var argumentHint = ""
    var body = ""
    /// The command as it was opened (name and scope); nil for a new one.
    var original: (name: String, scope: Scope)?

    static func == (a: CommandDraft, b: CommandDraft) -> Bool {
        a.name == b.name && a.scope == b.scope && a.description == b.description && a.argumentHint == b.argumentHint && a.body == b.body
            && a.original?.name == b.original?.name && a.original?.scope == b.original?.scope
    }

    init() {}

    /// An Apollo command opened for editing.
    init(_ detail: CommandDetail) {
        name = detail.command.name
        scope = detail.command.source == .project ? .project : .personal
        description = detail.command.description ?? ""
        argumentHint = detail.command.argumentHint ?? ""
        body = detail.body
        original = detail.command.editable ? (detail.command.name, scope) : nil
    }

    /// The core's name rule (`a:b` for subfolders, up to 4 parts), checked before sending.
    var nameProblem: String? {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        if trimmed.isEmpty { return "Name the command." }
        let parts = trimmed.split(separator: ":", omittingEmptySubsequences: false)
        let segment = /[A-Za-z0-9][A-Za-z0-9_.\-]{0,63}/
        if parts.count > 4 || parts.contains(where: { $0.wholeMatch(of: segment) == nil || $0.hasSuffix(".md") || $0.contains("..") }) {
            return "A name is letters, digits, dots, dashes and underscores, with : between folder names (up to 4 parts), e.g. review or frontend:component."
        }
        return nil
    }

    var bodyProblem: String? {
        body.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Write the prompt the command sends." : nil
    }

    var canSave: Bool { nameProblem == nil && bodyProblem == nil }

    var trimmedName: String { name.trimmingCharacters(in: .whitespaces) }

    /// The `commands/save` params. A rename in the same scope passes `previousName`; a move between scopes saves anew
    /// (the old file is deleted after, see `moveDelete`).
    func saveParams(threadId: String?) -> [String: JSONValue] {
        var params: [String: JSONValue] = [
            "scope": .string(scope.rawValue), "name": .string(trimmedName), "body": .string(body),
            "description": .string(description.trimmingCharacters(in: .whitespacesAndNewlines)),
            "argumentHint": .string(argumentHint.trimmingCharacters(in: .whitespacesAndNewlines)),
        ]
        if let threadId { params["threadId"] = .string(threadId) }
        if let original, original.scope == scope, original.name != trimmedName { params["previousName"] = .string(original.name) }
        return params
    }

    /// After a save that moved the command to the other scope: delete it from where it was.
    func moveDelete(threadId: String?) -> [String: JSONValue]? {
        guard let original, original.scope != scope else { return nil }
        var params: [String: JSONValue] = ["scope": .string(original.scope.rawValue), "name": .string(original.name)]
        if let threadId { params["threadId"] = .string(threadId) }
        return params
    }

    func deleteParams(threadId: String?) -> [String: JSONValue]? {
        guard let original else { return nil }
        var params: [String: JSONValue] = ["scope": .string(original.scope.rawValue), "name": .string(original.name)]
        if let threadId { params["threadId"] = .string(threadId) }
        return params
    }

    /// A Claude Code command copied as an Apollo command, by default of the same name.
    static func copy(_ detail: CommandDetail, scope: Scope, as name: String? = nil) -> CommandDraft {
        var draft = CommandDraft()
        draft.name = name?.trimmingCharacters(in: .whitespaces) ?? detail.command.name
        draft.scope = scope
        draft.description = detail.command.description ?? ""
        draft.argumentHint = detail.command.argumentHint ?? ""
        draft.body = detail.body
        return draft
    }

    /// Why a copy may not be saved as `name` in `scope`: an Apollo command there already has it, and saving would
    /// replace the owner's own. nil when it is free.
    static func copyClash(_ name: String, scope: Scope, taken: [CommandInfo]) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespaces)
        guard taken.contains(where: { $0.name == trimmed && $0.source.rawValue == scope.rawValue }) else { return nil }
        return "Not copied: a \(scope.label.lowercased()) command named /\(trimmed) already exists. Change the name to copy it under another one."
    }

    static let help = "$ARGUMENTS is everything typed after the name; $1 to $9 are its words (quotes group words). Without either, what you type is added at the end."
}

// MARK: - Instructions

extension InstructionFile {
    var scopeLabel: String {
        switch scope {
        case "project": kind == "claude" ? "Project · Claude Code" : "Project"
        case "ancestor": kind == "claude" ? "Folder above · Claude Code" : "Folder above"
        case "import": "Imported by @path"
        case "user": "Your profile"
        default: scope.capitalized
        }
    }

    /// loaded / truncated / same as / not loaded with its reason.
    func statusLabel(root: String?) -> String {
        if loaded { return truncated ? "Truncated to \(chars.formatted()) chars" : "Loaded · \(chars.formatted()) chars" }
        switch reason {
        case "duplicate": return "Same as \(duplicateOf.map { relativePath($0, to: root) } ?? "another file")"
        case "empty": return "Not loaded: empty"
        case "budget": return "Not loaded: over the budget"
        case "error": return "Not loaded: couldn't be read"
        default: return "Not loaded"
        }
    }

    var sizeLabel: String? {
        size.map { ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file) }
    }
}

extension InstructionList {
    /// "4,210 of 20,000 characters".
    var budgetLabel: String? {
        budgetChars > 0 ? "\(usedChars.formatted()) of \(budgetChars.formatted()) characters" : nil
    }

    /// The project has no AGENTS.md of its own: offer to create one.
    func needsAgents(projectRoot: String?) -> Bool {
        guard let projectRoot else { return false }
        return !files.contains { $0.scope == "project" && relativePath($0.path, to: projectRoot).lowercased() == "agents.md" }
    }
}
