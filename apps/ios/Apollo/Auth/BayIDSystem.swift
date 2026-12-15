import AuthenticationServices
import Foundation
import Security
import UIKit

/// One generic-password item, readable after the first unlock since boot (so background launches can refresh) and
/// never synced to iCloud or restored onto another device.
nonisolated struct BayIDKeychain: BayIDSessionStore {
    var service = "com.example.apollo.bay-id"

    private var item: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: "session"]
    }

    func load() throws -> Data? {
        var query = item
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw BayIDAuthError.keychain(status) }
        return data
    }

    func save(_ data: Data) throws {
        let update: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]
        var status = SecItemUpdate(item as CFDictionary, update as CFDictionary)
        if status == errSecItemNotFound { status = SecItemAdd(item.merging(update) { $1 } as CFDictionary, nil) }
        guard status == errSecSuccess else { throw BayIDAuthError.keychain(status) }
    }

    func delete() throws {
        let status = SecItemDelete(item as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw BayIDAuthError.keychain(status) }
    }
}

/// sign-in in ASWebAuthenticationSession. Ephemeral: no Safari cookies in or out and no "wants to use … to sign in"
/// prompt, so each sign-in asks for the owner's passkey or password.
@MainActor
final class BayIDWebSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    private let anchor: ASPresentationAnchor
    private var session: ASWebAuthenticationSession?
    private var continuation: CheckedContinuation<URL, any Error>?

    private init(anchor: ASPresentationAnchor) {
        self.anchor = anchor
    }

    static func authenticate(_ url: URL, callbackScheme: String) async throws -> URL {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first,
              let window = scene.keyWindow ?? scene.windows.first
        else { throw BayIDAuthError.webSession }
        return try await BayIDWebSession(anchor: window).run(url, callbackScheme: callbackScheme)
    }

    private func run(_ url: URL, callbackScheme: String) async throws -> URL {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                self.continuation = continuation
                let session = ASWebAuthenticationSession(url: url, callback: .customScheme(callbackScheme)) { @Sendable callback, error in
                    let cancelled = (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin
                    Task { @MainActor in self.finish(callback, cancelled: cancelled) }
                }
                session.presentationContextProvider = self
                session.prefersEphemeralWebBrowserSession = true
                self.session = session
                if !session.start() { finish(nil, cancelled: false) }
            }
        } onCancel: {
            Task { @MainActor in self.session?.cancel() }
        }
    }

    private func finish(_ callback: URL?, cancelled: Bool) {
        guard let continuation else { return }
        self.continuation = nil
        session = nil
        if let callback {
            continuation.resume(returning: callback)
        } else if cancelled {
            continuation.resume(throwing: CancellationError())
        } else {
            continuation.resume(throwing: BayIDAuthError.webSession)
        }
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        anchor
    }
}

/// Keeps the app running until a refresh has stored the rotated refresh token, even if iOS backgrounds it mid-request;
/// losing that response would leave only a spent refresh token behind.
@MainActor
final class BayIDBackgroundTime {
    private var id = UIBackgroundTaskIdentifier.invalid

    init() {
        id = UIApplication.shared.beginBackgroundTask(withName: "Sign-in refresh") { [weak self] in self?.end() }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

/// sign-in HTTP: no cookies, no disk cache and no redirects, so codes and tokens only reach the issuer's own endpoints.
nonisolated enum BayIDHTTP {
    private static let session = URLSession(configuration: .ephemeral, delegate: BayIDRefuseRedirects(), delegateQueue: nil)

    @Sendable static func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
        try await session.data(for: request)
    }
}

private nonisolated final class BayIDRefuseRedirects: NSObject, URLSessionTaskDelegate, Sendable {
    func urlSession(
        _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
