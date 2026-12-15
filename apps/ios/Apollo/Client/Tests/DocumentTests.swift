import Foundation
import Testing
@testable import Apollo

struct DocumentLinkTests {
    @Test func absolutePathsAndLineHints() {
        for (href, path, line) in [
            ("/tmp/apollo-omp-roles-integration-plan.md", "/tmp/apollo-omp-roles-integration-plan.md", nil),
            ("/tmp/My%20Plan.md:12", "/tmp/My Plan.md", 12),
            ("/tmp/Plan.md:12:8", "/tmp/Plan.md", 12),
            ("/tmp/Plan.md#L18-L21", "/tmp/Plan.md", 18),
            ("/tmp/Plan.md%23L18-21", "/tmp/Plan.md", 18),
            ("D:/Projects/Apollo/file.swift:24", "D:/Projects/Apollo/file.swift", 24),
            (#"C:\Users\Alex\My%20Plan.md#L3"#, #"C:\Users\Alex\My Plan.md"#, 3),
            ("/tmp/a/../plan.md", "/tmp/plan.md", nil),
            ("/../../plan.md", "/plan.md", nil),
            ("/tmp/100%25.md", "/tmp/100%.md", nil),
            ("/tmp/%2520.md", "/tmp/%20.md", nil),
            ("/tmp/plan.md:0", "/tmp/plan.md", nil),
        ] as [(String, String, Int?)] {
            #expect(DocumentLink.parse(href) == DocumentLink(path: path, line: line))
        }
    }

    @Test func relativeLinksStayWithDocumentDirectory() {
        #expect(DocumentLink.parse("../notes/next.md:9", relativeTo: "/tmp/plans/current.md") == DocumentLink(path: "/tmp/notes/next.md", line: 9))
        #expect(DocumentLink.parse(#"..\next.md"#, relativeTo: #"D:\repo\docs\current.md"#)?.path == #"D:\repo\next.md"#)
        #expect(DocumentLink.parse("./next.md", relativeTo: "D:/repo/current.md")?.path == "D:/repo/next.md")
        #expect(DocumentLink.parse("README.md") == nil)
        #expect(DocumentLink.parse("#heading", relativeTo: "/tmp/current.md") == nil)
    }

    @Test func unsafeURLsCannotBecomeDocumentsOrExternalNavigation() {
        for href in [
            "//evil.test/file.md", #"\\evil\share\file.md"#, #"/\evil/file.md"#,
            "%2F%2Fevil.test/file.md", "%5C%5Cevil/share/file.md",
            "javascript:alert(1)", "java%73cript:alert(1)", "data:text/html,hi",
            "file:///tmp/private.md", "vscode://file/tmp/secret", "https://example.test/%00",
            "/tmp/file%00.md", "/tmp/file%0A.md", "/tmp/file%7F.md", "/tmp/bad%xx.md",
        ] {
            #expect(DocumentLink.parse(href, relativeTo: "/tmp/current.md") == nil, "\(href)")
            #expect(DocumentLink.externalURL(href) == nil, "\(href)")
        }
    }

    @Test func ordinaryExternalLinksKeepTheirEscaping() {
        for href in ["https://example.test/a?q=a%2Fb#heading", "http://example.test", "mailto:alex@example.test"] {
            #expect(DocumentLink.parse(href, relativeTo: "/tmp/current.md") == nil)
            #expect(DocumentLink.externalURL(href)?.absoluteString == href)
        }
    }

    @Test func actualMarkdownParserPreservesClickableDestinations() {
        for (markdown, path, line) in [
            ("[Proposal](/tmp/apollo-omp-roles-integration-plan.md)", "/tmp/apollo-omp-roles-integration-plan.md", nil),
            ("[Space](</tmp/My Plan.md:7>)", "/tmp/My Plan.md", 7),
            ("[Source](D:/Projects/Apollo/file.swift#L31)", "D:/Projects/Apollo/file.swift", 31),
            (#"[Source](C:\Users\Alex\Plan.md:5)"#, #"C:\Users\Alex\Plan.md"#, 5),
        ] as [(String, String, Int?)] {
            let links = MarkdownBlock.inline(markdown).runs.compactMap(\.link)
            #expect(links.count == 1, "\(markdown)")
            #expect(links.first.flatMap { DocumentLink.parse($0.absoluteString) } == DocumentLink(path: path, line: line))
        }
    }

    @Test func documentTextKeepsFullSourceAndLineBoundaries() throws {
        let document = LocalDocument(path: "/tmp/source.swift", text: String(repeating: "x", count: 20_000) + "\r\nlast\r")
        #expect(!document.isMarkdown)
        #expect(document.lines.count == 3)
        #expect(document.lines[0].count == 20_000)
        #expect(document.lines[1] == "last")
        #expect(LocalDocument(path: "/tmp/PLAN.MD", text: "").isMarkdown)
        #expect(!LocalDocument(path: "/tmp/page.html", text: "<script>bad()</script>").isMarkdown)
        let reply = try JSONDecoder().decode(LocalDocument.self, from: Data(##"{"path":"/tmp/plan.md","text":"# Plan\nhello"}"##.utf8))
        #expect(reply.text == "# Plan\nhello")
    }
}

private actor DocumentSocketFixture: RPCChannel {
    nonisolated let events = AsyncStream<EventEnvelope> { $0.finish() }
    private(set) var calls: [(String, [String: JSONValue])] = []
    private(set) var closed = false
    var failure: RPCError?
    init(failure: RPCError? = nil) { self.failure = failure }
    func start() {}
    func waitClosed() {}
    func close() { closed = true }
    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        calls.append((method, params))
        if method == "documents/read", let failure { throw failure }
        let json = method == "hello"
            ? #"{"serverVersion":"fixture","protocolVersion":1,"plugins":[],"seq":0}"#
            : ##"{"path":"/tmp/plan.md","text":"# Plan"}"##
        return try JSONDecoder().decode(R.self, from: Data(json.utf8))
    }
}

@Suite(.serialized) @MainActor
struct DocumentReadTests {
    @Test func readsThroughAuthenticatedCoreWithoutWorkspaceRouting() async throws {
        let socket = DocumentSocketFixture()
        var endpoints: [URL] = []
        let store = ApolloStore(idToken: { "document-test-token" }, connect: { url in endpoints.append(url); return socket })
        let source = store.coreURLString
        // The existing suite uses a fixture loopback endpoint; preserve the shared settings value.
        let old = UserDefaults.standard.object(forKey: ApolloStore.coreURLKey)
        defer {
            if let old { UserDefaults.standard.set(old, forKey: ApolloStore.coreURLKey) }
            else { UserDefaults.standard.removeObject(forKey: ApolloStore.coreURLKey) }
        }
        if source.isEmpty { try store.setCoreURL("ws://127.0.0.1:1") }
        let owningCore = store.coreURLString
        let target = try #require(DocumentLink.parse("/tmp/plan.md:7"))
        #expect(await socket.calls.isEmpty)
        let document = try await store.readDocument(target, from: owningCore)
        #expect(document.text == "# Plan")
        let calls = await socket.calls
        #expect(calls.map(\.0) == ["hello", "documents/read"])
        #expect(calls[0].1["token"] == .string("document-test-token"))
        #expect(calls[1].1.count == 1)
        #expect(calls[1].1["path"] == .string("/tmp/plan.md"))
        #expect(endpoints.map(\.absoluteString) == [owningCore])
        #expect(await socket.closed)
    }

    @Test func sourceChangeCannotReadOnAnotherComputer() async {
        let store = ApolloStore(idToken: { "fixture" }, connect: { _ in fatalError("Must not connect to another core") })
        do {
            _ = try await store.readDocument(DocumentLink(path: "/tmp/private.md", line: nil), from: "wss://original.example/rpc")
            Issue.record("Expected source mismatch")
        } catch {
            #expect(error.localizedDescription.contains("server changed"))
        }
    }

    @Test func backendRefusalsDoNotFallBackToAnotherHostOrReadMethod() async throws {
        let old = UserDefaults.standard.object(forKey: ApolloStore.coreURLKey)
        defer {
            if let old { UserDefaults.standard.set(old, forKey: ApolloStore.coreURLKey) }
            else { UserDefaults.standard.removeObject(forKey: ApolloStore.coreURLKey) }
        }
        for code in [RPCError.Code.unauthorized, .notFound, .invalidParams] {
            let socket = DocumentSocketFixture(failure: RPCError(code: code, message: "Read refused"))
            let store = ApolloStore(idToken: { "fixture" }, connect: { _ in socket })
            if store.coreURLString.isEmpty { try store.setCoreURL("ws://127.0.0.1:1") }
            let reader = DocumentReaderState()
            await reader.load {
                try await store.readDocument(DocumentLink(path: "/tmp/private.md", line: nil), from: store.coreURLString)
            }
            #expect(reader.phase == .failed("Read refused"))
            #expect(await socket.calls.map(\.0) == ["hello", "documents/read"])
            #expect(await socket.closed)
        }
    }

    @Test func backendReadErrorsRemainVisibleAndRetryCanSucceed() async {
        let reader = DocumentReaderState()
        await reader.load { throw RPCError(code: .invalidParams, message: "Document is too large. The preview limit is 512 KiB.") }
        #expect(reader.phase == .failed("Document is too large. The preview limit is 512 KiB."))
        let empty = LocalDocument(path: "/tmp/empty.md", text: "")
        await reader.load { empty }
        #expect(reader.phase == .ready(empty))
    }

    @Test func closeAndNewerReadsIgnoreLateResults() async {
        let reader = DocumentReaderState()
        var finish: CheckedContinuation<LocalDocument, Never>?
        let old = Task { await reader.load { await withCheckedContinuation { finish = $0 } } }
        while finish == nil { await Task.yield() }
        #expect(reader.phase == .loading)
        reader.invalidate()
        let next = LocalDocument(path: "/tmp/next.md", text: "new")
        await reader.load { next }
        finish?.resume(returning: LocalDocument(path: "/tmp/old.md", text: "old"))
        await old.value
        #expect(reader.phase == .ready(next))
    }

    @Test func cancellationDoesNotPublishAnErrorOrDocument() async {
        let reader = DocumentReaderState()
        let task = Task {
            await reader.load {
                try await Task.sleep(for: .seconds(30))
                return LocalDocument(path: "/tmp/late.md", text: "")
            }
        }
        await Task.yield()
        task.cancel()
        await task.value
        #expect(reader.phase == .loading)
    }
}
