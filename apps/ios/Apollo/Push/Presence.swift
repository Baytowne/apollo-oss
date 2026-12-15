import Foundation
import os

private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "push")

/// The chat Shell has open is the one on screen; one value drives both server presence and foreground alert handling.
enum VisibleThread {
    static func viewing(_ threadId: String?, active: Bool, signedIn: Bool, online: Bool) -> String? {
        active && signedIn && online ? threadId : nil
    }
}

/// Tells the dashboard which chat this phone is showing, so only this device skips alerts for it while the owner can see it.
/// The server forgets a claim after 60 s, so it is re-sent every 15 s while that chat stays on screen, and cleared as
/// soon as the app leaves the foreground, the core link drops or no chat is open. PUTs run one at a time and each
/// decides from the latest target when its turn comes, so the server never sees them out of order.
@MainActor
final class PresenceReporter {
    struct Viewing: Equatable, Sendable {
        let token: String
        let threadId: String
    }

    enum Put: Equatable, Sendable {
        case show(Viewing)
        case clear(token: String)
    }

    static let refresh: Duration = .seconds(15)

    private let put: @MainActor (Put) async throws -> Void
    private(set) var target: Viewing?
    /// What the dashboard may believe this device shows. Set before each PUT, so a claim whose response was lost is
    /// still cleared later.
    private(set) var claimed: Viewing?
    /// The dashboard acknowledged `claimed`.
    private var confirmed = false
    private var chain: Task<Void, Never>?
    private var ticker: Task<Void, Never>?

    init(put: @escaping @MainActor (Put) async throws -> Void) {
        self.put = put
    }

    /// The chat on screen right now, or nil. Returns the queued PUT for callers that wait on it.
    @discardableResult
    func set(_ viewing: Viewing?) -> Task<Void, Never> {
        if viewing != target {
            target = viewing
            restartTicker()
        }
        return enqueue(refresh: false)
    }

    /// The refresh beat: re-sends the current claim.
    @discardableResult
    func tick() -> Task<Void, Never> {
        enqueue(refresh: true)
    }

    /// Forgets everything without a PUT: removing the device on the dashboard already dropped its presence.
    func reset() {
        target = nil
        claimed = nil
        confirmed = false
        ticker?.cancel()
        ticker = nil
    }

    /// The PUT the dashboard needs now, if any.
    func next(refresh: Bool) -> Put? {
        if let target {
            return refresh || target != claimed || !confirmed ? .show(target) : nil
        }
        return claimed.map { .clear(token: $0.token) }
    }

    private func enqueue(refresh: Bool) -> Task<Void, Never> {
        let previous = chain
        let task = Task {
            await previous?.value
            await self.send(refresh: refresh)
        }
        chain = task
        return task
    }

    private func send(refresh: Bool) async {
        guard let put = next(refresh: refresh) else { return }
        if case .show(let viewing) = put {
            claimed = viewing
            confirmed = false
        }
        do {
            try await self.put(put)
            switch put {
            case .show: confirmed = true
            case .clear: claimed = nil
            }
        } catch {
            log.error("presence update failed: \(error.localizedDescription, privacy: .public)")
        }
    }

    private func restartTicker() {
        ticker?.cancel()
        ticker = nil
        guard target != nil else { return }
        ticker = Task { [weak self] in
            while true {
                do { try await Task.sleep(for: Self.refresh) } catch { return }
                guard let self else { return }
                self.tick()
            }
        }
    }
}
