import Foundation

/// The model picker's rules without SwiftUI: which providers head the list and in what order, which of a provider's
/// models show (one per route variant unless every variant is asked for), what a typed search finds across every
/// provider, and the short facts each row carries. Only what the provider or the core's catalog reported is said.
struct ModelPickerCatalog {
    /// How a provider is paid for, as its heading says.
    enum Kind: String, Equatable, Sendable {
        case subscription
        case apiKey = "API key"
        /// A model server on the Apollo server's own computer.
        case local = "this Mac"
    }

    struct Group: Equatable, Identifiable {
        let provider: String
        let name: String
        let kind: Kind
        let models: [ModelInfo]
        var id: String { provider }
    }

    let models: [ModelInfo]
    let headings: ModelHeadings
    let selected: String?
    let defaultModel: String?

    init(models: [ModelInfo], catalog: [CatalogProvider], selected: String?, defaultModel: String? = nil) {
        self.models = models
        headings = ModelHeadings(catalog: catalog)
        self.selected = selected
        self.defaultModel = defaultModel
    }

    /// The selected model's heading, even before its provider lists any models.
    var home: String? {
        guard let selected, !selected.isEmpty else { return nil }
        return ModelHeadings.group(models.first { $0.id == selected }?.provider ?? selected.split(separator: "/").first.map(String.init))
    }

    /// Plans first, then local models, then the popular API providers, then the rest by name (web `providerOrder`).
    var providers: [String] {
        var ids = Set(models.compactMap { ModelHeadings.group($0.provider) })
        if let home { ids.insert(home) }
        let headings = self.headings
        return ProviderOrder.sorted(ids, isPlan: { headings.isSubscription($0) }, name: { providerName($0) })
    }

    func kind(_ provider: String) -> Kind {
        if headings.isSubscription(provider) { return .subscription }
        if ProviderOrder.local.contains(provider) { return .local }
        return .apiKey
    }

    func providerName(_ id: String?) -> String {
        let name = headings.name(id)
        guard name == id, let id else { return name }
        // A custom API is named by its models; an unnamed one still never shows its internal id.
        return models.first { $0.provider == id && $0.providerName != nil }?.providerName ?? (id.hasPrefix("custom-") ? "Custom API" : name)
    }

    /// The heading's short name: "Claude" for "Claude subscription", since the heading says the kind beside it.
    func shortName(_ id: String) -> String {
        let name = providerName(id)
        return name.hasSuffix(" subscription") ? String(name.dropLast(" subscription".count)) : name
    }

    static func label(_ model: ModelInfo) -> String { model.rowLabel ?? modelLabel(model.id) }

    /// A provider's models; unless `all`, one per `modelVariant` key: the selected one, else the plainest id (fewest
    /// route parameters, then shortest name, then catalog order). Subscriptions other than Cursor list each row as its
    /// own model, so only Cursor and API routes fold.
    func models(of group: String, all: Bool) -> [ModelInfo] {
        let mine = models.filter { ModelHeadings.group($0.provider) == group }
        var best: [String: (model: ModelInfo, weight: Int)] = [:]
        var keys: [String] = []
        for m in mine {
            let v = modelVariant(m.id)
            let key = all || (headings.isSubscription(m.provider) && m.provider != "cursor") ? m.id : v.key
            let weight = v.notes.count * 1000 + m.id.replacingOccurrences(of: #"\[[^\]]*\]$"#, with: "", options: .regularExpression).count
            if let prev = best[key], prev.model.id == selected || (m.id != selected && weight >= prev.weight) { continue }
            if best[key] == nil { keys.append(key) }
            best[key] = (m, weight)
        }
        // A merged list keeps each side together (pay-as-you-go, then Go), names sorted within it.
        let side = { (m: ModelInfo) in ModelHeadings.pickerGroups[m.provider ?? ""] == nil ? 0 : 1 }
        return keys.compactMap { best[$0]?.model }.sorted {
            side($0) != side($1) ? side($0) < side($1) : Self.label($0).localizedStandardCompare(Self.label($1)) == .orderedAscending
        }
    }

    /// Every provider's models under its heading; a typed query keeps each provider's matches, best first, and drops
    /// providers with none. Name, id, provider and tag words ("vision", "free", "1M") all match.
    func groups(query raw: String, variants: Bool) -> [Group] {
        let text = raw.trimmingCharacters(in: .whitespaces)
        let query = ModelQuery(text)
        return providers.compactMap { provider in
            let rows = models(of: provider, all: variants)
            let shown: [ModelInfo]
            if text.isEmpty {
                shown = rows
            } else {
                let name = providerName(provider)
                shown = rows
                    .map { (m: $0, score: query.score($0, label: Self.label($0), detail: searchDetail($0), providerName: name, plan: headings.isSubscription($0.provider))) }
                    .filter { $0.score > 0 }
                    .enumerated()
                    .sorted { $0.element.score != $1.element.score ? $0.element.score > $1.element.score : $0.offset < $1.offset }
                    .map(\.element.m)
            }
            return shown.isEmpty ? nil : Group(provider: provider, name: shortName(provider), kind: kind(provider), models: shown)
        }
    }

    /// How many more rows every variant would add, over all providers.
    func hiddenVariants() -> Int {
        providers.reduce(0) { $0 + models(of: $1, all: true).count - models(of: $1, all: false).count }
    }

    /// What search reads beyond the name: the vendor path, variant notes, the merged side and catalog name.
    func searchDetail(_ model: ModelInfo) -> String {
        let vendor = model.id.split(separator: "/").dropFirst().dropLast().joined(separator: "/")
        let source = model.provider.flatMap { ModelHeadings.rowSources[$0] }
        return ([source, vendor.isEmpty ? nil : vendor] + modelVariant(model.id).notes.map { Optional($0) }).compactMap { $0 }.joined(separator: " · ")
    }

    /// "1M context · reasoning · vision", then the list price for API keys ("$0.3 / $1.2 per 1M") when the catalog has
    /// one, "local" for a local model, then what tells route variants apart and whether it is the default.
    func tags(_ model: ModelInfo) -> [String] {
        let kind = kind(ModelHeadings.group(model.provider) ?? "")
        let facts = ModelFacts(model, plan: kind == .subscription)
        var tags: [String] = []
        if let context = facts.context, context > 0 { tags.append("\(tokenCount(context)) context") }
        if facts.reasoning { tags.append("reasoning") }
        if facts.vision { tags.append("vision") }
        if kind == .local { tags.append("local") }
        if kind == .apiKey, let price = facts.priceLabel { tags.append(price) }
        if let merged = model.provider, ModelHeadings.pickerGroups[merged] != nil || ModelHeadings.pickerGroups.values.contains(merged),
           let source = ModelHeadings.rowSources[merged] { tags.append(source) }
        tags += modelVariant(model.id).notes
        if model.id == defaultModel { tags.append("default") }
        return tags
    }
}

/// The effort control under the model list: the levels the model offers, in catalog order, with the short names the
/// segmented control fits.
enum EffortControl {
    static func shortLabel(_ level: ThinkingLevel) -> String {
        switch level {
        case .auto: "Auto"
        case .none: "Off"
        case .low: "Low"
        case .medium: "Medium"
        case .high: "High"
        case .xhigh: "XHigh"
        case .max: "Max"
        case .ultra: "Ultra"
        case .persistent: "Persist"
        }
    }

    /// What the chat's latest request did with Auto ("Auto · adaptive (≤ high)", "Auto → Medium"), only while the
    /// chat is on Auto and that request ran on `model`; nil when there is nothing recorded to say.
    static func caption(details: AgentRequestDetails?, effort: ThinkingLevel, model: String?) -> String? {
        guard effort == .auto, let details, details.autoEffort != nil, details.model == model else { return nil }
        return details.effortLabel
    }
}
