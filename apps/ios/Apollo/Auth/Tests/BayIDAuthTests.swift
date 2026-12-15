import CryptoKit
import Foundation
import Security
import Testing
@testable import Apollo

/// Deterministic sign-in flows against an in-process issuer: real ES256 signatures, a fixed clock, no network.
@MainActor
struct BayIDAuthTests {
    @Test func pkceMatchesRFC7636AndRandomValuesAreFresh() {
        #expect(BayIDOIDC.challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk") == "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        let a = BayIDOIDC.random(), b = BayIDOIDC.random()
        #expect(a.count == 43 && b.count == 43 && a != b)
        #expect(BayIDOIDC.data(base64URL: a)?.count == 32)
    }

    @Test func signInRunsPKCEAndKeepsTheVerifiedOwnerSession() async throws {
        let issuer = FakeIssuer(), store = MemoryStore()
        let auth = makeAuth(issuer, store)
        try await auth.signIn()

        let query = issuer.authorization
        #expect(issuer.authorizeURL?.absoluteString.hasPrefix("\(issuerURL)/auth?") == true)
        #expect(issuer.callbackScheme == "apollo-ios")
        #expect(query["response_type"] == "code")
        #expect(query["client_id"] == "apollo-ios")
        #expect(query["redirect_uri"] == "apollo-ios://auth/callback")
        #expect(Set(query["scope"]?.split(separator: " ").map(String.init) ?? []) == ["openid", "email", "profile", "offline_access", "example-owner"])
        #expect(query["prompt"] == "consent")
        #expect(query["code_challenge_method"] == "S256")
        for name in ["state", "nonce", "code_challenge"] { #expect(query[name]?.count == 43, "\(name)") }
        #expect(query["state"] != query["nonce"])
        let exchange = try #require(issuer.tokenForms.first)
        #expect(exchange["grant_type"] == "authorization_code")
        #expect(exchange["redirect_uri"] == "apollo-ios://auth/callback")
        #expect(BayIDOIDC.challenge(exchange["code_verifier"] ?? "") == query["code_challenge"])

        #expect(auth.signedIn)
        #expect(auth.displayName == "Alex")
        #expect(auth.error == nil)
        let saved = try #require(store.session)
        #expect(saved.subject == "user-1" && saved.refreshToken != nil)
        #expect(saved.expiresAt == issuer.now.addingTimeInterval(3600))
        #expect(try await auth.idToken() == saved.idToken)
        #expect(issuer.tokenForms.count == 1)

        // A relaunch restores the stored session without touching the network.
        let relaunched = makeAuth(issuer, store)
        #expect(relaunched.signedIn && relaunched.displayName == "Alex")
        #expect(try await relaunched.idToken() == saved.idToken)
        #expect(issuer.tokenForms.count == 1)
    }

    @Test func callbackMustBeThisSignInsRedirect() async throws {
        let cases: [(String, (inout URLComponents) -> Void, BayIDAuthError)] = [
            ("forged state", { $0.set("state", "forged") }, .callback("state")),
            ("duplicate state", { $0.queryItems?.append(URLQueryItem(name: "state", value: "forged")) }, .callback("duplicate state")),
            ("other issuer", { $0.set("iss", "https://evil.example/oidc") }, .callback("issuer")),
            ("missing issuer", { $0.set("iss", nil) }, .callback("issuer")),
            ("other path", { $0.path = "/elsewhere" }, .callback("redirect")),
            ("missing code", { $0.set("code", nil) }, .callback("code")),
            ("denied", { $0.set("code", nil); $0.set("error", "access_denied"); $0.set("error_description", "rt-secret") }, .denied("access_denied")),
            ("unsafe error", { $0.set("code", nil); $0.set("error", "<b>rt-secret</b>") }, .denied("error")),
        ]
        for (name, redirect, expected) in cases {
            let issuer = FakeIssuer(), store = MemoryStore()
            issuer.redirect = redirect
            let auth = makeAuth(issuer, store)
            await #expect(throws: expected, "\(name)") { try await auth.signIn() }
            #expect(issuer.tokenForms.isEmpty, "\(name)")
            #expect(!auth.signedIn && store.data == nil, "\(name)")
            #expect(auth.error == expected.message && auth.error?.contains("rt-secret") == false, "\(name)")
        }

        // Dismissing the sheet is not an error worth showing.
        let issuer = FakeIssuer()
        issuer.cancelSheet = true
        let auth = makeAuth(issuer)
        await #expect(throws: CancellationError.self) { try await auth.signIn() }
        #expect(auth.error == nil && !auth.signedIn)
    }

    @Test func idTokenMustBeTheOwnersES256TokenForThisClient() async throws {
        let cases: [(String, (FakeIssuer) -> Void, BayIDAuthError)] = [
            ("issuer", { $0.claims["iss"] = "https://evil.example/oidc" }, .token("issuer")),
            ("audience", { $0.claims["aud"] = "apollo-desktop" }, .token("audience")),
            ("extra audience without azp", { $0.claims["aud"] = ["apollo-ios", "apollo-web"] }, .token("audience")),
            ("azp", { $0.claims["azp"] = "apollo-web" }, .token("audience")),
            ("expired", { $0.claims["exp"] = $0.now.timeIntervalSince1970 - 1 }, .token("expired")),
            ("not yet valid", { $0.claims["nbf"] = $0.now.timeIntervalSince1970 + 600 }, .token("not yet valid")),
            ("nonce", { $0.claims["nonce"] = "replayed" }, .token("nonce")),
            ("no nonce", { $0.claims["nonce"] = NSNull() }, .token("nonce")),
            ("no iat", { $0.claims["iat"] = NSNull() }, .token("claims")),
            ("member", { $0.claims["role"] = "member" }, .notOwner),
            ("no role", { $0.claims["role"] = NSNull() }, .notOwner),
            ("HS256 header", { $0.header["alg"] = "HS256" }, .token("algorithm")),
            ("alg none", { $0.header["alg"] = "none" }, .token("algorithm")),
            ("critical header", { $0.header["crit"] = ["exp"] }, .token("algorithm")),
            ("foreign key", { $0.signingKey = P256.Signing.PrivateKey() }, .token("signature")),
            ("unknown kid", { $0.header["kid"] = "rotated" }, .token("signature")),
        ]
        for (name, mutate, expected) in cases {
            let issuer = FakeIssuer(), store = MemoryStore()
            mutate(issuer)
            let auth = makeAuth(issuer, store)
            await #expect(throws: expected, "\(name)") { try await auth.signIn() }
            #expect(!auth.signedIn && store.data == nil, "\(name)")
        }

        // Several audiences pass when azp names this client; role may be an array.
        let issuer = FakeIssuer()
        issuer.claims = ["aud": ["apollo-ios", "apollo-web"], "azp": "apollo-ios", "role": ["member", "owner"]]
        let auth = makeAuth(issuer)
        try await auth.signIn()
        #expect(auth.signedIn)
    }

    @Test func discoveryMustNameTheIssuerAndKeepEveryEndpointOnItsOrigin() async throws {
        let cases: [(String, Any, String)] = [
            ("issuer", "https://evil.example/oidc", "issuer"),
            ("authorization_endpoint", "http://id.example.com/oidc/auth", "authorization_endpoint"),
            ("token_endpoint", "https://evil.example/oidc/token", "token_endpoint"),
            ("jwks_uri", "https://id.example.com.evil.example/oidc/jwks", "jwks_uri"),
            ("revocation_endpoint", "https://user@id.example.com/oidc/token/revocation", "revocation_endpoint"),
            ("code_challenge_methods_supported", ["plain"], "PKCE S256"),
            ("id_token_signing_alg_values_supported", ["RS256"], "ES256"),
        ]
        for (field, value, reason) in cases {
            let issuer = FakeIssuer()
            issuer.discovery[field] = value
            let auth = makeAuth(issuer)
            await #expect(throws: BayIDAuthError.discovery(reason), "\(field)") { try await auth.signIn() }
            #expect(issuer.authorizeURL == nil, "\(field)")
        }
    }

    @Test func idTokenRefreshesBeforeExpiryRotatesAndCoalesces() async throws {
        let issuer = FakeIssuer(), store = MemoryStore()
        let auth = makeAuth(issuer, store)
        try await auth.signIn()
        let first = try #require(store.session)

        issuer.now += 3600 - 6 * 60
        #expect(try await auth.idToken() == first.idToken)
        #expect(issuer.tokenForms.count == 1)

        issuer.now += 2 * 60
        issuer.rotateSigningKey()
        async let a = auth.idToken()
        async let b = auth.idToken()
        let (tokenA, tokenB) = try await (a, b)
        #expect(tokenA == tokenB && tokenA != first.idToken)
        #expect(issuer.tokenForms.count == 2)
        #expect(issuer.tokenForms.last == ["grant_type": "refresh_token", "refresh_token": first.refreshToken ?? "", "client_id": "apollo-ios"])
        #expect(issuer.jwksFetches == 2)
        let second = try #require(store.session)
        #expect(second.idToken == tokenA && second.refreshToken != first.refreshToken)
        #expect(second.expiresAt == issuer.now.addingTimeInterval(3600))
        #expect(auth.signedIn && auth.error == nil)
    }

    @Test func refusedRefreshEndsTheSession() async throws {
        let issuer = FakeIssuer(), store = MemoryStore()
        let auth = makeAuth(issuer, store)
        try await auth.signIn()
        issuer.now += 3600 - 60
        issuer.tokenFailure = (400, "invalid_grant")
        await #expect(throws: BayIDAuthError.sessionEnded) { try await auth.idToken() }
        #expect(!auth.signedIn && auth.displayName == nil && store.data == nil)
        #expect(auth.error == BayIDAuthError.sessionEnded.message)
        await #expect(throws: BayIDAuthError.notSignedIn) { try await auth.idToken() }
    }

    @Test func outageKeepsTheSessionAndReturnsAStillValidToken() async throws {
        let issuer = FakeIssuer(), store = MemoryStore()
        let auth = makeAuth(issuer, store)
        try await auth.signIn()
        let saved = try #require(store.session)
        issuer.now += 3600 - 60

        issuer.offline = true
        #expect(try await auth.idToken() == saved.idToken)
        issuer.offline = false
        issuer.tokenFailure = (503, "temporarily_unavailable")
        #expect(try await auth.idToken() == saved.idToken)

        issuer.now += 120
        await #expect(throws: BayIDAuthError.http(503)) { try await auth.idToken() }
        #expect(auth.signedIn && store.session == saved && auth.error == nil)

        issuer.tokenFailure = nil
        let renewed = try await auth.idToken()
        #expect(renewed != saved.idToken && store.session?.idToken == renewed)
    }

    @Test func refreshVouchingForAnotherOrNonOwnerAccountEndsTheSession() async throws {
        let overrides: [[String: Any]] = [["sub": "user-2"], ["role": "member"], ["aud": "apollo-web"]]
        for override in overrides {
            let issuer = FakeIssuer(), store = MemoryStore()
            let auth = makeAuth(issuer, store)
            try await auth.signIn()
            issuer.claims = override
            issuer.now += 3600 - 60
            await #expect(throws: BayIDAuthError.sessionEnded) { try await auth.idToken() }
            #expect(!auth.signedIn && store.data == nil)
        }
    }

    @Test func signOutForgetsLocallyThenRevokesRefreshAndAccessTokens() async throws {
        let issuer = FakeIssuer(), store = MemoryStore()
        let auth = makeAuth(issuer, store)
        try await auth.signIn()
        let session = try #require(store.session)
        await auth.signOut()
        #expect(!auth.signedIn && auth.displayName == nil && auth.error == nil && store.data == nil)
        #expect(issuer.revocations == [
            ["token": session.refreshToken ?? "", "token_type_hint": "refresh_token", "client_id": "apollo-ios"],
            ["token": session.accessToken, "token_type_hint": "access_token", "client_id": "apollo-ios"],
        ])
        await #expect(throws: BayIDAuthError.notSignedIn) { try await auth.idToken() }

        // Offline sign-out still forgets the session.
        try await auth.signIn()
        issuer.offline = true
        await auth.signOut()
        #expect(!auth.signedIn && store.data == nil && !makeAuth(issuer, store).signedIn)
    }

    @Test func signOutDuringRefreshNeverWritesTheSessionBack() async throws {
        let issuer = FakeIssuer(), store = MemoryStore()
        let auth = makeAuth(issuer, store)
        try await auth.signIn()
        issuer.now += 3600 - 60
        issuer.onRefresh = { await auth.signOut() }
        await #expect(throws: BayIDAuthError.notSignedIn) { try await auth.idToken() }
        #expect(!auth.signedIn && store.data == nil)
    }

    @Test func keychainItemIsThisDeviceOnlyAfterFirstUnlock() throws {
        let service = "com.example.apollo.bay-id.tests"
        let keychain = BayIDKeychain(service: service)
        try keychain.delete()
        #expect(try keychain.load() == nil)
        try keychain.save(Data("first".utf8))
        try keychain.save(Data("second".utf8))
        #expect(try keychain.load() == Data("second".utf8))

        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
            kSecAttrAccount as String: "session", kSecReturnAttributes as String: true,
        ]
        var attributes: CFTypeRef?
        #expect(SecItemCopyMatching(query as CFDictionary, &attributes) == errSecSuccess)
        let item = attributes as? [String: Any]
        #expect(item?[kSecAttrAccessible as String] as? String == kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String)
        #expect(item?[kSecAttrSynchronizable as String] as? Bool != true)

        try keychain.delete()
        #expect(try keychain.load() == nil)
    }
}

private let issuerURL = "https://id.example.com/oidc"

@MainActor
private func makeAuth(_ issuer: FakeIssuer, _ store: MemoryStore = MemoryStore()) -> BayIDAuth {
    BayIDAuth(
        config: BayIDConfig(name: "Example ID", issuer: issuerURL, clientID: "apollo-ios", scope: "openid email profile offline_access example-owner"),
        store: store,
        transport: { try await issuer.handle($0) },
        authenticate: { try await issuer.authenticate($0, $1) },
        now: { issuer.now }
    )
}

@MainActor
private final class MemoryStore: BayIDSessionStore {
    var data: Data?

    var session: BayIDSession? { data.flatMap { try? JSONDecoder().decode(BayIDSession.self, from: $0) } }

    func load() throws -> Data? { data }
    func save(_ data: Data) throws { self.data = data }
    func delete() throws { data = nil }
}

/// sign-in as seen by the app: discovery, JWKS, token and revocation endpoints plus the authorization sheet.
@MainActor
private final class FakeIssuer {
    var now = Date(timeIntervalSince1970: 1_800_000_000)
    var discovery: [String: Any] = [
        "issuer": issuerURL,
        "authorization_endpoint": "\(issuerURL)/auth",
        "token_endpoint": "\(issuerURL)/token",
        "revocation_endpoint": "\(issuerURL)/token/revocation",
        "jwks_uri": "\(issuerURL)/jwks",
        "code_challenge_methods_supported": ["S256"],
        "id_token_signing_alg_values_supported": ["ES256"],
        "authorization_response_iss_parameter_supported": true,
    ]
    /// Overrides merged into every id_token payload; `NSNull()` removes the claim.
    var claims: [String: Any] = [:]
    var header: [String: Any] = ["alg": "ES256", "kid": "test-key", "typ": "JWT"]
    var signingKey: P256.Signing.PrivateKey?
    var redirect: ((inout URLComponents) -> Void)?
    var cancelSheet = false
    var tokenFailure: (status: Int, error: String)?
    var offline = false
    var onRefresh: (() async -> Void)?

    private(set) var authorizeURL: URL?
    private(set) var authorization: [String: String] = [:]
    private(set) var callbackScheme: String?
    private(set) var tokenForms: [[String: String]] = []
    private(set) var revocations: [[String: String]] = []
    private(set) var jwksFetches = 0
    private var key = P256.Signing.PrivateKey()
    private var kid = "test-key"
    private var code: String?
    private var refreshToken: String?
    private var serial = 0

    func rotateSigningKey() {
        key = P256.Signing.PrivateKey()
        kid = "rotated-key"
        header["kid"] = kid
    }

    func authenticate(_ url: URL, _ scheme: String) async throws -> URL {
        if cancelSheet { throw CancellationError() }
        authorizeURL = url
        callbackScheme = scheme
        authorization = fields(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
        serial += 1
        code = "code-\(serial)"
        var callback = URLComponents(string: "apollo-ios://auth/callback")!
        callback.queryItems = [
            URLQueryItem(name: "code", value: code),
            URLQueryItem(name: "state", value: authorization["state"]),
            URLQueryItem(name: "iss", value: issuerURL),
        ]
        redirect?(&callback)
        return callback.url!
    }

    func handle(_ request: URLRequest) async throws -> (Data, URLResponse) {
        if offline { throw URLError(.notConnectedToInternet) }
        switch request.url?.absoluteString ?? "" {
        case "\(issuerURL)/.well-known/openid-configuration":
            return reply(discovery)
        case "\(issuerURL)/jwks":
            jwksFetches += 1
            return reply(["keys": [jwk(key.publicKey, kid: kid)]])
        case "\(issuerURL)/token":
            return await token(fields(request))
        case "\(issuerURL)/token/revocation":
            revocations.append(fields(request))
            return reply([:])
        default:
            return reply(["error": "not_found"], status: 404)
        }
    }

    private func token(_ form: [String: String]) async -> (Data, URLResponse) {
        tokenForms.append(form)
        if let tokenFailure {
            return reply(["error": tokenFailure.error, "error_description": "rt-secret is revoked"], status: tokenFailure.status)
        }
        guard form["client_id"] == "apollo-ios" else { return reply(["error": "invalid_client"], status: 401) }
        switch form["grant_type"] {
        case "authorization_code":
            guard let code, form["code"] == code, form["redirect_uri"] == "apollo-ios://auth/callback",
                  BayIDOIDC.challenge(form["code_verifier"] ?? "") == authorization["code_challenge"]
            else { return reply(["error": "invalid_grant"], status: 400) }
            self.code = nil
            return issue(nonce: authorization["nonce"])
        case "refresh_token":
            guard let refreshToken, form["refresh_token"] == refreshToken else { return reply(["error": "invalid_grant"], status: 400) }
            await onRefresh?()
            return issue(nonce: nil)
        default:
            return reply(["error": "unsupported_grant_type"], status: 400)
        }
    }

    private func issue(nonce: String?) -> (Data, URLResponse) {
        serial += 1
        let refresh = "refresh-\(serial)"
        refreshToken = refresh
        var payload: [String: Any] = [
            "iss": issuerURL, "sub": "user-1", "aud": "apollo-ios", "role": "owner", "name": "Alex", "email": "alex@example.test",
            "iat": now.timeIntervalSince1970, "exp": now.timeIntervalSince1970 + 3600,
        ]
        if let nonce { payload["nonce"] = nonce }
        payload.merge(claims) { $1 }
        return reply([
            "id_token": sign(payload.filter { !($0.value is NSNull) }), "access_token": "access-\(serial)",
            "refresh_token": refresh, "token_type": "Bearer", "expires_in": 3600,
        ])
    }

    private func sign(_ payload: [String: Any]) -> String {
        let input = "\(encode(header)).\(encode(payload))"
        let signature = try! (signingKey ?? key).signature(for: Data(input.utf8))
        return "\(input).\(BayIDOIDC.base64URL(signature.rawRepresentation))"
    }

    private func encode(_ object: [String: Any]) -> String {
        BayIDOIDC.base64URL(try! JSONSerialization.data(withJSONObject: object, options: .sortedKeys))
    }

    private func jwk(_ key: P256.Signing.PublicKey, kid: String) -> [String: Any] {
        let point = key.x963Representation
        return [
            "kty": "EC", "crv": "P-256", "alg": "ES256", "use": "sig", "kid": kid,
            "x": BayIDOIDC.base64URL(point.subdata(in: 1..<33)), "y": BayIDOIDC.base64URL(point.subdata(in: 33..<65)),
        ]
    }

    private func reply(_ object: [String: Any], status: Int = 200) -> (Data, URLResponse) {
        let response = HTTPURLResponse(url: URL(string: issuerURL)!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: nil)!
        return (try! JSONSerialization.data(withJSONObject: object), response)
    }

    private func fields(_ request: URLRequest) -> [String: String] {
        var components = URLComponents()
        components.percentEncodedQuery = String(decoding: request.httpBody ?? Data(), as: UTF8.self)
        return fields(components.queryItems)
    }

    private func fields(_ items: [URLQueryItem]?) -> [String: String] {
        Dictionary((items ?? []).map { ($0.name, $0.value ?? "") }) { _, last in last }
    }
}

private extension URLComponents {
    mutating func set(_ name: String, _ value: String?) {
        var items = (queryItems ?? []).filter { $0.name != name }
        if let value { items.append(URLQueryItem(name: name, value: value)) }
        queryItems = items
    }
}
