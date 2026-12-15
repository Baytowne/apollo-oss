import Foundation
import SwiftUI
import Testing
import UIKit
import WebKit
@testable import Apollo

/// The Artifacts sheet in real WebKit and SwiftUI on the simulator: the sandbox blocks what it promises, and the list,
/// viewer and transcript card render from fixture data (PNGs in the test's temp folder). Nothing leaves the simulator.
@MainActor
private final class ArtifactCore {
    private(set) var methods: [String] = []
    private(set) var params: [[String: JSONValue]] = []
    let page: String

    init(page: String) { self.page = page }

    func open(_ url: URL) -> any RPCChannel { ArtifactSocket(core: self) }

    func reply(_ method: String, _ params: [String: JSONValue]) throws -> JSONValue {
        methods.append(method)
        self.params.append(params)
        func value(_ text: String) -> JSONValue { try! JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) }
        func version(_ id: String, _ v: Int, _ title: String, external: String = "[]") -> String {
            #"{"id":"\#(id)","threadId":"t1","publishedBy":"t1","title":"\#(title)","version":\#(v),"bytes":\#(9000 + v * 1200),"sha256":"\#(String(repeating: "a", count: 64))","at":"2026-11-11T1\#(5 + v):12:00.000Z","path":"/Users/alex/site/dashboard.html","external":\#(external)}"#
        }
        let sales = [1, 2, 3].map { version("art_0123456789abcdef", $0, "Q3 sales dashboard", external: $0 == 3 ? #"["https://cdn.jsdelivr.net/npm/chart.js"]"# : "[]") }
        let logo = version("art_fedcba9876543210", 1, "Logo directions")
        switch method {
        case "hello":
            return .object(["serverVersion": .string("test"), "protocolVersion": .int(1), "plugins": .array([]), "seq": .int(0)])
        case "subscribe": return .object(["seq": .int(0)])
        case "thread/list": return .object(["threads": .array([])])
        case "models/list": return .object(["models": .array([]), "default": .null])
        case "connections/list": return .object(["connections": .array([])])
        case "artifact/list":
            return value(#"{"artifacts":[{"id":"art_0123456789abcdef","threadId":"t1","title":"Q3 sales dashboard","versions":[\#(sales.joined(separator: ","))]},{"id":"art_fedcba9876543210","threadId":"t1","title":"Logo directions","versions":[\#(logo)]}]}"#)
        case "artifact/get":
            let v = params["version"].flatMap { if case .int(let n) = $0 { n } else { nil } } ?? 3
            let html = String(data: try JSONEncoder().encode(page), encoding: .utf8)!
            return value(#"{"artifact":\#(sales[v - 1]),"versions":[\#(sales.joined(separator: ","))],"html":\#(html)}"#)
        default: return .object([:])
        }
    }
}

private actor ArtifactSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: ArtifactCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: ArtifactCore) {
        let (stream, continuation) = AsyncStream.makeStream(of: EventEnvelope.self)
        events = stream
        sink = continuation
        self.core = core
    }

    func start() {}

    func call<R: Decodable & Sendable>(_ method: String, _ params: [String: JSONValue]) async throws -> R {
        guard !closed else { throw RPCError.disconnected }
        let reply = try await core.reply(method, params)
        return try JSONDecoder().decode(R.self, from: JSONEncoder().encode(reply))
    }

    func close() {
        guard !closed else { return }
        closed = true
        sink.finish()
        for waiter in waiters { waiter.resume() }
        waiters.removeAll()
    }

    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { waiters.append($0) }
    }
}

private let samplePage = """
<!doctype html><html><head><meta charset="utf-8"><title>Q3 sales dashboard</title>
<style>body{font:15px -apple-system,sans-serif;margin:16px;color:#1d1b19}h1{font-size:20px;margin:0 0 12px}
.bars{display:flex;gap:10px;align-items:flex-end;height:140px}.bar{flex:1;background:#c2410c;border-radius:6px 6px 0 0;color:#fff;font-size:12px;text-align:center}
table{border-collapse:collapse;margin-top:16px;width:100%}td,th{border-bottom:1px solid #ddd;padding:6px;text-align:left}</style>
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script></head>
<body><h1>Q3 sales</h1><div class="bars"><div class="bar" style="height:60%">Jul</div><div class="bar" style="height:85%">Aug</div><div class="bar" style="height:100%">Sep</div></div>
<table><tr><th>Region</th><th>Revenue</th></tr><tr><td>North</td><td id="n">…</td></tr><tr><td>South</td><td>$212k</td></tr></table>
<script>document.getElementById('n').textContent = '$' + (180 + 4) + 'k (inline JS ran)';</script></body></html>
"""

@Suite(.serialized, .timeLimit(.minutes(2))) @MainActor
struct ArtifactShotTests {
    @Test func theSandboxRunsInlineCodeButLoadsNothingAndNeverNavigatesAway() async throws {
        let coordinator = ArtifactWebView.Coordinator(blocked: .constant(nil))
        let web = ArtifactWebView.sandboxed(coordinator)
        web.frame = CGRect(x: 0, y: 0, width: 360, height: 400)
        let probe = """
        <div id=out>running</div><script>
        window.probe = {inline: 'ran'};
        fetch('https://example.com/x').then(function(){probe.fetch='open'}, function(){probe.fetch='blocked'});
        var i = new Image(); i.onload = function(){probe.img='open'}; i.onerror = function(){probe.img='blocked'}; i.src = 'https://example.com/p.png';
        try { var w = new WebSocket('wss://example.com/s'); w.onopen = function(){probe.ws='open'}; w.onerror = function(){probe.ws='blocked'} } catch (e) { probe.ws = 'blocked' }
        probe.rtc = typeof RTCPeerConnection === 'undefined' ? 'blocked' : 'open';
        </script><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" onload="probe.data='ok'" onerror="probe.data='bad'">
        """
        coordinator.load(probe, into: web)
        var result = ""
        for _ in 0..<100 {
            try await Task.sleep(for: .milliseconds(100))
            result = (try? await web.evaluateJavaScript("JSON.stringify(window.probe || {})") as? String) ?? ""
            if ["fetch", "img", "ws"].allSatisfy({ result.contains("\"\($0)\"") }) { break }
        }
        let parsed = try JSONDecoder().decode([String: String].self, from: Data(result.utf8))
        #expect(parsed["inline"] == "ran")
        #expect(parsed["fetch"] == "blocked")
        #expect(parsed["img"] == "blocked")
        #expect(parsed["ws"] == "blocked")
        #expect(parsed["rtc"] == "blocked")
        // A script that tries to leave stays on the page.
        _ = try? await web.evaluateJavaScript("location.href = 'https://example.com/'; 1")
        try await Task.sleep(for: .milliseconds(800))
        #expect(web.url?.absoluteString == "about:blank")
        #expect((try? await web.evaluateJavaScript("document.getElementById('out').textContent") as? String) == "running")
    }

    @Test func theSheetAndCardRenderFromFixtureData() async throws {
        let core = ArtifactCore(page: samplePage)
        let store = ApolloStore(idToken: { "fixture" }, connect: { core.open($0) })
        let run = Task { await store.run() }
        defer { run.cancel() }
        for _ in 0..<500 where store.link != .online { try await Task.sleep(for: .milliseconds(10)) }
        #expect(store.link == .online)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)

        func shot(_ name: String, wait: Double = 2.5, height: CGFloat = 874, _ view: some View) async throws {
            let window = UIWindow(windowScene: scene)
            window.frame = CGRect(x: 0, y: 0, width: 402, height: height)
            window.rootViewController = UIHostingController(rootView: view.environment(store).preferredColorScheme(.dark).tint(Palette.primary))
            window.isHidden = false
            defer { window.isHidden = true }
            try await Task.sleep(for: .seconds(wait))
            let image = UIGraphicsImageRenderer(bounds: window.bounds).image { _ in _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true) }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("artifacts-\(name).png")
            try #require(image.pngData()).write(to: url)
            print("ARTIFACT_SHOT \(url.path)")
            try await Task.sleep(for: .seconds(1))
        }

        try await shot("list", ArtifactsSheet(threadId: "t1"))
        #expect(core.methods.contains("artifact/list"))
        try await shot("viewer", wait: 4, ArtifactsSheet(threadId: "t1", initial: ArtifactRef(id: "art_0123456789abcdef")))
        #expect(core.methods.contains("artifact/get"))
        let output = #"{"id":"art_0123456789abcdef","title":"Q3 sales dashboard","version":3,"url":"apollo://artifact/art_0123456789abcdef","bytes":12600,"external":["https://cdn.jsdelivr.net/npm/chart.js"],"note":"Published v3."}"#
        let call = ToolCall(id: "c1", threadId: "t1", turnId: "u1", name: "artifact", title: "artifact dashboard.html", tier: .write, status: .completed,
                            input: .object(["action": .string("publish"), "path": .string("dashboard.html")]), content: [], attachments: nil,
                            output: output, error: nil, startedAt: nil, endedAt: nil)
        try await shot("card", wait: 1, height: 200, VStack { ArtifactCardView(call: call) }.padding(16).frame(maxHeight: .infinity, alignment: .top).background(Palette.canvas))
        // Viewing writes nothing back to the core.
        for forbidden in ["thread/prompt", "settings/update", "attachment/put"] { #expect(!core.methods.contains(forbidden), "\(forbidden)") }
    }
}
