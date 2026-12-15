import Foundation
import Testing
@testable import Apollo

private func decodeReceipt<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}
private struct ReceiptTimeout: Error {}
@MainActor private func awaitReceipt(_ condition: () -> Bool) async throws {
    for _ in 0..<500 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    throw ReceiptTimeout()
}

/// Matches RPCSocket's decode boundary; a held reply captures the old value before a crossed event/write.
@MainActor private final class ReceiptCoreFixture {
    var replies: [String: String] = [:]
    var failures: [String: RPCError] = [:]
    var held: Set<String> = []
    var calls: [(String, [String: JSONValue])] = []
    var sockets: [ReceiptSocketFixture] = []
    func open() -> ReceiptSocketFixture {
        let socket = ReceiptSocketFixture(core: self)
        sockets.append(socket)
        return socket
    }
    func count(_ method: String) -> Int { calls.filter { $0.0 == method }.count }
    func reply(_ method: String, _ params: [String: JSONValue]) async throws -> Data {
        calls.append((method, params))
        let failure = failures[method]
        let json = replies[method] ?? {
            switch method {
            case "hello": return #"{"serverVersion":"fixture","protocolVersion":1,"plugins":[],"seq":0}"#
            case "subscribe": return #"{"seq":0}"#
            case "thread/list": return #"{"threads":[]}"#
            case "models/list": return #"{"models":[]}"#
            case "connections/list": return #"{"connections":[]}"#
            default: return "{}"
            }
        }()
        try await awaitReceipt { !self.held.contains(method) }
        if let failure { throw failure }
        return Data(json.utf8)
    }
}
private actor ReceiptSocketFixture: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: ReceiptCoreFixture
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []
    init(core: ReceiptCoreFixture) {
        let (events, sink) = AsyncStream.makeStream(of: EventEnvelope.self)
        self.events = events; self.sink = sink; self.core = core
    }
    func start() {}
    func emit(_ envelope: EventEnvelope) { sink.yield(envelope) }
    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        guard !closed else { throw RPCError.disconnected }
        let data = try await core.reply(method, params)
        guard !closed else { throw RPCError.disconnected }
        return try JSONDecoder().decode(R.self, from: data)
    }
    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { waiters.append($0) }
    }
    func close() {
        closed = true; sink.finish()
        for waiter in waiters { waiter.resume() }
        waiters = []
    }
}
@MainActor private func receiptOnline() async throws -> (ReceiptCoreFixture, ApolloStore, Task<Void, Never>) {
    let core = ReceiptCoreFixture()
    let store = ApolloStore(idToken: { "fixture-token" }, connect: { _ in core.open() })
    // The in-memory channel intercepts every call; no server/network or owner credentials are used.
    try store.setCoreURL("ws://127.0.0.1:1")
    let run = Task { await store.run() }
    try await awaitReceipt { store.link == .online }
    return (core, store, run)
}

@Suite(.serialized, .timeLimit(.minutes(1))) @MainActor
struct ReadReceiptTests {
    @Test func loadedTranscriptOnlyAcknowledgesObservedCompletionAndRetriesFailures() async throws {
        let (core, store, run) = try await receiptOnline(); defer { run.cancel() }
        let transcript = store.transcript(for: "home")
        await store.markRead("home")
        #expect(core.count("thread/read") == 0)
        let snapshot = try decodeReceipt(ThreadSnapshot.self, #"{"thread":{"id":"home","title":"Chat","projectRoot":null,"projectLabel":null,"connectionId":"local","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"now","updatedAt":"now","usage":null},"turns":[],"items":[],"pendingApprovals":[],"seq":10}"#)
        transcript.applySnapshot(snapshot)
        #expect(core.count("thread/read") == 0, "Loading in the background never acknowledges")
        core.replies["thread/read"] = #"{"threadId":"home","readSeq":10,"replySeq":9,"status":"completed"}"#
        core.failures["thread/read"] = RPCError.disconnected
        await store.markRead("home")
        core.failures["thread/read"] = nil
        await store.markRead("home")
        #expect(core.count("thread/read") == 2)
        #expect(core.calls.last?.1 == ["threadId": .string("home"), "throughSeq": .int(10)])
        await store.markRead("home")
        #expect(core.count("thread/read") == 2)
        let ended = try decodeReceipt(EventEnvelope.self, #"{"seq":15,"threadId":"home","event":{"type":"turn/ended","turn":{"id":"turn","threadId":"home","index":0,"status":"completed","startedAt":"now","endedAt":"now","error":null}}}"#)
        store.apply(ended)
        #expect(transcript.readThrough == 15)
        #expect(core.count("thread/read") == 2, "An event alone never acknowledges an invisible view")
        core.replies["thread/read"] = #"{"threadId":"home","readSeq":15,"replySeq":15,"status":"completed"}"#
        await store.markRead("home")
        #expect(core.calls.last?.1["throughSeq"] == .int(15))
        let receipt = try decodeReceipt(EventEnvelope.self, #"{"seq":16,"threadId":"home","event":{"type":"thread/read","threadId":"home","throughSeq":15}}"#)
        store.apply(receipt)
        #expect(transcript.readThrough == 15, "A receipt must not cause a receipt loop")
        await store.markRead("home")
        #expect(core.count("thread/read") == 3)
    }
}
