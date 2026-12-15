import Foundation
import Observation
import UserNotifications

/// The values Settings shows beside each row, from what the core and the phone actually report. Each is nil when it
/// could not be read, and the row then shows no value at all: nothing is filled in or guessed.
enum SettingsValues {
    /// "9 roles"; nil before the roles load or on a core without them.
    static func modelRoles(_ roles: [ModelRole]?) -> String? {
        guard let roles else { return nil }
        return roles.count == 1 ? "1 role" : "\(roles.count) roles"
    }

    /// "1 reset available" when at least one saved reset can be spent now; nil otherwise.
    static func resets(_ usable: Int?) -> String? {
        guard let usable, usable > 0 else { return nil }
        return usable == 1 ? "1 reset available" : "\(usable) resets available"
    }

    /// Resets the provider says can be spent now, across the reports read.
    static func usableResets(_ reports: [UsageReport]) -> Int {
        reports.filter { !$0.isFailure }.flatMap(\.resets).reduce(0) { $0 + max(0, $1.usable) }
    }

    /// "Saving on" while app conversations save automatically and the policy allows it; "Saving off" otherwise.
    static func memory(_ policy: MemoryPrivacy?) -> String? {
        guard let policy else { return nil }
        return policy.canSave && policy.automatic.app ? "Saving on" : "Saving off"
    }

    /// "14 enabled": the server's plugins that are not turned off.
    static func plugins(_ plugins: [PluginSummary]?, disabled: Set<String>?) -> String? {
        guard let plugins else { return nil }
        let on = plugins.filter { $0.state != "disabled" && disabled?.contains($0.id) != true }.count
        return "\(on) enabled"
    }

    /// "Signed in" once Claude Design & artifacts' one sign-in (Claude chats) is connected, "Not signed in" once it
    /// answered otherwise; nil while it is still unknown.
    static func design(_ states: [DesignConnection: ProviderAuthState]) -> String? {
        guard let phase = states[.claudeChats]?.phase else { return nil }
        return phase == .connected ? "Signed in" : "Not signed in"
    }

    /// The connections to name on the row, healthy ones first, at most `limit`.
    static func connections(_ connections: [Connection], limit: Int = 2) -> (shown: [Connection], more: Int) {
        let ordered = connections.filter { $0.health == .ok } + connections.filter { $0.health != .ok }
        return (Array(ordered.prefix(limit)), max(0, ordered.count - limit))
    }

    /// iOS's own notification permission for Apollo, in two words; nil before the owner was ever asked.
    static func alerts(_ status: UNAuthorizationStatus?) -> String? {
        switch status {
        case .authorized?, .provisional?, .ephemeral?: "On"
        case .denied?: "Off"
        default: nil
        }
    }
}

/// Reads the few values the Settings rows show that no other screen keeps loaded: the memory policy, iOS alert
/// permission and whether a saved usage reset can be spent. Every read is fenced to the attach it started on; a failed
/// read leaves its value nil.
@MainActor @Observable
final class SettingsSummaryState {
    private(set) var memory: MemoryPrivacy?
    private(set) var alerts: UNAuthorizationStatus?
    private(set) var usableResets: Int?
    private var revision = 0

    func load(_ store: ApolloStore) async {
        revision += 1
        let ticket = revision, attach = store.attachCount
        func current() -> Bool { ticket == revision && attach == store.attachCount && !Task.isCancelled }
        alerts = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        guard store.link == .online else { return }
        let policy: MemoryPrivacy? = try? await store.call("memory/privacy/get")
        guard current() else { return }
        memory = policy
    }

    /// Reads usage for the connected subscription accounts (the only ones that carry saved resets) after their status
    /// checks answered. Only the count of spendable resets is kept; Usage itself shows and spends them.
    func loadResets(_ store: ApolloStore) async {
        let ticket = revision, attach = store.attachCount
        let accounts = usageAccounts(auth: store.providerAuth, catalog: store.catalogProviders, catalogAuth: store.catalogAuth,
                                     modelProviders: Set(store.models.compactMap(\.provider)))
            .filter { $0.billing == .subscription }
        var reports: [UsageReport] = []
        var read = false
        for account in accounts {
            guard let usage = account.read else { continue }
            guard let report: UsageReport = try? await store.call(usage.method, usage.params) else { continue }
            read = true
            reports.append(UsageEntry.checked(report, for: usage))
        }
        guard ticket == revision, attach == store.attachCount, !Task.isCancelled else { return }
        usableResets = read ? SettingsValues.usableResets(reports) : nil
    }
}
