import SwiftUI
import UIKit
import UserNotifications
import os

private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "push")

/// The `apollo` object of a Apollo alert. Approval and question alerts name the exact request their actions answer;
/// a finished alert names none.
nonisolated struct ApolloPushPayload: Equatable, Sendable {
    enum Kind: String, Sendable {
        case approval, question, finished
    }

    let kind: Kind
    let threadId: String
    let requestId: String?
    let seq: Int

    init(kind: Kind, threadId: String, requestId: String?, seq: Int) {
        self.kind = kind
        self.threadId = threadId
        self.requestId = requestId
        self.seq = seq
    }

    init?(_ userInfo: [AnyHashable: Any]) {
        guard let apollo = userInfo["apollo"] as? [String: Any],
              let kind = (apollo["type"] as? String).flatMap(Kind.init(rawValue:)),
              let threadId = apollo["threadId"] as? String, Self.isID(threadId),
              let seq = apollo["seq"] as? Int, seq >= 0
        else { return nil }
        let requestId = apollo["requestId"] as? String
        if kind == .finished {
            guard requestId == nil else { return nil }
        } else {
            guard let requestId, Self.isID(requestId) else { return nil }
        }
        self.init(kind: kind, threadId: threadId, requestId: requestId, seq: seq)
    }

    var userInfo: [String: Any] {
        var apollo: [String: Any] = ["type": kind.rawValue, "threadId": threadId, "seq": seq]
        if let requestId { apollo["requestId"] = requestId }
        return ["apollo": apollo]
    }

    /// Thread and request ids as the core mints and the dashboard accepts them.
    static func isID(_ value: String) -> Bool {
        value.wholeMatch(of: /[A-Za-z0-9_-]{1,128}/) != nil
    }
}

/// Answers an approval or question from its notification only when the core still lists exactly that request as
/// pending: the same threadId and requestId in `thread/get`'s `pendingApprovals`. A request answered elsewhere, expired
/// or replaced gets no answer at all.
@MainActor
struct ApprovalResponder {
    enum Outcome: Equatable {
        case answered
        /// No longer pending: nothing was sent.
        case stale
        /// sign-in is signed out on this phone: nothing was sent and nothing should be offered again.
        case signedOut
        /// The core could not be reached or refused for another reason.
        case failed
    }

    /// `pendingApprovals` of `thread/get` for a thread.
    var pending: @MainActor (String) async throws -> [ApprovalRequest]
    var resolve: @MainActor (ApprovalRequest, ApprovalDecision) async throws -> Void

    /// Through `ApolloStore`, which opens a short-lived authenticated socket when a notification action wakes the app.
    static let live = ApprovalResponder(
        pending: { threadId in
            // One turn is enough: a page always keeps every open request, and a woken app has little time for a long chat.
            let snapshot: PendingApprovals = try await ApolloStore.shared.call("thread/get", ["threadId": .string(threadId), "turnLimit_v1": .int(1)])
            return snapshot.pendingApprovals
        },
        resolve: { request, decision in try await ApolloStore.shared.resolve(request, decision) }
    )

    static func match(_ pending: [ApprovalRequest], threadId: String, requestId: String) -> ApprovalRequest? {
        pending.first { $0.threadId == threadId && $0.requestId == requestId && $0.decision == nil }
    }

    func answer(threadId: String, requestId: String, decision: ApprovalDecision) async -> Outcome {
        do {
            guard let request = Self.match(try await pending(threadId), threadId: threadId, requestId: requestId) else { return .stale }
            try await resolve(request, decision)
            return .answered
        } catch let error as RPCError where error.code == .requestExpired || error.code == .notFound {
            return .stale
        } catch let error as BayIDAuthError where error == .notSignedIn || error == .sessionEnded {
            return .signedOut
        } catch {
            log.error("approval action failed: \(error.localizedDescription, privacy: .public)")
            return .failed
        }
    }
}

/// Only what an action needs from `thread/get`.
private struct PendingApprovals: Decodable, Sendable {
    let pendingApprovals: [ApprovalRequest]
}

/// Apollo alerts on this phone: notification categories and actions, APNs device registration with the dashboard,
/// presence for the chat on screen, and the unregistration that must precede sign-in sign-out.
@MainActor
final class ApolloPush {
    static let shared = ApolloPush()

    nonisolated static let approvalCategory = "APOLLO_APPROVAL"
    nonisolated static let questionCategory = "APOLLO_QUESTION"
    nonisolated static let allowAction = "APOLLO_ALLOW_ONCE"
    nonisolated static let denyAction = "APOLLO_DENY"
    nonisolated static let openQuestionAction = "APOLLO_OPEN_QUESTION"

    /// The last token the dashboard acknowledged, kept across launches so sign-out can remove a registration made
    /// before this launch's APNs token arrived (or in a launch where alerts were since turned off).
    nonisolated static let registeredKey = "apollo.push.registeredDevice"

    private let api: ApolloPushAPI
    private let responder: ApprovalResponder
    private let activities: LiveActivities
    /// This launch's APNs device token (lowercase hex).
    private(set) var deviceToken: String?
    /// The token the dashboard acknowledged this launch.
    private(set) var registeredToken: String?
    /// The chat on screen while the app is active, signed in and linked to the core.
    private(set) var viewing: String?
    private var uploading: Task<Void, Never>?
    private var presence: PresenceReporter!

    init(api: ApolloPushAPI = .live, responder: ApprovalResponder = .live, activities: LiveActivities = .shared) {
        self.api = api
        self.responder = responder
        self.activities = activities
        presence = PresenceReporter { [weak self, api] put in
            // Finish even if iOS suspends the app right after it backgrounds.
            let background = BayIDBackgroundTime()
            defer { background.end() }
            do {
                switch put {
                case .show(let viewing): try await api.presence(viewing.token, threadId: viewing.threadId)
                case .clear(let token): try await api.presence(token, threadId: nil)
                }
            } catch let refused as ApolloPushAPI.Refused where refused.status == 404 {
                // The dashboard dropped this device (expiry, dead token): register again, which re-sends presence.
                self?.deviceForgotten()
                throw refused
            }
        }
    }

    /// A question has choices in the app; never offer a misleading Allow/Deny on its notification.
    nonisolated static func registerCategories() {
        let allow = UNNotificationAction(identifier: allowAction, title: "Allow once", options: [.authenticationRequired])
        let deny = UNNotificationAction(identifier: denyAction, title: "Deny", options: [.destructive])
        let openQuestion = UNNotificationAction(identifier: openQuestionAction, title: "Open question", options: [.foreground])
        UNUserNotificationCenter.current().setNotificationCategories([
            UNNotificationCategory(identifier: approvalCategory, actions: [allow, deny], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "Apollo needs your approval", options: []),
            UNNotificationCategory(identifier: questionCategory, actions: [openQuestion], intentIdentifiers: [],
                                   hiddenPreviewsBodyPlaceholder: "Apollo has a question", options: []),
        ])
    }

    // MARK: - Device registration

    /// Foreground and signed in: asks for alerts once, fetches the APNs token every launch (Apple may rotate it), and
    /// retries whatever registration failed last time.
    func activate() {
        upload()
        activities.restore()
        Task {
            let granted = (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge])) ?? false
            if granted { UIApplication.shared.registerForRemoteNotifications() }
        }
    }

    func received(deviceToken data: Data) {
        deviceToken = ApolloPushAPI.hex(data)
        upload()
    }

    private func upload() {
        guard let token = deviceToken, token != registeredToken, uploading == nil, BayIDAuth.shared.signedIn else { return }
        uploading = Task {
            do {
                try await api.registerDevice(token)
                // `unregister()` may have run meanwhile; only a still-current token counts.
                if deviceToken == token {
                    registeredToken = token
                    UserDefaults.standard.set(token, forKey: Self.registeredKey)
                    updatePresence()
                }
            } catch {
                log.error("Apollo device registration failed: \(error.localizedDescription, privacy: .public)")
            }
            uploading = nil
            if registeredToken == token, deviceToken != token { upload() }
        }
    }

    private func deviceForgotten() {
        registeredToken = nil
        upload()
    }

    /// Call before `BayIDAuth.shared.signOut()`, which deletes the Keychain session every call here authenticates
    /// with: ends this phone's Live Activities and removes their registrations, clears presence, then removes the APNs
    /// device registration. Returns true only when the dashboard confirmed every removal (or there was nothing to
    /// remove). False means at least one was not confirmed within 5 s (offline or refused): the dashboard keeps that
    /// device until APNs reports its token dead or 30 days pass, an activity until its token dies or 8 hours pass, since
    /// a local sign-out does not end the account's sessions.
    @discardableResult
    func unregister() async -> Bool {
        let token = registeredToken ?? deviceToken ?? UserDefaults.standard.string(forKey: Self.registeredKey)
        // Cancelled so the deadline holds offline; it still settles before the DELETE below.
        let upload = uploading
        upload?.cancel()
        deviceToken = nil
        registeredToken = nil
        viewing = nil
        presence.reset()
        activities.endAll()
        let api = api, activities = activities
        let removed = await withDeadline(.seconds(5)) { () async -> Bool in
            async let activitiesRemoved = activities.unregisterAll()
            guard let token else { return await activitiesRemoved }
            // An in-flight POST must land first, or it would recreate the device after the DELETE.
            await upload?.value
            do {
                // Best effort: removing the device clears its presence on the dashboard as well.
                try await api.presence(token, threadId: nil)
            } catch {
                log.error("presence clear on sign-out failed: \(error.localizedDescription, privacy: .public)")
            }
            do {
                try await api.unregisterDevice(token)
                return await activitiesRemoved
            } catch {
                log.error("Apollo device removal failed: \(error.localizedDescription, privacy: .public)")
                _ = await activitiesRemoved
                return false
            }
        } ?? false
        if removed { UserDefaults.standard.removeObject(forKey: Self.registeredKey) }
        return removed
    }

    /// sign-in is signed out (after `unregister()`, or the session ended on its own and nothing can be removed any
    /// more): this install stops taking APNs alerts at all, presence stops and Live Activities come down. Signing in
    /// again registers afresh.
    func signedOut() {
        UIApplication.shared.unregisterForRemoteNotifications()
        deviceToken = nil
        registeredToken = nil
        viewing = nil
        presence.reset()
        activities.endAll()
    }

    // MARK: - Presence

    /// The chat on screen, or nil: drives presence and starts a Live Activity for a run going there.
    func showing(_ threadId: String?) {
        viewing = threadId
        updatePresence()
        activities.showing(threadId)
    }

    private func updatePresence() {
        if let token = registeredToken, let viewing {
            presence.set(PresenceReporter.Viewing(token: token, threadId: viewing))
        } else {
            presence.set(nil)
        }
    }

    // MARK: - Notifications

    /// A signed-out phone shows no Apollo alert; alerts for the chat on screen stay quiet (the dashboard usually
    /// suppresses them already); all others show.
    func presentation(for payload: ApolloPushPayload?) -> UNNotificationPresentationOptions {
        Self.presentation(for: payload, viewing: viewing, signedIn: BayIDAuth.shared.signedIn,
                          active: UIApplication.shared.applicationState == .active, online: ApolloStore.shared.link == .online)
    }

    static func presentation(for payload: ApolloPushPayload?, viewing: String?, signedIn: Bool,
                             active: Bool, online: Bool) -> UNNotificationPresentationOptions {
        guard signedIn else { return [] }
        guard let payload, payload.threadId == viewing, active, online else { return [.banner, .list, .sound] }
        return []
    }

    /// A tap opens the chat; Allow once / Deny answer exactly the request the alert named, also from a cold launch
    /// (sign-in restores and refreshes from the Keychain, `ApolloStore.call` opens its own socket).
    func respond(to payload: ApolloPushPayload?, action: String) async {
        guard let payload else { return }
        switch action {
        case Self.allowAction, Self.denyAction:
            guard payload.kind == .approval else { ApolloStore.shared.open(payload.threadId); return }
            guard let requestId = payload.requestId else { return }
            let decision: ApprovalDecision = action == Self.allowAction ? .allowOnce : .deny
            switch await responder.answer(threadId: payload.threadId, requestId: requestId, decision: decision) {
            case .failed: await offerRetry(payload)
            case .signedOut: signedOut()
            case .answered, .stale: break
            }
        case Self.openQuestionAction, UNNotificationDefaultActionIdentifier:
            ApolloStore.shared.open(payload.threadId)
        default:
            break
        }
    }

    /// The answer never reached the core: put the same request back so Allow once / Deny can be tried again.
    private func offerRetry(_ payload: ApolloPushPayload) async {
        let content = UNMutableNotificationContent()
        content.title = "Apollo couldn't send your answer"
        content.body = "Try again, or open the chat to answer there."
        content.sound = .default
        content.threadIdentifier = payload.threadId
        content.categoryIdentifier = Self.approvalCategory
        content.userInfo = payload.userInfo
        let request = UNNotificationRequest(identifier: "apollo-retry-\(payload.requestId ?? payload.threadId)", content: content, trigger: nil)
        do {
            try await UNUserNotificationCenter.current().add(request)
        } catch {
            log.error("retry notification failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}

/// `work`'s result, or nil once `limit` passes first; cancelling it cancels its requests.
private func withDeadline<T: Sendable>(_ limit: Duration, _ work: @escaping @Sendable () async -> T) async -> T? {
    await withTaskGroup(of: T?.self) { group in
        group.addTask { await work() }
        group.addTask {
            try? await Task.sleep(for: limit)
            return nil
        }
        let first = await group.next() ?? nil
        group.cancelAll()
        return first
    }
}

/// UIKit entry points for push: categories, the APNs token and notification responses, including a cold launch by an
/// action. Durable core events reach Live Activities through `ApolloStore.onEvent`.
final class ApolloAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        ApolloPush.registerCategories()
        ApolloStore.shared.onEvent = { LiveActivities.shared.apply($0) }
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        ApolloPush.shared.received(deviceToken: deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        log.error("APNs registration failed: \(error.localizedDescription, privacy: .public)")
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        let payload = ApolloPushPayload(notification.request.content.userInfo)
        return await ApolloPush.shared.presentation(for: payload)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let payload = ApolloPushPayload(response.notification.request.content.userInfo)
        let action = response.actionIdentifier
        await ApolloPush.shared.respond(to: payload, action: action)
    }
}

extension View {
    /// Registration and Live Activity lifecycle wiring; apply once, to the root view.
    func apolloPush() -> some View {
        modifier(ApolloPushLifecycle())
    }

    /// Apply to Shell, which knows which chat is actually on screen.
    func apolloPushViewing(_ threadId: String?) -> some View {
        modifier(ApolloPushViewing(threadId: threadId))
    }
}

private struct ApolloPushViewing: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase
    let threadId: String?

    func body(content: Content) -> some View {
        let viewing = VisibleThread.viewing(threadId, active: scenePhase == .active,
            signedIn: BayIDAuth.shared.signedIn, online: ApolloStore.shared.link == .online)
        content
            .onChange(of: viewing, initial: true) { _, viewing in
                // This single value drives both dashboard presence and willPresent's local guard.
                ApolloPush.shared.showing(viewing)
            }
            .onDisappear { ApolloPush.shared.showing(nil) }
    }
}

private struct ApolloPushLifecycle: ViewModifier {
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        let store = ApolloStore.shared, auth = BayIDAuth.shared
        let active = scenePhase == .active && auth.signedIn
        content
            .onChange(of: active, initial: true) { _, active in
                if active { ApolloPush.shared.activate() }
            }
            .onChange(of: auth.signedIn) { _, signedIn in
                if !signedIn { ApolloPush.shared.signedOut() }
            }
            .onChange(of: store.link == .online) { _, online in
                if !online { LiveActivities.shared.linkLost() }
            }
            .onChange(of: store.attachCount) {
                LiveActivities.shared.reconcile()
            }
            .onOpenURL { url in
                if let threadId = ApolloActivityAttributes.threadId(from: url) { store.open(threadId) }
            }
    }
}
