import Foundation

// Chat mode: the Home list's Chat | Work switch, the RPC params Chat threads are created and moved with, and the words
// a Chat thread's folded tool runs read as. Mirrors the web client (`views/surface.ts`, `NewChat.tsx`, `ChatRuns.tsx`).

enum ChatMode {
    /// The Home switch, kept on this phone (the web client keeps its own under the same name).
    static let surfaceKey = "apollo.railSurface"

    /// The side Home last showed; anything unreadable is Work, the side every older chat lives on.
    static func savedSurface(_ defaults: UserDefaults = .standard) -> ThreadSurface {
        defaults.string(forKey: surfaceKey).flatMap(ThreadSurface.init(rawValue:)) ?? .work
    }

    static func save(_ surface: ThreadSurface, _ defaults: UserDefaults = .standard) {
        defaults.set(surface.rawValue, forKey: surfaceKey)
    }

    /// Which Home side a thread lists on: an agent or a fork follows the chat at the top of its lineage, anything else
    /// its own `surface_v1` (omitted: Work). Cycle-safe; a parent this phone has not listed ends the walk.
    static func surface(of thread: ChatThread, in threads: [String: ChatThread]) -> ThreadSurface {
        var current = thread
        var seen: Set<String> = [current.id]
        while let parentId = current.parentThreadId, let parent = threads[parentId], seen.insert(parent.id).inserted {
            current = parent
        }
        return current.surface
    }

    /// `thread/create` for a new chat. A Chat chat sends no connection (the core assigns its own local one) and no
    /// access level (the core starts it on "Ask before risky commands"); a Work chat names its computer and folder.
    static func createParams(surface: ThreadSurface, connectionId: String?, projectRoot: String?, model: String?, title: String,
                             thinking: ThinkingLevel = .auto, fallbackChain: [ModelFallback] = [], worktree: Bool = false) -> [String: JSONValue] {
        var params: [String: JSONValue] = ["title": .string(title), "autoTitle": .bool(true)]
        switch surface {
        case .chat:
            params["surface_v1"] = .string(ThreadSurface.chat.rawValue)
            params["projectRoot"] = .null
        case .work:
            if let connectionId { params["connectionId"] = .string(connectionId) }
            params["projectRoot"] = .optional(projectRoot)
            // Desk: start in the session's own Git worktree; the core makes no thread when that fails.
            if worktree, projectRoot != nil { params["worktree_v1"] = .bool(true) }
        }
        if let model, !model.isEmpty { params["model"] = .string(model) }
        if thinking != .auto { params["thinking"] = .string(thinking.rawValue) }
        if !fallbackChain.isEmpty { params["fallbackChain_v1"] = .array(fallbackChain.map(\.json)) }
        return params
    }

    /// `thread/update` fields that move a Chat thread to Work, one way, in the chosen folder (nil: no project on that
    /// computer). History stays; the core refuses it while a run is going.
    static func moveToWorkFields(connectionId: String, projectRoot: String?) -> [String: JSONValue] {
        ["surface_v1": .string(ThreadSurface.work.rawValue), "connectionId": .string(connectionId), "projectRoot": .optional(projectRoot)]
    }
}

/// What a thread screen shows for its surface. A Chat thread drops Work's chrome (the Work view, the Artifacts and
/// Changes entries, stats and Status details, workspace labels and settings) and gains Move to Work in its menu. Both
/// set their access through the composer's permission mode. Model and effort, reasoning, docked requests and attachments stay on both.
struct ThreadChrome: Equatable, Sendable {
    let chat: Bool

    init(_ thread: ChatThread?) { chat = thread?.isChat ?? false }

    /// Tool runs fold into summary lines and reasoning shows open.
    var foldsToolRuns: Bool { chat }
    var workView: Bool { !chat }
    var artifactsButton: Bool { !chat }
    var changesRow: Bool { !chat }
    /// The composer's stats row, which opens Status details.
    var statusRow: Bool { !chat }
    var workspaceLabel: Bool { !chat }
    /// Chat Settings' Workspace section, access picker and context stats.
    var workspaceSettings: Bool { !chat }
    var moveToWork: Bool { chat }
}

/// "Searched the web, read 3 pages": a Chat thread's folded tool run in words (web `summarizeRun`).
struct ChatRunSummary: Equatable, Sendable {
    let text: String
    /// A call is still pending or in progress.
    let running: Bool
    /// Failed and denied calls.
    let failed: Int

    private enum Category: Hashable {
        case web, pages, read, search, edit, command, jobs, agent, agents, image, memory, todo, other
    }

    /// Lower-cased tool names: Apollo's own plus Claude Code, Codex and imported-harness names.
    private static let categories: [String: Category] = [
        "web_search": .web, "websearch": .web,
        "web_fetch": .pages, "webfetch": .pages, "fetch": .pages, "browser_open": .pages, "browser_extract": .pages,
        "read_file": .read, "read": .read, "view": .read, "list_dir": .read, "ls": .read, "view_image": .read, "view_video": .read,
        "grep": .search, "glob": .search, "find": .search, "search": .search,
        "write_file": .edit, "edit_file": .edit, "write": .edit, "edit": .edit, "multiedit": .edit, "notebookedit": .edit, "apply_patch": .edit,
        "bash": .command, "shell": .command, "command_start": .command, "exec_command": .command, "local_shell": .command, "eval": .command,
        "command_read": .jobs, "command_wait": .jobs, "command_cancel": .jobs, "command_artifact": .jobs,
        "task": .agent, "agent": .agent, "vibe_spawn": .agent,
        "vibe_send": .agents, "vibe_wait": .agents, "subagents": .agents, "wait_subagent": .agents, "inject_subagent": .agents,
        "pause_subagent": .agents, "resume_subagent": .agents, "cancel_subagents": .agents,
        "image_generate": .image, "fal_image_generate": .image,
        "memory": .memory,
        "todo": .todo, "todowrite": .todo,
    ]

    /// `mcp__apollo__read_file` → `read_file`; `WebSearch` → `websearch`.
    private static func category(_ name: String) -> Category {
        let bare = name.range(of: "__", options: .backwards).map { String(name[$0.upperBound...]) } ?? name
        return categories[bare.lowercased()] ?? .other
    }

    private static func plural(_ n: Int, _ one: String, _ many: String) -> String { "\(n) \(n == 1 ? one : many)" }

    private static func phrase(_ category: Category, _ n: Int) -> String {
        switch category {
        case .web: "searched the web"
        case .pages: "read \(plural(n, "page", "pages"))"
        case .read: "read \(plural(n, "file", "files"))"
        case .search: "searched files"
        case .edit: "edited \(plural(n, "file", "files"))"
        case .command: "ran \(plural(n, "command", "commands"))"
        case .jobs: n == 1 ? "checked on a command" : "checked on commands"
        case .agent: "ran \(plural(n, "agent", "agents"))"
        case .agents: "checked on agents"
        case .image: "made \(plural(n, "image", "images"))"
        case .memory: "checked memory"
        case .todo: "updated the checklist"
        case .other: "used \(plural(n, "tool", "tools"))"
        }
    }

    static let maxPhrases = 3

    /// First-use order with other tools last, at most three phrases, then "and N more" (the remaining calls).
    init(_ calls: [ToolCall]) {
        var order: [Category] = []
        var counts: [Category: Int] = [:]
        for call in calls {
            let c = Self.category(call.name)
            if counts[c] == nil { order.append(c) }
            counts[c, default: 0] += 1
        }
        if let other = order.firstIndex(of: .other) { order.append(order.remove(at: other)) }
        let shown = order.prefix(Self.maxPhrases).map { Self.phrase($0, counts[$0] ?? 0) }
        let rest = order.dropFirst(Self.maxPhrases).reduce(0) { $0 + (counts[$1] ?? 0) }
        let joined = naturalJoin(shown + (rest > 0 ? ["\(rest) more"] : []))
        text = joined.isEmpty ? "Used no tools" : joined.prefix(1).uppercased() + joined.dropFirst()
        running = calls.contains { $0.status == .pending || $0.status == .inProgress }
        failed = calls.filter { $0.status == .failed || $0.status == .denied }.count
    }
}

/// "A", "A and B", "A, B and C": one plain sentence from a run's phrases (SPEC: tool work folds into one sentence).
func naturalJoin(_ phrases: [String]) -> String {
    guard let last = phrases.last else { return "" }
    let head = phrases.dropLast()
    return head.isEmpty ? last : "\(head.joined(separator: ", ")) and \(last)"
}
