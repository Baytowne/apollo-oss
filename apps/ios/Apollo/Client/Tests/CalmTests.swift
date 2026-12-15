import Foundation
import Testing
@testable import Apollo

// The calm pass (11 Dec 2026): the drawer leads with one Recents list, with folders in the header's Organize menu, and
// the activity sheet leads with Nested sessions and Outputs, its details in one collapsed group with urgent notices.

private func calmThread(_ id: String, status: String = "idle", parent: String? = nil, project: String? = nil, pinned: Bool = false,
                        updated: Double) throws -> ChatThread {
    var t = D2.thread(id, title: "Session \(id)", status: status, project: project.map { "D:/Projects/\($0)" }, updated: updated)
    t["pinned"] = pinned
    if let parent { t["parentThreadId"] = parent; t["lineageKind"] = "subagent" }
    return try D2.decode(ChatThread.self, t)
}

private func freshDefaults() throws -> (UserDefaults, String) {
    let suite = "apollo.tests.calm.\(UUID().uuidString)"
    return (try #require(UserDefaults(suiteName: suite)), suite)
}

@Suite struct CalmDrawerTests {
    /// Twelve sessions, newest first by `updated` seconds ago: s0 is the newest.
    private func twelve() throws -> [ChatThread] {
        try (0..<12).map { try calmThread("s\($0)", project: $0.isMultiple(of: 2) ? "Apollo" : "Pompeii", updated: Double(60 + $0 * 60)) }
    }

    @Test func theDefaultIsOneRecentsListOfEightWithShowMore() throws {
        let (defaults, suite) = try freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let grouping = WorkGrouping.saved(defaults)
        #expect(grouping == .recent)
        #expect(OrganizeMenu.title(grouping) == "Recents")
        let tree = DeskSessions.make(threads: try twelve(), grouping: grouping)
        #expect(tree.folders.isEmpty)
        #expect(tree.recents.map(\.id) == (0..<12).map { "s\($0)" })
        let cut = DeskSessions.cappedRecents(tree.recents, all: false, selected: nil)
        #expect(DeskSessions.recentsShown == 8)
        #expect(cut.shown.map(\.id) == (0..<8).map { "s\($0)" })
        #expect(cut.hidden == 4)
        // Show more lists them all.
        let all = DeskSessions.cappedRecents(tree.recents, all: true, selected: nil)
        #expect(all.shown == tree.recents && all.hidden == 0)
    }

    @Test func theOpenSessionStaysInRecentsPastTheCap() throws {
        let threads = try twelve() + [try calmThread("kid", parent: "s11", updated: 30)]
        let tree = DeskSessions.make(threads: threads, grouping: .recent)
        let cut = DeskSessions.cappedRecents(tree.recents, all: false, selected: "s11")
        #expect(cut.shown.map(\.id) == (0..<8).map { "s\($0)" } + ["s11"])
        #expect(cut.hidden == 3)
        // An agent open under an older session keeps its parent in view.
        #expect(DeskSessions.cappedRecents(tree.recents, all: false, selected: "kid").shown.last?.id == "s11")
    }

    @Test func aSavedProjectsChoiceIsKept() throws {
        let (defaults, suite) = try freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        WorkGrouping.save(.projects, defaults)
        #expect(WorkGrouping.saved(defaults) == .projects)
        let tree = DeskSessions.make(threads: try twelve(), grouping: WorkGrouping.saved(defaults))
        #expect(tree.recents.isEmpty)
        #expect(tree.folders.map(\.title) == ["Apollo", "Pompeii"])
        #expect(OrganizeMenu.title(.projects) == "Sessions")
    }

    @Test func theHeaderMenuSwitchesGroupingAndIsRemembered() throws {
        let (defaults, suite) = try freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let menu = OrganizeMenu.items(grouping: .recent)
        #expect(menu == [.grouping(.recent, checked: true), .grouping(.projects, checked: false)])
        #expect(OrganizeMenu.label(.recent) == "Recent first" && OrganizeMenu.label(.projects) == "By project")
        // Choosing By project saves it; the next drawer opens that way.
        WorkGrouping.save(.projects, defaults)
        #expect(WorkGrouping.saved(defaults) == .projects)
        #expect(OrganizeMenu.items(grouping: .projects).prefix(2) ==
                [.grouping(.recent, checked: false), .grouping(.projects, checked: true)])
        WorkGrouping.save(.recent, defaults)
        #expect(WorkGrouping.saved(defaults) == .recent)
    }

    @Test func folderActionsStayReachableAndTheWorkingFilterIsGone() throws {
        // The Working section above lists what runs, so the menu offers no Working filter, whatever is live.
        #expect(OrganizeMenu.items(grouping: .recent) == [.grouping(.recent, checked: true), .grouping(.projects, checked: false)])
        // By project: fold or unfold every folder from the menu; each folder keeps "new session here" and its own fold.
        let folders = ["conn:a", "conn:b"]
        #expect(OrganizeMenu.items(grouping: .projects, folders: folders, folded: ["conn:a"]).last == .foldAll)
        #expect(OrganizeMenu.items(grouping: .projects, folders: folders, folded: Set(folders)).last == .unfoldAll)
        let tree = DeskSessions.make(threads: try twelve(), grouping: .projects)
        #expect(tree.folders.allSatisfy { $0.place != nil })
        #expect(tree.folders[0].place?.path == "D:/Projects/Apollo")
        // A running session lists in Recents like any other unless the drawer sets it apart in Working.
        let threads = try twelve() + [try calmThread("run", status: "running", updated: 5)]
        #expect(DeskSessions.make(threads: threads, grouping: .recent).recents.map(\.id).contains("run"))
        #expect(!DeskSessions.make(threads: threads, grouping: .recent, apart: ["run"]).recents.map(\.id).contains("run"))
    }

    @Test func needsYouAndWorkingListApartWithTheirAgentsAndLeaveRecents() throws {
        let threads = try twelve() + [
            try calmThread("ask", status: "waiting_approval", updated: 10),
            try calmThread("run", status: "running", updated: 5),
            try calmThread("run-kid", status: "running", parent: "run", updated: 4),
            try calmThread("pin", status: "running", pinned: true, updated: 3),
        ]
        let inbox = HomeInbox.make(threads: threads)
        let apart = (inbox.unpinnedNeedsYou + inbox.unpinnedWorking).map(\.id)
        #expect(apart == ["ask", "run"])
        let tree = DeskSessions.make(threads: threads, grouping: .recent, apart: apart)
        #expect(tree.apart.map(\.id) == ["ask", "run"])
        #expect(tree.apart[1].children.map(\.id) == ["run-kid"])
        #expect(!tree.recents.contains { ["ask", "run", "run-kid", "pin"].contains($0.id) })
        #expect(tree.pinned.map(\.id) == ["pin"])
        // The activity sheet still finds an agent under a session listed apart.
        #expect(DeskSessions.nested(under: "run", threads: threads).map(\.id) == ["run-kid"])
    }
}

@Suite struct CalmActivitySheetTests {
    @Test func nestedAndOutputsLeadThenOneDetailsGroup() {
        #expect(ActivityLayout.top == ["nested", "outputs"])
        #expect(ActivityLayout.details == ["env", "context", "instructions", "connectors"])
    }

    @Test func theDetailsGroupStartsClosedAndIsRemembered() throws {
        let (defaults, suite) = try freshDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        #expect(ActivityLayout.savedDetailsOpen(defaults) == false)
        ActivityLayout.saveDetailsOpen(true, defaults)
        #expect(ActivityLayout.savedDetailsOpen(defaults))
        ActivityLayout.saveDetailsOpen(false, defaults)
        #expect(!ActivityLayout.savedDetailsOpen(defaults))
    }

    @Test func urgentThingsShowANoticeThatOpensTheirSection() throws {
        let conflicted = try D2.decode(WorktreeStatus.self, D2.status(conflicts: ["a.swift", "b.swift"]))
        let blocked = try D2.decode(WorktreeStatus.self, D2.status(blocked: ["The checkout has uncommitted changes in a.swift."]))
        let calm = try D2.decode(WorktreeStatus.self, D2.status())

        let worktree = ActivityLayout.notices(worktree: conflicted, failingConnectors: [], context: 0.4)
        #expect(worktree == [.init(id: "worktree", text: "Worktree conflicts with the checkout in 2 files", section: "env", target: "worktree")])
        #expect(ActivityLayout.notices(worktree: blocked, failingConnectors: [], context: nil).first?.text
                == "Worktree can't apply: The checkout has uncommitted changes in a.swift.")

        let connector = ActivityLayout.notices(worktree: calm, failingConnectors: ["roblox-studio"], context: nil)
        #expect(connector == [.init(id: "connectors", text: "Connector failing: roblox-studio", section: "connectors", target: "connectors")])
        #expect(ActivityLayout.notices(worktree: nil, failingConnectors: ["a", "b"], context: nil).first?.text == "2 connectors failing")

        let context = ActivityLayout.notices(worktree: nil, failingConnectors: [], context: 0.84)
        #expect(context == [.init(id: "context", text: "Context 84% full", section: "context", target: "context")])
        #expect(ActivityLayout.notices(worktree: nil, failingConnectors: [], context: 0.8).count == 1)
        #expect(ActivityLayout.notices(worktree: nil, failingConnectors: [], context: 0.79).isEmpty)
        #expect(ActivityLayout.notices(worktree: calm, failingConnectors: [], context: nil).isEmpty)
        // Every notice opens a section inside the details group.
        for notice in worktree + connector + context { #expect(ActivityLayout.details.contains(notice.section)) }
        // A focus from elsewhere (a refused delete's "Open Worktree") opens the group at Environment; Nested doesn't.
        #expect(ActivityLayout.detailsSection(for: "worktree") == "env")
        #expect(ActivityLayout.detailsSection(for: "connectors") == "connectors")
        #expect(ActivityLayout.detailsSection(for: "nested") == nil)
    }

    @Test func emptyNestedAndOutputsShowOneQuietLineAtMost() {
        #expect(ActivityLayout.emptyLine(agents: 0, changes: 0, isChat: false, hasOlder: false) == "No agents or file edits yet.")
        #expect(ActivityLayout.emptyLine(agents: 0, changes: 0, isChat: false, hasOlder: true) == "No agents, and no edits in the loaded part of this session.")
        #expect(ActivityLayout.emptyLine(agents: 0, changes: 0, isChat: true, hasOlder: false) == "No agents in this chat yet.")
        #expect(ActivityLayout.emptyLine(agents: 2, changes: 0, isChat: false, hasOlder: false) == nil)
        #expect(ActivityLayout.emptyLine(agents: 0, changes: 3, isChat: false, hasOlder: false) == nil)
    }

    @Test func everyShortcutStaysReachableFromTheMenu() {
        let all = ActivityLayout.shortcuts(isChat: false, hasChanges: true, hasAgents: true, redzone: true, sourceChanges: true)
        #expect(all == [.review, .artifacts, .checkpoints, .work, .agentDetails, .redzone, .sourceChanges, .chatSettings])
        // A plain chat with nothing yet still has Artifacts and Chat Settings.
        #expect(ActivityLayout.shortcuts(isChat: true, hasChanges: false, hasAgents: false, redzone: false, sourceChanges: false) == [.artifacts, .chatSettings])
    }
}
