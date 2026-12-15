import Foundation
import os
import Synchronization

let rpcLog = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "rpc")

/// What `ApolloStore` needs from one connection to the core: `RPCSocket` in the app, an in-memory core in tests.
protocol RPCChannel: AnyObject, Sendable {
    var events: AsyncStream<EventEnvelope> { get }
    func start() async
    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R
    func close() async
    func waitClosed() async
}

/// One WebSocket speaking Apollo JSON-RPC 2.0. Replies resume their callers; `event` notifications
/// stream through `events` in arrival order. Closing fails every pending call; a socket is never reused.
actor RPCSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private nonisolated let sink: AsyncStream<EventEnvelope>.Continuation
    private let task: URLSessionWebSocketTask
    private var nextID = 1
    private var pending: [Int: CheckedContinuation<Data, any Error>] = [:]
    private var closed = false
    private var closeWaiters: [CheckedContinuation<Void, Never>] = []

    init(url: URL) {
        let task = URLSession.shared.webSocketTask(with: url)
        // Snapshots carry bounded but large tool output; URLSession's default limit is 1 MiB.
        task.maximumMessageSize = 64 << 20
        self.task = task
        let (stream, continuation) = AsyncStream.makeStream(of: EventEnvelope.self)
        events = stream
        sink = continuation
    }

    func start() {
        task.resume()
        Task { await receive() }
        Task { await watchdog() }
    }

    /// Calls `method` and decodes the reply's `result` as `R`.
    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        guard !closed else { throw RPCError.disconnected }
        let id = nextID
        nextID += 1
        let frame = try JSONEncoder().encode(Request(id: id, method: method, params: params))
        let reply = try await withCheckedThrowingContinuation { continuation in
            pending[id] = continuation
            Task { await transmit(id, frame) }
        }
        do {
            return try JSONDecoder().decode(Reply<R>.self, from: reply).result
        } catch {
            rpcLog.error("\(method, privacy: .public) reply did not decode: \(String(describing: error), privacy: .public)")
            throw RPCError(code: .unknown, message: "Apollo sent an unexpected reply to \(method).")
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        task.cancel(with: .normalClosure, reason: nil)
        let waiting = pending.values
        pending.removeAll()
        for continuation in waiting { continuation.resume(throwing: RPCError.disconnected) }
        sink.finish()
        for waiter in closeWaiters { waiter.resume() }
        closeWaiters.removeAll()
    }

    /// Returns once the socket has closed, from either side.
    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { closeWaiters.append($0) }
    }

    private func transmit(_ id: Int, _ frame: Data) async {
        do {
            try await task.send(.string(String(decoding: frame, as: UTF8.self)))
        } catch {
            pending.removeValue(forKey: id)?.resume(throwing: RPCError.disconnected)
            close()
        }
    }

    private func receive() async {
        while !closed {
            let message: URLSessionWebSocketTask.Message
            do {
                message = try await task.receive()
            } catch {
                if !closed { rpcLog.info("socket closed: \(error.localizedDescription, privacy: .public)") }
                close()
                return
            }
            switch message {
            case .string(let text): route(Data(text.utf8))
            case .data(let data): route(data)
            @unknown default: break
            }
        }
    }

    private func route(_ data: Data) {
        let frame: Frame
        do {
            frame = try JSONDecoder().decode(Frame.self, from: data)
        } catch {
            rpcLog.error("undecodable frame: \(String(describing: error), privacy: .public)")
            return
        }
        if frame.method == "event" {
            if let envelope = frame.params { sink.yield(envelope) }
            return
        }
        guard let id = frame.id, let continuation = pending.removeValue(forKey: id) else { return }
        if let error = frame.error {
            let code = error.data?.code.flatMap(RPCError.Code.init(rawValue:)) ?? .unknown
            continuation.resume(throwing: RPCError(code: code, message: error.message))
        } else {
            continuation.resume(returning: data)
        }
    }

    /// URLSession never pings on its own, so a silent NAT or proxy drop would look like an idle stream.
    private func watchdog() async {
        while !closed {
            try? await Task.sleep(for: .seconds(20))
            guard !closed else { return }
            guard await pong(within: .seconds(10)) else {
                rpcLog.info("ping timed out; closing")
                close()
                return
            }
        }
    }

    private func pong(within limit: Duration) async -> Bool {
        let task = task
        return await withCheckedContinuation { continuation in
            let once = Once(continuation)
            task.sendPing { once.resume($0 == nil) }
            Task {
                try? await Task.sleep(for: limit)
                once.resume(false)
            }
        }
    }
}

private struct Request: Encodable {
    let jsonrpc = "2.0"
    let id: Int
    let method: String
    let params: [String: JSONValue]
}

private struct Reply<R: Decodable>: Decodable {
    let result: R
}

private struct Frame: Decodable {
    struct WireError: Decodable {
        struct Detail: Decodable { let code: String? }
        let message: String
        let data: Detail?
    }

    let id: Int?
    let method: String?
    let params: EventEnvelope?
    let error: WireError?
}

/// Resumes a continuation exactly once, from whichever side finishes first.
private final class Once: Sendable {
    private let slot: Mutex<CheckedContinuation<Bool, Never>?>

    init(_ continuation: CheckedContinuation<Bool, Never>) {
        slot = Mutex(continuation)
    }

    func resume(_ value: Bool) {
        let continuation = slot.withLock { slot in
            let taken = slot
            slot = nil
            return taken
        }
        continuation?.resume(returning: value)
    }
}
