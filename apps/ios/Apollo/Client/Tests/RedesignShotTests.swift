import Foundation
import SwiftUI
import Testing
import UIKit
@testable import Apollo

/// A small in-memory core for rendering the redesigned screens: each method answers from `answer`, by method and
/// params, so one plugin's usage can differ per provider. Fixture data only; nothing leaves the simulator.
@MainActor
private final class ShotCore {
    var plugins: [JSONValue] = []
    var answer: (String, [String: JSONValue]) -> JSONValue? = { _, _ in nil }
    private(set) var methods: [String] = []

    func open(_ url: URL) -> any RPCChannel { ShotSocket(core: self) }

    func reply(_ method: String, _ params: [String: JSONValue]) throws -> JSONValue {
        methods.append(method)
        if method == "hello" {
            return .object(["serverVersion": .string("20261111T080631"), "protocolVersion": .int(1), "plugins": .array(plugins), "seq": .int(0)])
        }
        if let reply = answer(method, params) { return reply }
        switch method {
        case "subscribe": return .object(["seq": .int(0)])
        case "thread/list": return .object(["threads": .array([])])
        case "models/list": return .object(["models": .array([]), "default": .null])
        case "connections/list": return .object(["connections": .array([])])
        default: return .object([:])
        }
    }
}

private actor ShotSocket: RPCChannel {
    nonisolated let events: AsyncStream<EventEnvelope>
    private let sink: AsyncStream<EventEnvelope>.Continuation
    private let core: ShotCore
    private var closed = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(core: ShotCore) {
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

    /// Like a live socket, this stays open until closed, so the store keeps its link.
    func waitClosed() async {
        guard !closed else { return }
        await withCheckedContinuation { waiters.append($0) }
    }
}

private func value(_ text: String) -> JSONValue {
    try! JSONDecoder().decode(JSONValue.self, from: Data(text.utf8))
}

private func stamp(_ offset: TimeInterval) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date().addingTimeInterval(offset))
}

/// Fixture data shaped like the approved canvas: two subscriptions (one with a saved reset), OpenRouter and DeepSeek
/// keys, two healthy machines and one ordinary chat.
@MainActor
private func fixtureCore() -> ShotCore {
    let core = ShotCore()
    core.plugins = ["claude-agent", "codex-agent", "model-openrouter", "hindsight-memory", "notifications", "host-status"].map {
        value(#"{"id":"\#($0)","version":"0.1.0","state":"active","error":null,"panels":[]}"#)
    }
    let connected = #"{"phase":"connected","account":null,"flow":null,"message":null}"#
    let signedOut = #"{"phase":"signed_out","account":null,"flow":null,"message":null}"#
    let now = Date().timeIntervalSince1970 * 1000
    let soon = now + 3 * 3_600_000, week = now + 4 * 86_400_000
    let chatThread = #"{"id":"home","title":"Harness Edits","connectionId":"mac","model":"claude/fable","thinking":"auto","mode":"normal","autonomy":"low","status":"idle","updatedAt":"\#(stamp(-60))"}"#
    let items = [
        #"{"kind":"user_message","id":"u1","threadId":"home","turnId":"t1","text":"remind me to send the invoice friday","attachments":null,"steered":null,"directive":null,"createdAt":"\#(stamp(-7200))"}"#,
        #"{"kind":"assistant_message","id":"a1","threadId":"home","turnId":"t1","text":"Done, Friday at 9.\n\nYou said you would check the build tonight. Did it pass?","complete":true,"attachments":null,"createdAt":"\#(stamp(-2900))"}"#,
    ]
    core.answer = { method, params in
        switch method {
        case "models/list":
            return value(#"""
            {"models":[
             {"id":"claude/fable","provider":"claude","contextWindow":1000000,"thinkingLevels":["low","medium","high","max"],"displayName":"Fable 5.1","inputModalities":["text","image"]},
             {"id":"claude/opus","provider":"claude","contextWindow":200000,"thinkingLevels":["low","medium","high","max"],"displayName":"Opus 4.6","inputModalities":["text","image"]},
             {"id":"claude/sonnet","provider":"claude","contextWindow":200000,"thinkingLevels":null,"displayName":"Sonnet 4.6","inputModalities":["text","image"]},
             {"id":"codex/gpt-6.1-sol","provider":"codex","contextWindow":400000,"thinkingLevels":["low","medium","high"],"displayName":"gpt-6.1 sol"},
             {"id":"codex/gpt-6-luna","provider":"codex","contextWindow":200000,"thinkingLevels":null,"displayName":"gpt-6 luna"},
             {"id":"openrouter/deepseek/deepseek-v4","provider":"openrouter","contextWindow":128000,"thinkingLevels":null,"displayName":"DeepSeek V4","catalog_v1":{"provider":"deepseek","inputPerMTok":0.3,"outputPerMTok":1.2,"reasoning":true}},
             {"id":"ollama/flint-abliterated:12g","provider":"ollama","contextWindow":262000,"thinkingLevels":null,"displayName":"flint-abliterated:12g"}],
             "default":"claude/fable"}
            """#)
        case "connections/list":
            return value(#"{"connections":[{"id":"mac","kind":"local","name":"Mac mini","settings":{},"health":"ok","lastError":null},{"id":"pc","kind":"ssh","name":"Windows PC","settings":{"host":"pc"},"health":"ok","lastError":null}]}"#)
        case "thread/list":
            return value(#"{"threads":[\#(chatThread)]}"#)
        case "thread/get":
            return value(#"{"thread":\#(chatThread),"turns":[],"items":[\#(items.joined(separator: ","))],"pendingApprovals":[],"seq":0}"#)
        case "thread/read": return value(#"{"threadId":"home","readThrough":0}"#)
        case "plugin/claude-agent/auth/status":
            return value(#"{"phase":"connected","account":{"label":"alex@example.test","plan":"max"},"flow":null,"message":null}"#)
        case "plugin/codex-agent/auth/status":
            return value(#"{"phase":"connected","account":{"label":null,"plan":"pro"},"flow":null,"message":null}"#)
        case "plugin/model-openrouter/auth/status":
            // OpenRouter's own account is asked with no provider; the catalog's by id.
            let provider = params["provider"]?.text ?? "openrouter"
            return value(["openrouter", "deepseek"].contains(provider) ? connected : signedOut)
        case _ where method.hasSuffix("/auth/status"):
            return value(signedOut)
        case "plugin/model-openrouter/catalog/list":
            return value(#"{"providers":[{"id":"deepseek","name":"DeepSeek","plan":false,"models":4}]}"#)
        case "plugin/claude-agent/usage":
            return value(#"{"provider":"claude","account":"alex@example.test","plan":"max","windows":[{"id":"session","label":"Session","usedFraction":0.62,"resetsAt":\#(soon),"status":"ok"},{"id":"weekly","label":"Weekly","usedFraction":0.31,"resetsAt":\#(week),"status":"ok"},{"id":"weekly_scoped:Fable","label":"Fable","scope":"Fable","usedFraction":0.88,"resetsAt":\#(week),"status":"ok"}],"resets":[{"id":"weekly","label":"Weekly limit reset","usable":1,"saved":3,"note":null}],"balance":null,"fetchedAt":\#(now),"error":null,"status":"ok"}"#)
        case "plugin/codex-agent/usage":
            return value(#"{"provider":"codex","account":null,"plan":"pro","windows":[{"id":"5h","label":"5-hour","usedFraction":0.04,"resetsAt":\#(soon),"status":"ok"},{"id":"7d","label":"Weekly","usedFraction":0.12,"resetsAt":\#(week),"status":"ok"}],"resets":[],"balance":null,"fetchedAt":\#(now),"error":null,"status":"ok"}"#)
        case "plugin/model-openrouter/usage":
            if (params["provider"]?.text ?? "openrouter") == "openrouter" {
                return value(#"{"provider":"openrouter","plan":"pay-as-you-go","windows":[],"resets":[],"balance":{"usd":12.4,"label":"$12.40 left"},"fetchedAt":\#(now),"error":null,"status":"ok"}"#)
            }
            return value(#"{"provider":"\#(params["provider"]?.text ?? "")","windows":[],"resets":[],"balance":null,"fetchedAt":\#(now),"error":null,"status":"ok"}"#)
        case "plugin/model-litellm/connections/list": return value(#"{"connections":[]}"#)
        case "providers/logos": return value(#"{"logos":[]}"#)
        case "claude/key/status": return value(#"{"configured":false}"#)
        case "memory/privacy/get":
            return value(#"{"available":true,"blockedAfterForget":false,"automatic":{"app":true},"scope":"Apollo-wide"}"#)
        case "settings/get":
            let roles = (1...9).map { #"{"name":"role\#($0)","description":"","model":null,"thinking":"auto"}"# }.joined(separator: ",")
            return value(#"{"settings":{"pluginSettings":{},"disabledPlugins":[],"modelRoles_v1":[\#(roles)]},"plugins":[]}"#)
        default: return nil
        }
    }
    return core
}

@Suite(.timeLimit(.minutes(2))) @MainActor
struct RedesignShotTests {
    /// Real SwiftUI on the simulator with fixture data: Settings, Usage and the model picker. Shots
    /// go to the test's temp folder for review; the checks below are what the fixtures must have made each screen ask.
    @Test func redesignedScreensRenderOnTheSimulator() async throws {
        let core = fixtureCore()
        let store = ApolloStore(idToken: { "fixture" }, connect: { core.open($0) })
        let run = Task { await store.run() }
        defer { run.cancel() }
        for _ in 0..<500 where !(store.link == .online && !store.models.isEmpty && !store.connections.isEmpty) {
            try await Task.sleep(for: .milliseconds(10))
        }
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
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("redesign-\(name).png")
            try #require(image.pngData()).write(to: url)
            print("REDESIGN_SHOT \(url.path)")
            // Held on screen a moment longer, so a simulator screenshot can also catch the real glass rendering.
            try await Task.sleep(for: .seconds(3))
        }

        try await shot("settings", SettingsView())
        #expect(core.methods.contains("memory/privacy/get") && core.methods.contains("plugin/claude-agent/usage"))
        // The whole list at once, down to Sign out.
        try await shot("settings-full", wait: 2, height: 1260, SettingsView())
        try await shot("usage", NavigationStack { UsageScreen() })
        #expect(core.methods.contains("plugin/codex-agent/usage"))
        try await shot("model-picker", wait: 1.5, NavigationStack {
            ModelChooser(selected: "claude/fable", subtitle: "Harness Edits", effort: .constant(.auto), effortDetails: nil) { _ in }
        })
        // Nothing was spent, sent or saved while rendering.
        for forbidden in ["thread/prompt", "thread/enqueue", "plugin/claude-agent/usage/redeem", "settings/update", "memory/privacy/save"] {
            #expect(!core.methods.contains(forbidden), "\(forbidden)")
        }
    }
}
