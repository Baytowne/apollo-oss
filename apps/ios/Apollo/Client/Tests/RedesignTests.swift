import Foundation
import Testing
import UserNotifications
@testable import Apollo

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

/// A fixed Wednesday noon in UTC, US English, so dates and times read the same on every machine.
private let utc: Calendar = {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = TimeZone(identifier: "UTC")!
    c.locale = Locale(identifier: "en_US")
    return c
}()
private let wednesday = ISO8601DateFormatter().date(from: "2026-11-11T12:00:00Z")!
@Suite(.timeLimit(.minutes(1)))
struct SettingsValuesTests {
    private func state(_ phase: ProviderAuthState.Phase) -> ProviderAuthState {
        ProviderAuthState(phase: phase, account: nil, flow: nil, message: nil)
    }

    @Test func rolesResetsAndMemoryReadAsShortValues() throws {
        #expect(SettingsValues.modelRoles(nil) == nil)
        #expect(SettingsValues.modelRoles([ModelRole(name: "a", description: "")]) == "1 role")
        #expect(SettingsValues.modelRoles((0..<9).map { ModelRole(name: "r\($0)", description: "") }) == "9 roles")
        #expect(SettingsValues.resets(nil) == nil && SettingsValues.resets(0) == nil)
        #expect(SettingsValues.resets(1) == "1 reset available" && SettingsValues.resets(3) == "3 resets available")
        let on = try decode(MemoryPrivacy.self, #"{"available":true,"blockedAfterForget":false,"automatic":{"app":true},"scope":"s"}"#)
        let off = try decode(MemoryPrivacy.self, #"{"available":true,"blockedAfterForget":false,"automatic":{"app":false},"scope":"s"}"#)
        // An older core still sends the always-false text and call channels; only `app` is read.
        let legacy = try decode(MemoryPrivacy.self, #"{"available":true,"blockedAfterForget":false,"automatic":{"app":false,"imessage":true,"call":true},"scope":"s"}"#)
        let legacyBlocked = try decode(MemoryPrivacy.self, #"{"available":true,"blockedAfterForget":true,"automatic":{"app":true,"imessage":false,"call":false},"scope":"s"}"#)
        let unavailable = try decode(MemoryPrivacy.self, #"{"available":false,"blockedAfterForget":false,"automatic":{"app":true},"scope":"s"}"#)
        #expect(SettingsValues.memory(on) == "Saving on" && SettingsValues.memory(off) == "Saving off" && SettingsValues.memory(legacy) == "Saving off")
        #expect(SettingsValues.memory(legacyBlocked) == "Saving on", "the old forget flag no longer blocks")
        #expect(SettingsValues.memory(unavailable) == "Saving off")
        #expect(throws: (any Error).self) { try decode(MemoryPrivacy.self, #"{"available":true,"blockedAfterForget":false,"automatic":{},"scope":"s"}"#) }
        #expect(SettingsValues.memory(nil) == nil)
    }

    @Test func spendableResetsCountOnlyGoodReadings() throws {
        let claude = try decode(UsageReport.self, #"{"provider":"claude","windows":[],"resets":[{"id":"a","label":"Weekly reset","usable":1,"saved":2},{"id":"b","label":"Fable","usable":0}],"fetchedAt":1,"status":"ok"}"#)
        let codex = try decode(UsageReport.self, #"{"provider":"codex","windows":[],"resets":[{"id":"c","label":"Reset","usable":2}],"fetchedAt":1}"#)
        let failed = try decode(UsageReport.self, #"{"provider":"x","windows":[],"resets":[{"id":"d","label":"Reset","usable":5}],"fetchedAt":1,"status":"error"}"#)
        #expect(SettingsValues.usableResets([claude, codex, failed]) == 3)
        #expect(SettingsValues.usableResets([]) == 0)
    }

    @Test func pluginsDesignConnectionsAndAlerts() throws {
        let plugins = try decode([PluginSummary].self, #"[{"id":"a","state":"active","error":null},{"id":"b","state":"disabled","error":null},{"id":"c","state":"error","error":"x"},{"id":"d","state":"active","error":null}]"#)
        #expect(SettingsValues.plugins(plugins, disabled: nil) == "3 enabled")
        #expect(SettingsValues.plugins(plugins, disabled: ["d"]) == "2 enabled")
        #expect(SettingsValues.plugins(nil, disabled: nil) == nil)

        #expect(SettingsValues.design([.claudeChats: state(.connected)]) == "Signed in")
        #expect(SettingsValues.design([.claudeChats: state(.signedOut)]) == "Not signed in")
        #expect(SettingsValues.design([.claudeChats: state(.pending)]) == "Not signed in")
        #expect(SettingsValues.design([:]) == nil, "still unknown")

        let machines = try decode([Connection].self, #"[{"id":"1","kind":"ssh","name":"Windows PC","settings":{},"health":"unknown","lastError":null},{"id":"2","kind":"local","name":"Mac mini","settings":{},"health":"ok","lastError":null},{"id":"3","kind":"ssh","name":"Pi","settings":{},"health":"error","lastError":"down"}]"#)
        let shown = SettingsValues.connections(machines)
        #expect(shown.shown.map(\.name) == ["Mac mini", "Windows PC"] && shown.more == 1)

        #expect(SettingsValues.alerts(.authorized) == "On" && SettingsValues.alerts(.provisional) == "On")
        #expect(SettingsValues.alerts(.denied) == "Off")
        #expect(SettingsValues.alerts(.notDetermined) == nil && SettingsValues.alerts(nil) == nil)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct UsageCardTests {
    private let account = UsageAccount(id: "claude", name: "Claude", billing: .subscription,
                                       read: UsageAccount.Read(pluginId: "claude-agent", params: [:]), account: "Alex", plan: "Max", attention: nil)

    @Test func theHeaderSaysResetsFirstThenStaleThenThePlan() throws {
        let withReset = try decode(UsageReport.self, #"{"provider":"claude","plan":"max","windows":[],"resets":[{"id":"r","label":"Weekly reset","usable":1}],"fetchedAt":1}"#)
        let plan = try decode(UsageReport.self, #"{"provider":"claude","plan":"pro","windows":[],"resets":[],"fetchedAt":1}"#)
        #expect(UsageCards.badge(account: account, entry: UsageEntry(report: withReset)) == .resets(1))
        #expect(UsageCards.badgeText(.resets(1)) == "1 reset available" && UsageCards.badgeText(.resets(2)) == "2 resets available")
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let old = try decode(UsageReport.self, #"{"provider":"claude","plan":"pro","windows":[],"resets":[],"fetchedAt":\#((now.timeIntervalSince1970 - 180) * 1000)}"#)
        var stale = UsageEntry(report: old)
        stale.failure = "Claude usage HTTP 500"
        #expect(UsageCards.badge(account: account, entry: stale, now: now) == .stale("Stale · 3 min"))
        #expect(UsageCards.badge(account: account, entry: UsageEntry(report: plan)) == .plan("Pro"))
        #expect(UsageCards.badge(account: account, entry: UsageEntry()) == .plan("Max"), "the sign-in's plan before a reading")
        var unsupported = UsageEntry(report: withReset)
        unsupported.unsupported = true
        #expect(UsageCards.badge(account: account, entry: unsupported) == .plan("Max"))
        let bare = UsageAccount(id: "cursor", name: "Cursor", billing: .subscription, read: nil, account: nil, plan: nil, attention: nil)
        #expect(UsageCards.badge(account: bare, entry: UsageEntry()) == nil)
    }

    @Test func staleAgesReadInMinutesHoursOrTheDay() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let ms = { (seconds: Double) in (now.timeIntervalSince1970 - seconds) * 1000 }
        #expect(UsageCards.staleLabel(ms(20), now: now) == "Stale · just now")
        #expect(UsageCards.staleLabel(ms(3 * 60), now: now) == "Stale · 3 min")
        let late = utc.date(bySettingHour: 23, minute: 0, second: 0, of: now)!
        #expect(UsageCards.staleLabel((late.timeIntervalSince1970 - 2 * 3600) * 1000, now: late, calendar: utc) == "Stale · 2 h")
        #expect(UsageCards.staleLabel(ms(3 * 86_400), now: now, calendar: utc).hasPrefix("Stale · since "))
    }

    @Test func limitLinesSayWhatIsUsedAndWhenItResets() throws {
        let now = wednesday
        let today = (now.timeIntervalSince1970 + 4 * 3600) * 1000
        let sunday = (now.timeIntervalSince1970 + 4 * 86_400) * 1000
        let windows = try decode(UsageReport.self, #"{"provider":"x","windows":[{"id":"s","label":"Session","usedFraction":0.62,"resetsAt":\#(today),"status":"ok"},{"id":"f","label":"Fable","usedFraction":0.88,"status":"ok"},{"id":"r","label":"Requests","usedFraction":0.42,"used":210,"limit":500,"unit":"requests","resetsAt":\#(sunday),"status":"ok"},{"id":"d","label":"Daily","usedFraction":1,"resetsAt":\#(today),"status":"exhausted"}],"fetchedAt":1}"#).windows
        let lines = windows.map { UsageCards.limit($0, now: now, calendar: utc) }
        let at = UsageCards.resetWhen(today, now: now, calendar: utc)
        #expect(lines[0].detail == "62% used · resets \(at)" && !lines[0].warn && lines[0].used == 0.62)
        #expect(lines[1].detail == "88% used" && lines[1].warn)
        #expect(lines[2].detail.hasPrefix("210 of 500 · resets ") && !lines[2].warn)
        #expect(lines[3].detail == "Used up · back \(at)" && lines[3].warn && lines[3].used == 1)
        #expect(UsageCards.usableResets(nil) == 0)
    }

    @Test func resetTimesReadAsTheTimeTheWeekdayOrTheDate() {
        let now = wednesday
        let later = now.addingTimeInterval(3 * 3600)
        #expect(UsageCards.resetWhen(later.timeIntervalSince1970 * 1000, now: now, calendar: utc) == later.formatted(date: .omitted, time: .shortened))
        let sunday = now.addingTimeInterval(4 * 86_400)
        #expect(UsageCards.resetWhen(sunday.timeIntervalSince1970 * 1000, now: now, calendar: utc) == sunday.formatted(.dateTime.weekday(.abbreviated)))
        let far = now.addingTimeInterval(20 * 86_400)
        #expect(UsageCards.resetWhen(far.timeIntervalSince1970 * 1000, now: now, calendar: utc) == far.formatted(.dateTime.month(.abbreviated).day()))
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ModelPickerTests {
    private func models() throws -> [ModelInfo] {
        try decode([ModelInfo].self, #"""
        [{"id":"claude/fable","provider":"claude","contextWindow":1000000,"thinkingLevels":["low","medium","high","max"],"displayName":"Fable 5.1","inputModalities":["text","image"]},
         {"id":"claude/sonnet","provider":"claude","contextWindow":200000,"thinkingLevels":null,"displayName":"Sonnet 4.6","inputModalities":["text","image"]},
         {"id":"openrouter/deepseek/deepseek-v4","provider":"openrouter","contextWindow":128000,"thinkingLevels":null,"displayName":"DeepSeek V4","catalog_v1":{"provider":"deepseek","inputPerMTok":0.3,"outputPerMTok":1.2,"reasoning":true}},
         {"id":"ollama/flint-abliterated:12g","provider":"ollama","contextWindow":262000,"thinkingLevels":null,"displayName":"flint-abliterated:12g"},
         {"id":"cursor/gpt-6[fast=true]","provider":"cursor","contextWindow":null,"thinkingLevels":null,"displayName":null},
         {"id":"cursor/gpt-6","provider":"cursor","contextWindow":null,"thinkingLevels":null,"displayName":null}]
        """#)
    }

    @Test func everyProviderIsGroupedWithItsKindSubscriptionsFirst() throws {
        let picker = ModelPickerCatalog(models: try models(), catalog: [], selected: "claude/fable", defaultModel: "claude/sonnet")
        let groups = picker.groups(query: "", variants: false)
        #expect(groups.map(\.provider) == ["claude", "cursor", "ollama", "openrouter"])
        #expect(groups.map(\.kind) == [.subscription, .subscription, .local, .apiKey])
        #expect(groups.map(\.kind.rawValue) == ["subscription", "subscription", "this Mac", "API key"])
        #expect(groups[0].name == "Claude" && groups[3].name == "OpenRouter")
        // Cursor's route variants fold to one row until every variant is asked for.
        #expect(groups[1].models.map(\.id) == ["cursor/gpt-6"])
        #expect(picker.hiddenVariants() == 1)
        #expect(picker.groups(query: "", variants: true)[1].models.count == 2)
    }

    @Test func aSearchSpansEveryProviderByNameProviderOrTag() throws {
        let picker = ModelPickerCatalog(models: try models(), catalog: [], selected: nil)
        #expect(picker.groups(query: "vision", variants: false).flatMap { $0.models.map(\.id) } == ["claude/fable", "claude/sonnet"])
        #expect(picker.groups(query: "openrouter", variants: false).map(\.provider) == ["openrouter"])
        #expect(picker.groups(query: "1m", variants: false).flatMap { $0.models.map(\.id) } == ["claude/fable"])
        #expect(picker.groups(query: "flint", variants: false).map(\.provider) == ["ollama"])
        #expect(picker.groups(query: "nothing-like-this", variants: false).isEmpty)
    }

    @Test func rowsCarryFactsAndAPriceOnlyForAPIKeys() throws {
        let all = try models()
        let picker = ModelPickerCatalog(models: all, catalog: [], selected: nil, defaultModel: "claude/sonnet")
        #expect(picker.tags(all[0]) == ["1M context", "reasoning", "vision"])
        #expect(picker.tags(all[1]) == ["200K context", "vision", "default"])
        #expect(picker.tags(all[2]) == ["128K context", "reasoning", "$0.3 / $1.2 per 1M"])
        #expect(picker.tags(all[3]) == ["262K context", "local"], "no speed or fit is claimed without data")
        #expect(picker.tags(all[4]).contains("Fast"))
    }

    @Test func effortShowsShortLevelsAndWhatAutoDidOnThatModel() throws {
        #expect(ThinkingLevel.allCases.map(EffortControl.shortLabel) == ["Auto", "Off", "Low", "Medium", "High", "XHigh", "Max"])
        let thread = try decode(ChatThread.self, #"{"id":"t","title":"Harness Edits","connectionId":"local","model":"claude/fable","thinking":"auto","mode":"normal","autonomy":"low","status":"idle","updatedAt":"now"}"#)
        func details(_ auto: String, thinking: String) throws -> AgentRequestDetails {
            let request = try decode([Item].self, #"[{"kind":"model_request","id":"r","threadId":"t","turnId":"u","model":"claude/fable","thinking":"\#(thinking)","autoEffort":"\#(auto)","startedAt":"2026-11-11T09:00:00.000Z","endedAt":"2026-11-11T09:00:05.000Z","error":null,"inputTokens":null,"outputTokens":null}]"#)
            return AgentRequestDetails(thread: thread, items: request, turns: [])
        }
        #expect(EffortControl.caption(details: try details("picked", thinking: "medium"), effort: .auto, model: "claude/fable") == "Auto → Medium")
        #expect(EffortControl.caption(details: try details("adaptive", thinking: "auto"), effort: .auto, model: "claude/fable") == "Auto · adaptive (≤ high)")
        #expect(EffortControl.caption(details: try details("picked", thinking: "medium"), effort: .high, model: "claude/fable") == nil, "an explicit level needs no caption")
        #expect(EffortControl.caption(details: try details("picked", thinking: "medium"), effort: .auto, model: "claude/sonnet") == nil, "another model's request")
        #expect(EffortControl.caption(details: nil, effort: .auto, model: "claude/fable") == nil)
    }
}
