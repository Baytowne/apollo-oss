import ActivityKit
import Foundation

/// One Apollo run on the Lock Screen and in the Dynamic Island, shared by the app and the widget extension.
/// `ContentState` is exactly the `content-state` the dashboard pushes, so a push and a local update are interchangeable.
nonisolated struct ApolloActivityAttributes: ActivityAttributes {
    nonisolated enum Status: String, Codable, Hashable, Sendable {
        case working, needsInput, completed, failed, interrupted

        /// The run is over: the activity ends with it and nothing replaces it.
        var isTerminal: Bool { self == .completed || self == .failed || self == .interrupted }

        /// A status from a newer server reads as still running instead of dropping the whole update.
        init(from decoder: any Decoder) throws {
            self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .working
        }
    }

    nonisolated struct ContentState: Codable, Hashable, Sendable {
        /// Seq of the durable core event this state reflects; a state never replaces one with a higher seq.
        var seq: Int
        var status: Status
        var summary: String
        /// The approval waiting on the owner, only while `needsInput`.
        var requestId: String?
    }

    var threadId: String
    var title: String

    /// `apollo-ios://thread?id=…` (the app's registered scheme; sign-in callbacks use host `auth`): opens this chat.
    var url: URL { Self.url(threadId: threadId) }

    static func url(threadId: String) -> URL {
        var components = URLComponents()
        components.scheme = "apollo-ios"
        components.host = "thread"
        components.queryItems = [URLQueryItem(name: "id", value: threadId)]
        return components.url!
    }

    /// The chat a `apollo-ios://thread?id=…` link opens; nil for anything else, sign-in callbacks included.
    static func threadId(from url: URL) -> String? {
        guard url.scheme == "apollo-ios", url.host() == "thread",
              let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "id" })?.value,
              !id.isEmpty
        else { return nil }
        return id
    }
}
