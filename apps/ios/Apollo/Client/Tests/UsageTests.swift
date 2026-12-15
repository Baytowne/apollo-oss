import Foundation
import Testing
@testable import Apollo

private func report(_ json: String) throws -> UsageReport {
    try JSONDecoder().decode(UsageReport.self, from: Data(json.utf8))
}

private func state(_ phase: ProviderAuthState.Phase, label: String? = nil, plan: String? = nil) -> ProviderAuthState {
    ProviderAuthState(phase: phase, account: label == nil && plan == nil ? nil : .init(label: label, plan: plan), flow: nil, message: nil)
}

@Suite(.timeLimit(.minutes(1)))
struct UsageScreenTests {
    @Test func onlyConnectedAccountsAreListedGroupedBySubscriptionThenPayAsYouGo() throws {
        let groq = try #require(CatalogProvider(id: "groq", name: "Groq", plan: false, keyUrl: nil, models: 3))
        let zai = try #require(CatalogProvider(id: "zai-coding", name: "Z.AI Coding Plan", plan: true, keyUrl: nil, models: nil))
        let mistral = try #require(CatalogProvider(id: "mistral", name: "Mistral", plan: false, keyUrl: nil, models: nil))
        let accounts = usageAccounts(
            auth: [
                .claude: state(.connected, label: "Alex", plan: "max"),
                .chatgpt: state(.signedOut),
                .cursor: state(.connected),
                .grok: state(.unavailable),
                .openrouter: state(.connected),
                .opencode: state(.connected),
                .fal: state(.needsReauth),
            ],
            catalog: [groq, zai, mistral],
            catalogAuth: ["groq": state(.connected), "zai-coding": state(.connected), "mistral": state(.signedOut)],
            modelProviders: [])
        // Subscriptions in Settings order then catalog plans; pay-as-you-go by name.
        #expect(accounts.map(\.id) == ["claude", "cursor", "opencode-go", "catalog:zai-coding", "fal", "catalog:groq", "opencode", "openrouter"])
        #expect(accounts.prefix(4).allSatisfy { $0.billing == .subscription })
        #expect(accounts.suffix(4).allSatisfy { $0.billing == .payAsYouGo })
        let claude = try #require(accounts.first)
        #expect(claude.account == "Alex" && claude.plan == "Max")
    }

    @Test func eachAccountIsReadAsItselfAndOnlyCursorAndCustomAPIsHaveNoRead() throws {
        let groq = try #require(CatalogProvider(id: "groq", name: "Groq", plan: false, keyUrl: nil, models: nil))
        let accounts = usageAccounts(
            auth: [.cursor: state(.connected), .opencode: state(.connected), .compatible: state(.connected), .openrouter: state(.connected), .claude: state(.connected)],
            catalog: [groq], catalogAuth: ["groq": state(.connected)], modelProviders: [],
            custom: [CustomAPI(id: "custom-1", name: "Lab Server", host: "lab.example.test")])
        let byId = Dictionary(uniqueKeysWithValues: accounts.map { ($0.id, $0) })
        #expect(byId["cursor"]?.read == nil && byId["custom:custom-1"]?.read == nil)
        #expect(byId["claude"]?.read == UsageAccount.Read(pluginId: "claude-agent", params: [:]))
        for (id, provider) in [("openrouter", "openrouter"), ("opencode", "opencode"), ("opencode-go", "opencode-go"), ("compatible", "openai-compatible"), ("catalog:groq", "groq")] {
            #expect(byId[id]?.read == UsageAccount.Read(pluginId: "model-openrouter", params: ["provider": .string(provider)], expects: provider), "\(id)")
        }
        #expect(byId["opencode-go"]?.read?.redeemMethod == "plugin/model-openrouter/usage/redeem")
        let custom = try #require(byId["custom:custom-1"])
        #expect(custom.billing == .payAsYouGo && custom.account == "lab.example.test" && custom.plan == "Custom API")
    }

    @Test func anOlderCoresOpenRouterFallbackNeverShowsUnderAnotherProvider() throws {
        let read = usageRead(openRouterProvider: "groq")
        let fallback = try report(#"{"provider":"openrouter","windows":[],"resets":[],"balance":{"usd":12,"label":"$12.00 left"},"fetchedAt":5,"error":null}"#)
        let checked = UsageEntry.checked(fallback, for: read)
        #expect(checked.provider == "groq" && checked.balance == nil && checked.status == .unsupported)
        let entry = UsageEntry().finishing(checked, failure: nil, name: "Groq")
        #expect(entry.unsupported && entry.report == nil && entry.failure == nil)
        let own = try report(#"{"provider":"groq","windows":[],"resets":[],"balance":null,"fetchedAt":5,"error":null,"status":"unsupported"}"#)
        #expect(UsageEntry.checked(own, for: read) == own)
        let claude = try report(#"{"provider":"claude","windows":[],"fetchedAt":5}"#)
        #expect(UsageEntry.checked(claude, for: try #require(usageRead(.claude))) == claude)
    }

    @Test func reportStatusDecidesUnsupportedDisconnectedAndError() throws {
        let good = try report(#"{"provider":"openrouter","windows":[],"resets":[],"balance":{"usd":3,"label":"$3.00 left"},"fetchedAt":1000,"error":null,"status":"ok"}"#)
        let first = UsageEntry().finishing(good, failure: nil, name: "OpenRouter")
        let disconnected = try report(#"{"provider":"openrouter","windows":[],"resets":[],"balance":null,"fetchedAt":2000,"error":"OpenRouter key is not saved.","status":"disconnected"}"#)
        let lost = first.finishing(disconnected, failure: nil, name: "OpenRouter")
        #expect(lost.disconnected && lost.isStale && lost.report == good)
        #expect(lost.failure == "OpenRouter key is not saved. Reconnect it in Settings.")
        let bare = try report(#"{"provider":"x","windows":[],"fetchedAt":1,"error":null,"status":"disconnected"}"#)
        #expect(UsageEntry().finishing(bare, failure: nil, name: "DeepSeek").failure == "DeepSeek isn't connected. Reconnect it in Settings.")
        let silent = try report(#"{"provider":"x","windows":[],"fetchedAt":1,"error":null,"status":"error"}"#)
        let failed = first.finishing(silent, failure: nil, name: "OpenRouter")
        #expect(failed.failure == "Couldn't read OpenRouter usage. Try again." && failed.isStale && !failed.disconnected)
        let unsupported = try report(#"{"provider":"x","windows":[],"fetchedAt":1,"error":null,"balance":null,"status":"unsupported"}"#)
        let none = first.finishing(unsupported, failure: nil)
        #expect(none.unsupported && none.report == nil && none.failure == nil && !none.isStale)
        let future = try report(#"{"provider":"x","windows":[],"fetchedAt":1,"error":null,"status":"rate_limited"}"#)
        #expect(future.status == .error && future.isFailure)
        // A reported zero is a reading, whatever the status says about it.
        let zero = try report(#"{"provider":"deepseek","windows":[],"resets":[],"balance":{"amounts":[{"currency":"CNY","available":0}],"usable":false,"label":"¥0.00 left"},"fetchedAt":1,"error":null,"status":"ok"}"#)
        let kept = UsageEntry().finishing(zero, failure: nil)
        #expect(kept.report == zero && balanceText(kept.report?.balance) == "¥0.00 left")
    }

    @Test func customAPIsDecodeWithoutKeysAndTheLegacyServerIsListedOnce() throws {
        let list = try JSONDecoder().decode(CustomAPIList.self, from: Data(#"{"connections":[{"id":"openai-compatible","name":"OpenAI-compatible server","baseUrl":"http://localhost:11434/v1","modelIds":[],"hasKey":false},{"id":"custom-1","name":" Lab ","baseUrl":"https://lab.example.test/v1","hasKey":true},{"id":"custom-1","name":"Dup"},{"name":"No id"}]}"#.utf8))
        #expect(list.connections == [CustomAPI(id: "openai-compatible", name: "OpenAI-compatible server", host: "localhost"), CustomAPI(id: "custom-1", name: "Lab", host: "lab.example.test")])
        let withServer = usageAccounts(auth: [.compatible: state(.connected)], catalog: [], catalogAuth: [:], modelProviders: [], custom: list.connections)
        #expect(withServer.map(\.id) == ["custom:custom-1", "compatible"])
        let alone = usageAccounts(auth: [:], catalog: [], catalogAuth: [:], modelProviders: [], custom: list.connections)
        #expect(alone.map(\.id) == ["custom:custom-1", "custom:openai-compatible"])
        let empty = try JSONDecoder().decode(CustomAPIList.self, from: Data(#"{}"#.utf8))
        #expect(empty.connections.isEmpty)
    }

    @Test func aRefusedCredentialStaysListedWithoutARead() {
        let accounts = usageAccounts(auth: [.claude: state(.needsReauth), .fal: state(.needsReauth)], catalog: [], catalogAuth: [:], modelProviders: [])
        #expect(accounts.map(\.id) == ["claude", "fal"])
        #expect(accounts.allSatisfy { $0.read == nil && $0.attention != nil })
        #expect(accounts[1].attention?.contains("Key rejected") == true)
    }

    @Test func aKeylessModelServerCountsWhileItListsModels() {
        let none = usageAccounts(auth: [.compatible: state(.signedOut)], catalog: [], catalogAuth: [:], modelProviders: [])
        #expect(none.isEmpty)
        let listed = usageAccounts(auth: [.compatible: state(.signedOut)], catalog: [], catalogAuth: [:], modelProviders: ["openai-compatible"])
        #expect(listed.map(\.id) == ["compatible"] && listed[0].billing == .payAsYouGo)
    }

    @Test func balanceUsesTheProviderLabelAndKeepsAReportedZero() throws {
        let zero = try report(#"{"provider":"openrouter","account":null,"plan":"pay-as-you-go","windows":[],"resets":[],"balance":{"usd":0,"label":"$0.00 left"},"fetchedAt":1,"error":null}"#)
        #expect(balanceText(zero.balance) == "$0.00 left")
        #expect(balanceText(nil) == "Not provided")
        #expect(balanceText(.init(usd: 0)).hasPrefix("$0.00"))
        #expect(balanceText(.init(amounts: [.init(currency: "EUR", available: 0, granted: nil, toppedUp: nil)], label: "")).contains("0.00"))
        let two = balanceText(.init(amounts: [.init(currency: "CNY", available: 42.5, granted: 2.5, toppedUp: 40), .init(currency: "USD", available: 1, granted: nil, toppedUp: nil)]))
        #expect(two.contains("42.50") && two.contains("1.00") && two.contains(" · ") && !two.contains("43.5"))
        #expect(balanceText(.init()) == "Not provided")
    }

    @Test func aLabelOnlyCreditsAndUsedBalanceIsShownVerbatimWithNoRemainingInferred() throws {
        let label = "$1.0002 credits · $0.0312 used"
        let abliteration = try report(#"{"provider":"abliteration","account":null,"plan":"pay-as-you-go","windows":[],"resets":[],"balance":{"label":"$1.0002 credits · $0.0312 used"},"fetchedAt":1,"error":null,"status":"ok"}"#)
        let balance = try #require(abliteration.balance)
        #expect(balance.usd == nil && balance.amounts == nil && balance.credits == nil && balance.usdEstimate == nil && balance.usable == nil)
        #expect(balanceText(balance) == label)
        let text = balanceText(balance)
        #expect(!text.contains("left") && !text.contains("owed") && !text.contains("0.9690") && !text.contains("0.97"))
        #expect(UsageEntry().finishing(abliteration, failure: nil, name: "Abliteration").report == abliteration)
    }

    @Test func aBalanceWithNewOrMissingFieldsStillDecodes() throws {
        let sibling = try report(#"{"provider":"deepseek","account":null,"plan":"pay-as-you-go","windows":[],"resets":[],"balance":{"amounts":[{"currency":"CNY","available":42.5,"granted":2.5,"toppedUp":40}],"usable":true,"label":"¥42.50 left (¥40.00 topped up + ¥2.50 granted)"},"fetchedAt":1,"error":null,"status":"ok"}"#)
        #expect(sibling.balance?.amounts?.first?.available == 42.5 && sibling.balance?.usd == nil && sibling.status == .ok)
        #expect(balanceText(sibling.balance) == "¥42.50 left (¥40.00 topped up + ¥2.50 granted)")
        let credits = try report(#"{"provider":"codex","account":"a@b.c","plan":"plus","windows":[],"resets":[],"balance":{"credits":120,"usdEstimate":4.8,"label":"120 credits · ≈ $4.80 est."},"fetchedAt":1,"error":null}"#)
        #expect(balanceText(credits.balance) == "120 credits · ≈ $4.80 est.")
        let bare = try report(#"{"provider":"grok","windows":[],"fetchedAt":1}"#)
        #expect(bare.balance == nil && bare.resets.isEmpty && bare.error == nil && bare.status == nil)
    }

    @Test func aFailedReadKeepsTheLastReadingAndMarksItStale() throws {
        let good = try report(#"{"provider":"claude","account":"Alex","plan":"max","windows":[{"id":"five_hour","label":"5 hours","usedFraction":0.4,"status":"ok"}],"resets":[],"balance":null,"fetchedAt":1000,"error":null}"#)
        let first = UsageEntry(loading: true).finishing(good, failure: nil)
        #expect(first.report == good && first.failure == nil && !first.isStale && !first.loading)

        let thrown = first.finishing(nil, failure: "Couldn't reach Apollo.")
        #expect(thrown.report == good && thrown.failure == "Couldn't reach Apollo." && thrown.isStale)

        let reported = try report(#"{"provider":"claude","account":null,"plan":null,"windows":[],"resets":[],"balance":null,"fetchedAt":2000,"error":"Claude usage HTTP 500"}"#)
        #expect(reported.isFailure)
        let providerFailed = first.finishing(reported, failure: nil)
        #expect(providerFailed.report == good && providerFailed.failure == "Claude usage HTTP 500" && providerFailed.isStale)

        let recovered = providerFailed.finishing(good, failure: nil)
        #expect(recovered.failure == nil && !recovered.isStale)

        let never = UsageEntry().finishing(nil, failure: "Couldn't reach Apollo.")
        #expect(never.report == nil && !never.isStale && never.failure != nil)
    }

    @Test func aReportWithDataAndAnErrorIsNotAFailure() throws {
        let partial = try report(#"{"provider":"x","windows":[],"resets":[],"balance":{"usd":0,"label":"$0.00 prepaid"},"fetchedAt":1,"error":"Grok returned no usage windows."}"#)
        #expect(!partial.isFailure)
    }

    @Test func staleTimestampShowsTimeTodayAndDateOtherwise() {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let today = usageTimestamp(now.addingTimeInterval(-600).timeIntervalSince1970 * 1000, now: now)
        let earlier = usageTimestamp(now.addingTimeInterval(-3 * 86_400).timeIntervalSince1970 * 1000, now: now)
        #expect(today == now.addingTimeInterval(-600).formatted(date: .omitted, time: .shortened))
        #expect(earlier != today && earlier.count > today.count)
    }

    @Test func windowValuesAndResetCounts() throws {
        let window = try report(#"{"provider":"x","windows":[{"id":"a","label":"5 hours","usedFraction":0.375,"status":"ok"},{"id":"b","label":"Daily","usedFraction":1,"status":"exhausted"},{"id":"c","label":"Requests","usedFraction":0.5,"used":50,"limit":100,"unit":"requests","status":"ok"}],"fetchedAt":1}"#).windows
        #expect(window.map(usageWindowValue) == ["62% left", "Used up", "50 of 100"])
        #expect(window[1].exhausted && !window[0].exhausted)
        #expect(resetCount(.init(id: "r", label: "Weekly limit reset", usable: 1, saved: 2, note: nil)) == "1 of 2 usable")
        #expect(resetCount(.init(id: "r", label: "Weekly limit reset", usable: 2, saved: nil, note: nil)) == "2 usable")
    }

    @Test func usedUpPlanWithExistingCreditsReadsAsPastThePlanAllowance() throws {
        // Synthetic ChatGPT reports: a used-up 7-day plan window beside each credit state the plugin can report.
        let windows = #""windows":[{"id":"5h","label":"5 hours","usedFraction":0.2,"status":"ok"},{"id":"7d","label":"7 days","usedFraction":1,"status":"exhausted"}]"#
        let held = try report(#"{"provider":"codex","plan":"prolite","# + windows + #","balance":{"credits":42,"usdEstimate":1.68,"label":"42 credits · ≈ $1.68 est. · used after the plan limit"},"fetchedAt":1}"#)
        let usedUp = held.windows.first { window in window.exhausted }
        let week = try #require(usedUp)
        #expect(existingCredits(held) == 42)
        #expect(exhaustedText(week, credits: existingCredits(held)) == "Plan allowance used up · 7 days · 42 existing credits left")
        #expect(exhaustedText(week, credits: existingCredits(held), stale: true) == "Plan allowance used up · 7 days · 42 existing credits at last check")
        let many = 7533.460442.formatted(.number.precision(.fractionLength(0)))
        #expect(exhaustedText(week, credits: 7533.460442) == "Plan allowance used up · 7 days · \(many) existing credits left")

        // Zero, unlimited (label only), unknown, unreadable and provider-unusable credits are not existing credits.
        for balance in [#""balance":{"credits":0,"usdEstimate":0,"label":"0 credits"}"#,
                        #""balance":{"label":"Unlimited credits · not an existing balance, so Apollo stops at the plan limit"}"#,
                        #""balance":null"#,
                        #""balance":{"credits":42,"usable":false,"label":"42 credits"}"#] {
            let out = try report(#"{"provider":"codex","# + windows + "," + balance + #","fetchedAt":1}"#)
            #expect(existingCredits(out) == nil)
            #expect(exhaustedText(week, credits: existingCredits(out)) == "Out of usage · 7 days")
        }

        // A model-scoped limit keeps its own wording even when the account holds credits.
        let scoped = try report(#"{"provider":"claude","windows":[{"id":"weekly_scoped:Fable","label":"7 day, Fable","scope":"Fable","usedFraction":1,"status":"exhausted"}],"balance":{"credits":42,"label":"42 credits"},"fetchedAt":1}"#)
        let fable = try #require(scoped.windows.first)
        #expect(exhaustedText(fable, credits: existingCredits(scoped)) == "Fable is out of usage")
    }
}
