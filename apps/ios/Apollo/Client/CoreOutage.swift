import Foundation

/// The core's rescue page: a standalone web page on the core's own machine that shows its status and can restart or
/// roll it back while the core itself is stuck (`infra/apollo/rescue` in the repo). The web app derives it by the
/// same rule (`apps/web/src/client/rescue.ts`), so change both together.
enum RescueLink {
    /// The rescue page's HTTPS port beside a remote (tailnet) core.
    static let remotePort = 8444
    /// The rescue page's plain HTTP port beside a core on this device's loopback.
    static let loopbackPort = 7346

    /// `https://<host>:8444/` for a wss/https core, `http://127.0.0.1:7346/` for a ws://127.0.0.1 or ws://localhost
    /// core, otherwise nil (no rescue page to offer).
    static func url(forCore text: String) -> URL? {
        guard let core = URL(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = core.scheme?.lowercased(), let host = core.host()?.lowercased(), !host.isEmpty else { return nil }
        var rescue = URLComponents()
        switch scheme {
        case "wss", "https":
            rescue.scheme = "https"
            rescue.host = host
            rescue.port = remotePort
        case "ws" where host == "127.0.0.1" || host == "localhost":
            rescue.scheme = "http"
            rescue.host = "127.0.0.1"
            rescue.port = loopbackPort
        default:
            return nil
        }
        rescue.path = "/"
        return rescue.url
    }
}

/// When the app has been trying to reach the core long enough to call it unresponsive, and how to say for how long.
enum CoreOutage {
    /// How long the link may stay down before the app offers Retry and the rescue page.
    static let threshold: TimeInterval = 10

    /// True once the link has been connecting or offline for `threshold` seconds since `since`. A refusal is never an
    /// outage: it has its own sign-in screen.
    static func isUnresponsive(link: ApolloStore.LinkState, since: Date?, now: Date) -> Bool {
        guard let since, link == .connecting || link == .offline else { return false }
        return now.timeIntervalSince(since) >= threshold
    }

    /// "No answer for 12 s" under a minute, then "No answer for 3 min".
    static func label(since: Date, now: Date) -> String {
        let seconds = max(0, Int(now.timeIntervalSince(since)))
        return seconds < 60 ? "No answer for \(seconds) s" : "No answer for \(seconds / 60) min"
    }
}
