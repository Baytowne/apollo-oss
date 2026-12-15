import Foundation
import Observation
import os

private let log = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "sign-in")

/// Where the owner signs in: this build's Info.plist `ApolloSignIn*` keys (set in project.yml), or a fixed one in tests.
/// No account service is built in; a build without an https issuer has nothing to sign in with.
nonisolated struct BayIDConfig: Sendable, Equatable {
    /// Shown on sign-in buttons and the account card, e.g. "Sign in with <name>".
    var name: String
    var issuer: String
    var clientID: String
    var scope: String

    var configured: Bool { URL(string: issuer)?.scheme == "https" }

    static let bundle = BayIDConfig(
        name: info("ApolloSignInName") ?? "your account",
        issuer: info("ApolloSignInIssuer") ?? "",
        clientID: info("ApolloSignInClientID") ?? "apollo-ios",
        scope: info("ApolloSignInScope") ?? "openid email profile offline_access"
    )

    private static func info(_ key: String) -> String? {
        guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String, !value.isEmpty else { return nil }
        return value
    }
}

/// The owner's sign-in for Apollo iOS: OIDC authorization code + PKCE (S256) as a public client (default `apollo-ios`)
/// through ASWebAuthenticationSession, with the session in the Keychain. Token values never reach logs, `error` or any
/// other observable state; `idToken()` is their only way out (core `hello`, push-device registration).
@MainActor @Observable
final class BayIDAuth {
    static let shared = BayIDAuth()

    static let callbackScheme = "apollo-ios"
    static let redirectURI = "apollo-ios://auth/callback"
    /// `idToken()` refreshes once less than this much validity remains, so every caller gets at least this long.
    static let refreshMargin: TimeInterval = 5 * 60

    private(set) var signedIn = false
    var displayName: String?
    var error: String?

    /// The issuer, client and scope this build signs in with.
    let config: BayIDConfig
    private let store: any BayIDSessionStore
    private let transport: BayIDTransport
    private let authenticate: BayIDAuthenticate
    private let now: @MainActor () -> Date
    @ObservationIgnored private var session: BayIDSession?
    @ObservationIgnored private var discovery: BayIDDiscovery?
    @ObservationIgnored private var keys: [BayIDKey] = []
    @ObservationIgnored private var signingIn = false
    @ObservationIgnored private var refreshing: Task<BayIDSession, any Error>?
    /// Bumped by `signOut()` and each completed sign-in, so a flow that started earlier never writes its session back.
    @ObservationIgnored private var epoch = 0

    init(
        config: BayIDConfig = .bundle,
        store: any BayIDSessionStore = BayIDKeychain(),
        transport: @escaping BayIDTransport = BayIDHTTP.send,
        authenticate: @escaping BayIDAuthenticate = BayIDWebSession.authenticate,
        now: @escaping @MainActor () -> Date = { Date() }
    ) {
        self.config = config
        self.store = store
        self.transport = transport
        self.authenticate = authenticate
        self.now = now
        // A Keychain that is still locked (before first unlock) is retried by `idToken()`.
        _ = try? currentSession()
    }

    /// Presents the issuer's sign-in and stores the verified owner session. Throws `CancellationError` when the user dismisses the
    /// sheet; every other failure also sets `error`.
    func signIn() async throws {
        guard !signingIn else { throw BayIDAuthError.busy }
        signingIn = true
        defer { signingIn = false }
        error = nil
        let epoch = epoch
        do {
            guard config.configured else { throw BayIDAuthError.discovery("no sign-in is set up in this build") }
            let discovery = try await discover()
            let state = BayIDOIDC.random(), nonce = BayIDOIDC.random(), verifier = BayIDOIDC.random()
            let url = try BayIDOIDC.authorizationURL(discovery.authorizationEndpoint, [
                ("response_type", "code"),
                ("client_id", config.clientID),
                ("redirect_uri", Self.redirectURI),
                ("scope", config.scope),
                // oidc-provider issuers issue a refresh token for offline_access only with an explicit consent prompt.
                ("prompt", "consent"),
                ("state", state),
                ("nonce", nonce),
                ("code_challenge", BayIDOIDC.challenge(verifier)),
                ("code_challenge_method", "S256"),
            ])
            let callback = try await authenticate(url, Self.callbackScheme)
            let code = try BayIDOIDC.authorizationCode(
                from: callback, redirectURI: Self.redirectURI, state: state, issuer: config.issuer, issRequired: discovery.issRequired
            )
            let tokens = try await tokenRequest(discovery, [
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", Self.redirectURI),
                ("client_id", config.clientID),
                ("code_verifier", verifier),
            ])
            let claims = try await verify(tokens.idToken, discovery, nonce: nonce)
            guard epoch == self.epoch else { throw CancellationError() }
            let session = BayIDSession(tokens: tokens, claims: claims, refreshToken: tokens.refreshToken, now: now())
            try store.save(JSONEncoder().encode(session))
            self.epoch += 1
            adopt(session)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            self.error = Self.describe(error)
            throw error
        }
    }

    /// The current ID token, refreshed first when less than `refreshMargin` remains. Throws `notSignedIn` or
    /// `sessionEnded` when the owner must sign in again; an outage while the token is still valid returns that token.
    func idToken() async throws -> String {
        guard let session = try currentSession() else { throw BayIDAuthError.notSignedIn }
        if session.expiresAt.timeIntervalSince(now()) > Self.refreshMargin { return session.idToken }
        if let refreshing { return try await refreshing.value.idToken }
        // Unstructured on purpose: a cancelled caller must not abandon a rotation the issuer already performed.
        let task = Task { try await refresh(session) }
        refreshing = task
        defer { if refreshing == task { refreshing = nil } }
        return try await task.value.idToken
    }

    /// Forgets the session on this device first, then revokes its tokens at sign-in (best effort, so offline works).
    func signOut() async {
        epoch += 1
        refreshing = nil
        let old = session ?? (try? storedSession())
        error = nil
        clear()
        if let old { await revoke(old) }
    }

    private func refresh(_ session: BayIDSession) async throws -> BayIDSession {
        guard let refreshToken = session.refreshToken else {
            if session.expiresAt > now() { return session }
            end()
            throw BayIDAuthError.sessionEnded
        }
        let epoch = epoch
        let background = BayIDBackgroundTime()
        defer { background.end() }
        do {
            let discovery = try await discover()
            let tokens = try await tokenRequest(discovery, [
                ("grant_type", "refresh_token"),
                ("refresh_token", refreshToken),
                ("client_id", config.clientID),
            ])
            let claims = try await verify(tokens.idToken, discovery, nonce: nil)
            guard claims.subject == session.subject else { throw BayIDAuthError.sessionEnded }
            guard epoch == self.epoch else { throw BayIDAuthError.notSignedIn }
            let next = BayIDSession(tokens: tokens, claims: claims, refreshToken: tokens.refreshToken ?? refreshToken, now: now())
            do {
                try store.save(JSONEncoder().encode(next))
            } catch {
                log.error("Sign-in refresh kept in memory only: the Keychain write failed")
            }
            adopt(next)
            return next
        } catch let error as BayIDAuthError where error.endsSession {
            log.error("Sign-in session ended on refresh")
            if epoch == self.epoch { end() }
            throw BayIDAuthError.sessionEnded
        } catch {
            log.error("Sign-in refresh failed; keeping the current session")
            if epoch == self.epoch, session.expiresAt > now() { return session }
            throw error
        }
    }

    private func currentSession() throws -> BayIDSession? {
        if let session { return session }
        guard let stored = try storedSession() else { return nil }
        adopt(stored)
        return stored
    }

    private func storedSession() throws -> BayIDSession? {
        guard let data = try store.load() else { return nil }
        if let stored = try? JSONDecoder().decode(BayIDSession.self, from: data) { return stored }
        try? store.delete()
        return nil
    }

    private func adopt(_ session: BayIDSession) {
        self.session = session
        signedIn = true
        displayName = session.displayName
    }

    /// The owner must sign in again: the issuer refused the refresh token or vouched for a different or non-owner account.
    private func end() {
        clear()
        error = BayIDAuthError.sessionEnded.errorDescription
    }

    private func clear() {
        session = nil
        signedIn = false
        displayName = nil
        do {
            try store.delete()
        } catch {
            log.error("Sign-in session could not be removed from the Keychain")
            self.error = "Couldn't remove the sign-in session from this device."
        }
    }

    private func revoke(_ session: BayIDSession) async {
        do {
            guard let endpoint = try await discover().revocationEndpoint else { return }
            for (token, hint) in [(session.refreshToken, "refresh_token"), (session.accessToken, "access_token")] {
                guard let token else { continue }
                let (_, status) = try await post(endpoint, [("token", token), ("token_type_hint", hint), ("client_id", config.clientID)])
                if status != 200 { log.error("Sign-in \(hint, privacy: .public) revocation returned HTTP \(status)") }
            }
        } catch {
            log.error("Sign-in revocation failed")
        }
    }

    private func verify(_ idToken: String, _ discovery: BayIDDiscovery, nonce: String?) async throws -> BayIDClaims {
        let jwt = try BayIDJWT(idToken)
        // An unknown kid means the issuer rotated its keys: refetch once.
        if !keys.contains(where: jwt.names) { keys = try BayIDKey.set(await get(discovery.jwksURI)) }
        guard keys.contains(where: jwt.isSigned) else { throw BayIDAuthError.token("signature") }
        return try BayIDClaims(jwt.payload, issuer: config.issuer, clientID: config.clientID, nonce: nonce, now: now())
    }

    private func discover() async throws -> BayIDDiscovery {
        if let discovery { return discovery }
        guard config.configured, let url = URL(string: "\(config.issuer)/.well-known/openid-configuration") else { throw BayIDAuthError.discovery("issuer") }
        let loaded = try BayIDDiscovery(await get(url), issuer: config.issuer)
        discovery = loaded
        return loaded
    }

    private func tokenRequest(_ discovery: BayIDDiscovery, _ form: [(String, String)]) async throws -> BayIDTokens {
        let (data, status) = try await post(discovery.tokenEndpoint, form)
        return try BayIDTokens(data, status: status)
    }

    private func get(_ url: URL) async throws -> Data {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let (data, status) = try await send(request)
        guard status == 200 else { throw BayIDAuthError.http(status) }
        return data
    }

    private func post(_ url: URL, _ form: [(String, String)]) async throws -> (Data, Int) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.httpBody = Data(BayIDOIDC.form(form).utf8)
        return try await send(request)
    }

    private func send(_ request: URLRequest) async throws -> (Data, Int) {
        let (data, response) = try await transport(request)
        guard let http = response as? HTTPURLResponse else { throw BayIDAuthError.http(0) }
        return (data, http.statusCode)
    }

    private static func describe(_ error: any Error) -> String {
        switch error {
        case let error as BayIDAuthError: error.message
        case is URLError: "The sign-in service is unreachable. Check the connection and try again."
        default: "Sign-in failed."
        }
    }
}

typealias BayIDTransport = @Sendable (URLRequest) async throws -> (Data, URLResponse)
/// Shows the authorization URL and returns the redirect for the given callback scheme.
typealias BayIDAuthenticate = @MainActor (URL, String) async throws -> URL

/// Where the session lives between launches: `BayIDKeychain` in the app.
@MainActor
protocol BayIDSessionStore {
    func load() throws -> Data?
    func save(_ data: Data) throws
    func delete() throws
}

/// Everything persisted for one signed-in grant. Never logged or shown.
nonisolated struct BayIDSession: Codable, Equatable, Sendable {
    var idToken: String
    var accessToken: String
    var refreshToken: String?
    var expiresAt: Date
    var subject: String
    var displayName: String?

    init(tokens: BayIDTokens, claims: BayIDClaims, refreshToken: String?, now: Date) {
        idToken = tokens.idToken
        accessToken = tokens.accessToken
        self.refreshToken = refreshToken
        // The earlier of the id_token's exp and the access token's lifetime.
        expiresAt = min(claims.expiresAt, tokens.expiresIn.map { now.addingTimeInterval($0) } ?? claims.expiresAt)
        subject = claims.subject
        displayName = claims.displayName
    }
}

/// Messages are UI-safe: fixed text plus at most a sanitized OAuth error code, never a token or provider prose.
nonisolated enum BayIDAuthError: Error, Equatable, LocalizedError {
    case busy
    case notSignedIn
    case sessionEnded
    case notOwner
    case callback(String)
    case denied(String)
    case refused(String)
    case discovery(String)
    case token(String)
    case http(Int)
    case keychain(OSStatus)
    case webSession

    /// Proof that the stored grant is dead or no longer the owner's, as opposed to an outage.
    var endsSession: Bool {
        switch self {
        case .sessionEnded, .notOwner, .refused, .token: true
        default: false
        }
    }

    var errorDescription: String? { message }

    var message: String {
        switch self {
        case .busy: "A sign-in is already in progress."
        case .notSignedIn: "Sign in to continue."
        case .sessionEnded: "Your session ended. Sign in again."
        case .notOwner: "This account is not the Apollo owner."
        case .callback(let reason): "The sign-in service returned an invalid response (\(reason))."
        case .denied(let code): "Sign-in failed (\(code))."
        case .refused(let code): "The sign-in service refused the request (\(code))."
        case .discovery(let reason): "The sign-in configuration is invalid (\(reason))."
        case .token(let reason): "The sign-in service sent an invalid token (\(reason))."
        case .http(let status): "The sign-in service returned HTTP \(status)."
        case .keychain(let status): "The Keychain refused the sign-in session (\(status))."
        case .webSession: "Couldn't open the sign-in sheet."
        }
    }
}
