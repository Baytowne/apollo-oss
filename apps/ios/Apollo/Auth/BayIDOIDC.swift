import CryptoKit
import Foundation

/// Pure sign-in protocol pieces: PKCE, request encoding, callback, discovery, token responses and ES256 id_tokens.
nonisolated enum BayIDOIDC {
    /// 256 bits from the system CSPRNG, base64url: PKCE verifier, state and nonce.
    static func random() -> String {
        base64URL(SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) })
    }

    /// RFC 7636 S256 code challenge.
    static func challenge(_ verifier: String) -> String {
        base64URL(Data(SHA256.hash(data: Data(verifier.utf8))))
    }

    static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func data(base64URL text: some StringProtocol) -> Data? {
        guard text.utf8.allSatisfy(base64URLAlphabet.contains) else { return nil }
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }

    /// application/x-www-form-urlencoded, leaving only RFC 3986 unreserved characters bare.
    static func form(_ items: [(String, String)]) -> String {
        items.map { "\(encode($0.0))=\(encode($0.1))" }.joined(separator: "&")
    }

    static func authorizationURL(_ endpoint: URL, _ query: [(String, String)]) throws -> URL {
        guard var components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else {
            throw BayIDAuthError.discovery("authorization_endpoint")
        }
        components.percentEncodedQuery = form(query)
        guard let url = components.url else { throw BayIDAuthError.discovery("authorization_endpoint") }
        return url
    }

    /// The code from this sign-in's redirect: exact redirect URI, matching state, RFC 9207 issuer, no error.
    static func authorizationCode(from callback: URL, redirectURI: String, state: String, issuer: String, issRequired: Bool) throws -> String {
        guard var components = URLComponents(url: callback, resolvingAgainstBaseURL: false) else { throw BayIDAuthError.callback("redirect") }
        let items = components.queryItems ?? []
        components.query = nil
        components.fragment = nil
        guard components.string == redirectURI else { throw BayIDAuthError.callback("redirect") }
        func value(_ name: String) throws -> String? {
            let values = items.filter { $0.name == name }
            guard values.count <= 1 else { throw BayIDAuthError.callback("duplicate \(name)") }
            return values.first?.value
        }
        guard try value("state") == state else { throw BayIDAuthError.callback("state") }
        let iss = try value("iss")
        guard iss == issuer || (iss == nil && !issRequired) else { throw BayIDAuthError.callback("issuer") }
        if let error = try value("error") { throw BayIDAuthError.denied(safeCode(error)) }
        guard let code = try value("code"), !code.isEmpty else { throw BayIDAuthError.callback("code") }
        return code
    }

    /// OAuth error codes are short ASCII identifiers; anything else is not echoed.
    static func safeCode(_ value: String?) -> String {
        guard let value, (1...64).contains(value.utf8.count), value.utf8.allSatisfy(codeAlphabet.contains) else { return "error" }
        return value
    }

    private static let base64URLAlphabet = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".utf8)
    private static let codeAlphabet = base64URLAlphabet.union(".".utf8)
    private static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    private static func encode(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? ""
    }

    fileprivate static func decoder() -> JSONDecoder {
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return decoder
    }
}

/// The issuer's discovery document, accepted only when every endpoint stays on the issuer's https origin.
nonisolated struct BayIDDiscovery: Sendable {
    let authorizationEndpoint: URL
    let tokenEndpoint: URL
    let revocationEndpoint: URL?
    let jwksURI: URL
    /// RFC 9207: the issuer promises `iss` on authorization responses, so one without it is refused.
    let issRequired: Bool

    private struct Document: Decodable {
        let issuer: String
        let authorizationEndpoint: String?
        let tokenEndpoint: String?
        let revocationEndpoint: String?
        let jwksUri: String?
        let codeChallengeMethodsSupported: [String]?
        let idTokenSigningAlgValuesSupported: [String]?
        let authorizationResponseIssParameterSupported: Bool?
    }

    init(_ data: Data, issuer: String) throws {
        guard let document = try? BayIDOIDC.decoder().decode(Document.self, from: data) else { throw BayIDAuthError.discovery("document") }
        guard document.issuer == issuer, let origin = URL(string: issuer) else { throw BayIDAuthError.discovery("issuer") }
        guard document.codeChallengeMethodsSupported?.contains("S256") ?? true else { throw BayIDAuthError.discovery("PKCE S256") }
        guard document.idTokenSigningAlgValuesSupported?.contains("ES256") ?? true else { throw BayIDAuthError.discovery("ES256") }
        // A tampered document must not be able to send codes or tokens anywhere but the issuer.
        func endpoint(_ value: String?, _ name: String) throws -> URL {
            guard let value, let url = URL(string: value), url.scheme == "https", url.user() == nil,
                  url.host() == origin.host(), url.port == origin.port
            else { throw BayIDAuthError.discovery(name) }
            return url
        }
        authorizationEndpoint = try endpoint(document.authorizationEndpoint, "authorization_endpoint")
        tokenEndpoint = try endpoint(document.tokenEndpoint, "token_endpoint")
        jwksURI = try endpoint(document.jwksUri, "jwks_uri")
        revocationEndpoint = try document.revocationEndpoint.map { try endpoint($0, "revocation_endpoint") }
        issRequired = document.authorizationResponseIssParameterSupported == true
    }
}

nonisolated struct BayIDTokens: Sendable {
    let idToken: String
    let accessToken: String
    let refreshToken: String?
    let expiresIn: TimeInterval?

    private struct Body: Decodable {
        let idToken: String?
        let accessToken: String?
        let refreshToken: String?
        let expiresIn: Double?
        let error: String?
    }

    init(_ data: Data, status: Int) throws {
        let body = try? BayIDOIDC.decoder().decode(Body.self, from: data)
        guard status == 200 else {
            // 400/401 is the issuer refusing this grant, which ends a refresh; anything else is an outage.
            throw status == 400 || status == 401 ? BayIDAuthError.refused(BayIDOIDC.safeCode(body?.error)) : BayIDAuthError.http(status)
        }
        guard let idToken = body?.idToken, let accessToken = body?.accessToken, !idToken.isEmpty, !accessToken.isEmpty else {
            throw BayIDAuthError.token("response")
        }
        self.idToken = idToken
        self.accessToken = accessToken
        refreshToken = body?.refreshToken.flatMap { $0.isEmpty ? nil : $0 }
        expiresIn = body?.expiresIn.flatMap { $0 > 0 ? $0 : nil }
    }
}

/// A compact JWS whose header allows only ES256; `none`, HMAC and critical extensions never get as far as a key.
nonisolated struct BayIDJWT {
    let kid: String?
    let payload: Data
    private let signingInput: Data
    private let signature: P256.Signing.ECDSASignature

    private struct Header: Decodable {
        let alg: String
        let kid: String?
        let crit: [String]?
    }

    init(_ token: String) throws {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 3,
              let headerData = BayIDOIDC.data(base64URL: parts[0]),
              let header = try? JSONDecoder().decode(Header.self, from: headerData),
              let payload = BayIDOIDC.data(base64URL: parts[1]),
              let signatureData = BayIDOIDC.data(base64URL: parts[2]),
              let signature = try? P256.Signing.ECDSASignature(rawRepresentation: signatureData)
        else { throw BayIDAuthError.token("malformed") }
        guard header.alg == "ES256", header.crit == nil else { throw BayIDAuthError.token("algorithm") }
        kid = header.kid
        self.payload = payload
        signingInput = Data("\(parts[0]).\(parts[1])".utf8)
        self.signature = signature
    }

    func names(_ key: BayIDKey) -> Bool {
        kid == nil || kid == key.kid
    }

    func isSigned(by key: BayIDKey) -> Bool {
        names(key) && key.publicKey.isValidSignature(signature, for: signingInput)
    }
}

nonisolated struct BayIDKey: Sendable {
    let kid: String?
    let publicKey: P256.Signing.PublicKey

    private struct KeySet: Decodable {
        let keys: [JWK]
    }

    private struct JWK: Decodable {
        let kty, crv, alg, use, kid, x, y: String?
    }

    /// The issuer's P-256 signing keys; anything else in the set is ignored.
    static func set(_ data: Data) throws -> [BayIDKey] {
        guard let set = try? JSONDecoder().decode(KeySet.self, from: data) else { throw BayIDAuthError.discovery("jwks") }
        return set.keys.compactMap { jwk in
            guard jwk.kty == "EC", jwk.crv == "P-256", (jwk.alg ?? "ES256") == "ES256", (jwk.use ?? "sig") == "sig",
                  let x = jwk.x.flatMap({ BayIDOIDC.data(base64URL: $0) }), x.count == 32,
                  let y = jwk.y.flatMap({ BayIDOIDC.data(base64URL: $0) }), y.count == 32,
                  let publicKey = try? P256.Signing.PublicKey(x963Representation: Data([4]) + x + y)
            else { return nil }
            return BayIDKey(kid: jwk.kid, publicKey: publicKey)
        }
    }
}

/// OIDC Core 3.1.3.7 checks on a signature-verified payload, plus Apollo's owner-only rule.
nonisolated struct BayIDClaims: Sendable {
    let subject: String
    let expiresAt: Date
    let displayName: String?

    /// A claim that may be one string or an array of them (`aud`, `role`).
    private struct Strings: Decodable {
        let values: [String]

        init(from decoder: any Decoder) throws {
            let container = try decoder.singleValueContainer()
            values = try (try? container.decode(String.self)).map { [$0] } ?? container.decode([String].self)
        }
    }

    private struct Payload: Decodable {
        let iss: String
        let sub: String
        let aud: Strings
        let exp: Double
        let iat: Double
        let nbf: Double?
        let nonce: String?
        let azp: String?
        let role: Strings?
        let name: String?
        let preferredUsername: String?
        let email: String?
    }

    init(_ payload: Data, issuer: String, clientID: String, nonce: String?, now: Date) throws {
        guard let claims = try? BayIDOIDC.decoder().decode(Payload.self, from: payload) else { throw BayIDAuthError.token("claims") }
        guard claims.iss == issuer else { throw BayIDAuthError.token("issuer") }
        // A token for several audiences must name this client as its authorized party.
        guard claims.aud.values.contains(clientID), claims.azp.map({ $0 == clientID }) ?? (claims.aud.values.count == 1) else {
            throw BayIDAuthError.token("audience")
        }
        guard Date(timeIntervalSince1970: claims.exp) > now else { throw BayIDAuthError.token("expired") }
        guard (claims.nbf ?? 0) <= now.timeIntervalSince1970 + 60 else { throw BayIDAuthError.token("not yet valid") }
        guard !claims.sub.isEmpty else { throw BayIDAuthError.token("subject") }
        if let nonce, claims.nonce != nonce { throw BayIDAuthError.token("nonce") }
        guard claims.role?.values.contains("owner") == true else { throw BayIDAuthError.notOwner }
        subject = claims.sub
        expiresAt = Date(timeIntervalSince1970: claims.exp)
        displayName = [claims.name, claims.preferredUsername, claims.email]
            .lazy.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
    }
}
