import Foundation

/// Desk's one permission picker, replacing the separate access level and plan toggle. Each mode is one `thread/update`
/// that sets the chat's `mode` and `autonomy` together (SPEC: Permission mode). Mirrors the web composer's mode menu.
enum PermissionMode: String, CaseIterable, Identifiable, Sendable {
    case ask, acceptEdits, plan, auto, fullAccess

    var id: String { rawValue }

    /// The menu's order, which Shift+Tab cycles through.
    static let order: [PermissionMode] = [.ask, .acceptEdits, .plan, .auto, .fullAccess]

    var label: String {
        switch self {
        case .ask: "Ask before edits"
        case .acceptEdits: "Accept edits"
        case .plan: "Plan mode"
        case .auto: "Auto"
        case .fullAccess: "Full access"
        }
    }

    /// The composer chip's word.
    var short: String {
        switch self {
        case .ask: "Ask"
        case .acceptEdits: "Accept edits"
        case .plan: "Plan"
        case .auto: "Auto"
        case .fullAccess: "Full access"
        }
    }

    var detail: String {
        switch self {
        case .ask: "Edits and commands wait for your OK."
        case .acceptEdits: "File edits run. Commands still ask."
        case .plan: "Read-only. Apollo looks around, then proposes a plan to approve."
        case .auto: "Edits and ordinary commands run. Risky ones ask."
        case .fullAccess: "Everything runs except the steps you protect in Settings."
        }
    }

    /// Today's longer wording, kept in the menu (Full access's protected deletes and Settings → Permissions).
    var longDetail: String? {
        switch self {
        case .fullAccess:
            "Apollo still asks before deleting a drive, a system folder or your home folder, and before the steps set in Settings → Permissions (commits, force pushes, publishing)."
        default: nil
        }
    }

    /// What a chat with these fields is in. Plan wins over the access level it keeps underneath.
    init(mode: ThreadMode, autonomy: Autonomy) {
        if mode == .plan { self = .plan; return }
        switch autonomy {
        case .off: self = .ask
        case .low: self = .acceptEdits
        case .medium: self = .auto
        case .high: self = .fullAccess
        }
    }

    /// The access level a non-plan mode runs at; plan leaves the chat's own level as it is.
    var autonomy: Autonomy? {
        switch self {
        case .ask: .off
        case .acceptEdits: .low
        case .plan: nil
        case .auto: .medium
        case .fullAccess: .high
        }
    }

    /// The one `thread/update` that moves a chat to this mode. An orchestrating chat stays orchestrating when its access
    /// changes; only Plan replaces it, so choosing an access level never quietly turns orchestration off.
    func fields(current: ThreadMode) -> [String: JSONValue] {
        guard let autonomy else { return ["mode": .string(ThreadMode.plan.rawValue)] }
        let mode: ThreadMode = current == .orchestrate ? .orchestrate : .normal
        return ["mode": .string(mode.rawValue), "autonomy": .string(autonomy.rawValue)]
    }

    /// The next mode in menu order, wrapping (Shift+Tab).
    var next: PermissionMode {
        let all = Self.order
        let index = all.firstIndex(of: self) ?? 0
        return all[(index + 1) % all.count]
    }
}
