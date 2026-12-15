import AVKit
import SwiftUI

/// Consecutive reasoning, tool calls and requests between two visible messages, folded behind one header.
struct Run: Identifiable, Equatable, Sendable {
    enum Step: Identifiable, Equatable, Sendable {
        case reasoning(AgentText)
        case tool(ToolCall)
        /// `open`: the core still waits on the owner for it.
        case approval(ApprovalRequest, open: Bool)
        case question(QuestionRequest, open: Bool)
        /// Imported history from someone other than the owner (`Notice.context`).
        case notice(Notice)

        var id: String {
            switch self {
            case .reasoning(let reasoning): reasoning.id
            case .tool(let call): call.id
            case .approval(let request, _): request.id
            case .question(let question, _): question.id
            case .notice(let notice): notice.id
            }
        }
    }

    let id: String
    var steps: [Step]

    /// The request this run waits on, if any.
    var waiting: Step? {
        steps.last { step in
            switch step {
            case .approval(_, open: true), .question(_, open: true): true
            default: false
            }
        }
    }

    /// The step still in progress; only meaningful while its turn runs.
    var active: Step? {
        steps.last { step in
            switch step {
            case .tool(let call): call.status == .pending || call.status == .inProgress
            case .reasoning(let reasoning): !reasoning.complete
            default: false
            }
        }
    }

    var tools: [ToolCall] {
        steps.compactMap { step in
            guard case .tool(let call) = step else { return nil }
            return call
        }
    }

    var failures: Int { tools.filter { $0.status == .failed }.count }

    /// From the first tool start to the last tool end.
    var duration: TimeInterval? {
        let starts = tools.compactMap { $0.startedAt.flatMap(parseISODate) }
        let ends = tools.compactMap { $0.endedAt.flatMap(parseISODate) }
        guard let start = starts.min(), let end = ends.max(), end > start else { return nil }
        return end.timeIntervalSince(start)
    }

    /// "Read 3 files, ran 2 commands": what happened, by kind, in first-seen order.
    var summary: String {
        var order: [ToolKind] = []
        var counts: [ToolKind: Int] = [:]
        for call in tools {
            let kind = ToolKind(call)
            if counts[kind] == nil { order.append(kind) }
            counts[kind, default: 0] += 1
        }
        var phrases = order.map { $0.phrase(counts[$0] ?? 0) }
        let imported = steps.filter { step in
            if case .notice = step { return true }
            return false
        }.count
        if imported > 0 { phrases.append(imported == 1 ? "1 imported message" : "\(imported) imported messages") }
        if phrases.isEmpty {
            let asked = steps.contains { step in
                if case .question = step { return true }
                return false
            }
            let approved = steps.contains { step in
                if case .approval = step { return true }
                return false
            }
            phrases = [asked ? "asked a question" : approved ? "asked for approval" : "thought"]
        }
        let text = naturalJoin(phrases)
        return text.prefix(1).uppercased() + text.dropFirst()
    }
}

/// What kind of work a tool call does, by name, for icons and run summaries.
enum ToolKind: Hashable {
    case ask, agent, search, read, edit, run, git, web, image, memory

    init(_ call: ToolCall) {
        let name = call.name.lowercased()
        let has = { (words: [String]) in words.contains { name.contains($0) } }
        if has(["ask_user", "question"]) { self = .ask }
        else if has(["task", "agent"]) { self = .agent }
        else if has(["grep", "glob", "search", "find"]) { self = .search }
        // Looking at a picture or a video is reading it, not making one.
        else if has(["view_image", "view_video"]) { self = .read }
        else if has(["image"]) { self = .image }
        else if has(["read", "list", "view"]) { self = .read }
        else if has(["edit", "write", "patch"]) { self = .edit }
        else if has(["bash", "shell", "exec", "terminal", "command"]) { self = .run }
        else if has(["git"]) { self = .git }
        else if has(["browser", "web", "fetch"]) { self = .web }
        else if has(["memory", "recall"]) { self = .memory }
        else {
            switch call.tier {
            case .read: self = .read
            case .write: self = .edit
            case .exec: self = .run
            }
        }
    }

    var symbol: String {
        switch self {
        case .ask: "questionmark.bubble"
        case .agent: "person.2"
        case .search: "magnifyingglass"
        case .read: "doc.text"
        case .edit: "pencil"
        case .run: "terminal"
        case .git: "arrow.triangle.branch"
        case .web: "globe"
        case .image: "photo"
        case .memory: "brain"
        }
    }

    func phrase(_ count: Int) -> String {
        let one = count == 1
        return switch self {
        case .ask: one ? "asked a question" : "asked \(count) questions"
        case .agent: one ? "started an agent" : "started \(count) agents"
        case .search: one ? "searched once" : "searched \(count) times"
        case .read: one ? "read a file" : "read \(count) files"
        case .edit: one ? "edited a file" : "edited \(count) files"
        case .run: one ? "ran a command" : "ran \(count) commands"
        case .git: one ? "ran git" : "ran git \(count) times"
        case .web: one ? "opened a page" : "opened \(count) pages"
        case .image: one ? "made an image" : "made \(count) images"
        case .memory: one ? "checked memory" : "checked memory \(count) times"
        }
    }
}

/// One turn as the reader sees it: prompts, answers and notices stay visible; reasoning, tool calls and requests
/// between them fold into runs that open on demand.
struct TurnSection: Identifiable, Equatable, Sendable {
    enum Part: Identifiable, Equatable, Sendable {
        case user(UserMessage)
        case assistant(AgentText)
        case run(Run)
        /// Agent calls from this owning turn, grouped once at its first launch.
        case agents([ToolCall])
        /// A Claude Code `Artifact` publish (done, refused or failed): the turn's deliverable, never folded into a run.
        case claudeArtifact(ToolCall)
        /// A completed Apollo `artifact` publish: its own card, never folded into a run.
        case artifact(ToolCall)
        case notice(Notice)
        /// An agent's message or a finished agent's result: a collapsed agent line, never the owner's bubble.
        case agent(AgentEntry)
        /// `latest`: the chat's newest plan, the only one that can still be decided.
        case plan(PlanProposal, latest: Bool)
        /// Chat threads only (`chatFolded()`): a thought shown open, outside any run.
        case thinking(AgentText)
        /// Chat threads only: consecutive tool calls and agent groups behind one summary line.
        case chatRun(ChatRun)
        /// The turn's checklist as its latest completed `todo` call left it, shown as a card where that call ran.
        case checklist(ToolCall, [TodoItem])

        var id: String {
            switch self {
            case .user(let message): message.id
            case .assistant(let message): message.id
            case .run(let run): "run:\(run.id)"
            case .agents(let calls): "agents:\(calls.first?.turnId ?? "")"
            case .claudeArtifact(let call): call.id
            case .artifact(let call): "artifact:\(call.id)"
            case .notice(let notice): notice.id
            case .agent(let entry): entry.id
            case .plan(let plan, _): plan.id
            case .thinking(let reasoning): reasoning.id
            case .chatRun(let run): "chatrun:\(run.id)"
            case .checklist(let call, _): "checklist:\(call.turnId)"
            }
        }
    }

    let id: String
    let turn: Turn?
    var parts: [Part] = []
    /// Error notices of a failed turn; its end card shows them once beside the turn's own error.
    var errors: [String] = []
    /// Includes empty assistant items that the visible parts omit.
    private var finalAssistant: AgentText? = nil

    /// Sections in fold order, one per turn that has items. Approvals and questions are open while the core still
    /// waits on them.
    /// `latestPlan` names the chat's newest plan when it may sit in a page not loaded yet; otherwise it is found here.
    static func build(items: [Item], turns: [Turn], expired: Set<String>, openQuestions: Set<String>, latestPlan: String? = nil) -> [TurnSection] {
        let turnById = Dictionary(turns.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var sections: [TurnSection] = []
        var index: [String: Int] = [:]
        let latestPlan = latestPlan ?? latestPlanId(items)
        for item in items {
            switch item {
            case .other, .modelRequest: continue
            default: break
            }
            let at: Int
            if let known = index[item.turnId] {
                at = known
            } else {
                at = sections.count
                index[item.turnId] = at
                sections.append(TurnSection(id: item.turnId, turn: turnById[item.turnId]))
            }
            sections[at].add(item, expired: expired, openQuestions: openQuestions, latestPlan: latestPlan)
        }
        return sections
    }

    private mutating func add(_ item: Item, expired: Set<String>, openQuestions: Set<String>, latestPlan: String?) {
        switch item {
        case .assistant(let message):
            finalAssistant = message.complete && !message.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? message : nil
        case .notice, .modelRequest, .other: break
        default: finalAssistant = nil
        }
        switch item {
        case .user(let message):
            // An agent's message is not the owner's words, and not what Retry sends again.
            if let entry = AgentEntry(message) { parts.append(.agent(entry)) } else { parts.append(.user(message)) }
        case .assistant(let message):
            // An answer that has not produced text yet shows as the turn's working state.
            if !message.text.isEmpty { parts.append(.assistant(message)) }
        case .reasoning(let reasoning):
            append(.reasoning(reasoning))
        case .tool(let call) where call.isAgentCall:
            if let group = parts.firstIndex(where: { if case .agents = $0 { true } else { false } }),
               case .agents(var calls) = parts[group] {
                // Commentary and ordinary tools may separate launches. Keep one group in this turn.
                if let existing = calls.firstIndex(where: { $0.id == call.id }) { calls[existing] = call }
                else { calls.append(call) }
                parts[group] = .agents(calls)
            } else {
                parts.append(.agents([call]))
            }
        case .tool(let call) where call.isArtifactDeliverable:
            // A replayed call updates its row in place.
            if let existing = parts.firstIndex(where: { if case .claudeArtifact(let other) = $0 { other.id == call.id } else { false } }) {
                parts[existing] = .claudeArtifact(call)
            } else {
                parts.append(.claudeArtifact(call))
            }
        case .tool(let call) where PublishedArtifact(call) != nil:
            parts.append(.artifact(call))
        case .tool(let call) where call.name == "todo" && call.status == .completed:
            // One card per turn, at its latest update: an older list from the same turn would be stale.
            if let todos = AgentChecklist.parse(call.output), !todos.isEmpty {
                parts.removeAll { if case .checklist = $0 { true } else { false } }
                parts.append(.checklist(call, todos))
            } else {
                append(.tool(call))
            }
        case .tool(let call):
            append(.tool(call))
        case .approval(let request):
            append(.approval(request, open: request.decision == nil && !expired.contains(request.requestId)))
        case .question(let question):
            let open = question.answer == nil && openQuestions.contains(question.requestId) && !expired.contains(question.requestId)
            append(.question(question, open: open))
        case .notice(let notice) where AgentEntry(notice) != nil:
            parts.append(.agent(AgentEntry(notice)!))
        case .notice(let notice):
            // Imported agent messages, reminders and results are part of the work between messages, not the owner's words.
            if notice.context != nil { append(.notice(notice)) }
            else if notice.level == .error, turn?.status == .error { errors.append(notice.text) }
            else { parts.append(.notice(notice)) }
        case .plan(let plan):
            parts.append(.plan(plan, latest: plan.id == latestPlan))
        case .modelRequest, .other:
            break
        }
    }

    private mutating func append(_ step: Run.Step) {
        if case .run(var run)? = parts.last {
            run.steps.append(step)
            parts[parts.count - 1] = .run(run)
        } else {
            parts.append(.run(Run(id: step.id, steps: [step])))
        }
    }

    var isRunning: Bool { turn?.status == .running }

    /// The turn's first prompt: what Retry sends again.
    var prompt: UserMessage? {
        for case .user(let message) in parts { return message }
        return nil
    }

    /// The answer a finished turn ended on.
    var answer: AgentText? {
        turn?.status == .completed ? finalAssistant : nil
    }

    /// The running turn has nothing on screen that shows it is working.
    var isWorking: Bool {
        guard isRunning else { return false }
        switch parts.last {
        case .assistant(let message)?: return message.complete
        case .run(let run)?: return run.active == nil && run.waiting == nil
        case .agents(let calls)?: return !calls.contains { $0.status == .pending || $0.status == .inProgress }
        case .chatRun(let run)?: return !run.calls.contains { $0.status == .pending || $0.status == .inProgress }
        case .thinking(let reasoning)?: return reasoning.complete
        default: return true
        }
    }

    /// One readable line and the full text for a failed turn; repeated provider errors appear once.
    var failure: (summary: String, details: String)? {
        guard turn?.status == .error else { return nil }
        let main = turn?.error ?? errors.first ?? "This turn failed."
        let others = errors.filter { !$0.contains(main) && !main.contains($0) }
        return (errorSummary(main), ([main] + others).joined(separator: "\n\n"))
    }
}

/// The chat's newest plan proposal: the one `/plan-review` shows and the only one that can still be decided.
func latestPlanId(_ items: [Item]) -> String? {
    for case .plan(let plan) in items.reversed() { return plan.id }
    return nil
}

/// Recorded timing only: missing, invalid and reversed clocks never acquire a made-up duration.
enum MessageTiming {
    static func date(_ value: String?) -> Date? {
        guard let value,
              value.range(of: #"^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$"#, options: .regularExpression) != nil else { return nil }
        let parts = value.prefix(10).split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        let year = parts[0], month = parts[1], day = parts[2]
        let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)
        let days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
        guard year > 0, (1...12).contains(month), day > 0, day <= days[month - 1] else { return nil }
        return parseISODate(value)
    }

    static func elapsed(_ turn: Turn?) -> TimeInterval? {
        guard let turn, turn.status == .completed,
              let start = date(turn.startedAt), let end = date(turn.endedAt), end >= start else { return nil }
        return end.timeIntervalSince(start)
    }

    static func duration(_ seconds: TimeInterval) -> String {
        if seconds > 0 && seconds < 1 { return "<1s" }
        let whole = Int(seconds)
        let hours = whole / 3600
        let minutes = whole / 60 % 60
        let rest = whole % 60
        return hours > 0 ? "\(hours)h \(minutes)m \(rest)s" : minutes > 0 ? "\(minutes)m \(rest)s" : "\(rest)s"
    }
}

/// What a message can do; the thread screen supplies these.
struct ConversationActions {
    var resend: (UserMessage) -> Void = { _ in }
    var edit: (String) -> Void = { _ in }
    var fork: (_ turnId: String) -> Void = { _ in }
    /// Desk: "Rewind to here" on one of the owner's messages; nil where rewind is not offered (Chat sessions).
    var rewind: ((UserMessage) -> Void)? = nil
}

// MARK: - Cached rows
extension Transcript {
    /// The fold as turn sections, built once per change however many views read it in one render.
    var sections: [TurnSection] {
        memoized("sections", at: revision) {
            TurnSection.build(items: items, turns: turns, expired: expiredRequests, openQuestions: openQuestions, latestPlan: latestPlanId)
        }
    }

    /// The trajectory's rows for `sections`, cached the same way.
    var rows: [TrajectoryRow] {
        memoized("rows", at: revision) { TrajectoryRow.rows(sections) }
    }
}

/// Following is reader intent, not a side effect of content or keyboard geometry changing.
struct ConversationFollowState {
    private(set) var following = true
    private(set) var readerScrolling = false
    private(set) var generation = 0
    var canFollow: Bool { following && !readerScrolling }

    mutating func readerScroll(_ active: Bool) {
        if active && !readerScrolling {
            // A drag hands control to the reader, including a drag that first dismisses the keyboard.
            following = false
            generation += 1
        }
        readerScrolling = active
    }

    /// Geometry alone is not reader intent. In particular, keyboard dismissal can expose the end without
    /// the reader scrolling toward it. Only movement in an otherwise stable viewport resumes following.
    mutating func observeScroll(from old: ConversationScrollMetrics, to new: ConversationScrollMetrics) {
        guard readerScrolling, !new.resized(from: old), new.offset != old.offset else { return }
        following = new.atEnd
    }

    mutating func jumpToLatest() {
        following = true
        generation += 1
    }

    mutating func leaveLatest() {
        following = false
        generation += 1
    }
}

struct ConversationScrollMetrics: Equatable {
    let contentHeight: CGFloat
    let viewportHeight: CGFloat
    let bottomInset: CGFloat
    let offset: CGFloat

    var atEnd: Bool { offset + viewportHeight - bottomInset >= contentHeight - 32 }

    func resized(from old: Self) -> Bool {
        contentHeight != old.contentHeight || viewportHeight != old.viewportHeight || bottomInset != old.bottomInset
    }
}

/// Keeps the conversation list at its end while it follows. Only the reader can turn following off;
/// streamed text, image layout, keyboard and dock resizing keep a following conversation at its end.
struct ConversationScrollFollower: ViewModifier {
    let proxy: ScrollViewProxy
    let bottom: String
    let follow: Int
    let revision: String
    var reveal: String?
    var revealRevision = 0
    /// A row to keep at the top when earlier history lands above it; `keepRevision` changes once that page is in.
    var keep: String?
    var keepRevision = 0
    @State private var policy = ConversationFollowState()

    func body(content: Content) -> some View {
        content
            .defaultScrollAnchor(policy.canFollow ? .bottom : nil, for: .sizeChanges)
            .onScrollGeometryChange(for: ConversationScrollMetrics.self) { geometry in
                ConversationScrollMetrics(contentHeight: geometry.contentSize.height,
                                          viewportHeight: geometry.containerSize.height,
                                          bottomInset: geometry.contentInsets.bottom,
                                          offset: geometry.contentOffset.y)
            } action: { old, new in
                policy.observeScroll(from: old, to: new)
                if new.resized(from: old), policy.canFollow { scrollToBottom() }
            }
            .onScrollPhaseChange { _, phase in
                // Tracking is a finger down, not a scroll; a tap must not cancel keyboard following.
                policy.readerScroll(phase == .interacting || phase == .decelerating)
            }
            .onAppear { if policy.canFollow { scrollToBottom() } }
            .onChange(of: revision) { if policy.canFollow { scrollToBottom() } }
            .onChange(of: follow) { jumpToLatest() }
            .onChange(of: revealRevision) {
                guard let reveal else { return }
                policy.leaveLatest()
                withAnimation(nil) { proxy.scrollTo(reveal, anchor: .top) }
            }
            .onChange(of: keepRevision) {
                // Earlier history goes in above the reader without moving what they were looking at.
                guard let keep else { return }
                policy.leaveLatest()
                let generation = policy.generation
                withAnimation(nil) { proxy.scrollTo(keep, anchor: .top) }
                Task { @MainActor in
                    await Task.yield()
                    guard generation == policy.generation else { return }
                    withAnimation(nil) { proxy.scrollTo(keep, anchor: .top) }
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if !policy.following {
                    // Reserve space outside the history: this control never covers the last bubble.
                    GlassIconButton(systemImage: "arrow.down", label: "Jump to latest", diameter: 36, action: jumpToLatest)
                        .accessibilityIdentifier("jump.latest")
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity)
                        .background(Palette.canvas)
                }
            }
    }

    private func jumpToLatest() {
        policy.jumpToLatest()
        scrollToBottom()
    }

    /// Settle once after native layout, without animation competing with the keyboard.
    private func scrollToBottom() {
        let generation = policy.generation
        withAnimation(nil) { proxy.scrollTo(bottom, anchor: .bottom) }
        Task { @MainActor in
            await Task.yield()
            guard generation == policy.generation, policy.canFollow else { return }
            withAnimation(nil) { proxy.scrollTo(bottom, anchor: .bottom) }
        }
    }
}

struct TrajectoryView: View {
    let transcript: Transcript
    let thread: ChatThread?
    /// Changes when the owner sends, so the view returns to the latest message even while reading older ones.
    var follow = 0
    /// Changes to scroll the newest plan proposal into view.
    var revealPlan = 0
    var actions = ConversationActions()
    /// Opens review on one file's diff, or on every change with nil.
    var showChanges: (String?) -> Void = { _ in }
    /// A Chat thread: tool runs fold into summary lines, reasoning shows open, and there is no Changes row.
    var chat = false
    /// The row the red "New" rule sits above, captured when the chat opened with an unread reply.
    var newRuleBefore: String? = nil
    /// The status line's chevron: the run in detail.
    var openDetail: () -> Void = {}
    /// Loads the page of turns before the oldest one shown.
    var loadOlder: () -> Void = {}
    /// This session's agent threads, for the progress line's failed-agent count.
    var agents: [ChatThread] = []
    let retry: () -> Void
    /// The first row when earlier messages were asked for; once they arrive it becomes `keep`, held in view.
    @State private var pendingKeep: String?
    @State private var keep: String?
    @State private var keepRevision = 0
    /// Turns whose summary card the owner opened; every card starts closed.
    @State private var openCards: Set<String> = []
    /// Turns whose every step the owner put back in place from the card.
    @State private var stepsShown: Set<String> = []
    @Environment(\.deskPreview) private var preview

    /// The last row. Scrolling to it lays it out exactly, where an edge scroll in a lazy stack trusts estimated row
    /// heights and can land past the end of a long chat.
    private static let bottom = "trajectory-bottom"

    var body: some View {
        let sections = transcript.sections
        // Each turn's work folds behind its one summary line; the running turn's line is the progress line.
        let waiting = thread?.status == .waitingApproval || !transcript.pendingRequests.isEmpty
        let running = transcript.phase == .ready && !waiting && (thread?.status == .running || sections.last?.isRunning == true)
        // The progress line says the run is working, so the in-stream "Thinking" row steps aside for it; the running
        // turn's checklist folds into the line's card like every turn's.
        let rows = WorkFold.entries((chat ? transcript.chatRows : transcript.rows).filter {
            !(running && $0.kind == .working)
        }, turns: transcript.turns, steps: stepsShown)
        let liveLine = rows.contains { if case .summary(let work) = $0 { work.live } else { false } }
        let busy = thread?.isBusy ?? false
        ScrollViewReader { proxy in
            List {
                Group {
                    if rows.isEmpty {
                        switch transcript.phase {
                        case .empty, .loading:
                            ProgressView().frame(maxWidth: .infinity).padding(.top, 48).accessibilityLabel("Loading chat")
                        case .failed(let message):
                            ErrorCard(summary: errorSummary(message), details: message, retryLabel: "Try Again", retry: retry).padding(.top, 48)
                        case .ready:
                            EmptyView()
                        }
                    }
                    if transcript.hasOlder, !rows.isEmpty {
                        EarlierHistoryRow(transcript: transcript) {
                            pendingKeep = rows.first?.id
                            loadOlder()
                        }
                    }
                    // Keep one structural identity for cached rows through reconnect, failure and recovery.
                    ForEach(rows) { entry in
                        switch entry {
                        case .row(let row):
                            VStack(alignment: .leading, spacing: 14) {
                                if row.id == newRuleBefore { NewRuleView() }
                                TrajectoryRowView(row: row, busy: busy, actions: actions).equatable()
                            }
                            .padding(.top, row.gap)
                            .id(row.id)
                        case .summary(let work):
                            summary(work, running: running, waiting: waiting)
                                .padding(.top, 6)
                                .id(entry.id)
                        }
                    }
                    // The run started but its turn has no rows yet: its line still shows it working, or waiting.
                    if transcript.phase == .ready, running || waiting, !liveLine {
                        summary(TurnWork(turnId: "pending", live: true), running: running, waiting: waiting)
                            .padding(.top, 16)
                    }
                    Color.clear.frame(height: 1).id(Self.bottom)
                }
                .listRowInsets(EdgeInsets(top: 0, leading: 16, bottom: 8, trailing: 16))
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
            }
            .listStyle(.plain)
            .buttonStyle(.plain)
            .scrollContentBackground(.hidden)
            .environment(\.defaultMinListRowHeight, 0)
            .contentMargins(.top, 18, for: .scrollContent)
            .scrollDismissesKeyboard(.interactively)
            .modifier(ConversationScrollFollower(proxy: proxy, bottom: Self.bottom, follow: follow,
                                                 revision: "\(transcript.phase):\(tailSignature)",
                                                 reveal: transcript.latestPlanId, revealRevision: revealPlan,
                                                 keep: keep, keepRevision: keepRevision))
            .onChange(of: transcript.sections.last?.id, initial: true) { _, newest in
                // Preview only: the newest turn's card opens, as a tap on its line would.
                if preview.contains(.progress), let newest { openCards.insert(newest) }
            }
            .onChange(of: transcript.history) { old, new in
                // Only the page that was asked for moves the view: its cursor goes back or reaches the start. A reload
                // after a reconnect keeps the cursor, and a resync starts from a whole-chat history, so neither scrolls.
                guard let row = pendingKeep, transcript.phase == .ready, let before = old.beforeTurnIndex,
                      new.complete || (new.beforeTurnIndex ?? before) < before else { return }
                pendingKeep = nil
                keep = row
                keepRevision += 1
            }
        }
    }

    /// One turn's summary line and its card; a live turn's line is the progress line (or the waiting line).
    private func summary(_ work: TurnWork, running: Bool, waiting: Bool) -> some View {
        let phase: TurnSummaryView.Phase = if work.live, waiting {
            .waiting
        } else if work.live, running, let thread {
            .running(ProgressLine(thread: thread, items: transcript.items, turns: transcript.turns,
                                  pending: transcript.pendingRequests, agents: agents))
        } else {
            .finished
        }
        let id = work.turnId
        return TurnSummaryView(
            work: work, phase: phase, model: turnModel(id),
            open: openCards.contains(id), stepsShown: stepsShown.contains(id),
            toggle: { if openCards.contains(id) { openCards.remove(id) } else { openCards.insert(id) } },
            toggleSteps: { if stepsShown.contains(id) { stepsShown.remove(id) } else { stepsShown.insert(id) } },
            showChanges: showChanges, openDetail: openDetail
        )
    }

    /// The model the turn's last request ran on, as recorded.
    private func turnModel(_ turnId: String) -> String? {
        for case .modelRequest(let request) in transcript.items.reversed() where request.turnId == turnId {
            if let model = request.model { return modelLabel(model) }
        }
        return nil
    }

    /// Changes whenever the tail grows, so the view follows new output while the reader is at the bottom.
    private var tailSignature: String {
        var size = 0
        var status = ""
        switch transcript.items.last {
        case .assistant(let message), .reasoning(let message):
            size = message.text.utf8.count
        case .tool(let call):
            status = call.status.rawValue
            size = call.content.count
        case .approval(let request):
            status = request.decision?.rawValue ?? "pending"
        case .question(let question):
            status = question.chosenAnswers.isEmpty ? "pending" : question.chosenAnswers.joined(separator: "\u{1F}")
        case .plan(let plan):
            status = plan.decision?.rawValue ?? "pending"
        default:
            break
        }
        return "\(transcript.items.count):\(size):\(status):\(thread?.status.rawValue ?? "")"
    }
}

/// One lazy row of the trajectory: a part of a turn, or the working line, answer actions or end card after it.
struct TrajectoryRow: Identifiable, Equatable, Sendable {
    enum Kind: Equatable, Sendable {
        case part(TurnSection.Part)
        case working
        case answer(AgentText)
        case failure(summary: String, details: String)
        case stopped(reason: String?)
    }

    let id: String
    let kind: Kind
    /// The last item this row shows (a message, a notice, or a run's last step); `row.<anchor>` identifies the row.
    let anchor: String
    let turnId: String
    /// The turn is still running, so its runs are live.
    let live: Bool
    /// The turn's first prompt: what Retry sends again.
    let prompt: UserMessage?
    /// Only the newest turn offers Retry; older failures collapse to one line.
    let newest: Bool
    /// Space above: wide between turns, narrow within one (answer actions pull themselves up under their answer).
    let gap: CGFloat
    /// Whole-turn elapsed time belongs only to the final assistant message.
    var responseTime: TimeInterval? = nil

    static func rows(_ sections: [TurnSection]) -> [TrajectoryRow] {
        var rows: [TrajectoryRow] = []
        for (number, section) in sections.enumerated() {
            var kinds: [(id: String, anchor: String, kind: Kind)] = section.parts.map { part in
                switch part {
                case .run(let run): return (part.id, run.steps.last?.id ?? part.id, .part(part))
                case .chatRun(let run): return (part.id, run.calls.last?.id ?? part.id, .part(part))
                default: return (part.id, part.id, .part(part))
                }
            }
            if section.isWorking { kinds.append(("working:\(section.id)", "working:\(section.id)", .working)) }
            if let answer = section.answer { kinds.append(("answer:\(section.id)", "answer:\(section.id)", .answer(answer))) }
            if let failure = section.failure {
                kinds.append(("failure:\(section.id)", "failure:\(section.id)", .failure(summary: failure.summary, details: failure.details)))
            } else if section.turn?.status == .aborted {
                kinds.append(("stopped:\(section.id)", "stopped:\(section.id)", .stopped(reason: section.turn?.error)))
            }
            let prompt = section.prompt
            let newest = number == sections.count - 1
            for (index, entry) in kinds.enumerated() {
                let gap: CGFloat = index > 0 ? 14 : rows.isEmpty ? 0 : 28
                rows.append(TrajectoryRow(id: entry.id, kind: entry.kind, anchor: entry.anchor, turnId: section.id, live: section.isRunning,
                                          prompt: prompt, newest: newest, gap: gap,
                                          responseTime: entry.id == section.answer?.id ? MessageTiming.elapsed(section.turn) : nil))
            }
        }
        return rows
    }
}

struct TrajectoryRowView: View, Equatable {
    let row: TrajectoryRow
    let busy: Bool
    let actions: ConversationActions

    nonisolated static func == (lhs: TrajectoryRowView, rhs: TrajectoryRowView) -> Bool {
        lhs.row == rhs.row && lhs.busy == rhs.busy
    }

    var body: some View {
        content
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("row.\(row.anchor)")
    }

    @ViewBuilder private var content: some View {
        switch row.kind {
        case .part(.user(let message)): UserBubble(message: message, busy: busy, actions: actions)
        case .part(.assistant(let message)):
            VStack(alignment: .leading, spacing: 4) {
                MarkdownText(message.text)
                MessageTimingLabel(createdAt: message.createdAt, elapsed: row.responseTime)
            }
        case .part(.run(let run)): RunView(run: run, live: row.live)
        case .part(.agents(let calls)): DeskAgentsCard(calls: calls)
        case .part(.claudeArtifact(let call)): ArtifactRow(call: call)
        case .part(.artifact(let call)): ArtifactCardView(call: call)
        case .part(.notice(let notice)): NoticeRow(notice: notice)
        case .part(.agent(let entry)): AgentEntryRow(entry: entry)
        case .part(.plan(let plan, let latest)): PlanCard(plan: plan, latest: latest, busy: busy)
        case .part(.thinking(let reasoning)): ReasoningStep(reasoning: reasoning, live: row.live, expanded: true)
        case .part(.chatRun(let run)): ChatRunView(run: run, live: row.live)
        case .part(.checklist(_, let todos)): ChecklistCard(todos: todos)
        case .working: WorkingRow()
        case .answer(let answer): AnswerActions(text: answer.text, busy: busy) { actions.fork(row.turnId) }
        case .failure(let summary, let details): ErrorCard(summary: summary, details: details, retry: retry, collapsed: !row.newest)
        case .stopped(let reason): StoppedRow(reason: reason, retry: retry)
        }
    }

    /// Retry belongs to the newest turn only; sending an older prompt again stays a deliberate Send Again.
    private var retry: (() -> Void)? {
        guard row.newest, !busy, let prompt = row.prompt else { return nil }
        return { actions.resend(prompt) }
    }
}

private struct UserBubble: View {
    let message: UserMessage
    let busy: Bool
    let actions: ConversationActions
    @State private var expanded = false
    /// A command's expanded prompt is showing under its chip.
    @State private var showingPrompt = false

    /// Long pasted prompts fold so a long chat stays scannable.
    private var long: Bool { message.text.count > 700 || message.text.reduce(0) { $1.isNewline ? $0 + 1 : $0 } > 14 }
    private var displayed: String { long && !expanded ? String(message.text.prefix(1400)) : message.text }

    /// Desk: the owner's words in a quiet bubble at the right (radius 16, at most 88 % of the column); a steer says it
    /// went into the running turn.
    var body: some View {
        let rewindEntry = actions.rewind == nil ? RewindEntry.hidden : RewindEntry.of(message, busy: busy)
        VStack(alignment: .trailing, spacing: 4) {
            VStack(alignment: .leading, spacing: 6) {
                if let command = message.command_v1 {
                    // Sent from a command: "/name arguments" leads; the prompt it expanded to is one tap away.
                    Button { showingPrompt.toggle() } label: {
                        HStack(spacing: 6) {
                            CommandChip(command: command)
                            Image(systemName: "chevron.down")
                                .font(.caption2.weight(.semibold))
                                .foregroundStyle(Palette.tertiary)
                                .rotationEffect(.degrees(showingPrompt ? 0 : -90))
                        }
                        .frame(minHeight: 32)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(showingPrompt ? "Hides the prompt it sent" : "Shows the prompt it sent")
                    .accessibilityIdentifier("message.command")
                }
                if message.command_v1 == nil || showingPrompt {
                    Text(highlightKeywords(displayed))
                        .font(message.command_v1 == nil ? .callout : .footnote)
                        .foregroundStyle(message.command_v1 == nil ? Palette.primary : Palette.secondary)
                        .lineLimit(long && !expanded ? 14 : nil)
                        .fixedSize(horizontal: false, vertical: true)
                    if long {
                        Button(expanded ? "Show less" : "Show more") { expanded.toggle() }
                            .font(.footnote.weight(.medium))
                            .foregroundStyle(Palette.secondary)
                            .buttonStyle(.plain)
                    }
                }
            }
            .padding(.horizontal, 15)
            .padding(.vertical, 9)
            .background(Palette.bubble, in: .rect(cornerRadius: 16))
            // At most 88 % of the column: 12 % of a 358 pt phone column stays open on the left.
            .padding(.leading, 43)
            .contentShape(.contextMenuPreview, .rect(cornerRadius: 16))
            .contextMenu {
                Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = message.text }
                Button("Edit in Composer", systemImage: "pencil") { actions.edit(message.text) }
                Button("Send Again", systemImage: "arrow.clockwise") { actions.resend(message) }
                    .disabled(busy)
                switch rewindEntry {
                case .hidden: EmptyView()
                case .enabled:
                    Button("Rewind to here", systemImage: "arrow.uturn.backward") { actions.rewind?(message) }
                case .disabled(let reason):
                    Button { } label: {
                        Label("Rewind to here", systemImage: "arrow.uturn.backward")
                        Text(reason)
                    }
                    .disabled(true)
                }
            }
            MessageAttachments(attachments: message.attachments ?? [], alignment: .trailing)
            if message.steered == true {
                Text("Sent into the running turn")
                    .font(.caption)
                    .foregroundStyle(Palette.tertiary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(message.command_v1.map { "You ran \($0.label)" + (showingPrompt ? ": \(displayed)" : "") } ?? "You: \(displayed)")
        .accessibilityValue(MessageTiming.date(message.createdAt)?.formatted(date: .complete, time: .complete) ?? "")
        .accessibilityAction(named: "Copy") { UIPasteboard.general.string = message.text }
        .accessibilityAction(named: "Edit in Composer") { actions.edit(message.text) }
        .accessibilityAction(named: "Send Again") { if !busy { actions.resend(message) } }
        .accessibilityActions {
            if rewindEntry == .enabled { Button("Rewind to here") { actions.rewind?(message) } }
        }
    }
}

struct MessageTimingLabel: View {
    let createdAt: String?
    var elapsed: TimeInterval? = nil

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 10) { labels }
            VStack(alignment: .leading, spacing: 2) { labels }
        }
        .font(.caption)
        .monospacedDigit()
        .foregroundStyle(Palette.secondary)
    }

    @ViewBuilder private var labels: some View {
        if let date = MessageTiming.date(createdAt) {
            Text(date.formatted(date: .abbreviated, time: .shortened))
                .help(date.formatted(date: .complete, time: .complete))
                .accessibilityLabel(date.formatted(date: .complete, time: .complete))
        }
        if let elapsed {
            Text("Responded in \(MessageTiming.duration(elapsed))")
                .help("Total response time, including tools and waits")
        }
    }
}

/// Copy and Fork under the answer a turn finished on.
private struct AnswerActions: View {
    let text: String
    let busy: Bool
    let fork: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            CopyButton(text: text, label: "Copy response")
                .accessibilityIdentifier("message.copy")
            Button(action: fork) {
                Image(systemName: "arrow.triangle.branch")
                    .font(.footnote.weight(.medium))
                    .frame(width: 44, height: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Palette.secondary)
            .disabled(busy)
            .accessibilityLabel("Fork from here")
            .accessibilityHint("Starts a new chat with the conversation up to this answer")
        }
        // Visual only: negative padding would extend this lazy row above its slot and unsettle lazy layout.
        .offset(x: -12, y: -10)
    }
}

/// A run's one-line header; opening it lists each step.
private struct RunView: View {
    let run: Run
    /// Its turn is still running, so in-progress steps are live.
    let live: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var expanded = false
    private var open: Bool { expanded }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { expanded = !open }
            } label: {
                header
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("run.header")
            .accessibilityLabel(settled ? "\(String(pillText.characters)). \(run.summary)" : title)
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            .accessibilityHint("Shows each step")
            // Blob ids are content hashes: the same image viewed twice shows once.
            let images = run.tools.flatMap { $0.attachments ?? [] }.filter { $0.mimeType.hasPrefix("image/") }
                .reduce(into: [AttachmentInfo]()) { seen, a in if !seen.contains(where: { $0.id == a.id }) { seen.append(a) } }
            if !images.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(images) { ToolImage(attachment: $0) }
                }
                .padding(.leading, 28)
                .padding(.bottom, 8)
            }
            if !open {
                // Outcomes needing attention remain readable while routine work details stay collapsed.
                ForEach(run.steps) { step in
                    if case .question(_, open: false) = step {
                        StepView(step: step, live: false, open: false)
                    } else if case .tool(let call) = step, call.status == .failed || call.status == .denied {
                        ToolStep(call: call, live: false, compact: true)
                    }
                }
            }
            if open {
                VStack(alignment: .leading, spacing: 2) {
                    ForEach(run.steps) { step in
                        // A run that is only one thought opens straight to its text.
                        StepView(step: step, live: live, open: run.steps.count == 1)
                    }
                }
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Palette.hairline).frame(width: 1).padding(.leading, 9)
                }
                .padding(.bottom, 4)
                .transition(.opacity)
            }
        }
    }

    /// Finished tool work folds to a quiet summary line; a run that waits on the owner or is still going keeps its line, so live work
    /// reads as live.
    private var settled: Bool { run.waiting == nil && !(live && run.active != nil) && !run.tools.isEmpty }

    @ViewBuilder private var header: some View {
        if settled { pill } else { line }
    }

    /// Semantic Codex summary line ("Read 3 files, edited 2 files · 14s") with inline diff counts and chevron.
    private var pill: some View {
        HStack(spacing: 6) {
            Text(pillText)
                .font(.subheadline.monospacedDigit())
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            if let counts = runDiffCounts {
                DiffCounts(added: counts.added, removed: counts.removed)
            }
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Palette.tertiary)
                .rotationEffect(.degrees(open ? 90 : 0))
            Spacer(minLength: 0)
        }
        .foregroundStyle(Palette.secondary)
        .frame(minHeight: 36)
        .contentShape(.rect)
    }

    private var pillText: AttributedString {
        let base = run.summary.isEmpty
            ? (run.tools.count == 1 ? "1 tool call" : "\(run.tools.count) tool calls")
            : run.summary
        var text = AttributedString(base)
        if run.failures > 0 {
            var failed = AttributedString(" · \(run.failures) failed")
            failed.foregroundColor = Palette.danger
            text += failed
        }
        if let duration = run.duration, duration >= 1 { text += AttributedString(" · \(formatDuration(duration))") }
        return text
    }

    /// The first of `keys` that holds a string in a tool call's input.
    private func inputString(_ input: JSONValue?, _ keys: String...) -> String? {
        for key in keys { if case .string(let value)? = input?[key] { return value } }
        return nil
    }

    private var runDiffCounts: (added: Int, removed: Int)? {
        var added = 0
        var removed = 0
        var found = false
        for call in run.tools {
            var callHadDiff = false
            for content in call.content {
                if case .diff(_, let old, let new) = content {
                    let c = LineDiff.counts(LineDiff.diff(old: old, new: new))
                    added += c.added
                    removed += c.removed
                    found = true
                    callHadDiff = true
                }
            }
            if !callHadDiff, (call.name == "edit_file" || call.name == "edit"),
               let old = inputString(call.input, "old_string", "oldText"),
               let new = inputString(call.input, "new_string", "newText") {
                let c = LineDiff.counts(LineDiff.diff(old: old, new: new))
                added += c.added
                removed += c.removed
                found = true
            }
        }
        return found && (added > 0 || removed > 0) ? (added, removed) : nil
    }

    private var line: some View {
        HStack(spacing: 8) {
            leading
                .frame(width: 20)
            if live, run.active != nil, run.waiting == nil, run.failures == 0 {
                ShimmerText(text: title)
            } else {
                Text(headerText)
                    .font(.subheadline)
                    .foregroundStyle(run.waiting != nil ? Palette.approval : Palette.secondary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
            Spacer(minLength: 6)
            if let duration = run.duration, duration >= 1, !(live && run.active != nil) {
                Text(formatDuration(duration))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.secondary)
            }
            Image(systemName: "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Palette.secondary)
                .rotationEffect(.degrees(open ? 90 : 0))
        }
        .frame(minHeight: 44)
        .contentShape(.rect)
    }

    @ViewBuilder private var leading: some View {
        if run.waiting != nil {
            Image(systemName: "hand.raised.fill").font(.footnote).foregroundStyle(Palette.approval)
        } else if live, run.active != nil {
            ProgressView().controlSize(.mini).tint(Palette.secondary)
        } else if let first = run.tools.first {
            Image(systemName: ToolKind(first).symbol).font(.footnote).foregroundStyle(Palette.secondary)
        } else {
            Image(systemName: "sparkle").font(.footnote).foregroundStyle(Palette.secondary)
        }
    }

    /// The title, with failures in red when there were any.
    private var headerText: AttributedString {
        var text = AttributedString(title)
        if run.waiting == nil, run.failures > 0 {
            var failed = AttributedString(run.failures == 1 ? " · 1 failed" : " · \(run.failures) failed")
            failed.foregroundColor = Palette.danger
            text += failed
        }
        return text
    }

    private var title: String {
        switch run.waiting {
        case .approval(let request, _)?: return "Waiting for approval · \(request.title)"
        case .question?: return "Waiting for your answer"
        default: break
        }
        if live, let active = run.active {
            switch active {
            case .tool(let call): return call.title.isEmpty ? call.name : call.title
            case .reasoning: return "Thinking…"
            default: break
            }
        }
        return run.summary
    }
}

/// A message's attachments; images use the existing full-size viewer.
struct MessageAttachments: View {
    let attachments: [AttachmentInfo]
    var alignment: HorizontalAlignment = .leading

    var body: some View {
        ForEach(attachments) { attachment in
            if attachment.mimeType.hasPrefix("image/") {
                ToolImage(attachment: attachment, alignment: alignment)
            } else if attachment.isVideo {
                AttachmentVideo(attachment: attachment, alignment: alignment)
            } else {
                Label(attachment.name, systemImage: "doc")
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(2)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 28)
                    .background(Palette.inset, in: .capsule)
            }
        }
    }
}

private struct AttachmentBytes: Decodable, Sendable { let dataBase64: String }

/// A sent video: name and size, and Play, which reads it once through `attachment/chunk-read` into Caches and plays
/// it with AVPlayer.
struct AttachmentVideo: View {
    @Environment(ApolloStore.self) private var store
    let attachment: AttachmentInfo
    var alignment: HorizontalAlignment = .leading
    @State private var player: AVPlayer?
    @State private var progress: Double?
    @State private var failure: String?

    var body: some View {
        VStack(alignment: alignment, spacing: 4) {
            if let player {
                VideoPlayer(player: player)
                    .frame(width: 280, height: 158)
                    .clipShape(.rect(cornerRadius: 12))
                    .accessibilityLabel(attachment.name)
            } else {
                Button { Task { await load() } } label: {
                    Label(progress.map { "Loading \(Int($0 * 100))%" } ?? "Play video", systemImage: "play.rectangle.fill")
                        .font(.caption)
                        .padding(.horizontal, 12)
                        .frame(minHeight: 44)
                        .background(Palette.inset, in: .capsule)
                }
                .buttonStyle(.plain)
                .disabled(progress != nil)
                .accessibilityLabel("Play \(attachment.name)")
            }
            if let failure {
                Text(failure).font(.caption).foregroundStyle(Palette.danger)
            }
            Label(attachment.size.map { "\(attachment.name) · \(ByteCountFormatter.string(fromByteCount: Int64($0), countStyle: .file))" } ?? attachment.name, systemImage: "film")
                .font(.caption)
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
    }

    private func load() async {
        guard let size = attachment.size else { failure = "This core did not say how large the video is"; return }
        failure = nil
        progress = 0
        defer { progress = nil }
        do {
            let url = try await VideoCache.load(attachment, size: size, read: { offset, length in
                let bytes: AttachmentBytes = try await store.call("attachment/chunk-read", ["id": .string(attachment.id), "offset": .int(offset), "length": .int(length)])
                return Data(base64Encoded: bytes.dataBase64) ?? Data()
            }, progress: { progress = $0 })
            player = AVPlayer(url: url)
        } catch {
            failure = describe(error)
        }
    }
}

/// Rows are rebuilt as the list scrolls and attachments never change, so decoded images are kept; NSCache evicts under pressure.
nonisolated(unsafe) private let imageCache = NSCache<NSString, UIImage>()

/// An image a tool produced, fetched by id, with its name under it; tapping opens it full size to zoom, save or share.
struct ToolImage: View {
    @Environment(ApolloStore.self) private var store
    let attachment: AttachmentInfo
    var alignment: HorizontalAlignment = .leading
    @State private var image: UIImage?
    @State private var failure: String?
    @State private var full = false
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: alignment, spacing: 4) {
            if let image {
                Button { full = true } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: min(320, 280 * image.size.width / max(image.size.height, 1)))
                        .fixedSize(horizontal: false, vertical: true)
                        .clipShape(.rect(cornerRadius: 12))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(attachment.name)
                .accessibilityHint("Opens the image full size")
            } else {
                RoundedRectangle(cornerRadius: 12)
                    .fill(Palette.inset)
                    .frame(maxWidth: 200, minHeight: 120)
                    .overlay {
                        if let failure {
                            VStack(spacing: 8) {
                                Text(failure).font(.caption).foregroundStyle(Palette.danger).multilineTextAlignment(.center)
                                Button("Retry") {
                                    imageCache.removeObject(forKey: attachment.id as NSString)
                                    self.failure = nil
                                    attempt += 1
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            .padding(8)
                        } else {
                            ProgressView().accessibilityLabel("Loading \(attachment.name)")
                        }
                    }
            }
            Text(attachment.name)
                .font(.caption)
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .task(id: "\(attachment.id)#\(attempt)") { await load() }
        .fullScreenCover(isPresented: $full) {
            if let image { FullImage(image: image, name: attachment.name) }
        }
    }

    private func load() async {
        if let cached = imageCache.object(forKey: attachment.id as NSString) { image = cached; failure = nil; return }
        failure = nil
        do {
            let bytes: AttachmentBytes = try await store.call("attachment/get", ["id": .string(attachment.id)])
            guard let data = Data(base64Encoded: bytes.dataBase64), let decoded = UIImage(data: data) else {
                failure = "Could not show \(attachment.name)"
                return
            }
            imageCache.setObject(decoded, forKey: attachment.id as NSString)
            image = decoded
        } catch {
            failure = describe(error)
        }
    }
}

/// Full screen with pinch and double-tap zoom, Save to Photos and share; also opened from local images in Markdown.
/// Swiping down closes it when the picture is not zoomed in.
struct FullImage: View {
    @Environment(\.dismiss) private var dismiss
    let image: UIImage
    let name: String
    @State private var saving = false
    @State private var savedCount = 0
    @State private var showSaved = false
    @State private var saveFailure: PhotoSaver.Failure?

    var body: some View {
        NavigationStack {
            ZoomableImage(image: image, label: name) { dismiss() }
                .background(Color.black.ignoresSafeArea())
                .overlay(alignment: .bottom) {
                    if showSaved {
                        Label("Saved to Photos", systemImage: "checkmark.circle.fill")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Palette.primary)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            .background(Palette.raised, in: .capsule)
                            .padding(.bottom, 16)
                            .transition(.opacity)
                            .accessibilityIdentifier("image.saved")
                    }
                }
                .navigationTitle(name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } }
                    ToolbarItemGroup(placement: .primaryAction) {
                        Button("Save to Photos", systemImage: "square.and.arrow.down", action: save)
                            .disabled(saving)
                            .accessibilityIdentifier("image.save")
                        ShareLink(item: Image(uiImage: image), preview: SharePreview(name, image: Image(uiImage: image)))
                    }
                }
        }
        .preferredColorScheme(.dark)
        .animation(.snappy, value: showSaved)
        .sensoryFeedback(.success, trigger: savedCount)
        .task(id: savedCount) {
            guard savedCount > 0 else { return }
            showSaved = true
            try? await Task.sleep(for: .seconds(2.5))
            if !Task.isCancelled { showSaved = false }
        }
        .alert("Couldn’t save to Photos", isPresented: Binding(get: { saveFailure != nil }, set: { if !$0 { saveFailure = nil } }), presenting: saveFailure) { failure in
            if failure.needsPermission {
                Button("Open Settings") {
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
            }
            Button("OK", role: .cancel) {}
        } message: { failure in
            Text(failure.message)
        }
    }

    private func save() {
        guard !saving else { return }
        saving = true
        Task {
            do {
                try await PhotoSaver.save(image, name: name)
                savedCount += 1
            } catch {
                saveFailure = error as? PhotoSaver.Failure ?? PhotoSaver.Failure(message: describe(error))
            }
            saving = false
        }
    }
}

/// Imported history from someone other than the owner (an agent, a reminder, an incoming message): its speaker and its text
/// without the envelope tags, folded to two lines.
private struct ImportedStep: View {
    let notice: Notice
    @State private var expanded = false

    var body: some View {
        let text = envelopeStripped(notice.text)
        let speaker = notice.context?.speaker ?? "Imported"
        Button { expanded.toggle() } label: {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "tray.and.arrow.down")
                    .font(.footnote)
                    .frame(width: 20)
                VStack(alignment: .leading, spacing: 2) {
                    Text(speaker).font(.caption.weight(.medium))
                    Text(text)
                        .font(.footnote)
                        .lineLimit(expanded ? nil : 2)
                        .multilineTextAlignment(.leading)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .foregroundStyle(Palette.secondary)
            .frame(minHeight: 40)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Imported from \(speaker): \(text)")
        .accessibilityValue(expanded ? "Expanded" : "Collapsed")
    }
}

/// Text without a wrapping `<tag …>` … `</tag>` envelope line pair.
func envelopeStripped(_ text: String) -> String {
    var lines = text.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false)
    if let first = lines.first?.trimmingCharacters(in: .whitespaces), first.range(of: #"^<[A-Za-z][\w-]*(\s[^>]*)?>$"#, options: .regularExpression) != nil {
        lines.removeFirst()
    }
    if let last = lines.last?.trimmingCharacters(in: .whitespaces), last.range(of: #"^</[A-Za-z][\w-]*>$"#, options: .regularExpression) != nil {
        lines.removeLast()
    }
    return lines.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
}

private struct StepView: View {
    let step: Run.Step
    let live: Bool
    let open: Bool

    var body: some View {
        switch step {
        case .tool(let call):
            ToolStep(call: call, live: live, compact: true)
        case .reasoning(let reasoning):
            ReasoningStep(reasoning: reasoning, live: live, expanded: open)
        case .approval(let request, let open):
            line(approvalText(request, open: open), symbol: open ? "hand.raised.fill" : "checkmark.shield", color: open ? Palette.approval : Palette.secondary)
        case .question(let question, let open):
            line(questionText(question, open: open), symbol: open ? "questionmark.bubble.fill" : question.chosenAnswers.isEmpty ? "clock.badge.xmark" : "checkmark.bubble", color: open ? Palette.approval : Palette.secondary)
        case .notice(let notice):
            ImportedStep(notice: notice)
        }
    }

    private func line(_ text: String, symbol: String, color: Color) -> some View {
        Label(text, systemImage: symbol)
            .font(.footnote)
            .foregroundStyle(color)
            .lineLimit(3)
            .frame(maxWidth: .infinity, minHeight: 36, alignment: .leading)
    }

    private func approvalText(_ request: ApprovalRequest, open: Bool) -> String {
        if open { return "Waiting for approval · \(request.title)" }
        let outcome = switch request.decision {
        case .allowOnce?: "Allowed once"
        case .allowSession?: "Allowed for this chat"
        case .deny?: "Denied"
        case .resolved?: "Answered"
        case nil: "Expired"
        }
        return "\(outcome) · \(request.title)"
    }

    private func questionText(_ question: QuestionRequest, open: Bool) -> String { question.summary(open: open) }
}

/// One tool call: a line with its status, opening to a native view of what it did (diff, `$ command` and output,
/// numbered lines, results, parameter chips) or its error; Raw shows the exact input and content.
struct ToolStep: View {
    let call: ToolCall
    let live: Bool
    /// Desk's compact list inside an opened tool sentence: verb, target in mono, meta on the right; the card opens below.
    var compact = false
    @State private var expanded = false
    /// The exact recorded input and content instead of the native view.
    @State private var raw = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    private var open: Bool { expanded }

    private var isEmbedCard: Bool {
        inlineDiffCounts != nil || hasTerminal || call.name == "bash" || call.name == "command_start"
    }

    var body: some View {
        let embed = isEmbedCard && (!compact || open)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { expanded = !open }
            } label: {
                if compact && !open { compactLine } else { HStack(spacing: 8) {
                    Image(systemName: ToolKind(call).symbol)
                        .font(.footnote)
                        .foregroundStyle(Palette.secondary)
                        .frame(width: 20)
                    Text(call.title.isEmpty ? call.name : call.title)
                        .font(titleIsCode || embed ? .footnote.monospaced() : .footnote)
                        .foregroundStyle(embed ? Palette.primary : Palette.secondary)
                        .lineLimit(embed ? 1 : 2)
                        .truncationMode(.middle)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if let counts = inlineDiffCounts {
                        DiffCounts(added: counts.added, removed: counts.removed)
                    }
                    if let duration, !embed {
                        Text(duration)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(Palette.secondary)
                    }
                    statusIcon
                }
                // A tighter line than a standalone control: rows stack 2pt apart and the whole width is the target.
                .padding(.horizontal, embed ? 10 : 0)
                .frame(minHeight: embed ? 36 : 32)
                .background(embed ? Color.white.opacity(0.02) : .clear)
                .contentShape(.rect)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(call.name): \(call.title)")
            .accessibilityValue("\(statusLabel), \(open ? "expanded" : "collapsed")")
            if !embed, open, let summary = toolLocation(call) {
                Text(summary).font(.caption.monospaced()).foregroundStyle(Palette.secondary)
                    .lineLimit(nil)
                    .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
                    .padding(.leading, 28).padding(.bottom, 6)
            }
            if call.status == .failed || call.status == .denied {
                Text(statusLabel)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(call.status == .denied ? Palette.approval : Palette.danger)
                    .padding(.leading, embed ? 10 : 28)
                    .padding(.bottom, embed ? 6 : 0)
            }
            // A folded Artifact call (a read, an asset upload) still offers the artifact it addressed.
            if let url = call.claudeArtifact?.openURL {
                Link(destination: url) {
                    Label("Open in Claude", systemImage: "arrow.up.right.square").font(.caption.weight(.medium))
                        .frame(minHeight: 44, alignment: .leading)
                }
                .padding(.leading, 28)
                .accessibilityHint(url.absoluteString)
            }
            if open {
                if embed { Hairline() }
                HStack {
                    Spacer(minLength: 0)
                    // The exact JSON input stays one tap away; the native view is the default.
                    Button(raw ? "Native" : "Raw") {
                        withAnimation(reduceMotion ? nil : .snappy) { raw.toggle() }
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Palette.secondary)
                    .buttonStyle(.plain)
                    .frame(minWidth: 44, minHeight: 32)
                    .contentShape(.rect)
                    .accessibilityLabel(raw ? "Show native view" : "Show raw input")
                    .accessibilityIdentifier("tool.raw.\(call.id)")
                }
                .padding(.horizontal, embed ? 10 : 0)
                .padding(.leading, embed ? 0 : 28)
                ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if raw {
                        if let input = call.input, !input.isEmpty {
                            CodeBlock(text: input.pretty, title: "input", compact: true)
                        }
                        ForEach(call.content.indices, id: \.self) { index in
                            ToolContentView(content: call.content[index])
                        }
                        if let output = call.output, !output.isEmpty, !hasTerminal {
                            CodeBlock(text: output, title: "output", compact: true)
                        }
                    } else {
                        NativeToolDetail(call: call)
                    }
                    if let error = call.error {
                        Label(error, systemImage: "exclamationmark.circle")
                            .font(.footnote)
                            .foregroundStyle(Palette.danger)
                            .textSelection(.enabled)
                    }
                }
                .padding(.horizontal, embed ? 10 : 0)
                .padding(.leading, embed ? 0 : 28)
                .padding(.bottom, 10)
                }
                .frame(maxHeight: 320)
            }
        }
        .background(embed ? Palette.inset : .clear, in: .rect(cornerRadius: embed ? 10 : 0))
        .overlay {
            if embed {
                RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1)
            }
        }
        .clipShape(.rect(cornerRadius: embed ? 10 : 0))
        .padding(.vertical, embed ? 2 : 0)
    }

    /// Desk's compact row: "Read", the target in mono, then the meta (diff counts, time) and a mark for unfinished work.
    private var compactLine: some View {
        let words = ToolVerb.split(call)
        return HStack(spacing: 10) {
            Text(words.verb)
                .font(.footnote)
                .foregroundStyle(Palette.secondary)
                .frame(width: 64, alignment: .leading)
            Text(words.target)
                .font(.footnote.monospaced())
                .foregroundStyle(Palette.secondary)
                .lineLimit(1)
                .truncationMode(.middle)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let counts = inlineDiffCounts {
                DiffCounts(added: counts.added, removed: counts.removed)
            } else if let duration {
                Text(duration)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.tertiary)
            }
            statusIcon
        }
        .frame(minHeight: 32)
        .contentShape(.rect)
    }

    private var hasTerminal: Bool {
        call.content.contains { content in
            guard case .terminal = content else { return false }
            return true
        }
    }

    private var duration: String? {
        guard let start = call.startedAt.flatMap(parseISODate), let end = call.endedAt.flatMap(parseISODate) else { return nil }
        let seconds = end.timeIntervalSince(start)
        return seconds < 1 ? "\(Int(seconds * 1000))ms" : formatDuration(seconds)
    }

    private var inlineDiffCounts: (added: Int, removed: Int)? {
        var added = 0
        var removed = 0
        var found = false
        for content in call.content {
            if case .diff(_, let oldText, let newText) = content {
                let c = LineDiff.counts(LineDiff.diff(old: oldText, new: newText))
                added += c.added
                removed += c.removed
                found = true
            }
        }
        if !found, let diff = ToolPresentation(call).inputDiff {
            let c = LineDiff.counts(LineDiff.diff(old: diff.oldText, new: diff.newText))
            added += c.added
            removed += c.removed
            found = true
        }
        return found && (added > 0 || removed > 0) ? (added, removed) : nil
    }

    /// Commands, git and bare tool names read as code; prose titles ("Read Trajectory.swift") stay in the text face unless
    /// the whole title is one path.
    private var titleIsCode: Bool {
        if call.title.isEmpty { return true }
        switch ToolKind(call) {
        case .run, .git: return true
        default: return !call.title.contains(" ") && (call.title.contains("/") || call.title.contains("\\"))
        }
    }

    /// Completed calls carry no mark, so only live, unfinished and failed work draws the eye.
    @ViewBuilder private var statusIcon: some View {
        switch call.status {
        case .pending, .inProgress:
            if live { ProgressView().controlSize(.mini) }
            else { Image(systemName: "minus").font(.caption2.weight(.semibold)).foregroundStyle(Palette.secondary) }
        case .completed:
            EmptyView()
        case .failed:
            Image(systemName: "xmark").font(.caption2.weight(.semibold)).foregroundStyle(Palette.danger)
        case .denied:
            Image(systemName: "hand.raised").font(.caption2).foregroundStyle(Palette.approval)
        }
    }

    private var statusLabel: String {
        switch call.status {
        case .pending, .inProgress: live ? "Running" : "Did not finish"
        case .completed: "Done"
        case .failed: "Failed"
        case .denied: "Denied"
        }
    }
}

private struct ReasoningStep: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let reasoning: AgentText
    let live: Bool
    @State private var expanded: Bool

    init(reasoning: AgentText, live: Bool, expanded: Bool) {
        self.reasoning = reasoning
        self.live = live
        _expanded = State(initialValue: expanded)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "sparkle")
                        .font(.footnote)
                        .foregroundStyle(Palette.secondary)
                        .frame(width: 20)
                    Text(live && !reasoning.complete ? "Thinking…" : "Thought")
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Palette.secondary)
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Palette.secondary.opacity(0.8))
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .accessibilityHidden(true)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            if expanded {
                Text(reasoning.text)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.leading, 28)
                    .padding(.bottom, 8)
            }
        }
    }
}

/// Typed tool content: the exact text, diff or terminal frame the core recorded.
struct ToolContentView: View {
    let content: ToolContent

    var body: some View {
        switch content {
        case .text(let text):
            CodeBlock(text: text, title: "text", compact: true)
        case .diff(let path, let oldText, let newText):
            DiffBlock(path: path, lines: LineDiff.hunks(LineDiff.diff(old: oldText, new: newText)))
        case .terminal(let command, let output, let exitCode):
            VStack(alignment: .leading, spacing: 6) {
                CodeBlock(text: "$ \(command)" + (output.isEmpty ? "" : "\n\(output)"), title: "terminal", compact: true)
                if let exitCode {
                    Text("exit \(exitCode)")
                        .font(.caption.monospaced())
                        .foregroundStyle(exitCode == 0 ? Palette.secondary : Palette.danger)
                }
            }
        case .unsupported(let type):
            Text("Content type \(type) is not supported by this app version.")
                .font(.caption)
                .foregroundStyle(Palette.secondary)
        }
    }
}

/// An opened tool card's default view, from `ToolPresentation`: what the tool did, not its JSON input.
struct NativeToolDetail: View {
    let call: ToolCall

    var body: some View {
        let presentation = ToolPresentation(call)
        let texts = Set(call.content.compactMap { content -> String? in
            if case .text(let text) = content { return text }
            return nil
        })
        let terminal = call.content.contains { if case .terminal = $0 { true } else { false } }
        VStack(alignment: .leading, spacing: 10) {
            if let header = presentation.header, presentation.kind == .command || presentation.kind == .search {
                strip(header, primary: presentation.kind == .command)
            }
            if !presentation.params.isEmpty {
                ToolParamChips(params: presentation.params)
            }
            if let diff = presentation.inputDiff {
                DiffBlock(path: diff.path, lines: LineDiff.hunks(LineDiff.diff(old: diff.oldText, new: diff.newText)))
            }
            if let written = presentation.written {
                CodeBlock(text: written, title: presentation.header ?? "written", compact: true)
            }
            ForEach(call.content.indices, id: \.self) { index in
                content(call.content[index], presentation)
            }
            if let output = call.output, !output.isEmpty, !terminal, !texts.contains(output) {
                CodeBlock(text: presentation.kind == .command ? ToolPresentation.bounded(output) : output,
                          title: bodyTitle(presentation, hasText: !texts.isEmpty), compact: true)
            }
        }
    }

    @ViewBuilder private func content(_ content: ToolContent, _ presentation: ToolPresentation) -> some View {
        switch content {
        case .text(let text):
            CodeBlock(text: presentation.kind == .command ? ToolPresentation.bounded(text) : text,
                      title: bodyTitle(presentation, hasText: false), compact: true)
        case .terminal(let command, let output, let exitCode):
            VStack(alignment: .leading, spacing: 6) {
                // The strip above already names the command unless the input carried none.
                if presentation.header == nil, !command.isEmpty { strip("$ \(command)", primary: true) }
                if !output.isEmpty { CodeBlock(text: ToolPresentation.bounded(output), title: "output", compact: true) }
                if let exitCode {
                    Text("exit \(exitCode)")
                        .font(.caption.monospaced())
                        .foregroundStyle(exitCode == 0 ? Palette.secondary : Palette.danger)
                }
            }
        default:
            ToolContentView(content: content)
        }
    }

    /// Read output is titled with its file and range; search output reads as results.
    private func bodyTitle(_ presentation: ToolPresentation, hasText: Bool) -> String {
        switch presentation.kind {
        case .read: hasText ? "output" : (presentation.header ?? "lines")
        case .search: "results"
        default: "output"
        }
    }

    private func strip(_ text: String, primary: Bool) -> some View {
        Text(text)
            .font(.footnote.monospaced())
            .foregroundStyle(primary ? Palette.primary : Palette.secondary)
            .lineLimit(6)
            .truncationMode(.tail)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(Palette.inset, in: .rect(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1))
    }
}

/// A tool's parameters as quiet chips, scrolling sideways when they run long.
struct ToolParamChips: View {
    let params: [ToolParam]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(params) { param in
                    HStack(spacing: 4) {
                        Text(param.key).foregroundStyle(Palette.secondary)
                        Text(param.value).foregroundStyle(Palette.primary.opacity(0.85))
                    }
                    .font(.caption2.monospaced())
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 8)
                    .frame(minHeight: 22)
                    .background(Color.white.opacity(0.06), in: .capsule)
                    .overlay(Capsule().strokeBorder(Palette.hairline, lineWidth: 1))
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("\(param.key): \(param.value)")
                }
            }
        }
    }
}

/// A unified diff for one file; changed lines carry a tint across the full width.
struct DiffBlock: View {
    let path: String
    let lines: [DiffLine]

    var body: some View {
        let counts = LineDiff.counts(lines)
        let numbers = diffLineNumbers(lines)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                Image(systemName: "doc.text")
                    .font(.caption)
                    .foregroundStyle(Palette.secondary)
                Text(path)
                    .font(.caption.monospaced())
                    .foregroundStyle(Palette.primary)
                    .lineLimit(1)
                    .truncationMode(.head)
                Spacer(minLength: 8)
                DiffCounts(added: counts.added, removed: counts.removed)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 38)
            .background(Color.white.opacity(0.02))
            Hairline()
            ScrollView(.horizontal, showsIndicators: false) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(lines.indices, id: \.self) { index in
                        DiffLineView(line: lines[index], number: numbers[index])
                    }
                }
                .fixedSize(horizontal: true, vertical: false)
                .padding(.vertical, 6)
            }
        }
        .background(Palette.inset, in: .rect(cornerRadius: 10))
        .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Palette.hairline, lineWidth: 1))
        .clipShape(.rect(cornerRadius: 10))
    }
}

struct DiffLineView: View {
    let line: DiffLine
    var number: DiffLineNumber? = nil

    var body: some View {
        Text(numberPrefix + prefix + line.text)
            .font(.footnote.monospaced())
            .foregroundStyle(color)
            .textSelection(.enabled)
            .padding(.horizontal, 12)
            .padding(.vertical, line.op == .skipped ? 4 : 1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint)
    }

    private var numberPrefix: String {
        guard let number, number.old != nil || number.new != nil else { return "" }
        return "\(number.old.map(String.init) ?? "–") \(number.new.map(String.init) ?? "–")  "
    }

    private var prefix: String {
        switch line.op {
        case .added: "+ "
        case .removed: "- "
        case .skipped: "⋯ "
        case .same: "  "
        }
    }

    private var color: Color {
        switch line.op {
        case .added: Palette.added
        case .removed: Palette.danger
        case .same, .skipped: Palette.secondary
        }
    }

    private var tint: Color {
        switch line.op {
        case .added: Palette.added.opacity(0.1)
        case .removed: Palette.danger.opacity(0.1)
        case .same, .skipped: .clear
        }
    }
}

struct DiffCounts: View {
    let added: Int
    let removed: Int

    var body: some View {
        HStack(spacing: 6) {
            Text("+\(added)").foregroundStyle(Palette.added)
            Text("−\(removed)").foregroundStyle(Palette.removed)
        }
        .font(.caption.monospacedDigit())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(added) lines added, \(removed) removed")
    }
}

/// A core notice. Long notices (compaction reports, pasted logs) fold to a few lines. Imported notices from other
/// speakers fold into runs as `ImportedStep`s instead.
/// An agent's message or result as one collapsed line, like a run header: who sent it and a one-line preview; opening
/// it shows the full text, a way to the agent's chat, and the routing header the line leaves out.
private struct AgentEntryRow: View {
    let entry: AgentEntry
    @Environment(ApolloStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var open = false

    var body: some View {
        let agent = entry.threadId.flatMap { store.threads[$0] }
        let label = entry.label(name: agent?.displayTitle)
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(reduceMotion ? nil : .snappy) { open.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: entry.failed ? "person.2.slash" : "person.2")
                        .font(.footnote)
                        .foregroundStyle(entry.failed ? Palette.approval : Palette.secondary)
                        .frame(width: 20)
                    Text(label)
                        .font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                    Spacer(minLength: 6)
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Palette.secondary)
                        .rotationEffect(.degrees(open ? 90 : 0))
                }
                .frame(minHeight: 44)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("agentEntry.header")
            .accessibilityLabel("\(label), not typed by you")
            .accessibilityValue(open ? "Expanded" : "Collapsed")
            .accessibilityHint("Shows the full message")
            .contextMenu {
                Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = entry.fullText }
            }
            if !open, !entry.preview.isEmpty {
                Text(entry.preview)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(1)
                    .padding(.leading, 28)
                    .padding(.bottom, 6)
                    .accessibilityHidden(true)
            }
            if open {
                VStack(alignment: .leading, spacing: 10) {
                    if entry.body.isEmpty { Text("No text.").font(.footnote).foregroundStyle(Palette.secondary) }
                    else { MarkdownText(entry.body) }
                    HStack(spacing: 18) {
                        if let agent {
                            Button(agent.isSubagent ? "Open Agent" : "Open Chat", systemImage: "arrow.up.right") { store.open(agent.id) }
                        }
                        Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = entry.fullText }
                    }
                    .font(.footnote.weight(.medium))
                    .buttonStyle(.plain)
                    .foregroundStyle(Palette.secondary)
                    if !entry.routing.isEmpty {
                        DisclosureGroup("Routing") {
                            Text(entry.routing.joined(separator: "\n"))
                                .font(.caption.monospaced())
                                .foregroundStyle(Palette.secondary)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .font(.footnote)
                        .tint(Palette.secondary)
                        .foregroundStyle(Palette.secondary)
                    }
                }
                .padding(.leading, 28)
                .padding(.bottom, 8)
                .transition(.opacity)
            }
        }
    }
}

private struct NoticeRow: View {
    let notice: Notice
    @State private var expanded = false

    private var long: Bool { notice.text.count > 280 || notice.text.reduce(0) { $1.isNewline ? $0 + 1 : $0 } > 3 }

    var body: some View {
        let content = HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: symbol)
                .font(.footnote)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                if let advisor = notice.advisor {
                    Text(advisor.severity.map { "Advisor · \($0)" } ?? "Advisor").font(.footnote.weight(.semibold))
                }
                Text(notice.text)
                    .font(.footnote)
                    .lineLimit(long && !expanded ? 4 : nil)
                    .multilineTextAlignment(.leading)
                if long {
                    Text(expanded ? "Show less" : "Show more").font(.footnote.weight(.medium))
                }
            }
        }
        .foregroundStyle(color)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(.rect)
        if long {
            Button { expanded.toggle() } label: { content }
                .buttonStyle(.plain)
                .accessibilityValue(expanded ? "Expanded" : "Collapsed")
        } else {
            content.textSelection(.enabled)
        }
    }

    private var symbol: String {
        if notice.advisor != nil { return "text.bubble" }
        switch notice.level {
        case .info: return "info.circle"
        case .warning: return "exclamationmark.triangle"
        case .error: return "xmark.octagon"
        }
    }

    private var color: Color {
        switch notice.level {
        case .info: Palette.secondary
        case .warning: Palette.approval
        case .error: Palette.danger
        }
    }
}

/// A failure in one readable line, with the provider's full text behind Details and a way to try again.
struct ErrorCard: View {
    let summary: String
    let details: String
    var retryLabel = "Retry"
    var retry: (() -> Void)?
    /// An older failure: one line until opened.
    var collapsed = false
    @State private var expanded = false
    @State private var opened = false

    var body: some View {
        if collapsed && !opened {
            Button { opened = true } label: {
                HStack(spacing: 8) {
                    Label(summary, systemImage: "exclamationmark.triangle")
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right").font(.caption2.weight(.semibold))
                }
                .font(.footnote)
                .foregroundStyle(Palette.danger)
                .frame(minHeight: 36)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows this earlier error")
        } else {
            card
        }
    }

    private var card: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(summary, systemImage: "exclamationmark.triangle.fill")
                .font(.subheadline)
                .foregroundStyle(Palette.danger)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            HStack(spacing: 8) {
                if let retry {
                    Button(retryLabel, systemImage: "arrow.clockwise", action: retry)
                        .font(.subheadline.weight(.medium))
                        .buttonStyle(.glass)
                        .accessibilityIdentifier("error.retry")
                }
                if details != summary {
                    Button("Details") { expanded = true }
                    .font(.subheadline.weight(.medium))
                    .buttonStyle(.glass)
                    .accessibilityIdentifier("error.details")
                }
            }
        }
        .padding(14)
        .background(Palette.danger.opacity(0.08), in: .rect(cornerRadius: 16))
        .sheet(isPresented: $expanded) {
            NavigationStack {
                ScrollView {
                    Text(details)
                        .font(.footnote.monospaced())
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding()
                        .accessibilityIdentifier("error.details.body")
                }
                .navigationTitle("Error details")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarLeading) { CopyButton(text: details, label: "Copy error details") }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { expanded = false }.accessibilityIdentifier("error.details.close")
                    }
                }
            }
            .presentationDetents([.large])
            .onAppear { endEditing() }
        }
    }
}

private struct StoppedRow: View {
    let reason: String?
    let retry: (() -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            Label(reason.map { "Stopped: \(errorSummary($0))" } ?? "Stopped", systemImage: "stop.circle")
                .font(.footnote)
                .foregroundStyle(Palette.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let retry {
                Button("Retry", systemImage: "arrow.clockwise", action: retry)
                    .font(.footnote.weight(.medium))
                    .buttonStyle(.glass)
            }
        }
    }
}

/// The top of a chat that opened on its latest page: one quiet line that brings in the page before, in place.
struct EarlierHistoryRow: View {
    let transcript: Transcript
    let load: () -> Void

    var body: some View {
        Group {
            if transcript.loadingOlder {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Loading earlier messages…")
                }
                .accessibilityElement(children: .combine)
            } else if let error = transcript.olderError {
                VStack(alignment: .leading, spacing: 6) {
                    Label("Couldn't load earlier messages: \(errorSummary(error))", systemImage: "exclamationmark.triangle")
                        .foregroundStyle(Palette.danger)
                        .lineLimit(2)
                    Button("Try Again", action: load)
                        .disabled(transcript.phase != .ready)
                        .font(.footnote.weight(.medium))
                        .buttonStyle(.plain)
                        .foregroundStyle(Palette.primary)
                        .frame(minHeight: 44)
                        .accessibilityIdentifier("history.retry")
                }
            } else {
                Button(action: load) {
                    HStack(spacing: 8) {
                        Image(systemName: "arrow.up")
                            .font(.caption.weight(.semibold))
                        Text("Show earlier messages")
                            .font(.subheadline.weight(.medium))
                        Spacer(minLength: 0)
                    }
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                // Reconnecting: the page would be asked for against a cursor about to be replaced.
                .disabled(transcript.phase != .ready)
                .accessibilityIdentifier("history.earlier")
                .accessibilityHint("Loads the previous part of this chat above this point")
            }
        }
        .font(.footnote)
        .foregroundStyle(Palette.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// One summary per turn (variant A): a turn's tool runs, agent groups and saved checklist collapse into one line where
/// its last work block was, so several work runs still give one line; the owner's words, Apollo's text between the runs,
/// the answer, artifacts and plans stay in order. A finished turn also tucks its thoughts, notices and agent messages
/// behind the line, as "Worked for…" did. A run waiting on the owner stays in view. "Show every step" in the card puts
/// every row back in place under the line.
enum WorkFold {
    enum Entry: Identifiable {
        case row(TrajectoryRow)
        case summary(TurnWork)

        var id: String {
            switch self {
            case .row(let row): row.id
            case .summary(let work): "summary:\(work.turnId)"
            }
        }
    }

    /// "13s", "2m 13s", "1h 24m".
    static func compact(_ seconds: TimeInterval) -> String {
        let whole = Int(seconds)
        if whole >= 3600 { return "\(whole / 3600)h \(whole / 60 % 60)m" }
        if whole >= 60 { return whole % 60 == 0 ? "\(whole / 60)m" : "\(whole / 60)m \(whole % 60)s" }
        return "\(whole)s"
    }

    /// `turns` time each line; `steps`: turns whose every step the owner put back in place.
    static func entries(_ rows: [TrajectoryRow], turns: [Turn] = [], steps: Set<String> = []) -> [Entry] {
        let byId = Dictionary(turns.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
        var out: [Entry] = []
        var start = 0
        while start < rows.count {
            var end = start
            while end < rows.count, rows[end].turnId == rows[start].turnId { end += 1 }
            let turnId = rows[start].turnId
            out += fold(Array(rows[start..<end]), turn: byId[turnId], steps: steps.contains(turnId))
            start = end
        }
        return out
    }

    /// One turn's rows: a finished turn folds only when it did tool or agent work; a live turn always carries its line.
    private static func fold(_ turn: [TrajectoryRow], turn record: Turn?, steps: Bool) -> [Entry] {
        guard !turn.isEmpty else { return [] }
        let live = turn.contains(where: \.live)
        var work = work(turn, turn: record)
        work.live = live
        guard live || !work.isEmpty else { return turn.map(Entry.row) }
        let collapses = { (row: TrajectoryRow) in isWork(row.kind) || (!live && isQuiet(row.kind)) }
        var rows = turn
        // The line says how long the turn took; the answer keeps only its time of day.
        if work.duration != nil { for i in rows.indices { rows[i].responseTime = nil } }
        if steps {
            let at = rows.firstIndex(where: collapses) ?? rows.count
            return rows[..<at].map(Entry.row) + [.summary(work)] + rows[at...].map(Entry.row)
        }
        let lastWork = rows.lastIndex { isWork($0.kind) }
        var out: [Entry] = []
        for (index, row) in rows.enumerated() {
            if index == lastWork { out.append(.summary(work)) }
            if !collapses(row) { out.append(.row(row)) }
        }
        if lastWork == nil { out.append(.summary(work)) }
        return out
    }

    /// The turn's work as the line and card count it.
    static func work(_ rows: [TrajectoryRow], turn: Turn?) -> TurnWork {
        var work = TurnWork(turnId: rows.first?.turnId ?? turn?.id ?? "")
        for row in rows {
            switch row.kind {
            case .part(.run(let run)): work.calls += run.tools
            case .part(.chatRun(let run)):
                for part in run.parts {
                    switch part {
                    case .tool(let call): work.calls.append(call)
                    case .agents(let calls): work.agentCalls += calls
                    }
                }
            case .part(.agents(let calls)): work.agentCalls += calls
            case .part(.checklist(_, let todos)): work.checklist = todos
            default: break
            }
        }
        let started = MessageTiming.date(turn?.startedAt)
        work.startedAt = started
        if let turn, turn.status != .running, let started, let ended = MessageTiming.date(turn.endedAt), ended >= started {
            work.duration = ended.timeIntervalSince(started)
        }
        return work
    }

    /// Work blocks: they always collapse into the line. A run waiting on the owner is not one.
    private static func isWork(_ kind: TrajectoryRow.Kind) -> Bool {
        switch kind {
        case .part(.run(let run)): run.waiting == nil
        case .part(.chatRun), .part(.agents), .part(.checklist): true
        default: false
        }
    }

    /// Thoughts, notices and agent messages: tucked behind a finished turn's line, as "Worked for…" tucked them.
    private static func isQuiet(_ kind: TrajectoryRow.Kind) -> Bool {
        switch kind {
        case .part(.thinking), .part(.notice), .part(.agent): true
        default: false
        }
    }
}

/// The agent is working and has nothing to show yet: Codex's shimmering "Thinking" line (still under Reduce Motion).
struct WorkingRow: View {
    var body: some View {
        ShimmerText(text: "Thinking", font: .body)
            .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Thinking")
            .accessibilityIdentifier("stream.thinking")
    }
}

func formatDuration(_ seconds: TimeInterval) -> String {
    let whole = Int(seconds.rounded())
    return whole < 60 ? "\(whole)s" : "\(whole / 60)m \(whole % 60)s"
}
