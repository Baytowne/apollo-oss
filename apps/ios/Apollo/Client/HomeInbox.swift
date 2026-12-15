import Foundation

// Home (the app's first screen): every chat grouped by what it needs from the owner. Pure mapping from the thread list
// and whichever root transcripts are loaded; nothing is polled, estimated or asked of a model.

/// Where a chat row sits on Home.
enum HomeSection: String, Equatable, Sendable {
    case needsYou, working, recent
}

/// The row's state mark. Colour only as state: amber needs the owner, lilac is agents, ink is the chat's own run, red failed.
enum HomeGlyph: Equatable, Sendable {
    /// Amber dot: a question or approval waits on the owner, in the chat or one of its agents.
    case needsYou
    /// Hollow lilac ring: the chat's agents are working, at any depth.
    case agents
    /// Solid ink dot: the chat's own run.
    case run
    /// Faint ring: the chat's agents are parked.
    case paused
    /// Red dot: the chat's run failed.
    case failed
    case none
}

struct HomeRow: Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let subtitle: String
    let glyph: HomeGlyph
    let section: HomeSection
    /// When this state began (the request, the run, the agents' work), for the right-hand time. Nil when unknown, and in
    /// Recent, whose time sits in the subtitle.
    let since: Date?
    let pinned: Bool
}

/// How the drawer lists the sessions below Pinned: one Recents list (the default, as the desktop rail does) or under
/// their project folders, chosen from the Recents header's menu. Saved on the phone; a saved choice is kept.
enum WorkGrouping: String, Equatable, Sendable, CaseIterable {
    case projects, recent

    static let defaultsKey = "apollo.ios.workGrouping"
    static let collapsedKey = "apollo.ios.collapsedProjects"

    static func saved(_ defaults: UserDefaults = .standard) -> WorkGrouping {
        defaults.string(forKey: defaultsKey).flatMap(WorkGrouping.init(rawValue:)) ?? .recent
    }

    static func save(_ grouping: WorkGrouping, _ defaults: UserDefaults = .standard) {
        defaults.set(grouping.rawValue, forKey: defaultsKey)
    }

    /// The project sections the owner folded, by `HomeProjectGroup.key`.
    static func savedCollapsed(_ defaults: UserDefaults = .standard) -> Set<String> {
        Set(defaults.stringArray(forKey: collapsedKey) ?? [])
    }

    static func saveCollapsed(_ keys: Set<String>, _ defaults: UserDefaults = .standard) {
        defaults.set(keys.sorted(), forKey: collapsedKey)
    }
}

/// One project folder's chats on Work Home, newest activity first (pinned chats lead, as in Recent).
struct HomeProjectGroup: Identifiable, Equatable, Sendable {
    /// `<connectionId>:<projectRoot>` (the desktop rail's key), or `HomeProjectGroup.noProject`.
    let key: String
    /// The project's label or folder name, else "No project".
    let title: String
    let rows: [HomeRow]
    var id: String { key }

    static let noProject = "__none__"
}

struct HomeInbox: Equatable, Sendable {
    var needsYou: [HomeRow] = []
    var working: [HomeRow] = []
    var recent: [HomeRow] = []
    /// Work Home in Projects grouping with no search: what would be Recent, under project folders. Empty otherwise.
    var projects: [HomeProjectGroup] = []

    var isEmpty: Bool { needsYou.isEmpty && working.isEmpty && recent.isEmpty && projects.isEmpty }

    /// The drawer's line under a running session: Home's subtitle for the chat's own run, its current step and the real
    /// checklist count ("Reading Composer.swift · 3 of 7 steps"), the step alone without a checklist. Never a time.
    var runningSubtitles: [String: String] {
        Dictionary(working.filter { $0.glyph == .run }.map { ($0.id, $0.subtitle) }, uniquingKeysWith: { first, _ in first })
    }

    /// The drawer's Needs you and Working: unpinned sessions only. A pin keeps its slot in Pinned with its dot instead
    /// (the menu button's amber mark still counts it).
    var unpinnedNeedsYou: [HomeRow] { needsYou.filter { !$0.pinned } }
    var unpinnedWorking: [HomeRow] { working.filter { !$0.pinned } }

    /// Root chats whose own transcript Home reads for its subtitle: the ones waiting on the owner and the ones running.
    var transcriptIds: [String] { (needsYou + working).filter { $0.glyph == .run || $0.glyph == .needsYou }.map(\.id) }

    /// Agent chats are reached from the chat that started them, so they never list here.
    /// `surface` keeps one side of the Chat | Work switch (a fork lists with the chat it came from); nil lists both.
    /// `transcript` answers for a root chat's loaded transcript (`loaded: false` when it is not held).
    /// `grouping` applies to the Work side only: `.projects` moves Recent under project folders unless a search is active.
    static func make(threads: [ChatThread], surface: ThreadSurface? = nil, query: String = "", grouping: WorkGrouping = .recent,
                     now: Date = .now,
                     calendar: Calendar = .current, locale: Locale = .current,
                     transcript: (String) -> AgentTranscriptState = { _ in AgentTranscriptState() }) -> HomeInbox {
        let summaries = AgentsSummary.all(in: threads)
        var children: [String: [ChatThread]] = [:]
        for thread in threads where thread.isSubagent {
            if let parent = thread.parentThreadId { children[parent, default: []].append(thread) }
        }
        let byId = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        var inbox = HomeInbox()
        for thread in threads where !thread.isSubagent {
            if let surface, ChatMode.surface(of: thread, in: byId) != surface { continue }
            let project = projectName(thread)
            if !q.isEmpty, !thread.title.localizedStandardContains(q), !(project?.localizedStandardContains(q) ?? false) { continue }
            let row = HomeRow.make(thread, project: project, agents: summaries[thread.id],
                                   descendants: descendants(of: thread.id, children),
                                   state: thread.status == .waitingApproval || thread.status == .running ? transcript(thread.id) : AgentTranscriptState(),
                                   now: now, calendar: calendar, locale: locale)
            switch row.section {
            case .needsYou: inbox.needsYou.append(row)
            case .working: inbox.working.append(row)
            case .recent: inbox.recent.append(row)
            }
        }
        let updated = Dictionary(uniqueKeysWithValues: threads.map { ($0.id, $0.updatedAt) })
        let recency = { (a: HomeRow, b: HomeRow) -> Bool in
            let (x, y) = (updated[a.id] ?? "", updated[b.id] ?? "")
            return x != y ? x > y : a.id < b.id
        }
        // The newest request first: it is the one most likely still on the owner's mind.
        inbox.needsYou.sort { a, b in
            let (x, y) = (a.since ?? .distantPast, b.since ?? .distantPast)
            return x != y ? x > y : recency(a, b)
        }
        inbox.working.sort(by: recency)
        // Pinned chats lead Recent; there is no separate section for them.
        inbox.recent.sort { a, b in a.pinned != b.pinned ? a.pinned : recency(a, b) }
        if (surface == nil || surface == .work), grouping == .projects, q.isEmpty {
            inbox.projects = projectGroups(inbox.recent, byId: byId)
            inbox.recent = []
        }
        return inbox
    }

    /// `rows` (already in Recent order) under their project folders; folders by their newest chat's activity.
    static func projectGroups(_ rows: [HomeRow], byId: [String: ChatThread]) -> [HomeProjectGroup] {
        struct Folder {
            let key: String
            let title: String
            var rows: [HomeRow]
            var latest: String
        }
        var folders: [Folder] = []
        var index: [String: Int] = [:]
        for row in rows {
            let thread = byId[row.id]
            let name: String? = thread.flatMap { Self.projectName($0) }
            var key = HomeProjectGroup.noProject
            if let thread, let name { key = "\(thread.connectionId):\(thread.homeRoot ?? name)" }
            let updated = thread?.updatedAt ?? ""
            if let i = index[key] {
                folders[i].rows.append(row)
                if updated > folders[i].latest { folders[i].latest = updated }
            } else {
                index[key] = folders.count
                folders.append(Folder(key: key, title: name ?? "General", rows: [row], latest: updated))
            }
        }
        folders.sort { (a: Folder, b: Folder) -> Bool in
            if a.key == HomeProjectGroup.noProject { return false }
            if b.key == HomeProjectGroup.noProject { return true }
            if a.latest != b.latest { return a.latest > b.latest }
            return a.title.localizedStandardCompare(b.title) == .orderedAscending
        }
        return folders.map { HomeProjectGroup(key: $0.key, title: $0.title, rows: $0.rows) }
    }

    static func projectName(_ thread: ChatThread) -> String? {
        thread.projectLabel ?? thread.homeRoot.map(lastPathComponent)
    }

    /// Every agent under `root` at any depth, each once, cycle-safe. Killed vibe workers are finished.
    private static func descendants(of root: String, _ children: [String: [ChatThread]]) -> [ChatThread] {
        var seen: Set<String> = [root]
        var out: [ChatThread] = []
        var stack = children[root] ?? []
        while let agent = stack.popLast() {
            guard seen.insert(agent.id).inserted else { continue }
            stack += children[agent.id] ?? []
            if agent.vibeWorker?.killed != true { out.append(agent) }
        }
        return out
    }

    // MARK: - Labels

    /// "12s", "6m", "2h 5m", "3d": how long a state has lasted, at a glance.
    static func compact(_ seconds: TimeInterval) -> String {
        let whole = max(0, Int(seconds.rounded(.down)))
        if whole < 60 { return "\(whole)s" }
        if whole < 3600 { return "\(whole / 60)m" }
        if whole < 86400 { return whole % 3600 / 60 == 0 ? "\(whole / 3600)h" : "\(whole / 3600)h \(whole % 3600 / 60)m" }
        return "\(whole / 86400)d"
    }

    /// The day a chat was last active, in the owner's calendar: "today", "yesterday", a weekday within the week, else a date.
    static func day(_ date: Date, now: Date, calendar: Calendar = .current, locale: Locale = .current) -> String {
        if calendar.isDate(date, inSameDayAs: now) { return "today" }
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: now), calendar.isDate(date, inSameDayAs: yesterday) { return "yesterday" }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: date), to: calendar.startOfDay(for: now)).day ?? 0
        var style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        if days > 0 && days < 7 { return date.formatted(style.weekday(.abbreviated)) }
        style = style.month(.abbreviated).day()
        if calendar.component(.year, from: date) != calendar.component(.year, from: now) { style = style.year() }
        return date.formatted(style)
    }

    /// "3 of 7 steps": checklist count, never time.
    static func steps(_ checklist: AgentChecklist) -> String { "\(checklist.completed) of \(checklist.total) steps" }

    static func agents(_ count: Int) -> String { count == 1 ? "1 agent" : "\(count) agents" }
}

extension HomeRow {
    fileprivate static func make(_ thread: ChatThread, project: String?, agents: AgentsSummary?, descendants: [ChatThread],
                                 state: AgentTranscriptState, now: Date, calendar: Calendar, locale: Locale) -> HomeRow {
        func row(_ section: HomeSection, _ glyph: HomeGlyph, _ subtitle: String, since: Date?) -> HomeRow {
            HomeRow(id: thread.id, title: thread.displayTitle, subtitle: subtitle, glyph: glyph, section: section, since: since,
                    pinned: thread.isPinned)
        }
        let updated = parseISODate(thread.updatedAt)
        let latest = { (list: [ChatThread]) in list.max { ($0.updatedAt, $0.id) < ($1.updatedAt, $1.id) } }
        let working = descendants.filter { $0.status == .running && $0.agentPaused != true }

        // The chat itself waits on the owner: its first open request, word for word, once its transcript is held.
        if thread.status == .waitingApproval {
            switch state.pending.first {
            case .approval(let request)?:
                return row(.needsYou, .needsYou, "Approval · \(request.toolName): \(command(request))", since: parseISODate(request.createdAt) ?? updated)
            case .question(let question)?:
                return row(.needsYou, .needsYou, "Question · \(oneLine(question.question))", since: parseISODate(question.createdAt) ?? updated)
            default:
                return row(.needsYou, .needsYou, "Needs your input", since: updated)
            }
        }
        // One of its agents, at any depth, waits on the owner.
        if agents?.state == .waiting {
            let asking = latest(descendants.filter { $0.status == .waitingApproval })
            let who = asking.map { " · \(agentShortTitle($0))" } ?? ""
            return row(.needsYou, .needsYou, "\(agents?.count == 1 ? "Agent needs input" : "Agents need input")\(who)",
                       since: asking.flatMap { parseISODate($0.updatedAt) } ?? updated)
        }
        // The chat's own run: what it is doing now and its real checklist count.
        if thread.status == .running {
            var parts: [String] = []
            var since: Date?
            if state.loaded {
                let overview = AgentThreadOverview(thread: thread, items: state.items, turns: state.turns, pending: state.pending)
                parts.append(overview.step.map(oneLine) ?? "Working")
                if let checklist = overview.checklist { parts.append(HomeInbox.steps(checklist)) }
                since = agentOverviewTurn(thread: thread, turns: state.turns)?.startedAt.flatMap(parseISODate)
            } else {
                parts.append("Working")
            }
            if agents?.state == .working, let count = agents?.count { parts.append(HomeInbox.agents(count)) }
            return row(.working, .run, parts.joined(separator: " · "), since: since)
        }
        // Only its agents work: how many, and the one most recently active.
        if agents?.state == .working, let count = agents?.count {
            let lead = latest(working).map { " · \(agentShortTitle($0))" } ?? ""
            let started = working.compactMap { ($0.createdAt).flatMap(parseISODate) }.min()
            return row(.working, .agents, "\(HomeInbox.agents(count))\(lead)", since: started)
        }
        var parts = [project, updated.map { HomeInbox.day($0, now: now, calendar: calendar, locale: locale) }].compactMap(\.self)
        if agents?.state == .paused, let count = agents?.count {
            parts.insert("\(HomeInbox.agents(count)) paused", at: 0)
            return row(.recent, .paused, parts.joined(separator: " · "), since: nil)
        }
        if thread.status == .error {
            parts.insert("Failed", at: 0)
            return row(.recent, .failed, parts.joined(separator: " · "), since: nil)
        }
        return row(.recent, .none, parts.isEmpty ? "No messages yet" : parts.joined(separator: " · "), since: nil)
    }

    /// The exact command when the request carries one, else its title.
    private static func command(_ request: ApprovalRequest) -> String {
        for case .terminal(let command, _, _) in request.content where !command.isEmpty { return oneLine(command) }
        let title = request.title.trimmingCharacters(in: .whitespaces)
        return oneLine(title.hasPrefix("$ ") ? String(title.dropFirst(2)) : title)
    }

    private static func oneLine(_ text: String) -> String {
        text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

// MARK: - Navigation

/// What the Chats stack shows above Home.
enum ChatRoute: Hashable, Sendable {
    case chat(String)
    case newChat
}

/// Keeps the Chats stack and `ApolloStore.selection` in step. Opening a chat replaces what is above Home, except an
/// agent opened from a chat, which pushes so Back returns to its parent; opening a chat already on the stack goes back
/// to it. Selection nil is Home, or the new-chat composer when a draft was just started.
enum HomeNavigation {
    static func path(current: [ChatRoute], selection: String?, newDraft: Bool, isAgent: Bool) -> [ChatRoute] {
        guard let selection else { return newDraft ? [.newChat] : (current == [.newChat] ? current : []) }
        if let index = current.firstIndex(of: .chat(selection)) { return Array(current[...index]) }
        if isAgent, case .chat? = current.last { return current + [.chat(selection)] }
        return [.chat(selection)]
    }

    /// The chat on top of the stack; nil on Home and on the new-chat composer.
    static func selection(for path: [ChatRoute]) -> String? {
        guard case .chat(let id)? = path.last else { return nil }
        return id
    }
}
