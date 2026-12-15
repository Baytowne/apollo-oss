import Darwin
import Foundation
import Observation
import os
import Security

private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "manual-core")

/// A core reached with its own config token (the `token` in the core's config.json, as the desktop app uses) instead
/// of a sign-in. The address and the token are validated and saved together, so a token never pairs with another
/// address. Its description, debug description and mirror never show the token.
nonisolated struct ManualCore: Codable, Equatable, Sendable, CustomStringConvertible, CustomDebugStringConvertible, CustomReflectable {
    let url: URL
    let token: String

    init(urlText: String, tokenText: String) throws {
        url = try Self.validate(urlText: urlText)
        token = try Self.validate(token: tokenText)
    }

    var description: String { "ManualCore(\(url.absoluteString), token: <redacted>)" }
    var debugDescription: String { description }
    var customMirror: Mirror {
        Mirror(self, children: ["url": url.absoluteString, "token": "<redacted>"], displayStyle: .struct)
    }

    private enum CodingKeys: String, CodingKey { case url, token }

    /// A stored pair is validated again, so one saved under looser rules is never used.
    init(from decoder: any Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        try self.init(urlText: values.decode(String.self, forKey: .url), tokenText: values.decode(String.self, forKey: .token))
    }

    func encode(to encoder: any Encoder) throws {
        var values = encoder.container(keyedBy: CodingKeys.self)
        try values.encode(url.absoluteString, forKey: .url)
        try values.encode(token, forKey: .token)
    }

    // MARK: - Validation

    /// A ws:// or wss:// address with a host and no user name or password. The config token is sent in `hello`, so
    /// plaintext ws:// is allowed only where the network path stays local: localhost, loopback, private IPv4
    /// (10/8, 172.16/12, 192.168/16), link-local (169.254/16, fe80::/10), CGNAT 100.64/10 (Tailscale) and IPv6
    /// unique-local fc00::/7. Any other host name is refused for ws://, since DNS can resolve it anywhere. That includes
    /// `.local` names: anyone on the network can answer an mDNS query, so ws:// to one could hand the token to a
    /// spoofer. Use the machine's IP or wss:// instead.
    static func validate(urlText: String) throws -> URL {
        let text = urlText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.unicodeScalars.contains(where: Self.isSpaceOrControl),
              let parts = URLComponents(string: text), let url = parts.url,
              let scheme = parts.scheme?.lowercased(), scheme == "ws" || scheme == "wss",
              let host = parts.encodedHost, !host.isEmpty
        else { throw ManualCoreError.address }
        guard parts.percentEncodedUser == nil, parts.percentEncodedPassword == nil else { throw ManualCoreError.credentialsInAddress }
        if let port = parts.port, !(1...65535).contains(port) { throw ManualCoreError.address }
        if scheme == "ws", !isLocal(host: host) { throw ManualCoreError.plaintextRemote }
        return url
    }

    /// The token as the core's config holds it: trimmed, one line of visible ASCII, 16 to 1024 characters.
    static func validate(token text: String) throws -> String {
        let token = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else { throw ManualCoreError.tokenMissing }
        guard token.unicodeScalars.allSatisfy({ (0x21...0x7E).contains($0.value) }) else { throw ManualCoreError.tokenCharacters }
        guard (16...1024).contains(token.utf8.count) else { throw ManualCoreError.tokenLength }
        return token
    }

    /// Whether ws:// may reach `host` (a URL's encoded host: lowercase or not, IPv6 in brackets or not). Strict: only
    /// dotted-quad IPv4 with four decimal parts and no leading zeros, IPv6 as inet_pton reads it (no zone id), or
    /// exactly `localhost`; anything else is a host name.
    static func isLocal(host encoded: String) -> Bool {
        var host = encoded.lowercased()
        if host.hasPrefix("["), host.hasSuffix("]") { host = String(host.dropFirst().dropLast()) }
        if host == "localhost" { return true }
        if let address = ipv4(host) { return isLocal(ipv4: address) }
        if let address = ipv6(host) { return isLocal(ipv6: address) }
        return false
    }

    static func ipv4(_ text: String) -> [UInt8]? {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var bytes: [UInt8] = []
        for part in parts {
            guard (1...3).contains(part.count), part.allSatisfy({ ("0"..."9").contains($0) }),
                  part == "0" || !part.hasPrefix("0"), let value = UInt8(part) else { return nil }
            bytes.append(value)
        }
        return bytes
    }

    static func ipv6(_ text: String) -> [UInt8]? {
        guard text.contains(":"), text.allSatisfy({ $0.isASCII && ($0.isHexDigit || $0 == ":" || $0 == ".") }) else { return nil }
        var address = in6_addr()
        guard inet_pton(AF_INET6, text, &address) == 1 else { return nil }
        return withUnsafeBytes(of: address) { Array($0) }
    }

    private static func isLocal(ipv4 b: [UInt8]) -> Bool {
        switch (b[0], b[1]) {
        case (127, _), (10, _), (192, 168), (169, 254), (172, 16...31), (100, 64...127): true
        default: false
        }
    }

    private static func isLocal(ipv6 b: [UInt8]) -> Bool {
        if b == [UInt8](repeating: 0, count: 15) + [1] { return true }                  // ::1
        if b[0..<10].allSatisfy({ $0 == 0 }), b[10] == 0xFF, b[11] == 0xFF {               // ::ffff:a.b.c.d
            return isLocal(ipv4: Array(b[12...]))
        }
        if b[0] & 0xFE == 0xFC { return true }                                             // fc00::/7
        if b[0] == 0xFE, b[1] & 0xC0 == 0x80 { return true }                               // fe80::/10
        return false
    }

    private static func isSpaceOrControl(_ scalar: Unicode.Scalar) -> Bool {
        CharacterSet.whitespacesAndNewlines.contains(scalar) || CharacterSet.controlCharacters.contains(scalar)
    }
}

/// UI-safe: fixed text only, never the address's credentials or the token.
nonisolated enum ManualCoreError: Error, Equatable, LocalizedError {
    case address
    case credentialsInAddress
    case plaintextRemote
    case tokenMissing
    case tokenCharacters
    case tokenLength
    case keychain(OSStatus)

    var errorDescription: String? {
        switch self {
        case .address: "Enter a ws:// or wss:// address, like wss://host:8443/rpc."
        case .credentialsInAddress: "Remove the name and password from the address. Paste the token below instead."
        case .plaintextRemote: "Use wss:// for this address. ws:// works only for this device, a private network address (like 192.168.x.x) or a Tailscale 100.x address."
        case .tokenMissing: "Paste the token."
        case .tokenCharacters: "The token must be one line with no spaces."
        case .tokenLength: "That doesn't look like a whole token. Copy it again from config.json."
        case .keychain(let status): "Couldn't save the token on this iPhone (Keychain error \(status))."
        }
    }
}

/// This iPhone's saved manual connection: one Keychain item holding the address and token together.
@MainActor @Observable
final class ManualConnection {
    static let shared = ManualConnection()
    /// `com.example.` becomes `com.example.` at public export, like the sign-in's service.
    nonisolated static let keychainService = "com.example.apollo.manual-core"

    static let hint = "Paste the token from Apollo's config.json on your computer. Connecting from another device needs \"remoteToken_v1\": true in that file."
    static let refusedHint = "Check the token in Apollo's config.json on your computer. Connecting from another device needs \"remoteToken_v1\": true in that file."

    /// The saved address and token; nil when this phone has none.
    private(set) var saved: ManualCore?
    /// Why the Keychain could not be changed; never holds the token.
    private(set) var error: String?
    @ObservationIgnored private var loaded = false
    private let keychain: any BayIDSessionStore

    /// Same Keychain item shape and class as the sign-in session: readable after the first unlock since boot (so a
    /// notification action can reconnect in the background), never synced or restored onto another device.
    init(keychain: any BayIDSessionStore = BayIDKeychain(service: ManualConnection.keychainService)) {
        self.keychain = keychain
        load()
    }

    /// The saved connection; a Keychain still locked when the app started is read again here.
    var current: ManualCore? {
        if !loaded { load() }
        return saved
    }

    /// Validates both, then replaces any saved pair in one Keychain write. Nothing changes when either is invalid.
    func save(urlText: String, tokenText: String) throws {
        let core = try ManualCore(urlText: urlText, tokenText: tokenText)
        do {
            try keychain.save(JSONEncoder().encode(core))
        } catch {
            log.error("Manual connection could not be saved to the Keychain")
            if let error = error as? BayIDAuthError, case .keychain(let status) = error { throw ManualCoreError.keychain(status) }
            throw ManualCoreError.keychain(errSecParam)
        }
        loaded = true
        saved = core
        self.error = nil
    }

    /// Forgets the pair on this phone. A Keychain that refuses the delete still forgets it for this launch and says so.
    func forget() {
        saved = nil
        loaded = true
        do {
            try keychain.delete()
            error = nil
        } catch {
            log.error("Manual connection could not be removed from the Keychain")
            self.error = "Couldn't remove the token from this iPhone's Keychain."
        }
    }

    private func load() {
        let data: Data?
        do {
            data = try keychain.load()
        } catch {
            log.error("Manual connection could not be read from the Keychain")
            return
        }
        loaded = true
        guard let data else { return }
        if let core = try? JSONDecoder().decode(ManualCore.self, from: data) {
            saved = core
        } else {
            // Unreadable, or no longer valid under these rules: never used, so forget it.
            try? keychain.delete()
        }
    }
}

extension ApolloStore {
    /// Saves the core's address and token (replacing any saved pair) and connects with them; everything folded from
    /// the previous core is dropped.
    func connectManually(_ manual: ManualConnection, urlText: String, tokenText: String) throws {
        try manual.save(urlText: urlText, tokenText: tokenText)
        reconnectFresh()
    }

    /// Deletes the saved pair, closes the socket and drops everything folded from that core. A signed-in phone then
    /// reconnects with its sign-in; otherwise it returns to the sign-in screen.
    func forgetManualConnection(_ manual: ManualConnection) {
        manual.forget()
        reconnectFresh()
    }
}
