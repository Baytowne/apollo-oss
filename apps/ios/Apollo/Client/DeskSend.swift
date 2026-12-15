import Foundation

/// Where a message from the Desk composer goes (SPEC: Composer, Keys). While a run is active, Send steers it
/// (`thread/steer`) and Queue holds the message for after it (`thread/queue/add`); text that repeats a queued message
/// sends that one in now (`thread/queue/steer`). An idle chat starts a turn.
enum SendRoute: Equatable, Sendable {
    case prompt
    case steer
    case queue
    case steerQueued(String)

    /// `queueRequested`: the owner chose Queue rather than Send. `waiting`: the run is paused on the owner's answer to a
    /// docked question or approval, so a plain Send waits in the queue too, as it always has.
    static func decide(busy: Bool, waiting: Bool, queueRequested: Bool, repeatsQueued: String?) -> SendRoute {
        if let repeatsQueued { return .steerQueued(repeatsQueued) }
        guard busy else { return .prompt }
        if queueRequested || waiting { return .queue }
        return .steer
    }

    /// The failure line's start when the core refused it.
    var failurePrefix: String {
        switch self {
        case .prompt: "Not sent"
        case .steer, .steerQueued: "Not added to the run"
        case .queue: "Not queued"
        }
    }
}

/// The red "New" rule (SPEC: Chat, Unread): a chat that had an unread reply when it was opened shows the rule above
/// that reply, the newest finished turn's work after its prompt. The rule stays for this visit.
enum NewRule {
    /// The row the rule sits above, or nil. `rows` are the trajectory's rows in order.
    static func anchor(_ rows: [TrajectoryRow]) -> String? {
        guard let lastTurn = rows.last?.turnId else { return nil }
        let turn = rows.filter { $0.turnId == lastTurn }
        return turn.first { row in
            if case .part(.user) = row.kind { return false }
            return true
        }?.id
    }
}
