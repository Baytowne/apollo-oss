import Foundation
import Observation

/// The core's `memory/privacy/*` reply. Only `automatic.app` is read: older cores also send `imessage` and `call`
/// (always false now), and newer ones may leave them out.
struct MemoryPrivacy: Decodable, Equatable, Sendable {
    struct Automatic: Decodable, Equatable, Sendable {
        let app: Bool
    }
    let available: Bool
    /// Legacy, still sent by the core but always false: forgetting no longer switches automatic saving off.
    let blockedAfterForget: Bool
    let automatic: Automatic
    let scope: String
    var canSave: Bool { available }
}

/// Apollo's automatic memory policy through the core's own `memory/privacy/*`: whether finished app
/// conversations are saved to memory. Only confirmed server replies are shown; a newer read or a reconnect
/// discards an older reply.
@MainActor @Observable
final class MemoryPolicyState {
    private(set) var policy: MemoryPrivacy?
    private(set) var busy = false
    private(set) var error: String?
    private var revision = 0

    func load(_ store: ApolloStore) async {
        revision += 1
        let ticket = revision, attach = store.attachCount
        policy = nil
        error = nil
        busy = false
        guard store.link == .online else { return }
        busy = true
        defer { if ticket == revision { busy = false } }
        do {
            let value: MemoryPrivacy = try await store.call("memory/privacy/get")
            guard ticket == revision, attach == store.attachCount else { return }
            policy = value
        } catch {
            guard ticket == revision else { return }
            self.error = "Couldn't load automatic memory: \(describe(error))"
        }
    }

    /// Turns automatic saving of app conversations on or off.
    func save(app enabled: Bool, store: ApolloStore) async {
        guard policy?.canSave == true, !busy, store.link == .online else { return }
        revision += 1
        let ticket = revision, attach = store.attachCount
        busy = true
        error = nil
        defer { if ticket == revision { busy = false } }
        do {
            let value: MemoryPrivacy = try await store.call("memory/privacy/save",
                ["patch": .object(["automatic": .object(["app": .bool(enabled)])])])
            guard ticket == revision, attach == store.attachCount else { return }
            policy = value
        } catch {
            guard ticket == revision else { return }
            self.error = "Not saved: \(describe(error))"
        }
    }
}
