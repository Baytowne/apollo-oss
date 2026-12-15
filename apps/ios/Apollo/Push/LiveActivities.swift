@preconcurrency import ActivityKit
import Foundation
import UIKit
import os

private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "live-activity")

/// What a run's durable core events mean for its Live Activity. Pure, so local updates, tests and the dashboard's
/// pushes (which follow the same rules) agree on every seq: an older or repeated seq changes nothing and an ended run
/// stays ended.
nonisolated struct ApolloActivityFold: Equatable, Sendable {
    typealias State = ApolloActivityAttributes.ContentState

    enum Change: Equatable, Sendable {
        case update(State)
        /// The run is over: show its outcome until iOS or the owner dismisses it.
        case end(State)
        /// The chat is gone: take the activity down at once.
        case remove(State)

        var state: State {
            switch self {
            case .update(let state), .end(let state), .remove(let state): state
            }
        }
    }

    struct Pending: Equatable, Sendable {
        let requestId: String
        let title: String
        let createdAt: String
    }

    static let working = "Working"
    /// The dashboard's `summary` limit, in Unicode scalars.
    static let summaryLimit = 240

    let threadId: String
    /// The latest state these events imply.
    private(set) var state: State
    /// Approval and question requests waiting on the owner; the newest one is on screen.
    private(set) var pending: [Pending]

    /// A run whose `turn/started` had this seq.
    init(threadId: String, seq: Int) {
        self.threadId = threadId
        state = State(seq: seq, status: .working, summary: Self.working, requestId: nil)
        pending = []
    }

    /// An activity from an earlier launch, picked up from what it shows.
    init(threadId: String, state: State) {
        self.threadId = threadId
        self.state = state
        pending = state.requestId.map { [Pending(requestId: $0, title: state.summary, createdAt: "")] } ?? []
    }

    mutating func apply(_ envelope: EventEnvelope) -> Change? {
        guard envelope.seq > state.seq, !state.status.isTerminal else { return nil }
        let seq = envelope.seq
        switch envelope.event {
        case .turnStarted(let turn) where turn.threadId == threadId:
            // A fork replays its turns as `turn/started` carrying their final state.
            guard turn.status == .running else { return finish(turn, seq: seq) }
            pending = []
            return set(State(seq: seq, status: .working, summary: Self.working, requestId: nil))
        case .approvalRequested(let request) where request.threadId == threadId:
            pending.removeAll { $0.requestId == request.requestId }
            pending.append(Pending(requestId: request.requestId, title: request.title, createdAt: request.createdAt))
            return waiting(seq)
        case .approvalResolved(let id, let requestId, _) where id == threadId && pending.contains(where: { $0.requestId == requestId }):
            pending.removeAll { $0.requestId == requestId }
            return waiting(seq)
        case .questionRequested(let request) where request.threadId == threadId:
            pending.removeAll { $0.requestId == request.requestId }
            pending.append(Pending(requestId: request.requestId, title: request.question, createdAt: request.createdAt))
            return waiting(seq)
        case .questionAnswered(let id, let requestId, _, _) where id == threadId && pending.contains(where: { $0.requestId == requestId }):
            pending.removeAll { $0.requestId == requestId }
            return waiting(seq)
        case .turnEnded(let turn) where turn.threadId == threadId:
            return finish(turn, seq: seq)
        case .threadDeleted(let id) where id == threadId:
            pending = []
            state = State(seq: seq, status: .interrupted, summary: "Chat deleted", requestId: nil)
            return .remove(state)
        default:
            return nil
        }
    }

    /// Repairs a gap from `thread/get`: only the latest running turn's unresolved inputs remain actionable.
    mutating func reconcile(seq: Int, turns: [Turn], pending approvals: [ApprovalRequest], questions: [QuestionRequest] = []) -> Change? {
        guard seq > state.seq, !state.status.isTerminal, let turn = turns.max(by: { $0.index < $1.index }) else { return nil }
        guard turn.status == .running else { return finish(turn, seq: seq) }
        let waitingApprovals = approvals.filter { $0.threadId == threadId && $0.turnId == turn.id && $0.decision == nil }
            .map { Pending(requestId: $0.requestId, title: $0.title, createdAt: $0.createdAt) }
        let waitingQuestions = questions.filter { $0.threadId == threadId && $0.turnId == turn.id }
            .map { Pending(requestId: $0.requestId, title: $0.question, createdAt: $0.createdAt) }
        pending = (waitingApprovals + waitingQuestions).sorted { $0.createdAt < $1.createdAt }
        return waiting(seq)
    }

    private mutating func finish(_ turn: Turn, seq: Int) -> Change? {
        let next: State
        switch turn.status {
        case .completed: next = State(seq: seq, status: .completed, summary: "Finished", requestId: nil)
        case .aborted: next = State(seq: seq, status: .interrupted, summary: "Stopped", requestId: nil)
        // Provider errors can carry private diagnostics: they stay in the authenticated transcript, off the Lock Screen.
        case .error: next = State(seq: seq, status: .failed, summary: "The run failed.", requestId: nil)
        case .running: return nil
        }
        pending = []
        state = next
        return .end(next)
    }

    /// needsInput for the newest pending approval or question, otherwise working.
    private mutating func waiting(_ seq: Int) -> Change? {
        guard let request = pending.last else {
            return set(State(seq: seq, status: .working, summary: Self.working, requestId: nil))
        }
        return set(State(seq: seq, status: .needsInput, summary: Self.clip(request.title, or: "Needs input"), requestId: request.requestId))
    }

    /// Moves to `next`; an unchanged screen needs no ActivityKit update.
    private mutating func set(_ next: State) -> Change? {
        let changed = next.status != state.status || next.summary != state.summary || next.requestId != state.requestId
        state = next
        return changed ? .update(next) : nil
    }

    /// One line within the dashboard's summary limit.
    static func clip(_ text: String?, or fallback: String) -> String {
        let line = (text ?? "").split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return line.isEmpty ? fallback : String(String.UnicodeScalarView(line.unicodeScalars.prefix(summaryLimit)))
    }
}

/// Apollo runs as Live Activities, driven only by durable core events: a `turn/started` in the chat on screen starts
/// one, approvals move it to needsInput and back, `turn/ended` ends it. A lost socket changes nothing. While the app is
/// suspended the dashboard pushes the same states to the activity's own APNs token, registered here.
@MainActor
final class LiveActivities {
    typealias Attributes = ApolloActivityAttributes

    static let shared = LiveActivities()

    /// How long an unfinished run may go without news before it reads as possibly out of date.
    static let staleAfter: TimeInterval = 15 * 60

    private let api: ApolloPushAPI
    private let isActive: @MainActor () -> Bool
    private let fetchSnapshot: @MainActor (String) async throws -> ActivitySnapshot
    /// The chat on screen (`ApolloPush.showing`).
    private var viewing: String?
    /// Seq of the `turn/started` of each thread's running turn.
    private var running: [String: Int] = [:]
    /// By activity id: the local fold, the highest seq this process put on screen, token and registration state.
    private var folds: [String: ApolloActivityFold] = [:]
    private var shown: [String: Int] = [:]
    private var watchers: [String: [Task<Void, Never>]] = [:]
    private var tokens: [String: String] = [:]
    private var registered: [String: String] = [:]
    private var uploads: [String: Task<Void, Never>] = [:]
    /// Ended activities whose registration the dashboard has not yet confirmed removing.
    private var unregistered: Set<String> = []
    private var removals: [String: Task<Bool, Never>] = [:]
    /// ActivityKit calls in order: an older update never lands after an end.
    private var mutation: Task<Void, Never>?

    init(
        api: ApolloPushAPI = .live,
        isActive: @escaping @MainActor () -> Bool = { UIApplication.shared.applicationState == .active },
        snapshot: @escaping @MainActor (String) async throws -> ActivitySnapshot = LiveActivities.threadSnapshot
    ) {
        self.api = api
        self.isActive = isActive
        fetchSnapshot = snapshot
    }

    static func threadSnapshot(_ threadId: String) async throws -> ActivitySnapshot {
        // The newest turn, any running one and every open request are in the latest page: all a reconcile reads.
        try await ApolloStore.shared.call("thread/get", ["threadId": .string(threadId), "turnLimit_v1": .int(1)])
    }

    private var live: [Activity<Attributes>] {
        Activity<Attributes>.activities.filter { $0.activityState == .active || $0.activityState == .stale }
    }

    // MARK: - Durable events

    /// Folds one durable core event (`ApolloStore.onEvent`).
    func apply(_ envelope: EventEnvelope) {
        switch envelope.event {
        case .turnStarted(let turn): running[turn.threadId] = turn.status == .running ? envelope.seq : nil
        case .turnEnded(let turn): running[turn.threadId] = nil
        case .threadDeleted(let id): running[id] = nil
        default: break
        }
        guard let threadId = envelope.event.threadId ?? envelope.threadId else { return }
        for activity in live where activity.attributes.threadId == threadId {
            guard var fold = folds[activity.id] else { continue }
            let change = fold.apply(envelope)
            folds[activity.id] = fold
            if let change { commit(change, to: activity) }
        }
        if case .turnStarted(let turn) = envelope.event, turn.status == .running, turn.threadId == viewing {
            // After the rest of this burst has folded, so a replayed start followed by its end starts nothing.
            Task { self.startIfShowing(turn.threadId) }
        }
    }

    /// The chat on screen changed: a run already going there gets its activity now.
    func showing(_ threadId: String?) {
        viewing = threadId
        if let threadId { startIfShowing(threadId) }
    }

    /// The core link dropped: which turns are running is unknown until the next attach replays it. Activities are
    /// left exactly as they are; a lost socket is not an outcome.
    func linkLost() {
        running = [:]
    }

    /// After every attach: a resync or replay gap can skip events, so each live activity is checked against its
    /// thread's snapshot.
    func reconcile() {
        for activity in live { reconcile(activity) }
    }

    /// `fresh`: the activity was just started, so approvals asked before it existed show at once, and a run that
    /// turns out to have ended already is taken down instead of lingering as an outcome the owner never watched.
    private func reconcile(_ activity: Activity<Attributes>, fresh: Bool = false) {
        let id = activity.id, threadId = activity.attributes.threadId
        Task {
            do {
                let snapshot = try await fetchSnapshot(threadId)
                guard var fold = folds[id], let current = live.first(where: { $0.id == id }) else { return }
                let change = fold.reconcile(seq: snapshot.seq, turns: snapshot.turns, pending: snapshot.pendingApprovals, questions: snapshot.pendingQuestions ?? [])
                folds[id] = fold
                if fresh, case .end(let state) = change {
                    commit(.remove(state), to: current)
                } else if let change {
                    commit(change, to: current)
                }
            } catch let error as RPCError where error.code == .notFound {
                // The core no longer has this chat.
                folds[id] = nil
                enqueue { await activity.end(nil, dismissalPolicy: .immediate) }
            } catch {
                log.error("Live Activity check failed: \(error.localizedDescription, privacy: .public)")
            }
        }
    }

    private func startIfShowing(_ threadId: String) {
        guard threadId == viewing, let seq = running[threadId], isActive(),
              !live.contains(where: { $0.attributes.threadId == threadId }),
              ActivityAuthorizationInfo().areActivitiesEnabled
        else { return }
        // The previous run's outcome makes way for the new run.
        for old in Activity<Attributes>.activities where old.attributes.threadId == threadId {
            enqueue { await old.end(nil, dismissalPolicy: .immediate) }
        }
        let fold = ApolloActivityFold(threadId: threadId, seq: seq)
        let title = String((ApolloStore.shared.threads[threadId]?.displayTitle ?? "Chat").prefix(80))
        let activity: Activity<Attributes>
        do {
            activity = try Activity.request(attributes: Attributes(threadId: threadId, title: title), content: content(fold.state), pushType: .token)
        } catch {
            log.error("Live Activity not started: \(error.localizedDescription, privacy: .public)")
            return
        }
        folds[activity.id] = fold
        shown[activity.id] = seq
        watch(activity)
        reconcile(activity, fresh: true)
    }

    private func commit(_ change: ApolloActivityFold.Change, to activity: Activity<Attributes>) {
        let id = activity.id, state = change.state
        let displayed = activity.content.state
        // A push may already show this seq or a newer one, or have ended the run.
        guard state.seq > max(shown[id] ?? 0, displayed.seq), !displayed.status.isTerminal else { return }
        shown[id] = state.seq
        let content = content(state)
        switch change {
        case .update: enqueue { await activity.update(content) }
        case .end: enqueue { await activity.end(content, dismissalPolicy: .default) }
        case .remove: enqueue { await activity.end(content, dismissalPolicy: .immediate) }
        }
    }

    private func content(_ state: ApolloActivityFold.State) -> ActivityContent<ApolloActivityFold.State> {
        ActivityContent(state: state, staleDate: state.status.isTerminal ? nil : Date.now.addingTimeInterval(Self.staleAfter))
    }

    private func enqueue(_ work: @escaping @MainActor () async -> Void) {
        let previous = mutation
        mutation = Task {
            await previous?.value
            await work()
        }
    }

    // MARK: - Push registration

    /// Foreground and signed in: picks up activities from earlier launches and retries registrations and removals
    /// that failed.
    func restore() {
        for activity in Activity<Attributes>.activities {
            if activity.activityState == .active || activity.activityState == .stale {
                if folds[activity.id] == nil {
                    folds[activity.id] = ApolloActivityFold(threadId: activity.attributes.threadId, state: activity.content.state)
                }
                watch(activity)
                register(activity)
            } else if watchers[activity.id] == nil {
                // Ended while Apollo was not running.
                unregistered.insert(activity.id)
            }
        }
        for id in unregistered { Task { await unregister(id) } }
    }

    private func watch(_ activity: Activity<Attributes>) {
        let id = activity.id
        guard watchers[id] == nil else { return }
        watchers[id] = [
            Task { [weak self] in
                for await token in activity.pushTokenUpdates {
                    self?.tokens[id] = ApolloPushAPI.hex(token)
                    self?.register(activity)
                }
            },
            Task { [weak self] in
                for await state in activity.activityStateUpdates where state == .ended || state == .dismissed {
                    self?.ended(id)
                    return
                }
            },
        ]
        if let token = activity.pushToken {
            tokens[id] = ApolloPushAPI.hex(token)
            register(activity)
        }
    }

    /// POST /activities; re-sent on every foreground until acknowledged, and for every new token.
    private func register(_ activity: Activity<Attributes>) {
        let id = activity.id
        guard watchers[id] != nil, let token = tokens[id], registered[id] != token, uploads[id] == nil else { return }
        let minimumSeq = max(shown[id] ?? 0, activity.content.state.seq)
        uploads[id] = Task { [api] in
            do {
                try await api.registerActivity(id: id, threadId: activity.attributes.threadId, token: token, minimumSeq: minimumSeq)
                if watchers[id] != nil { registered[id] = token }
            } catch {
                log.error("Live Activity registration failed: \(error.localizedDescription, privacy: .public)")
            }
            uploads[id] = nil
            // A newer token arrived while this one was in flight.
            if registered[id] == token, tokens[id] != token { register(activity) }
        }
    }

    /// The activity ended (here, by a push, or the owner dismissed it): the dashboard must stop pushing to it.
    private func ended(_ id: String) {
        watchers.removeValue(forKey: id)?.forEach { $0.cancel() }
        folds[id] = nil
        shown[id] = nil
        tokens[id] = nil
        registered[id] = nil
        unregistered.insert(id)
        Task { await unregister(id) }
    }

    /// DELETE /activities, one at a time per activity; true once the dashboard confirmed it.
    @discardableResult
    private func unregister(_ id: String) async -> Bool {
        let removal: Task<Bool, Never>
        if let inFlight = removals[id] {
            removal = inFlight
        } else {
            let upload = uploads[id]
            removal = Task { [api] in
                // An in-flight POST must land first, or it would recreate the registration after this DELETE.
                await upload?.value
                do {
                    try await api.unregisterActivity(id: id)
                    return true
                } catch {
                    log.error("Live Activity removal failed, retried on the next foreground: \(error.localizedDescription, privacy: .public)")
                    return false
                }
            }
            removals[id] = removal
        }
        // Cancelling the caller (the sign-out deadline) cancels the request.
        let removed = await withTaskCancellationHandler { await removal.value } onCancel: { removal.cancel() }
        removals[id] = nil
        if removed { unregistered.remove(id) }
        return removed
    }

    // MARK: - Sign-out

    /// Ends every Apollo activity at once. Their registrations stay queued for `unregisterAll()`; in-flight POSTs are
    /// cancelled so sign-out keeps its deadline offline, and each still settles before its DELETE.
    func endAll() {
        for activity in Activity<Attributes>.activities {
            watchers.removeValue(forKey: activity.id)?.forEach { $0.cancel() }
            unregistered.insert(activity.id)
            enqueue { await activity.end(nil, dismissalPolicy: .immediate) }
        }
        for upload in uploads.values { upload.cancel() }
        folds = [:]
        shown = [:]
        tokens = [:]
        registered = [:]
        running = [:]
        viewing = nil
    }

    /// Removes every queued registration while the id_token still works (before sign-in sign-out); true when the
    /// dashboard confirmed each one.
    func unregisterAll() async -> Bool {
        let ids = unregistered
        return await withTaskGroup(of: Bool.self) { group in
            for id in ids { group.addTask { await self.unregister(id) } }
            var all = true
            for await removed in group { all = all && removed }
            return all
        }
    }
}

/// Only what a reconcile needs from `thread/get`.
struct ActivitySnapshot: Decodable, Sendable {
    let seq: Int
    let turns: [Turn]
    let pendingApprovals: [ApprovalRequest]
    let pendingQuestions: [QuestionRequest]?
}
