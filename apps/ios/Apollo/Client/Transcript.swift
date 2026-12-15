import Foundation
import Observation

/// One thread's turns and items: a `thread/get` snapshot plus the live events folded after it. A long chat may hold
/// only its latest page (`history`); older pages go in front of it on request, already settled, never replayed.
@MainActor @Observable
final class Transcript {
    enum Phase: Equatable {
        case empty
        case loading
        case ready
        case failed(String)
    }

    let threadId: String
    private(set) var phase: Phase = .empty
    /// Snapshot or completion actually folded into this view. Streaming deltas do not send receipts.
    private(set) var readThrough = 0
    private(set) var turns: [Turn] = []
    private(set) var items: [Item] = []
    /// Requests the core refused as no longer open: answered elsewhere, timed out, lost to a core restart, or (for a
    /// question) not one of this chat's.
    private(set) var expiredRequests: Set<String> = []
    /// requestIds of the questions the core still waits on. A question with no answer outside this set expired or its
    /// turn ended.
    private(set) var openQuestions: Set<String> = []
    /// Which part of the chat `items` holds. `.whole` unless a windowed snapshot left older turns on the core.
    private(set) var history: SnapshotHistory = .whole
    /// An older page is on its way.
    private(set) var loadingOlder = false
    /// Why the last older page did not load; cleared by the next attempt.
    private(set) var olderError: String?
    /// Bumps on every change to what this transcript shows. Derived lists are cached against it.
    private(set) var revision = 0
    /// Bumps only when a tool call changes, so file-change summaries are not rebuilt for streamed text.
    private(set) var toolRevision = 0

    @ObservationIgnored private var position: [String: Int] = [:]
    /// Live events that arrived while the snapshot was in flight.
    @ObservationIgnored private var buffered: [EventEnvelope] = []
    /// Highest seq reflected in `items`: the snapshot's own seq, then each folded event.
    @ObservationIgnored private(set) var foldedThrough = 0
    @ObservationIgnored private(set) var loadGeneration = 0
    /// Seq of the live event that last changed each item, so an older page read before that event cannot undo it.
    @ObservationIgnored private var liveSeq: [String: Int] = [:]
    @ObservationIgnored private var memo: [String: (revision: Int, value: Any)] = [:]

    init(threadId: String) {
        self.threadId = threadId
    }

    /// Older turns exist on the core that this transcript does not hold yet.
    var hasOlder: Bool { !history.complete }

    /// The lowest turn index held: a reload asks for at least this far back, so pages the reader opened stay open.
    var oldestTurnIndex: Int? { turns.first?.index }

    /// The chat's newest plan: the newest one held, else the one the core named in a page not loaded yet.
    var latestPlanId: String? {
        memoized("latestPlanId", at: revision) { () -> String? in
            for case .plan(let plan) in items.reversed() { return plan.id }
            return history.latestPlanId
        }
    }

    var pendingApprovals: [ApprovalRequest] {
        pendingRequests.compactMap { item in
            guard case .approval(let request) = item else { return nil }
            return request
        }
    }

    /// Approvals and questions the core still waits on, oldest first: what the composer dock asks the owner about.
    var pendingRequests: [Item] {
        memoized("pendingRequests", at: revision) {
            items.filter { item in
                switch item {
                case .approval(let request):
                    request.decision == nil && !expiredRequests.contains(request.requestId)
                case .question(let question):
                    question.answer == nil && openQuestions.contains(question.requestId) && !expiredRequests.contains(question.requestId)
                default:
                    false
                }
            }
        }
    }

    /// `make` once per `revision` (read here, so observers still update), however many views ask in one render.
    func memoized<Value>(_ key: String, at revision: Int, _ make: () -> Value) -> Value {
        if let hit = memo[key], hit.revision == revision, let value = hit.value as? Value { return value }
        let value = make()
        memo[key] = (revision, value)
        return value
    }

    private func changed(tools: Bool) {
        revision &+= 1
        if tools { toolRevision &+= 1 }
    }

    /// Keep the last visible snapshot while reconnecting, but do not animate missed events into it.
    /// The next load replaces it with current server state before accepting new live deltas.
    func prepareForReconnect() {
        loadGeneration += 1
        phase = .empty
        buffered = []
        loadingOlder = false
    }

    func beginLoad() {
        loadGeneration += 1
        phase = .loading
        buffered = []
        loadingOlder = false
    }

    func failLoad(_ message: String) {
        phase = .failed(message)
        buffered = []
    }

    /// Replaces the fold with a snapshot, then folds the buffered live events newer than it.
    /// Events at or below `snapshot.seq` are already inside the snapshot and stay skipped afterwards too.
    func applySnapshot(_ snapshot: ThreadSnapshot) {
        turns = snapshot.turns.sorted { $0.index < $1.index }
        items = snapshot.items
        position = Self.positions(items)
        let pending = Set(snapshot.pendingApprovals.map(\.requestId))
        expiredRequests = Set(items.compactMap { item in
            guard case .approval(let request) = item, request.decision == nil, !pending.contains(request.requestId) else { return nil }
            return request.requestId
        })
        foldedThrough = snapshot.seq
        readThrough = snapshot.seq
        history = snapshot.history ?? .whole
        liveSeq = [:]
        loadingOlder = false
        olderError = nil
        phase = .ready
        openQuestions = Set((snapshot.pendingQuestions ?? []).map(\.requestId))
        changed(tools: true)
        let replay = buffered
        buffered = []
        for envelope in replay { apply(envelope) }
    }

    /// Starts an older page, unless one is on its way or nothing older exists. Returns the generation to answer with.
    func beginOlder() -> Int? {
        guard phase == .ready, hasOlder, !loadingOlder, history.beforeTurnIndex != nil else { return nil }
        loadingOlder = true
        olderError = nil
        return loadGeneration
    }

    func failOlder(_ message: String, generation: Int) {
        guard generation == loadGeneration, loadingOlder else { return }
        loadingOlder = false
        olderError = message
    }

    /// Puts an older page (`thread/get { beforeTurnIndex_v1 }`) in front of what is shown, as settled history. Older
    /// turns are finished, so live events rarely touch them: an item a live event changed after the page was read keeps
    /// its live copy, and one that arrived live ahead of its page moves back to its place in the chat. A reply for
    /// another load generation or cursor changes nothing.
    func applyOlder(_ page: ThreadSnapshot, generation: Int) {
        guard generation == loadGeneration, loadingOlder else { return }
        loadingOlder = false
        guard phase == .ready, let before = history.beforeTurnIndex, let paged = page.history,
              page.turns.allSatisfy({ $0.index < before }) else { return }
        var moved = Set<String>()
        let older = page.items.map { item -> Item in
            guard let i = position[item.id] else { return item }
            moved.insert(item.id)
            return (liveSeq[item.id] ?? 0) > page.seq ? items[i] : item
        }
        items = older + (moved.isEmpty ? items : items.filter { !moved.contains($0.id) })
        position = Self.positions(items)
        let held = Set(turns.map(\.id))
        turns = (page.turns.filter { !held.contains($0.id) } + turns).sorted { $0.index < $1.index }
        let pending = Set(page.pendingApprovals.map(\.requestId))
        for case .approval(let request) in older where request.decision == nil && !pending.contains(request.requestId) {
            expiredRequests.insert(request.requestId)
        }
        // A page that does not move the cursor back could never finish: treat it as the start of the chat.
        let progressed = paged.beforeTurnIndex.map { $0 < before } ?? true
        history = paged.complete || !progressed ? SnapshotHistory(complete: true, beforeTurnIndex: nil, olderTurns: 0, latestPlanId: history.latestPlanId)
            : SnapshotHistory(complete: false, beforeTurnIndex: paged.beforeTurnIndex, olderTurns: paged.olderTurns, latestPlanId: history.latestPlanId)
        changed(tools: true)
    }

    /// Drops the fold after the core lost our cursor; the open view loads a fresh snapshot.
    func reset() {
        loadGeneration += 1
        phase = .empty
        turns = []
        items = []
        position = [:]
        buffered = []
        expiredRequests = []
        foldedThrough = 0
        readThrough = 0
        openQuestions = []
        history = .whole
        loadingOlder = false
        olderError = nil
        liveSeq = [:]
        memo = [:]
        changed(tools: true)
    }

    func markExpired(_ requestId: String) {
        expiredRequests.insert(requestId)
        changed(tools: false)
    }

    func apply(_ envelope: EventEnvelope) {
        switch phase {
        case .loading:
            buffered.append(envelope)
            return
        case .empty, .failed:
            return
        case .ready:
            break
        }
        guard envelope.seq > foldedThrough else { return }
        foldedThrough = envelope.seq
        if case .turnEnded(let turn) = envelope.event, turn.status == .completed || turn.status == .error {
            readThrough = envelope.seq
        }
        var tools = false
        switch envelope.event {
        case .turnStarted(let turn), .turnEnded(let turn):
            if let i = turns.firstIndex(where: { $0.id == turn.id }) {
                // A turn payload without its checkpoint keeps the one `turn/checkpoint` already folded.
                var next = turn
                if next.checkpoint == nil { next.checkpoint = turns[i].checkpoint }
                turns[i] = next
            } else {
                turns.append(turn)
                turns.sort { $0.index < $1.index }
            }
            if case .turnEnded = envelope.event, turn.status != .running {
                for item in items {
                    switch item {
                    case .approval(let request) where request.turnId == turn.id && request.decision == nil:
                        expiredRequests.insert(request.requestId)
                    case .question(let question) where question.turnId == turn.id:
                        openQuestions.remove(question.requestId)
                    default: break
                    }
                }
            }
        case .turnCheckpoint(_, let turnId, let checkpoint):
            // In place on the turn it belongs to; a turn not held (an older page) gets it from its snapshot.
            guard let i = turns.firstIndex(where: { $0.id == turnId }) else { return }
            turns[i].checkpoint = checkpoint
        case .itemStarted(let item), .itemCompleted(let item):
            tools = Self.isTool(item) || position[item.id].map { Self.isTool(items[$0]) } == true
            upsert(item, seq: envelope.seq)
        case .itemDelta(_, let itemId, let delta):
            guard let i = position[itemId] else { return }
            items[i].apply(delta)
            liveSeq[itemId] = envelope.seq
            tools = Self.isTool(items[i])
        case .approvalRequested(let request):
            if position[request.id] == nil { upsert(.approval(request), seq: envelope.seq) }
        case .approvalResolved(_, let requestId, let decision):
            // Exact match on requestId: a decision never lands on another request of the same tool.
            for i in items.indices {
                guard case .approval(var request) = items[i], request.requestId == requestId else { continue }
                request.decision = decision
                items[i] = .approval(request)
                liveSeq[request.id] = envelope.seq
            }
        case .questionRequested(let question):
            if position[question.id] == nil { upsert(.question(question), seq: envelope.seq) }
            openQuestions.insert(question.requestId)
        case .questionAnswered(_, let requestId, let answer, let answers):
            // Exact match on requestId; nil closes the question with no answer, never with a chosen option.
            openQuestions.remove(requestId)
            for i in items.indices {
                guard case .question(var question) = items[i], question.requestId == requestId else { continue }
                question.answer = answer
                question.answers = answers
                items[i] = .question(question)
                liveSeq[question.id] = envelope.seq
            }
        default:
            return
        }
        changed(tools: tools)
    }

    private func upsert(_ item: Item, seq: Int) {
        liveSeq[item.id] = seq
        if let i = position[item.id] {
            items[i] = item
        } else {
            position[item.id] = items.count
            items.append(item)
        }
    }

    private static func positions(_ items: [Item]) -> [String: Int] {
        Dictionary(items.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { _, last in last })
    }

    private static func isTool(_ item: Item) -> Bool {
        if case .tool = item { return true }
        return false
    }
}

// MARK: - Diff summary

/// A file this chat edited, as the net change from its first edit's old text to its last edit's new text.
struct FileChange: Identifiable, Equatable, Sendable {
    let path: String
    let oldText: String
    let newText: String
    var id: String { path }
}

extension Transcript {
    /// Net edits from completed file-tool calls (edit/write content is full-file diff text), over the items held: with
    /// `hasOlder`, load the whole chat first for the chat's own baseline. Rebuilt only when a tool call changes.
    var fileChanges: [FileChange] {
        memoized("fileChanges", at: toolRevision) { Self.fileChanges(items) }
    }

    private static func fileChanges(_ items: [Item]) -> [FileChange] {
        FileChange.net(items.compactMap { if case .tool(let call) = $0 { call } else { nil } })
    }
}

extension Transcript {
    /// The conversation as Markdown: prompts, answers and plans, without tool work.
    func markdown(title: String) -> String {
        var parts = ["# \(title)"]
        for item in items {
            switch item {
            case .user(let message) where AgentEntry(message) != nil:
                parts.append("**\(AgentEntry(message)!.label()) (agent, not you)**\n\n\(message.text)")
            case .user(let message):
                let files = (message.attachments ?? []).map { "\n\n_Attachment: \($0.name)_" }.joined()
                parts.append("**You**\n\n\(message.text)\(files)")
            case .assistant(let message) where !message.text.isEmpty:
                parts.append("**Apollo**\n\n\(message.text)")
            case .plan(let plan):
                parts.append("**Plan: \(plan.title)**\n\n\(plan.text)")
            default:
                break
            }
        }
        return parts.joined(separator: "\n\n")
    }
}
