import Foundation

// The Desk drawer's session list (SPEC: Sidebar): one Recents list or sessions grouped by project folder, newest activity
// first, with the agent sessions a session started nested under it (`parentThreadId`) as deep as they go. Pure mapping from the thread
// list and the read cursors; nothing is polled or guessed.

/// A session's dot in the drawer. Needs you outranks running, which outranks unread.
enum SessionDot: Equatable, Sendable {
    /// Amber: a question or approval waits on the owner, in this session or (for a collapsed parent) one of its agents.
    case needsYou
    /// Pulsing accent: its own run is going.
    case running
    /// Accent: a reply came in since the owner last read it.
    case unread
    case none
}

/// One session in the tree; `children` are the agent sessions it started, newest first.
struct SessionNode: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let dot: SessionDot
    let pinned: Bool
    var children: [SessionNode]
    /// Its last run ended in an error.
    var failed = false
    /// ISO time of its latest activity, for "newest".
    var updatedAt = ""
    /// A reply came in since the owner last read it (its dot may say running or needs you instead).
    var unread = false

    /// Every agent under it at any depth.
    var descendantCount: Int { children.reduce(children.count) { $0 + $1.descendantCount } }
}

/// One project folder's sessions.
struct SessionFolder: Identifiable, Equatable, Sendable {
    /// `<connectionId>:<projectRoot>` (Home's and the desktop rail's key), or `HomeProjectGroup.noProject`.
    let key: String
    let title: String
    /// Where a new session in this folder runs; nil for "No folder".
    let place: ProjectRef?
    let sessions: [SessionNode]
    var id: String { key }
}

/// A visible drawer row: a node at its depth, with whether it can open and is open.
struct SessionRow: Identifiable, Equatable, Sendable {
    let node: SessionNode
    let depth: Int
    let expanded: Bool
    var id: String { node.id }
    var hasChildren: Bool { !node.children.isEmpty }
}

struct DeskSessions: Equatable, Sendable {
    var pinned: [SessionNode] = []
    /// The sessions named in `apart` (Needs you and Working), in that order, with their agents.
    var apart: [SessionNode] = []
    /// Recents: every other session, newest activity first (`.recent` grouping).
    var recents: [SessionNode] = []
    /// The same sessions under their project folders (`.projects` grouping).
    var folders: [SessionFolder] = []
    /// A search shows matching sessions (agents included) as one flat list.
    var results: [SessionNode] = []

    var isEmpty: Bool { pinned.isEmpty && apart.isEmpty && recents.isEmpty && folders.isEmpty && results.isEmpty }

    /// `unread` answers whether a reply came in since the owner last read that session.
    /// `apart`: unpinned sessions the drawer lists above (Needs you, Working); they leave Recents and the folders.
    /// `pinOverride`: the pins' order while a reorder is still being written, so the list doesn't jump between writes.
    static func make(threads: [ChatThread], query: String = "", grouping: WorkGrouping = .projects, apart: [String] = [],
                     pinOverride: [String]? = nil, unread: (String) -> Bool = { _ in false }) -> DeskSessions {
        let byId = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var children: [String: [ChatThread]] = [:]
        var roots: [ChatThread] = []
        for thread in threads {
            // An agent nests under the session that started it; one whose parent this phone has not listed stands alone.
            if thread.isSubagent, let parent = thread.parentThreadId, byId[parent] != nil, parent != thread.id {
                children[parent, default: []].append(thread)
            } else {
                roots.append(thread)
            }
        }
        let newest = { (a: ChatThread, b: ChatThread) -> Bool in a.updatedAt != b.updatedAt ? a.updatedAt > b.updatedAt : a.id < b.id }
        func node(_ thread: ChatThread, seen: Set<String>) -> SessionNode {
            var seen = seen
            seen.insert(thread.id)
            let kids = (children[thread.id] ?? []).filter { !seen.contains($0.id) && $0.vibeWorker?.killed != true }
                .sorted(by: newest).map { node($0, seen: seen) }
            return SessionNode(id: thread.id, title: thread.displayTitle, dot: dot(thread, kids: kids, unread: unread(thread.id)),
                               pinned: thread.isPinned, children: kids, failed: thread.status == .error, updatedAt: thread.updatedAt,
                               unread: unread(thread.id))
        }
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty {
            let hits = threads.filter { thread in
                thread.displayTitle.localizedStandardContains(q) || (HomeInbox.projectName(thread)?.localizedStandardContains(q) ?? false)
            }
            return DeskSessions(results: hits.sorted(by: newest).map { thread in
                let n = node(thread, seen: [])
                return SessionNode(id: n.id, title: n.title, dot: n.dot, pinned: n.pinned, children: [])
            })
        }
        var out = DeskSessions()
        // A pin keeps its slot while it runs or needs the owner.
        let pins = roots.filter(\.isPinned).sorted(by: PinOrder.precedes)
        out.pinned = PinOrder.apply(pinOverride, to: pins.map { node($0, seen: []) })
        let set = Set(apart)
        let unpinned = roots.filter { !$0.isPinned }
        let rootIds = Set(unpinned.map(\.id))
        out.apart = apart.filter(rootIds.contains).compactMap { byId[$0] }.map { node($0, seen: []) }
        let rest = unpinned.filter { !set.contains($0.id) }.sorted(by: newest).map { node($0, seen: []) }
        switch grouping {
        case .recent: out.recents = rest
        case .projects: out.folders = folders(rest, byId: byId)
        }
        return out
    }

    /// How many sessions Recents shows before "Show N more".
    static let recentsShown = 8

    /// Recents capped at `recentsShown`, keeping the open session wherever it falls so it never drops out of sight (as
    /// the desktop rail does). `hidden` is what "Show N more" adds.
    static func cappedRecents(_ nodes: [SessionNode], all: Bool, selected: String?) -> (shown: [SessionNode], hidden: Int) {
        if all { return (nodes, 0) }
        let shown = nodes.enumerated().filter { $0.offset < recentsShown || $0.element.id == selected || contains($0.element.children, selected ?? "") }.map(\.element)
        return (shown, nodes.count - shown.count)
    }

    /// Sessions under their project folders, folders by their newest session; "No folder" last.
    static func folders(_ nodes: [SessionNode], byId: [String: ChatThread]) -> [SessionFolder] {
        struct Folder { let key: String; let title: String; let place: ProjectRef?; var nodes: [SessionNode]; var latest: String }
        var list: [Folder] = []
        var index: [String: Int] = [:]
        for node in nodes {
            let thread = byId[node.id]
            let name = thread.flatMap { HomeInbox.projectName($0) }
            var key = HomeProjectGroup.noProject
            var place: ProjectRef?
            if let thread, let name {
                key = "\(thread.connectionId):\(thread.homeRoot ?? name)"
                place = thread.homeRoot.map { ProjectRef(connectionId: thread.connectionId, path: $0, label: name) }
            }
            let updated = thread?.updatedAt ?? ""
            if let i = index[key] {
                list[i].nodes.append(node)
                if updated > list[i].latest { list[i].latest = updated }
            } else {
                index[key] = list.count
                list.append(Folder(key: key, title: name ?? "No folder", place: place, nodes: [node], latest: updated))
            }
        }
        list.sort { a, b in
            if a.key == HomeProjectGroup.noProject { return false }
            if b.key == HomeProjectGroup.noProject { return true }
            if a.latest != b.latest { return a.latest > b.latest }
            return a.title.localizedStandardCompare(b.title) == .orderedAscending
        }
        return list.map { SessionFolder(key: $0.key, title: $0.title, place: $0.place, sessions: $0.nodes) }
    }

    /// Its own state first; a parent whose agents wait on the owner shows amber too, so a folded tree still says so.
    static func dot(_ thread: ChatThread, kids: [SessionNode], unread: Bool) -> SessionDot {
        if thread.status == .waitingApproval || kids.contains(where: { $0.dot == .needsYou }) { return .needsYou }
        if thread.status == .running { return .running }
        if unread { return .unread }
        return .none
    }

    /// The rows a list shows, depth first. A node is open when its id is in `expanded`, or when it is or holds `selected`
    /// (so the open session and its agents show in the drawer) unless the owner folded it (`folded`).
    static func rows(_ nodes: [SessionNode], expanded: Set<String>, folded: Set<String> = [], selected: String? = nil, depth: Int = 0) -> [SessionRow] {
        var out: [SessionRow] = []
        for node in nodes {
            let around = selected.map { node.id == $0 || contains(node.children, $0) } ?? false
            let open = !node.children.isEmpty && (expanded.contains(node.id) || (around && !folded.contains(node.id)))
            out.append(SessionRow(node: node, depth: depth, expanded: open))
            if open { out += rows(node.children, expanded: expanded, folded: folded, selected: selected, depth: depth + 1) }
        }
        return out
    }

    private static func contains(_ nodes: [SessionNode], _ id: String) -> Bool {
        nodes.contains { $0.id == id || contains($0.children, id) }
    }

    /// `threadId`'s agents at any depth as rows (the activity sheet's Nested sessions), all open.
    static func nested(under threadId: String, threads: [ChatThread], unread: (String) -> Bool = { _ in false }) -> [SessionRow] {
        let tree = make(threads: threads, unread: unread)
        func find(_ nodes: [SessionNode]) -> SessionNode? {
            for node in nodes {
                if node.id == threadId { return node }
                if let hit = find(node.children) { return hit }
            }
            return nil
        }
        guard let root = find(tree.pinned + tree.apart + tree.recents + tree.folders.flatMap(\.sessions)) else { return [] }
        func all(_ nodes: [SessionNode]) -> Set<String> { nodes.reduce(into: Set<String>()) { $0.insert($1.id); $0.formUnion(all($1.children)) } }
        return rows(root.children, expanded: all(root.children))
    }

    /// How many pins the drawer shows before "Show N more".
    static let pinsShown = 5

    /// The strongest mark among pins hidden behind "Show N more": one needing the owner (itself or an agent), then a
    /// failed run, then an unread reply. Running alone doesn't count.
    static func hiddenMark(_ hidden: [SessionNode]) -> HiddenPinMark? {
        if hidden.contains(where: { $0.dot == .needsYou }) { return .needsYou }
        if hidden.contains(where: \.failed) { return .failed }
        if hidden.contains(where: \.unread) { return .unread }
        return nil
    }

    /// How many agents Nested sessions shows besides the live ones before "Show N more".
    static let nestedNewest = 5

    /// The activity sheet's Nested sessions, capped: every live agent (running, waiting on the owner, failed or unseen)
    /// and the `newest` most recently active, in tree order. An agent's parents show with it so the tree still reads.
    /// `hidden` is what "Show N more" adds.
    static func capped(_ rows: [SessionRow], newest: Int = nestedNewest) -> (rows: [SessionRow], hidden: Int) {
        let live = { (n: SessionNode) in n.failed || n.dot != .none }
        var keep = Set(rows.filter { live($0.node) }.map(\.id))
        let recent = rows.enumerated().sorted { a, b in
            a.element.node.updatedAt != b.element.node.updatedAt ? a.element.node.updatedAt > b.element.node.updatedAt : a.offset < b.offset
        }
        keep.formUnion(recent.prefix(newest).map(\.element.id))
        // Walk back up from each kept row to its parents (the nearest earlier row one level shallower, and so on).
        var shown = Set<String>()
        for (index, row) in rows.enumerated() where keep.contains(row.id) {
            shown.insert(row.id)
            var depth = row.depth
            var i = index
            while depth > 0, i > 0 {
                i -= 1
                if rows[i].depth < depth { shown.insert(rows[i].id); depth = rows[i].depth }
            }
        }
        let out = rows.filter { shown.contains($0.id) }
        return (out, rows.count - out.count)
    }
}

/// The mark on the Pinned section's "Show N more" row, for what the hidden pins hold.
enum HiddenPinMark: Equatable, Sendable { case needsYou, failed, unread }

/// The order of pinned sessions (`pinOrder_v1`): lower first; pins without one after them, newest activity first.
enum PinOrder {
    static func precedes(_ a: ChatThread, _ b: ChatThread) -> Bool {
        switch (a.pinOrder_v1, b.pinOrder_v1) {
        case let (x?, y?) where x != y: return x < y
        case (_?, nil): return true
        case (nil, _?): return false
        default: return a.updatedAt != b.updatedAt ? a.updatedAt > b.updatedAt : a.id < b.id
        }
    }

    /// `nodes` in `override`'s order (any it doesn't name keep their place after it); unchanged without one.
    static func apply(_ override: [String]?, to nodes: [SessionNode]) -> [SessionNode] {
        guard let override else { return nodes }
        let rank = Dictionary(override.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        return nodes.enumerated().sorted { a, b in
            (rank[a.element.id] ?? override.count + a.offset, a.offset) < (rank[b.element.id] ?? override.count + b.offset, b.offset)
        }.map(\.element)
    }

    /// `ids` with `id` moved one place up (`by` -1) or down (+1); nil at an end.
    static func moved(_ ids: [String], _ id: String, by step: Int) -> [String]? {
        guard let i = ids.firstIndex(of: id), ids.indices.contains(i + step) else { return nil }
        var out = ids
        out.swapAt(i, i + step)
        return out
    }

    /// The `pinOrder_v1` writes that make `ids` the order: each pin's place is its index, written only where it differs.
    static func writes(_ ids: [String], current: [String: Double?]) -> [(String, Double)] {
        ids.enumerated().compactMap { index, id in
            let order = Double(index)
            return (current[id] ?? nil) == order ? nil : (id, order)
        }
    }
}

/// The small Organize menu on the drawer's Recents header (the desktop rail's Organize menu): Recent first or By
/// project, remembered; and in folders, fold or unfold them all. (The Working section above lists what runs, so the menu
/// has no Working filter.)
struct OrganizeMenu: Equatable {
    enum Item: Equatable { case grouping(WorkGrouping, checked: Bool), foldAll, unfoldAll }

    /// The header's words: "Recents" for one list, "Sessions" when grouped by folder.
    static func title(_ grouping: WorkGrouping) -> String { grouping == .projects ? "Sessions" : "Recents" }

    static func label(_ grouping: WorkGrouping) -> String { grouping == .projects ? "By project" : "Recent first" }

    /// `folders` and `folded`: the folder keys shown and those folded.
    static func items(grouping: WorkGrouping, folders: [String] = [], folded: Set<String> = []) -> [Item] {
        var out: [Item] = [.grouping(.recent, checked: grouping == .recent), .grouping(.projects, checked: grouping == .projects)]
        if grouping == .projects, !folders.isEmpty {
            out.append(folders.allSatisfy(folded.contains) ? .unfoldAll : .foldAll)
        }
        return out
    }
}

/// The drawer's folded parents and folders, kept on the phone.
enum DeskDrawerState {
    static let expandedKey = "apollo.desk.expandedSessions"
    static let foldedKey = "apollo.desk.foldedSessions"
    static let collapsedFoldersKey = WorkGrouping.collapsedKey
    static let lastSessionKey = "apollo.desk.lastSession"
    /// The owner opened Pinned's "Show N more": every pin shows until they choose Show fewer.
    static let allPinsKey = "apollo.desk.allPins"

    static func savedExpanded(_ defaults: UserDefaults = .standard) -> Set<String> { Set(defaults.stringArray(forKey: expandedKey) ?? []) }
    static func saveExpanded(_ ids: Set<String>, _ defaults: UserDefaults = .standard) { defaults.set(ids.sorted(), forKey: expandedKey) }
    static func savedFolded(_ defaults: UserDefaults = .standard) -> Set<String> { Set(defaults.stringArray(forKey: foldedKey) ?? []) }
    static func saveFolded(_ ids: Set<String>, _ defaults: UserDefaults = .standard) { defaults.set(ids.sorted(), forKey: foldedKey) }

    /// The session to open at launch: the one open last, while it still exists; otherwise a new session.
    static func launchSelection(saved: String?, threads: [String: ChatThread]) -> String? {
        guard let saved, threads[saved] != nil else { return nil }
        return saved
    }
}

/// A session's read cursors as the core keeps them (`ThreadActivity`): unread while a reply landed after the last read.
struct ReadCursor: Equatable, Sendable {
    var readSeq = 0
    var replySeq = 0
    var unread: Bool { replySeq > readSeq }

    /// A hydration reply can cross live receipts and finished turns: neither cursor moves backward.
    func merged(_ other: ReadCursor) -> ReadCursor {
        ReadCursor(readSeq: max(readSeq, other.readSeq), replySeq: max(replySeq, other.replySeq))
    }
}
