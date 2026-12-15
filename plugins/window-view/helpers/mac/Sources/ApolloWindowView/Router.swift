import CoreGraphics
import Foundation

/// `<CGWindowID>-<owner pid>`. A window number taken by another process, or a replaced owner, never matches.
struct WindowID: Hashable, Sendable, CustomStringConvertible {
    let number: CGWindowID
    let pid: pid_t

    init(number: CGWindowID, pid: pid_t) {
        self.number = number
        self.pid = pid
    }

    init?(_ text: String) {
        let parts = text.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty && $0.count <= 10 && $0.allSatisfy { $0.isASCII && $0.isNumber } }),
              let number = CGWindowID(parts[0]), let pid = pid_t(parts[1]), number > 0, pid > 0 else { return nil }
        self.init(number: number, pid: pid)
    }

    var description: String { "\(number)-\(pid)" }
}

/// At most four live 60 s control leases. Input never extends one; each carries a strictly increasing `seq`.
struct Leases {
    private struct Lease {
        let token: [UInt8]
        let window: WindowID
        let deadline: ContinuousClock.Instant
        var seq: Int64 = 0
    }

    private var live: [Lease] = []

    mutating func open(_ window: WindowID, now: ContinuousClock.Instant) throws(Failure) -> (token: String, expiresAt: Date) {
        live.removeAll { $0.deadline <= now }
        guard live.count < 4 else { throw Failure(429, "too-many-leases") }
        let token = (0..<32).map { _ in String(format: "%02x", UInt8.random(in: .min ... .max)) }.joined()
        live.append(Lease(token: Array(token.utf8), window: window, deadline: now + .seconds(60)))
        return (token, Date.now.addingTimeInterval(60))
    }

    /// Consumes `seq` on receipt, so a replayed or reordered input never runs, even if its event is then rejected.
    mutating func use(_ token: String, seq: Int64, now: ContinuousClock.Instant) throws(Failure) -> WindowID {
        live.removeAll { $0.deadline <= now }
        guard let i = index(token) else { throw Failure(403, "lease-invalid") }
        guard seq > live[i].seq else { throw Failure(409, "stale-seq") }
        live[i].seq = seq
        return live[i].window
    }

    mutating func close(_ token: String) {
        if let i = index(token) { live.remove(at: i) }
    }

    private func index(_ token: String) -> Int? {
        let bytes = Array(token.utf8)
        return live.indices.first { sameBytes(bytes, live[$0].token) }
    }
}

/// A bounded input event, coordinates normalized to the window with (0,0) at its top-left.
enum InputEvent: Equatable {
    case click(x: Double, y: Double, right: Bool)
    /// DOM sign: positive lines scroll content down.
    case scroll(x: Double, y: Double, lines: Int32)
    case key(CGKeyCode)
    /// Pre-split into CGEvent-sized UTF-16 chunks.
    case text([[UniChar]])

    static let keys: [String: CGKeyCode] = [
        "Enter": 36, "Tab": 48, "Escape": 53, "Backspace": 51,
        "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126,
    ]

    init(_ value: Any?) throws(Failure) {
        guard let event = value as? [String: Any], let type = event["type"] as? String else { throw .invalid }
        let keys = Set(event.keys)
        switch type {
        case "click":
            guard keys == ["type", "x", "y", "button"], let x = unit(event["x"]), let y = unit(event["y"]),
                  let button = event["button"] as? String, button == "left" || button == "right" else { throw .invalid }
            self = .click(x: x, y: y, right: button == "right")
        case "scroll":
            guard keys == ["type", "x", "y", "deltaY"], let x = unit(event["x"]), let y = unit(event["y"]),
                  let lines = integer(event["deltaY"]), lines != 0, (-10...10).contains(lines) else { throw .invalid }
            self = .scroll(x: x, y: y, lines: Int32(lines))
        case "key":
            guard keys == ["type", "key"], let name = event["key"] as? String, let code = InputEvent.keys[name] else { throw .invalid }
            self = .key(code)
        case "text":
            guard keys == ["type", "text"], let text = event["text"] as? String, let chunks = InputEvent.chunks(text) else { throw .invalid }
            self = .text(chunks)
        default:
            throw .invalid
        }
    }

    /// 1–1000 scalars without control characters, split on character boundaries into the 20 UTF-16 units one
    /// keyboard CGEvent carries.
    static func chunks(_ text: String) -> [[UniChar]]? {
        guard (1...1000).contains(text.unicodeScalars.count),
              !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else { return nil }
        var chunks: [[UniChar]] = []
        for character in text {
            let units = Array(String(character).utf16)
            guard units.count <= 20 else { return nil }
            if let last = chunks.last, last.count + units.count <= 20 {
                chunks[chunks.count - 1] += units
            } else {
                chunks.append(units)
            }
        }
        return chunks
    }
}

/// A JSON number, never a boolean, as a finite Double.
func number(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
    return number.doubleValue
}

func unit(_ value: Any?) -> Double? {
    number(value).flatMap { (0...1).contains($0) ? $0 : nil }
}

/// An exact integer within JavaScript's safe range.
func integer(_ value: Any?) -> Int64? {
    number(value).flatMap { $0.rounded() == $0 && abs($0) <= 9_007_199_254_740_991 ? Int64($0) : nil }
}

/// A JSON object body whose keys are exactly `keys`.
func object(_ body: Data, _ keys: Set<String>) throws(Failure) -> [String: Any] {
    guard let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any], Set(object.keys) == keys else { throw .invalid }
    return object
}

/// The v1 contract. Bearer auth precedes routing; input is handled one request at a time on the main actor.
@MainActor
final class Router {
    private let token: [UInt8]
    private var leases = Leases()

    init(token: [UInt8]) {
        self.token = token
    }

    func handle(_ request: Request) async -> Response {
        guard let auth = request.headers["authorization"], auth.hasPrefix("Bearer "),
              sameBytes(Array(auth.utf8.dropFirst(7)), token) else { return .failure(Failure(401, "unauthorized")) }
        do throws(Failure) {
            return try await route(request)
        } catch {
            return .failure(error)
        }
    }

    private func route(_ request: Request) async throws(Failure) -> Response {
        let routes = ["/health": "GET", "/windows": "GET", "/snapshot": "GET",
                      "/control/open": "POST", "/control/input": "POST", "/control/close": "POST"]
        guard let method = routes[request.path] else { throw Failure(404, "not-found") }
        guard request.method == method else { throw Failure(405, "method-not-allowed") }
        guard Set(request.query.keys).isSubset(of: request.path == "/snapshot" ? ["window", "maxWidth"] : []) else { throw .invalid }
        switch request.path {
        case "/health":
            return .json(200, ["ok": true, "platform": "macos", "permission": Capture.allowed ? "granted" : "denied"])
        case "/windows":
            return .json(200, ["windows": try await Capture.windows().map(\.json)])
        case "/snapshot":
            guard let window = request.query["window"].flatMap(WindowID.init) else { throw .invalid }
            guard let maxWidth = Int(request.query["maxWidth"] ?? "1280"), (64...3840).contains(maxWidth) else { throw .invalid }
            return Response(status: 200, type: "image/jpeg", body: try await Capture.jpeg(window, maxWidth: maxWidth))
        case "/control/open":
            guard let window = (try object(request.body, ["window"])["window"] as? String).flatMap(WindowID.init) else { throw .invalid }
            try Control.requireInput()
            _ = try Control.resolve(window)
            let lease = try leases.open(window, now: .now)
            return .json(200, ["token": lease.token,
                               "expiresAt": Date.ISO8601FormatStyle(includingFractionalSeconds: true).format(lease.expiresAt)])
        case "/control/input":
            let body = try object(request.body, ["token", "seq", "event"])
            guard let token = body["token"] as? String, let seq = integer(body["seq"]), seq >= 1 else { throw .invalid }
            let window = try leases.use(token, seq: seq, now: .now)
            let event = try InputEvent(body["event"])
            try Control.requireInput()
            do throws(Failure) {
                try Control.send(event, to: window)
            } catch {
                if error.code == "window-not-found" { leases.close(token) }
                throw error
            }
            return .json(200, ["ok": true])
        case "/control/close":
            guard let token = try object(request.body, ["token"])["token"] as? String else { throw .invalid }
            leases.close(token)
            return .json(200, ["ok": true])
        default:
            throw Failure(404, "not-found")
        }
    }
}
