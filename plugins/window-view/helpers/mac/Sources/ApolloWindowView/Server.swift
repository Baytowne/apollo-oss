import Foundation
import Network

/// A contract error: the HTTP status and the JSON `error` code the bridge sees.
struct Failure: Error, Equatable {
    let status: Int
    let code: String

    init(_ status: Int, _ code: String) {
        self.status = status
        self.code = code
    }

    static let invalid = Failure(400, "invalid-request")
}

struct ConfigError: Error, CustomStringConvertible {
    let description: String
}

func log(_ message: String) {
    FileHandle.standardError.write(Data("apollo-window-view: \(message)\n".utf8))
}

/// Same length and same bytes, compared in constant time.
func sameBytes(_ a: [UInt8], _ b: [UInt8]) -> Bool {
    a.count == b.count && timingsafe_bcmp(a, b, a.count) == 0
}

struct Config {
    let host: NWEndpoint.Host
    let port: NWEndpoint.Port
    let token: [UInt8]
}

extension Config {
    static let usage = "usage: apollo-window-view --bind <ip> --port <1-65535> --token-file <path>"

    init(_ arguments: [String]) throws {
        var values: [String: String] = [:]
        var rest = arguments.makeIterator()
        while let flag = rest.next() {
            guard ["--bind", "--port", "--token-file"].contains(flag), values[flag] == nil, let value = rest.next() else {
                throw ConfigError(description: Config.usage)
            }
            values[flag] = value
        }
        guard let bind = values["--bind"], let port = values["--port"], let tokenFile = values["--token-file"] else {
            throw ConfigError(description: Config.usage)
        }
        guard let number = UInt16(port), number > 0 else { throw ConfigError(description: "--port must be 1-65535") }
        try self.init(host: Config.host(bind), port: NWEndpoint.Port(rawValue: number)!, token: Config.token(tokenFile))
    }

    /// An exact IP literal: never a wildcard, broadcast or name that could resolve elsewhere.
    static func host(_ text: String) throws -> NWEndpoint.Host {
        if let address = IPv4Address(text), address != .any, address != .broadcast { return .ipv4(address) }
        if let address = IPv6Address(text), address != .any { return .ipv6(address) }
        throw ConfigError(description: "--bind must be an exact IP address, not a hostname or wildcard")
    }

    /// The bearer token from an owner-only regular file; anything others can read, or a short token, is refused.
    static func token(_ path: String) throws -> [UInt8] {
        guard let file = FileHandle(forReadingAtPath: path) else { throw ConfigError(description: "cannot read token file \(path)") }
        defer { try? file.close() }
        var info = stat()
        guard fstat(file.fileDescriptor, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == getuid(),
              info.st_mode & 0o077 == 0, info.st_size <= 4096 else {
            throw ConfigError(description: "token file must be a regular file owned by this user with mode 0600")
        }
        let text = String(decoding: try file.readToEnd() ?? Data(), as: UTF8.self)
        let token = Array(text.trimmingCharacters(in: .whitespacesAndNewlines).utf8)
        guard token.count >= 32, token.allSatisfy({ (0x21...0x7e).contains($0) }) else {
            throw ConfigError(description: "token must be at least 32 printable ASCII characters")
        }
        return token
    }
}

struct Request: Equatable {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: Data
}

enum Parsed: Equatable {
    case incomplete
    case request(Request)
    case failure(Failure)
}

let maxHeadBytes = 16 * 1024
let maxBodyBytes = 16 * 1024

/// One HTTP/1.x request, strictly: no chunking, no repeated header or query key, and an exact Content-Length.
func parse(_ buffer: Data) -> Parsed {
    guard let end = buffer.firstRange(of: Data("\r\n\r\n".utf8)) else {
        return buffer.count > maxHeadBytes ? .failure(.invalid) : .incomplete
    }
    guard end.lowerBound <= maxHeadBytes, let head = String(data: buffer[..<end.lowerBound], encoding: .utf8) else {
        return .failure(.invalid)
    }
    let lines = head.components(separatedBy: "\r\n")
    let start = lines[0].split(separator: " ", omittingEmptySubsequences: false)
    guard start.count == 3, start[2] == "HTTP/1.1" || start[2] == "HTTP/1.0", start[1].hasPrefix("/"),
          let url = URLComponents(string: String(start[1])) else { return .failure(.invalid) }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
        guard let colon = line.firstIndex(of: ":"), headers[line[..<colon].lowercased()] == nil else { return .failure(.invalid) }
        headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
    }
    var query: [String: String] = [:]
    for item in url.queryItems ?? [] {
        guard query[item.name] == nil else { return .failure(.invalid) }
        query[item.name] = item.value ?? ""
    }
    guard headers["transfer-encoding"] == nil else { return .failure(.invalid) }
    var length = 0
    if let text = headers["content-length"] {
        guard let value = Int(text), value >= 0 else { return .failure(.invalid) }
        length = value
    }
    guard length <= maxBodyBytes else { return .failure(Failure(413, "too-large")) }
    let received = buffer.count - end.upperBound
    if received < length { return .incomplete }
    guard received == length else { return .failure(.invalid) }
    return .request(Request(method: String(start[0]), path: url.path, query: query, headers: headers,
                            body: Data(buffer[end.upperBound...])))
}

struct Response {
    let status: Int
    let type: String
    let body: Data

    static func json(_ status: Int, _ object: [String: Any]) -> Response {
        Response(status: status, type: "application/json",
                 body: (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8))
    }

    static func failure(_ failure: Failure) -> Response { json(failure.status, ["error": failure.code]) }

    var bytes: Data {
        Data("HTTP/1.1 \(status) \r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n".utf8) + body
    }
}

/// One request per connection on the main queue; every connection is closed after its reply or 15 s.
@MainActor
final class Server {
    private let listener: NWListener
    private let router: Router
    private var connections = 0

    init(_ config: Config) throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: config.host, port: config.port)
        listener = try NWListener(using: parameters)
        router = Router(token: config.token)
    }

    /// Reports the bound port once listening. A failed listener ends the process so its supervisor restarts it.
    func start(ready: @escaping @MainActor (UInt16) -> Void) {
        listener.stateUpdateHandler = { state in
            MainActor.assumeIsolated {
                switch state {
                case .ready: ready(self.listener.port?.rawValue ?? 0)
                case .waiting(let error): log("listener waiting: \(error)")
                case .failed(let error): log("listener failed: \(error)"); exit(1)
                default: break
                }
            }
        }
        listener.newConnectionHandler = { connection in MainActor.assumeIsolated { self.accept(connection) } }
        listener.start(queue: .main)
    }

    private func accept(_ connection: NWConnection) {
        guard connections < 32 else { return connection.cancel() }
        connections += 1
        connection.stateUpdateHandler = { [weak connection] state in
            MainActor.assumeIsolated {
                if case .failed = state { connection?.cancel() }
                if case .cancelled = state { self.connections -= 1 }
            }
        }
        connection.start(queue: .main)
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak connection] in connection?.cancel() }
        receive(connection, Data())
    }

    private func receive(_ connection: NWConnection, _ buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { data, _, done, error in
            MainActor.assumeIsolated {
                var buffer = buffer
                if let data { buffer.append(data) }
                switch parse(buffer) {
                case .incomplete:
                    if done || error != nil { connection.cancel() } else { self.receive(connection, buffer) }
                case .failure(let failure):
                    self.reply(connection, .failure(failure))
                case .request(let request):
                    Task { self.reply(connection, await self.router.handle(request)) }
                }
            }
        }
    }

    private func reply(_ connection: NWConnection, _ response: Response) {
        connection.send(content: response.bytes, completion: .contentProcessed { _ in connection.cancel() })
    }
}
