import Foundation

/// The provider accounts Apollo connects on the core. Each is served by one plugin's owner-only
/// `plugin/<pluginId>/auth/*` methods; its models are the `models/list` entries carrying its `provider` id. Claude,
/// ChatGPT, Cursor and Grok sign in to a subscription through the provider's own app on the core; OpenRouter, your own
/// OpenAI-compatible model server, OpenCode (pay-as-you-go or Go subscription) and fal take an API key, sent once
/// and never read back.
enum ProviderAccount: String, CaseIterable, Identifiable, Sendable {
    case claude, chatgpt, cursor, grok, antigravity, openrouter, opencode
    case opencodeGo = "opencode-go"
    case compatible, fal

    var id: String { rawValue }

    /// The accounts that unlock chat models, in the Model sheet's order.
    static let modelAccounts = allCases.filter { $0.modelProvider != nil }
    /// Rows to sign in with: OpenCode Go has no login of its own, it is the same OpenCode key.
    static let setupAccounts = modelAccounts.filter { $0 != .opencodeGo }

    var name: String {
        switch self {
        case .claude: "Claude"
        case .chatgpt: "ChatGPT"
        case .cursor: "Cursor"
        case .grok: "Grok"
        case .antigravity: "Antigravity"
        case .openrouter: "OpenRouter"
        case .opencode: "OpenCode"
        case .opencodeGo: "OpenCode Go"
        case .compatible: "Your Model Server"
        case .fal: "fal"
        }
    }

    var pluginId: String {
        switch self {
        case .claude: "claude-agent"
        case .chatgpt: "codex-agent"
        case .cursor: "cursor-agent"
        case .grok: "grok-agent"
        case .antigravity: "model-antigravity"
        case .openrouter, .opencode, .opencodeGo, .compatible: "model-openrouter"
        case .fal: "image-fal"
        }
    }

    /// `ModelInfo.provider` of the models this account unlocks; fal adds image generation, not models.
    var modelProvider: String? {
        switch self {
        case .claude: "claude"
        case .chatgpt: "codex"
        case .cursor: "cursor"
        case .grok: "grok"
        case .antigravity: "antigravity"
        case .openrouter: "openrouter"
        case .opencode: "opencode"
        case .opencodeGo: "opencode-go"
        case .compatible: "openai-compatible"
        case .fal: nil
        }
    }

    /// Connected with a write-only API key (`auth/key`); OpenCode Go uses its subscription key.
    var usesKey: Bool { self == .openrouter || self == .opencode || self == .opencodeGo || self == .compatible || self == .fal }

    /// Params every `auth/*` call carries: `model-openrouter` selects each account by `provider`.
    var authScope: [String: JSONValue] {
        switch self {
        case .opencode, .opencodeGo: ["provider": .string("opencode")]
        case .compatible: ["provider": .string("openai-compatible")]
        default: [:]
        }
    }

    /// The provider's own page for creating an API key.
    var keyPage: URL? {
        switch self {
        case .openrouter: URL(string: "https://openrouter.ai/settings/keys")
        case .fal: URL(string: "https://fal.ai/dashboard/keys")
        case .opencode, .opencodeGo: URL(string: "https://opencode.ai/auth")
        case .claude, .chatgpt, .cursor, .grok, .antigravity, .compatible: nil
        }
    }

    /// The provider's own sign-in hosts. Claude's Console login bills the API, so it is not one of them. Key providers
    /// have no sign-in page.
    private var signInHosts: Set<String> {
        switch self {
        case .claude: ["claude.com", "claude.ai"]
        case .chatgpt: ["auth.openai.com", "chatgpt.com"]
        case .cursor: ["cursor.com"]
        case .grok: ["accounts.x.ai", "auth.x.ai"]
        case .antigravity: ["accounts.google.com"]
        case .openrouter, .opencode, .opencodeGo, .compatible, .fal: []
        }
    }

    /// A flow's link, only when it is an https page on this provider's own sign-in hosts; nothing else is opened.
    func signInURL(_ text: String) -> URL? { trustedSignInURL(text, hosts: signInHosts) }

    /// What `flow` offers at `now`: its link only before the core's expiresAt by this device's clock, and only on
    /// this provider's own sign-in pages. Otherwise nothing in it is offered, its code included; only a fresh start
    /// or a cancel.
    func signInLink(_ flow: ProviderAuthState.Flow, at now: Date) -> SignInLink {
        guard now < flow.expires else { return .expired }
        return signInURL(flow.url).map(SignInLink.open) ?? .untrusted
    }
}

/// `text` as a URL only when it is an https page on exactly one of `hosts`, with no credentials and no port.
func trustedSignInURL(_ text: String, hosts: Set<String>) -> URL? {
    guard let url = URL(string: text), url.scheme?.lowercased() == "https",
          let host = url.host(percentEncoded: true)?.lowercased(), hosts.contains(host),
          url.user(percentEncoded: true) == nil, url.password(percentEncoded: true) == nil, url.port == nil
    else { return nil }
    return url
}

/// Claude Design & artifacts' one sign-in. It brings no models, so it is not a `ProviderAccount`. Claude chats reach
/// Claude Design and artifacts through Claude Code's own tools, signed in with `plugin/claude-agent/design/*`; other
/// models reach artifacts through Apollo's artifact tool, which needs no sign-in here. It answers with a
/// `ProviderAuthState` and a code flow: open Claude's page, then paste the code it shows, sent once and kept nowhere
/// in the app.
enum DesignConnection: String, CaseIterable, Identifiable, Sendable {
    case claudeChats = "claude-chats"

    var id: String { rawValue }

    var title: String { "Claude chats" }

    var pluginId: String { "claude-agent" }

    /// The owner-only method for `call`, or nil when there is none: Claude Code's sign-in has no sign-out of its own
    /// (access is revoked on Claude's side) and takes no key.
    func method(_ call: ProviderAuthCall) -> String? {
        switch call {
        case .key, .logout: nil
        default: "plugin/claude-agent/design/\(call.name)"
        }
    }

    /// Claude's own sign-in pages; nothing else opens.
    static let signInHosts: Set<String> = ["claude.ai", "claude.com", "platform.claude.com"]

    func signInURL(_ text: String) -> URL? { trustedSignInURL(text, hosts: Self.signInHosts) }

    /// What `flow` offers at `now`: its link only before the core's expiresAt and only on Claude's own pages.
    func signInLink(_ flow: ProviderAuthState.Flow, at now: Date) -> SignInLink {
        guard now < flow.expires else { return .expired }
        return signInURL(flow.url).map(SignInLink.open) ?? .untrusted
    }

    /// Shown under the section while nothing more specific applies.
    var blurb: String { "Lets Claude chats use Claude Design and artifacts with Claude Code's own sign-in." }

    /// The standalone Claude Design site and its MCP connection close on December 14, 2026; their notes show through
    /// that day, in the phone's time zone.
    static let standaloneEnds = DateComponents(calendar: .current, year: 2026, month: 12, day: 15).date!

    static func standaloneOpen(at now: Date = .now) -> Bool { now < standaloneEnds }

    /// Where Claude chats' access ends: Claude Design's own settings until it closes, then Claude's settings.
    static func revokeNote(at now: Date = .now) -> String {
        standaloneOpen(at: now)
            ? "To revoke this access, use claude.ai/design/settings until December 14, 2026, then Claude's settings."
            : "To revoke this access, use Claude's settings."
    }

    static let footer = "Claude chats use Claude Code's own Claude Design and artifacts sign-in. Other models reach artifacts through Apollo's artifact tool, not this sign-in."

    /// Shown only while `standaloneOpen`.
    static let closingNote = "The standalone Claude Design site and its connection close on December 14, 2026."
}

/// A pasted sign-in code, held only until it is sent. Taking it empties the field whether or not it goes out, and a
/// code for a flow no longer offered is dropped.
struct SignInCodeField: Equatable {
    var text = ""

    var hasCode: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    mutating func take(offered: Bool) -> String? {
        let code = text.trimmingCharacters(in: .whitespacesAndNewlines)
        text = ""
        return offered && !code.isEmpty ? code : nil
    }
}

/// One more API-key provider from `model-openrouter`'s catalog (`plugin/model-openrouter/catalog/list`, owner only):
/// Groq, Mistral, the OpenAI API, a Z.AI coding plan and so on. Each is its own key account on that plugin, selected
/// by `params.provider` = `id` on the same `auth/*` calls as OpenCode; its models arrive through `models/list` with
/// `provider` = `id`, once its key is saved. Like every key, it is sent once and never read back.
struct CatalogProvider: Identifiable, Hashable, Sendable {
    let id: String
    let name: String
    /// A subscription plan reached with a key (a coding plan, a token plan), listed with the subscriptions.
    let plan: Bool
    /// The provider's own https page for making a key, if the catalog names one.
    let keyPage: URL?
    /// How many models the catalog lists for it; a live key decides which of them it may run.
    let models: Int?

    static let pluginId = "model-openrouter"

    /// Ids a catalog row may never take: the built-in accounts and the model headings, so no row shares their key or
    /// their models.
    static let reserved: Set<String> = Set(ProviderAccount.allCases.flatMap { [$0.rawValue, $0.modelProvider].compactMap { $0 } })
        .union(ModelHeadings.builtIn.map(\.id))

    /// A row exactly as web's `setCatalog` keeps it, or nil: an id of 1–64 lowercase letters, digits, dots and dashes
    /// starting with a letter or digit and no built-in's, a name (trimmed, at most 80 characters), and a key page only
    /// when it is https.
    init?(id: String, name: String, plan: Bool, keyUrl: String?, models: Int?) {
        let bytes = Array(id.utf8)
        func alnum(_ b: UInt8) -> Bool { (UInt8(ascii: "a")...UInt8(ascii: "z")).contains(b) || (UInt8(ascii: "0")...UInt8(ascii: "9")).contains(b) }
        guard (1...64).contains(bytes.count), alnum(bytes[0]),
              bytes.allSatisfy({ alnum($0) || $0 == UInt8(ascii: ".") || $0 == UInt8(ascii: "-") }),
              !Self.reserved.contains(id)
        else { return nil }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        self.id = id
        self.name = String(trimmed.prefix(80))
        self.plan = plan
        keyPage = keyUrl.flatMap(Self.httpsPage)
        self.models = models.flatMap { $0 >= 0 ? $0 : nil }
    }

    /// Only an https page with a host and no credentials opens.
    private static func httpsPage(_ text: String) -> URL? {
        guard text.hasPrefix("https://"), let url = URL(string: text), url.scheme == "https",
              let host = url.host(percentEncoded: true), !host.isEmpty,
              url.user(percentEncoded: true) == nil, url.password(percentEncoded: true) == nil
        else { return nil }
        return url
    }

    /// Params every `auth/*` call carries: exactly this provider's key account.
    var authScope: [String: JSONValue] { ["provider": .string(id)] }

    /// Shown before a key is saved, so what it costs is known first.
    var blurb: String {
        let billing = plan
            ? "Uses your \(name) plan with its API key. Get the key from your plan's account; it is saved separately from every other provider's key."
            : "Adds \(name) models with a \(name) API key. It isn't a subscription: \(name) charges your account there for what you use."
        guard let models, models > 0 else { return billing }
        return "\(billing) Up to \(models) \(models == 1 ? "model appears" : "models appear") once the key is saved; your account decides which ones it can run."
    }

    var signOutTitle: String { "Remove your \(name) key?" }

    var signOutWarning: String {
        "Apollo deletes only the \(name) key saved on your server, and its models leave until you add one again. Other providers' keys stay. This does not \(plan ? "cancel your plan or " : "")revoke the key at \(name)."
    }
}

/// `catalog/list`'s answer, row by row: a malformed row, a reserved id or a repeated one is dropped, never guessed;
/// an answer without a `providers` list reads as none.
struct CatalogList: Decodable, Sendable {
    let providers: [CatalogProvider]

    private enum Keys: String, CodingKey { case providers }

    /// Decoding a row never fails, so one bad row cannot drop the rest.
    private struct Row: Decodable {
        let provider: CatalogProvider?
        private enum Keys: String, CodingKey { case id, name, plan, keyUrl, models }
        init(from decoder: any Decoder) {
            guard let c = try? decoder.container(keyedBy: Keys.self),
                  let id = try? c.decode(String.self, forKey: .id), let name = try? c.decode(String.self, forKey: .name)
            else { provider = nil; return }
            provider = CatalogProvider(id: id, name: name, plan: (try? c.decode(Bool.self, forKey: .plan)) == true,
                                       keyUrl: try? c.decode(String.self, forKey: .keyUrl), models: try? c.decode(Int.self, forKey: .models))
        }
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        var seen: Set<String> = []
        providers = ((try? c.decode([Row].self, forKey: .providers)) ?? []).compactMap(\.provider).filter { seen.insert($0.id).inserted }
    }
}

/// The More Providers row's value: how many catalog providers list models now (only a saved key brings them), else
/// how many there are.
func catalogSummary(_ catalog: [CatalogProvider], models: [ModelInfo]) -> String {
    let listing = Set(models.compactMap(\.provider))
    let inUse = catalog.filter { listing.contains($0.id) }.count
    return inUse > 0 ? "\(inUse) of \(catalog.count) set up" : "\(catalog.count) available"
}

/// The Model sheet's provider headings by `ModelInfo.provider` (web `MODEL_GROUPS` and `registerProviderGroups`):
/// the built-in ones first, then the catalog's in its order under their own names, then any other provider by id. A
/// catalog plan sorts with the subscriptions.
struct ModelHeadings: Sendable {
    static let builtIn: [(id: String, name: String)] = [
        ("codex", "ChatGPT subscription"), ("claude", "Claude subscription"), ("cursor", "Cursor subscription"),
        ("grok", "Grok / X subscription"), ("antigravity", "Antigravity subscription"), ("opencode-go", "OpenCode Go subscription"),
        ("anthropic", "Claude API (billed separately)"), ("openrouter", "OpenRouter"), ("opencode", "OpenCode"), ("litellm", "LiteLLM"),
        ("openai-compatible", "Your model server"),
    ]
    static let builtInSubscriptions: Set<String> = ["codex", "claude", "cursor", "grok", "antigravity", "opencode-go"]

    /// One OpenCode key brings both catalogs, so the chooser lists them as one OpenCode provider (web `PICKER_GROUP`).
    static let pickerGroups: [String: String] = ["opencode-go": "opencode"]
    /// How a merged list names each row's side (web `ROW_SOURCE`).
    static let rowSources: [String: String] = ["opencode": "OpenCode pay-as-you-go", "opencode-go": "OpenCode Go plan"]
    static func group(_ id: String?) -> String? { id.map { pickerGroups[$0] ?? $0 } }

    let catalog: [CatalogProvider]

    func name(_ id: String?) -> String {
        guard let id else { return "" }
        return Self.builtIn.first { $0.id == id }?.name ?? catalog.first { $0.id == id }?.name ?? id
    }

    func isSubscription(_ id: String?) -> Bool {
        guard let id else { return false }
        return Self.builtInSubscriptions.contains(id) || catalog.contains { $0.id == id && $0.plan }
    }

    /// `ids` in heading order.
    func ordered(_ ids: Set<String>) -> [String] {
        let known = Self.builtIn.map(\.id) + catalog.map(\.id)
        return known.filter(ids.contains) + ids.subtracting(known).sorted()
    }
}

/// Why `text` can't be a model server address, or nil when it can: https, or http only on the Apollo server's own
/// computer, with no credentials, query or fragment in it (a key goes in the key field).
func modelServerAddressProblem(_ text: String) -> String? {
    let problem = "Use an https address, or http for a model server on the Apollo server's own computer (localhost). Put a key in the key field, not the address."
    guard let url = URL(string: text), let scheme = url.scheme?.lowercased(), let host = url.host(percentEncoded: true)?.lowercased(),
          url.user(percentEncoded: true) == nil, url.password(percentEncoded: true) == nil, url.query(percentEncoded: true) == nil,
          url.fragment(percentEncoded: true) == nil
    else { return problem }
    return scheme == "https" || (scheme == "http" && ["localhost", "127.0.0.1", "[::1]", "::1"].contains(host)) ? nil : problem
}

/// `settings/get` and `settings/update`, reduced to what the provider and plugin screens edit: each plugin's settings
/// (the core leaves secret-named keys out) and the plugins it runs now.
struct PluginSettingsSnapshot: Decodable, Sendable {
    struct Settings: Decodable, Sendable {
        let pluginSettings: [String: [String: JSONValue]]
    }
    let settings: Settings
    let plugins: [PluginSummary]?
}

extension ApolloStore {
    /// Rewrites one plugin's settings from what the core has now; the core keeps the secrets it left out and restarts
    /// that plugin with the result (`session_busy` while a chat runs a turn).
    @discardableResult
    func updatePluginSettings(_ pluginId: String, _ change: ([String: JSONValue]) throws -> [String: JSONValue]) async throws -> PluginSettingsSnapshot {
        let current: PluginSettingsSnapshot = try await call("settings/get")
        let next = try change(current.settings.pluginSettings[pluginId] ?? [:])
        return try await call("settings/update", ["patch": .object(["pluginSettings": .object([pluginId: .object(next)])])])
    }
}

/// A provider's plan id in words: ids Claude Code and Codex report by their names ("max" reads "Max", "prolite"
/// "Pro Lite"), any other title-cased word by word ("self_serve_business_usage_based" reads "Self Serve Business Usage
/// Based").
func planLabel(_ plan: String) -> String {
    if let known = knownPlans[plan.lowercased()] { return known }
    return plan.split(separator: "_").map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined(separator: " ")
}

private let knownPlans: [String: String] = [
    "free": "Free", "go": "Go", "plus": "Plus", "pro": "Pro", "prolite": "Pro Lite", "max": "Max",
    "team": "Team", "business": "Business", "enterprise": "Enterprise", "edu": "Edu", "unknown": "Unknown",
]

/// How far a pending sign-in can go on this device.
enum SignInLink: Equatable {
    /// The provider's own sign-in page, before the flow's expiry.
    case open(URL)
    /// Past the core's expiresAt. The core may still call the flow pending; its link and code no longer work.
    case expired
    /// Not an https page on the provider's own sign-in hosts.
    case untrusted
}

/// One owner-only `plugin/<pluginId>/auth/<name>` call; each answers with the account's `ProviderAuthState`.
enum ProviderAuthCall: Sendable {
    case status, start, logout
    /// Cancels exactly this flow; the core leaves any other one alone.
    case cancel(flowId: String)
    /// Claude's code flow: the code its page showed, for exactly this flow, sent once and kept nowhere in the app.
    case code(flowId: String, code: String)
    /// A key provider's API key, sent once and kept nowhere in the app; the core never sends it back.
    case key(String)

    var name: String {
        switch self {
        case .status: "status"
        case .start: "start"
        case .logout: "logout"
        case .cancel: "cancel"
        case .code: "code"
        case .key: "key"
        }
    }

    var params: [String: JSONValue] {
        switch self {
        case .status, .start, .logout: [:]
        case .cancel(let flowId): ["id": .string(flowId)]
        case .code(let flowId, let code): ["id": .string(flowId), "code": .string(code)]
        case .key(let key): ["key": .string(key)]
        }
    }
}
