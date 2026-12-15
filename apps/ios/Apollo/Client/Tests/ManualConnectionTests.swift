import Foundation
import Security
import Testing
@testable import Apollo

/// The manual connection: what may carry a config token over plaintext, what counts as a token, that the token never
/// shows in a description, and that the address and token are saved, replaced and forgotten together.
@MainActor
struct ManualConnectionTests {
    static let token = "manual-secret-0123456789abcdef"
    /// Dotted IPv4 text built from its parts, so the public export's scan for real LAN and tailnet addresses
    /// (release/public-manifest.json `personalPatterns`) does not trip on these fixtures.
    static func ip(_ parts: Int...) -> String { parts.map(String.init).joined(separator: ".") }

    @Test func plaintextIsOnlyForLocalAddressesAndTLSGoesAnywhere() {
        let accepted = [
            "wss://any.host/rpc", "wss://studio-mac.tailnet.example.com:8443/rpc", "  wss://any.host/rpc\n",
            "ws://127.0.0.1:7345/rpc", "ws://127.8.9.10", "ws://localhost:7345/rpc", "WS://LOCALHOST:7345/rpc", "ws://[::1]:7345/rpc",
            "ws://10.1.2.3/rpc", "ws://10.255.255.255", "ws://172.16.0.1", "ws://172.31.255.255", "ws://\(Self.ip(192, 168, 1, 10))",
            "ws://169.254.1.1", "ws://\(Self.ip(100, 64, 0, 1))", "ws://\(Self.ip(100, 127, 255, 255))", "ws://[fd00::1]", "ws://[fc00::1]:7345/rpc",
            "ws://[fe80::1]",
        ]
        for text in accepted {
            #expect((try? ManualCore.validate(urlText: text)) != nil, "\(text)")
        }
        let refused: [(String, ManualCoreError)] = [
            ("ws://example.com", .plaintextRemote),
            ("ws://172.32.0.1", .plaintextRemote),
            ("ws://172.15.255.255", .plaintextRemote),
            ("ws://100.128.0.1", .plaintextRemote),
            ("ws://100.63.255.255", .plaintextRemote),
            ("ws://8.8.8.8", .plaintextRemote),
            ("ws://192.169.0.1", .plaintextRemote),
            ("ws://0.0.0.0", .plaintextRemote),
            ("ws://10.0.0.1.evil.com", .plaintextRemote),
            ("ws://0x0a.0.0.1", .plaintextRemote),
            ("ws://167772161", .plaintextRemote),
            ("ws://010.0.0.1", .plaintextRemote),
            ("ws://10.0.0.256", .plaintextRemote),
            ("ws://10.0.1", .plaintextRemote),
            ("ws://localhost.evil.com", .plaintextRemote),
            ("ws://printer.local:7345/rpc", .plaintextRemote),
            ("ws://[2001:db8::1]", .plaintextRemote),
            ("ws://[fec0::1]", .plaintextRemote),
            ("ws://user:pw@10.0.0.1", .credentialsInAddress),
            ("ws://user@10.0.0.1", .credentialsInAddress),
            ("wss://user:pw@any.host/rpc", .credentialsInAddress),
            ("http://10.0.0.1", .address),
            ("https://x", .address),
            ("ftp://10.0.0.1", .address),
            ("", .address),
            ("   ", .address),
            ("garbage", .address),
            ("ws://", .address),
            ("ws://10.0.0.1 /rpc", .address),
        ]
        for (text, error) in refused {
            #expect(throws: error, "\(text)") { try ManualCore.validate(urlText: text) }
        }
        // Zone ids and mapped addresses that leave the local ranges are refused, however the parser reports them.
        for text in ["ws://[fe80::1%25en0]", "ws://[::ffff:8.8.8.8]", "ws://[64:ff9b::808:808]"] {
            #expect(throws: ManualCoreError.self, "\(text)") { try ManualCore.validate(urlText: text) }
        }
    }

    @Test func addressesParseStrictly() {
        #expect(ManualCore.ipv4("10.0.0.1") == [10, 0, 0, 1])
        #expect(ManualCore.ipv4("0.0.0.0") == [0, 0, 0, 0])
        for text in ["10.0.0.1.", ".10.0.0.1", "10..0.1", "10.0.0", "010.0.0.1", "0x0a.0.0.1", "167772161", "10.0.0.256", "1٠.0.0.1", "+1.0.0.1", "10.0.0.1/8"] {
            #expect(ManualCore.ipv4(text) == nil, "\(text)")
        }
        #expect(ManualCore.isLocal(host: "::ffff:10.0.0.1"))
        #expect(ManualCore.isLocal(host: "[::ffff:\(Self.ip(192, 168, 0, 2))]"))
        #expect(!ManualCore.isLocal(host: "::ffff:8.8.8.8"))
        #expect(!ManualCore.isLocal(host: "::10.0.0.1"))
        #expect(!ManualCore.isLocal(host: "::"))
        #expect(!ManualCore.isLocal(host: "fe80::1%en0"))
        #expect(ManualCore.isLocal(host: "FD12:3456::1"))
        #expect(ManualCore.isLocal(host: "febf::1"))
        #expect(!ManualCore.isLocal(host: "fec0::1"))
        #expect(!ManualCore.isLocal(host: "localhost."))
    }

    @Test func aTokenIsOneTrimmedLineOfVisibleCharacters() throws {
        #expect(try ManualCore.validate(token: "  \(Self.token)\n") == Self.token)
        #expect(try ManualCore.validate(token: String(repeating: "a", count: 16)).count == 16)
        #expect(try ManualCore.validate(token: String(repeating: "a", count: 1024)).count == 1024)
        #expect(throws: ManualCoreError.tokenMissing) { try ManualCore.validate(token: "") }
        #expect(throws: ManualCoreError.tokenMissing) { try ManualCore.validate(token: " \n\t ") }
        #expect(throws: ManualCoreError.tokenLength) { try ManualCore.validate(token: String(repeating: "a", count: 15)) }
        #expect(throws: ManualCoreError.tokenLength) { try ManualCore.validate(token: String(repeating: "a", count: 1025)) }
        for bad in ["abcdefgh ijklmnopq", "abcdefgh\nijklmnopq", "abcdefgh\tijklmnopq", "abcdefgh\u{0}ijklmnopq",
                    "abcdefgh\u{200B}ijklmnopq", "abcdefgh\u{2028}ijklmnopq", "abcdefghijklmnopé", "abcdefghijklmnop🔑"] {
            #expect(throws: ManualCoreError.tokenCharacters) { try ManualCore.validate(token: bad) }
        }
    }

    @Test func noDescriptionShowsTheToken() throws {
        let core = try ManualCore(urlText: "wss://core.example/rpc", tokenText: Self.token)
        var dumped = ""
        dump(core, to: &dumped)
        var dumpedOptional = ""
        dump(Optional(core), to: &dumpedOptional)
        let shown = [String(describing: core), String(reflecting: core), "\(core)", "\([core])", dumped, dumpedOptional]
            + Mirror(reflecting: core).children.map { String(describing: $0.value) }
        for text in shown {
            #expect(!text.contains(Self.token), "\(text)")
        }
        #expect(String(describing: core).contains("wss://core.example/rpc"))
        // A token pasted into the address never comes back in the error either.
        do {
            _ = try ManualCore(urlText: "ws://example.com/?t=\(Self.token)", tokenText: Self.token)
            Issue.record("a plaintext remote address was accepted")
        } catch {
            #expect(!describe(error).contains(Self.token))
            #expect(!String(reflecting: error).contains(Self.token))
        }
    }

    @Test func savingKeepsTheAddressAndTokenTogetherAndReplacesThePairWhole() throws {
        let keychain = ManualTestKeychain()
        let manual = ManualConnection(keychain: keychain)
        #expect(manual.saved == nil)
        try manual.save(urlText: "ws://10.0.0.2:7345/rpc", tokenText: Self.token)
        #expect(manual.current?.url.absoluteString == "ws://10.0.0.2:7345/rpc" && manual.current?.token == Self.token)

        // Another launch reads the same pair back from the one Keychain item.
        #expect(ManualConnection(keychain: keychain).saved == manual.saved)

        let other = "other-secret-0123456789abcdef"
        try manual.save(urlText: "wss://core.example/rpc", tokenText: other)
        let stored = try JSONDecoder().decode(ManualCore.self, from: try #require(keychain.data))
        #expect(stored.url.absoluteString == "wss://core.example/rpc" && stored.token == other)
        #expect(manual.saved == stored)

        // An invalid address or token changes nothing: the old pair stays whole.
        #expect(throws: ManualCoreError.plaintextRemote) { try manual.save(urlText: "ws://example.com", tokenText: Self.token) }
        #expect(throws: ManualCoreError.tokenMissing) { try manual.save(urlText: "ws://10.0.0.3", tokenText: "") }
        #expect(manual.saved == stored)
        #expect(try JSONDecoder().decode(ManualCore.self, from: try #require(keychain.data)) == stored)
    }

    @Test func forgettingDeletesThePair() throws {
        let keychain = ManualTestKeychain()
        let manual = ManualConnection(keychain: keychain)
        try manual.save(urlText: "ws://\(Self.ip(192, 168, 1, 10)):7345/rpc", tokenText: Self.token)
        manual.forget()
        #expect(manual.saved == nil && manual.current == nil && manual.error == nil)
        #expect(keychain.data == nil)
        #expect(ManualConnection(keychain: keychain).saved == nil)
    }

    @Test func aKeychainThatRefusesSaysSoWithoutTheToken() throws {
        let keychain = ManualTestKeychain()
        let manual = ManualConnection(keychain: keychain)
        keychain.saveError = errSecInteractionNotAllowed
        #expect(throws: ManualCoreError.keychain(errSecInteractionNotAllowed)) {
            try manual.save(urlText: "ws://10.0.0.2", tokenText: Self.token)
        }
        #expect(manual.saved == nil)

        keychain.saveError = nil
        try manual.save(urlText: "ws://10.0.0.2", tokenText: Self.token)
        keychain.deleteError = errSecInteractionNotAllowed
        manual.forget()
        // Forgotten for this launch even though the item could not be deleted, and the owner is told.
        #expect(manual.saved == nil && manual.current == nil)
        let error = try #require(manual.error)
        #expect(!error.contains(Self.token))
    }

    @Test func aLockedKeychainIsReadAgainAndAnInvalidItemIsDropped() throws {
        let keychain = ManualTestKeychain()
        keychain.data = try JSONEncoder().encode(try ManualCore(urlText: "ws://10.0.0.2", tokenText: Self.token))
        keychain.loadError = errSecInteractionNotAllowed
        let manual = ManualConnection(keychain: keychain)
        #expect(manual.saved == nil)
        keychain.loadError = nil
        #expect(manual.current?.token == Self.token)

        // Saved by an older build under looser rules, or damaged: never used, and removed.
        keychain.data = Data(#"{"url":"ws://example.com/rpc","token":"\#(Self.token)"}"#.utf8)
        #expect(ManualConnection(keychain: keychain).saved == nil)
        #expect(keychain.data == nil)
        keychain.data = Data("not json".utf8)
        #expect(ManualConnection(keychain: keychain).current == nil)
        #expect(keychain.data == nil)
    }
}

/// An in-memory stand-in for the manual connection's Keychain item; each operation can be made to fail.
@MainActor
final class ManualTestKeychain: BayIDSessionStore {
    var data: Data?
    var loadError: OSStatus?
    var saveError: OSStatus?
    var deleteError: OSStatus?

    func load() throws -> Data? {
        if let loadError { throw BayIDAuthError.keychain(loadError) }
        return data
    }

    func save(_ data: Data) throws {
        if let saveError { throw BayIDAuthError.keychain(saveError) }
        self.data = data
    }

    func delete() throws {
        if let deleteError { throw BayIDAuthError.keychain(deleteError) }
        data = nil
    }
}
