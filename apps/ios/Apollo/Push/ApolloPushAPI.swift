import Foundation

/// The push backend's Apollo routes (Info.plist `ApolloPushURL`, set in project.yml), authenticated with this phone's
/// sign-in id_token, fetched per request so a refreshed one is always used. Tokens travel in JSON bodies, never in URLs, and
/// success is exactly HTTP 200 `{"ok":true}`: nothing else counts as registered.
nonisolated struct ApolloPushAPI: Sendable {
    /// Any other reply: the HTTP status and the dashboard's error code. Never carries a token.
    struct Refused: Error, Equatable, LocalizedError {
        let status: Int
        let code: String?

        var errorDescription: String? { "HTTP \(status) \(code ?? "")" }
    }

    static let live = ApolloPushAPI(
        base: (Bundle.main.object(forInfoDictionaryKey: "ApolloPushURL") as? String).flatMap { $0.isEmpty ? nil : URL(string: $0) },
        environment: APNsEnvironment.current,
        transport: BayIDHTTP.send,
        idToken: { try await BayIDAuth.shared.idToken() }
    )

    /// Nil when this build names no push backend: every call then fails at once, with no request.
    let base: URL?
    /// "sandbox" or "production": where this build's APNs tokens are valid.
    let environment: String
    let transport: BayIDTransport
    let idToken: @Sendable () async throws -> String

    func registerDevice(_ token: String) async throws {
        try await send("POST", "devices", ["token": .string(token), "env": .string(environment)])
    }

    func unregisterDevice(_ token: String) async throws {
        try await send("DELETE", "devices", ["token": .string(token)])
    }

    /// The chat this device is showing, or nil (an explicit JSON null) to stop suppressing its alerts.
    func presence(_ token: String, threadId: String?) async throws {
        try await send("PUT", "presence", ["token": .string(token), "threadId": .optional(threadId)])
    }

    func registerActivity(id: String, threadId: String, token: String, minimumSeq: Int) async throws {
        try await send("POST", "activities", [
            "activityId": .string(id),
            "threadId": .string(threadId),
            "token": .string(token),
            "env": .string(environment),
            "minimumSeq": .int(minimumSeq),
        ])
    }

    func unregisterActivity(id: String) async throws {
        try await send("DELETE", "activities", ["activityId": .string(id)])
    }

    static func hex(_ token: Data) -> String {
        token.map { String(format: "%02x", $0) }.joined()
    }

    private func send(_ method: String, _ route: String, _ body: [String: JSONValue]) async throws {
        guard let base else { throw Refused(status: 0, code: "not-configured") }
        var request = URLRequest(url: base.appending(path: route), cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue("Bearer \(try await idToken())", forHTTPHeaderField: "Authorization")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await transport(request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let reply = try? JSONDecoder().decode(Reply.self, from: data)
        guard status == 200, reply?.ok == true else { throw Refused(status: status, code: reply?.error) }
    }

    private struct Reply: Decodable {
        let ok: Bool?
        let error: String?
    }
}

/// Where this build's APNs tokens are valid. Read from the signed provisioning profile rather than the build
/// configuration: a Release build installed from Xcode is still development-signed and gets sandbox tokens.
nonisolated enum APNsEnvironment {
    static let current: String = {
        #if targetEnvironment(simulator)
        return "sandbox"
        #else
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.upperBound..<data.endIndex),
              let profile = try? PropertyListSerialization.propertyList(from: Data(data[start.lowerBound..<end.upperBound]), format: nil) as? [String: Any],
              let entitlements = profile["Entitlements"] as? [String: Any]
        // App Store builds carry no profile and always use production.
        else { return "production" }
        return entitlements["aps-environment"] as? String == "development" ? "sandbox" : "production"
        #endif
    }()
}
