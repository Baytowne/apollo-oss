import SwiftUI

/// Closed ranges `usage/analytics` accepts. Anything else is refused by the core.
enum AnalyticsRange: String, CaseIterable, Identifiable, Sendable {
    case day = "24h"
    case week = "7d"
    case month = "30d"
    case all

    var id: String { rawValue }
    var label: String {
        switch self {
        case .day: "24 hours"
        case .week: "7 days"
        case .month: "30 days"
        case .all: "All"
        }
    }
}

/// Ledger totals from `usage/analytics`. Missing prices stay nil; the core never estimates them.
struct UsageAnalytics: Decodable, Equatable, Sendable {
    /// Shared by the whole range, each model, each day and each request kind.
    struct Totals: Decodable, Equatable, Sendable {
        let requests: Int
        let requestsWithUsage: Int
        let requestsWithoutUsage: Int
        let inputTokens: Double
        let outputTokens: Double
        let cacheReadTokens: Double
        let costUsd: Double?
        let requestsWithCost: Int
        let requestsWithoutCost: Int
        /// Model calls inside requests whose provider ran its own loop and counted them; absent from older cores.
        let modelCalls: Int?
        let requestsWithModelCalls: Int?
        /// Per-call detail and the API-equivalent estimate; absent from older cores.
        let cacheWriteTokens: Double?
        let requestsWithCacheWrite: Int?
        let reasoningTokens: Double?
        let requestsWithReasoning: Int?
        let apiEstimateUsd: Double?
        let requestsEstimated: Int?
        /// Of the estimate: requests priced at their own provider's pay-per-use rate on the owner's key (the likely
        /// charge); absent from older cores.
        let billedEstimateUsd: Double?
        let requestsBilledEstimated: Int?
        let requestsRecovered: Int?
        /// Pay-per-use estimates plus prices providers reported (OpenRouter); absent from older cores.
        let payPerUseUsd: Double?
        let requestsPayPerUse: Int?

        var tokens: Double { inputTokens + outputTokens }
    }

    struct Model: Decodable, Equatable, Sendable, Identifiable {
        var id: String { model }
        let model: String
        let provider: String
        let totals: Totals
        private enum Key: String, CodingKey { case model, provider }
        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: Key.self)
            model = try c.decode(String.self, forKey: .model)
            provider = try c.decode(String.self, forKey: .provider)
            totals = try Totals(from: decoder)
        }
    }

    struct Day: Decodable, Equatable, Sendable, Identifiable {
        var id: String { day }
        let day: String
        let totals: Totals
        private enum Key: String, CodingKey { case day }
        init(from decoder: any Decoder) throws {
            day = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .day)
            totals = try Totals(from: decoder)
        }
    }

    struct Source: Decodable, Equatable, Sendable, Identifiable {
        var id: String { source }
        let source: String
        let totals: Totals
        private enum Key: String, CodingKey { case source }
        init(from decoder: any Decoder) throws {
            source = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .source)
            totals = try Totals(from: decoder)
        }

        var label: String {
            switch source {
            case "chat": "Chat replies"
            case "compaction": "Compaction"
            case "advisor": "Advisor"
            case "btw": "Side questions"
            case "title": "Chat titles"
            case "stop_check": "Stop checks"
            case "omp": "Before Apollo (OMP)"
            default: source
            }
        }
    }

    struct Chat: Decodable, Equatable, Sendable, Identifiable {
        var id: String { threadId }
        let threadId: String
        let title: String?
        let parentThreadId: String?
        let totals: Totals
        private enum Key: String, CodingKey { case threadId, title, parentThreadId }
        init(from decoder: any Decoder) throws {
            let c = try decoder.container(keyedBy: Key.self)
            threadId = try c.decode(String.self, forKey: .threadId)
            title = try c.decodeIfPresent(String.self, forKey: .title)
            parentThreadId = try c.decodeIfPresent(String.self, forKey: .parentThreadId)
            totals = try Totals(from: decoder)
        }
    }

    struct Gap: Decodable, Equatable, Sendable, Identifiable {
        var id: String { gap }
        let gap: String
        let requests: Int

        var label: String {
            switch gap {
            case "not_recorded": "Recorded before Apollo kept per-call detail"
            case "no_usage": "Provider reported no tokens"
            case "provider": "Provider gives no per-call detail to price"
            case "model": "No published rate for the model"
            case "cache_write_lifetime": "Cache-write lifetime not reported"
            case "pricing_condition": "Tier, speed or region outside the rate cards"
            case "incomplete": "Not every model call could be read"
            case "rate_expired": "Published rate no longer valid"
            default: gap
            }
        }
    }

    struct RateCard: Decodable, Equatable, Sendable, Identifiable {
        let id: String
        let label: String
        let sources: [String]
        let retrieved: String
        let scope: String
    }

    let range: String
    let totals: Totals
    let models: [Model]
    let days: [Day]
    /// Absent from cores before the usage ledger.
    let sources: [Source]
    /// Absent from cores before API-equivalent estimates.
    let chats: [Chat]
    let estimateGaps: [Gap]
    let rateCards: [RateCard]
    /// What pay-per-use providers' own records say their keys spent in the range (fal); absent from older cores.
    struct ExternalSpend: Decodable, Equatable, Sendable { let provider: String; let usd: Double }
    let externalSpend: [ExternalSpend]

    private enum Key: String, CodingKey { case range, models, days, sources, chats, estimateGaps, rateCards, externalSpend }
    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        range = try c.decode(String.self, forKey: .range)
        models = try c.decode([Model].self, forKey: .models)
        days = try c.decode([Day].self, forKey: .days)
        sources = try c.decodeIfPresent([Source].self, forKey: .sources) ?? []
        chats = try c.decodeIfPresent([Chat].self, forKey: .chats) ?? []
        estimateGaps = try c.decodeIfPresent([Gap].self, forKey: .estimateGaps) ?? []
        rateCards = try c.decodeIfPresent([RateCard].self, forKey: .rateCards) ?? []
        externalSpend = try c.decodeIfPresent([ExternalSpend].self, forKey: .externalSpend) ?? []
        totals = try Totals(from: decoder)
    }
}

/// Settings → Analytics. Tokens, cache and reported prices from the core's usage ledger.
struct AnalyticsScreen: View {
    @Environment(ApolloStore.self) private var store
    @State private var range = AnalyticsRange.week
    @State private var report: UsageAnalytics?
    @State private var failure: String?

    private static let daysShown = 31

    /// Numbers for another range never show under the selected one.
    private var shown: UsageAnalytics? { report?.range == range.rawValue ? report : nil }

    var body: some View {
        List {
            Section {
                Picker("Range", selection: $range) {
                    ForEach(AnalyticsRange.allCases) { item in
                        Text(item.label).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
            } footer: {
                Text("Tokens providers reported for every model request Apollo made, including compaction, advisor, side questions and chat titles, plus OMP's sessions from before Apollo (their own request kind). Clearing or deleting a chat keeps its usage. A number the provider did not report is left out, not estimated. A Claude Code or Codex request counts once with all its model calls; older records kept only the last call. Reported price is only what a provider said it charged, not your bill; subscriptions report none. The API-equivalent estimate is separate and labeled below.")
            }
            if let report = shown, report.totals.requests > 0 {
                let t = report.totals
                Section("Recorded") {
                    LabeledContent("Requests", value: t.requests.formatted())
                    LabeledContent("Input processed", value: tokenCount(t.inputTokens))
                    LabeledContent("Output", value: tokenCount(t.outputTokens))
                    if let reasoning = t.reasoningTokens, let within = t.requestsWithReasoning, within > 0 {
                        LabeledContent("Reasoning", value: "\(tokenCount(reasoning)) · \(plural(within, "request"))")
                    }
                    LabeledContent("Cache read", value: t.inputTokens > 0 ? "\(tokenCount(t.cacheReadTokens)) · \(share(t.cacheReadTokens, t.inputTokens)) of input" : tokenCount(t.cacheReadTokens))
                    if let write = t.cacheWriteTokens, let within = t.requestsWithCacheWrite, within > 0 {
                        LabeledContent("Cache write", value: "\(tokenCount(write)) · \(plural(within, "request"))")
                    }
                    if t.costUsd != nil || t.requestsBilledEstimated == nil {
                        LabeledContent("Reported price", value: t.costUsd.map(money) ?? "—")
                    }
                    if let billedRequests = t.requestsBilledEstimated {
                        // Likely spend: pay-per-use keys at their providers' own rates. The rest is subscriptions' API equivalent.
                        let equivalentRequests = (t.requestsEstimated ?? 0) - billedRequests
                        // Plus prices OpenRouter reported, and what fal's own records say the key spent (any app on it).
                        let ledgerSpend = t.payPerUseUsd ?? (billedRequests > 0 ? t.billedEstimateUsd : nil)
                        let external = report.externalSpend.reduce(0) { $0 + $1.usd }
                        LabeledContent("Likely spend", value: ledgerSpend == nil && external == 0 ? "—" : money((ledgerSpend ?? 0) + external))
                        if external > 0 {
                            Text("\(money(ledgerSpend ?? 0)) from requests on your keys + \(report.externalSpend.map { "\(money($0.usd)) \($0.provider) by its own records" }.joined(separator: " + ")). Subscriptions not included.")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                        LabeledContent("API-equivalent", value: equivalentRequests > 0 ? (t.apiEstimateUsd.map { money($0 - (t.billedEstimateUsd ?? 0)) } ?? "—") : "—")
                        if let priced = t.requestsEstimated {
                            LabeledContent("Priced", value: t.requestsWithUsage > 0 ? share(Double(priced), Double(t.requestsWithUsage)) : "—")
                            Text(pricedNote(t, priced: priced, billed: billedRequests, equivalent: equivalentRequests))
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    } else {
                        LabeledContent("API-equivalent estimate", value: t.apiEstimateUsd.map(money) ?? "—")
                    }
                    if t.requestsWithoutUsage > 0 {
                        Text("\(plural(t.requestsWithoutUsage, "request")) reported no tokens.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    if let calls = t.modelCalls, let within = t.requestsWithModelCalls, within > 0 {
                        Text("\(plural(within, "request")) made \(calls.formatted()) model calls.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    if t.requestsWithoutCost > 0 {
                        Text(t.requestsWithCost == 0
                            ? "No request reported a price."
                            : "\(t.requestsWithCost.formatted()) of \(plural(t.requests, "request")) priced. \(t.requestsWithoutCost.formatted()) unpriced, not $0.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                Section("Models") {
                    ForEach(report.models) { model in
                        row(title: modelLabel(model.model), totals: model.totals, detail: [
                            model.provider,
                            plural(model.totals.requests, "request"),
                            model.totals.requestsWithoutUsage > 0 ? "\(model.totals.requestsWithoutUsage) without tokens" : nil,
                            "\(tokenCount(model.totals.inputTokens)) in · \(tokenCount(model.totals.outputTokens)) out · \(tokenCount(model.totals.cacheReadTokens)) cache",
                            price(model.totals) ?? "no price reported",
                            estimate(model.totals),
                        ])
                    }
                }
                Section {
                    Text(estimateCoverage(t))
                    ForEach(report.estimateGaps) { gap in
                        LabeledContent(gap.label, value: plural(gap.requests, "request"))
                    }
                    ForEach(report.rateCards) { card in
                        VStack(alignment: .leading, spacing: 3) {
                            Text(card.label)
                            Text("Read \(card.retrieved) from \(card.sources.joined(separator: ", ")). \(card.scope)")
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                        }
                    }
                } header: {
                    Text("API-Equivalent Estimate")
                } footer: {
                    Text("What the calls Apollo could price exactly would cost at the providers' published API list rates. Not a bill and not what a subscription costs: OpenAI says API prices do not estimate included Codex usage. A request without an estimate is not $0.")
                }
                if !report.chats.isEmpty {
                    Section("Chats") {
                        ForEach(report.chats) { chat in
                            row(title: chat.title ?? "Deleted chat", totals: chat.totals, detail: [chat.parentThreadId == nil ? nil : "Agent", plural(chat.totals.requests, "request"), price(chat.totals), estimate(chat.totals)])
                        }
                    }
                }
                if report.sources.count > 1 {
                    Section("Request Kinds") {
                        ForEach(report.sources) { source in
                            row(title: source.label, totals: source.totals, detail: [plural(source.totals.requests, "request"), price(source.totals)])
                        }
                    }
                }
                Section {
                    ForEach(report.days.reversed().prefix(Self.daysShown)) { day in
                        row(title: day.day, totals: day.totals, detail: [plural(day.totals.requests, "request"), price(day.totals), estimate(day.totals)])
                    }
                } header: {
                    Text("Days")
                } footer: {
                    Text(report.days.count > Self.daysShown
                        ? "UTC days, from each request's start time. The latest \(Self.daysShown) of \(report.days.count) are listed; all count above."
                        : "UTC days, from each request's start time.")
                }
            } else if let failure {
                Section { Text(failure).foregroundStyle(.secondary) }
            } else if shown != nil {
                Section { Text("No model requests recorded in this range.").foregroundStyle(.secondary) }
            } else {
                Section { HStack { Text("Checking…"); Spacer(); ProgressView() }.foregroundStyle(.secondary) }
            }
        }
        .navigationTitle("Analytics")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable { await load(range) }
        .task(id: range) { await load(range) }
    }

    private func row(title: String, totals: UsageAnalytics.Totals, detail: [String?]) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .firstTextBaseline) {
                Text(title)
                Spacer()
                Text(tokenCount(totals.tokens)).monospacedDigit()
            }
            Text(detail.compactMap { $0 }.joined(separator: " · "))
                .font(.footnote)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .combine)
    }

    /// Only the reply for the range still selected lands; a cancelled request is not an error.
    private func load(_ wanted: AnalyticsRange) async {
        do {
            let next: UsageAnalytics = try await store.call("usage/analytics", ["range": .string(wanted.rawValue)])
            guard !Task.isCancelled, wanted == range else { return }
            report = next
            failure = nil
        } catch {
            guard !Task.isCancelled, wanted == range else { return }
            report = nil
            failure = describe(error)
        }
    }
}

/// A reported price, with how many requests had one when not all did; nil when none reported a price.
private func price(_ t: UsageAnalytics.Totals) -> String? {
    guard let cost = t.costUsd else { return nil }
    return t.requestsWithoutCost > 0 ? "\(money(cost)) from \(t.requestsWithCost) of \(t.requests) priced" : "\(money(cost)) reported"
}

/// An estimate named for what it is (the likely charge on pay-per-use keys, else an API equivalent), with its coverage
/// when partial; nil when none was made.
private func estimate(_ t: UsageAnalytics.Totals) -> String? {
    guard let usd = t.apiEstimateUsd else { return nil }
    let n = t.requestsEstimated ?? 0
    let billedN = t.requestsBilledEstimated ?? 0
    let billed = t.billedEstimateUsd ?? 0
    let what = billedN == 0 ? "\(money(usd)) API-equivalent"
        : billedN == n ? "\(money(billed)) likely charge"
        : "\(money(billed)) likely charge + \(money(usd - billed)) API-equivalent"
    return n < t.requests ? "\(what) from \(n) of \(t.requests)" : what
}

/// Under the split: what each part covers, and the share priced of the requests that used tokens.
private func pricedNote(_ t: UsageAnalytics.Totals, priced: Int, billed: Int, equivalent: Int) -> String {
    var parts = ["\(priced.formatted()) of \(plural(t.requestsWithUsage, "request")) that used tokens priced: \(billed.formatted()) pay-per-use on your keys at their own rates, \(equivalent.formatted()) subscriptions at API list prices (not a bill)."]
    if t.requestsWithoutUsage > 0 { parts.append("\(t.requestsWithoutUsage.formatted()) used no tokens.") }
    if let recovered = t.requestsRecovered, recovered > 0 { parts.append("\(plural(recovered, "request")) recovered from logs.") }
    return parts.joined(separator: " ")
}

/// The estimate's coverage. A request without one is not $0.
private func estimateCoverage(_ t: UsageAnalytics.Totals) -> String {
    guard let n = t.requestsEstimated else { return "Not available from this core." }
    if n == 0 { return "No request could be priced exactly." }
    let missing = t.requests - n
    return missing > 0 ? "\(n.formatted()) of \(plural(t.requests, "request")) priced. \(missing.formatted()) not estimated, not $0." : "All \(plural(t.requests, "request")) priced."
}

private func plural(_ n: Int, _ word: String) -> String { "\(n.formatted()) \(word)\(n == 1 ? "" : "s")" }

private func share(_ part: Double, _ total: Double) -> String {
    guard total > 0, part > 0 else { return "0%" }
    let pct = min(100, part / total * 100)
    let one = (pct * 10).rounded() / 10
    return one >= 10 ? "\(Int(pct.rounded()))%" : String(format: "%.1f%%", one).replacingOccurrences(of: ".0%", with: "%")
}

/// Rounds once, so 99.996 never reads "$100.00", and a real price too small for 4 places is not "$0.0000".
private func money(_ value: Double) -> String {
    if value > 0, value < 0.00005 { return "<$0.0001" }
    let digits = value >= 1 ? 2.0 : 4.0
    let scale = pow(10, digits)
    let rounded = (value * scale).rounded() / scale
    if rounded >= 100 { return "$\(Int(value.rounded()).formatted())" }
    return String(format: rounded >= 1 ? "$%.2f" : "$%.4f", rounded)
}
