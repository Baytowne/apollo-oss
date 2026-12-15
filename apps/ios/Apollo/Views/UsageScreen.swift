import SwiftUI

/// One account's usage, as `plugin/<id>/usage` reported it. Missing fields stay absent; nothing is estimated.
struct UsageReport: Decodable, Equatable, Sendable {
    struct Window: Decodable, Equatable, Sendable, Identifiable {
        let id: String
        let label: String
        let scope: String?
        let resetsAt: Double?
        let usedFraction: Double
        let used: Double?
        let limit: Double?
        let unit: String?
        let status: String

        var exhausted: Bool { status == "exhausted" || usedFraction >= 1 }
    }

    struct Reset: Decodable, Equatable, Sendable, Identifiable {
        let id: String
        let label: String
        let usable: Int
        let saved: Int?
        let note: String?
    }

    /// What the provider says is left. `label` is the provider plugin's own complete wording and wins; the numbers
    /// are only a fallback for a core that sends no label. Every field is optional so a newer or older core decodes.
    struct Balance: Decodable, Equatable, Sendable {
        /// One currency as reported. Currencies are never summed or converted.
        struct Amount: Decodable, Equatable, Sendable {
            let currency: String
            let available: Double
            let granted: Double?
            let toppedUp: Double?
        }
        let usd: Double?
        let credits: Double?
        /// ChatGPT's dollar value of its credits at list price: an estimate, never a reported balance.
        let usdEstimate: Double?
        let amounts: [Amount]?
        /// The provider's own verdict on whether the balance covers API calls.
        let usable: Bool?
        let label: String?

        init(usd: Double? = nil, credits: Double? = nil, usdEstimate: Double? = nil, amounts: [Amount]? = nil, usable: Bool? = nil, label: String? = nil) {
            self.usd = usd
            self.credits = credits
            self.usdEstimate = usdEstimate
            self.amounts = amounts
            self.usable = usable
            self.label = label
        }
    }

    /// Why a report has numbers or none (`ok`, `unsupported`, `disconnected`, `error`). Absent from older plugins,
    /// which say only `error`.
    enum Status: String, Sendable {
        case ok, unsupported, disconnected, error
    }

    let provider: String
    let account: String?
    let plan: String?
    let windows: [Window]
    let resets: [Reset]
    let balance: Balance?
    /// Epoch milliseconds the provider answered.
    let fetchedAt: Double
    let error: String?
    /// Nil from an older plugin, or a status this app doesn't know (read as an error).
    let status: Status?

    private enum Keys: String, CodingKey { case provider, account, plan, windows, resets, balance, fetchedAt, error, status }

    init(provider: String, account: String? = nil, plan: String? = nil, windows: [Window] = [], resets: [Reset] = [],
         balance: Balance? = nil, fetchedAt: Double, error: String? = nil, status: Status? = nil) {
        self.provider = provider
        self.account = account
        self.plan = plan
        self.windows = windows
        self.resets = resets
        self.balance = balance
        self.fetchedAt = fetchedAt
        self.error = error
        self.status = status
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        provider = try c.decodeIfPresent(String.self, forKey: .provider) ?? ""
        account = try c.decodeIfPresent(String.self, forKey: .account)
        plan = try c.decodeIfPresent(String.self, forKey: .plan)
        windows = try c.decodeIfPresent([Window].self, forKey: .windows) ?? []
        resets = try c.decodeIfPresent([Reset].self, forKey: .resets) ?? []
        balance = try c.decodeIfPresent(Balance.self, forKey: .balance)
        fetchedAt = try c.decodeIfPresent(Double.self, forKey: .fetchedAt) ?? Date().timeIntervalSince1970 * 1000
        error = try c.decodeIfPresent(String.self, forKey: .error)
        status = try c.decodeIfPresent(String.self, forKey: .status).map { Status(rawValue: $0) ?? .error }
    }

    private var errorText: String? {
        guard let error, !error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        return error
    }

    /// The read failed or found no account: `disconnected` and `error` always, and an older plugin's report holding
    /// nothing but why.
    var isFailure: Bool {
        switch status {
        case .disconnected?, .error?: return true
        case .ok?, .unsupported?: return false
        case nil: return errorText != nil && windows.isEmpty && resets.isEmpty && balance == nil
        }
    }

    /// Why this read failed, in words that say what to do.
    func failureText(_ name: String) -> String {
        if status == .disconnected { return errorText.map { "\($0) Reconnect it in Settings." } ?? "\(name) isn't connected. Reconnect it in Settings." }
        return errorText ?? "Couldn't read \(name) usage. Try again."
    }
}

struct UsageRedeemResult: Decodable, Sendable {
    let ok: Bool
    let message: String
}

// MARK: - Connected accounts

/// One connected account on the Usage screen: a built-in provider or a catalog key, grouped by how it bills.
struct UsageAccount: Identifiable, Equatable, Sendable {
    enum Billing: Equatable, Sendable { case subscription, payAsYouGo }

    /// The provider's usage read, when Apollo has one for it.
    struct Read: Equatable, Sendable {
        let pluginId: String
        let params: [String: JSONValue]
        /// The `provider` the report must name. An older `model-openrouter` answers every provider with OpenRouter's
        /// credit, so a report naming another provider is never shown under this one.
        var expects: String?
        var method: String { "plugin/\(pluginId)/usage" }
        var redeemMethod: String { "plugin/\(pluginId)/usage/redeem" }
    }

    /// `ProviderAccount.rawValue`, `catalog:<id>` for a catalog provider, or `custom:<id>` for a custom API.
    let id: String
    let name: String
    let billing: Billing
    /// Nil when the provider has no usage read in Apollo: shown, never guessed and never read through another account.
    let read: Read?
    /// What the sign-in itself vouches for, before any usage read.
    let account: String?
    let plan: String?
    /// The credential is saved but the provider refuses it now: no read is attempted.
    let attention: String?
}

/// The usage read each built-in account has. `model-openrouter/usage` reads exactly the `provider` it is asked for
/// (an unsupported one says so) and must name it back. Cursor and Antigravity have no usage method.
func usageRead(_ provider: ProviderAccount) -> UsageAccount.Read? {
    switch provider {
    case .claude, .chatgpt, .grok, .fal: UsageAccount.Read(pluginId: provider.pluginId, params: [:])
    case .openrouter, .opencode, .opencodeGo, .compatible:
        provider.modelProvider.map { usageRead(openRouterProvider: $0) }
    case .cursor, .antigravity: nil
    }
}

/// One of `model-openrouter`'s accounts, a catalog provider included.
func usageRead(openRouterProvider id: String) -> UsageAccount.Read {
    UsageAccount.Read(pluginId: CatalogProvider.pluginId, params: ["provider": .string(id)], expects: id)
}

/// One custom API from `plugin/model-litellm/connections/list`. Listed only; it has no usage read and its key is
/// never sent back (only whether one is saved).
struct CustomAPI: Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let host: String?
}

/// `connections/list`'s answer, row by row: a row without an id and name is dropped.
struct CustomAPIList: Decodable, Sendable {
    let connections: [CustomAPI]

    private enum Keys: String, CodingKey { case connections }
    private struct Row: Decodable {
        let api: CustomAPI?
        private enum Keys: String, CodingKey { case id, name, baseUrl }
        init(from decoder: any Decoder) {
            guard let c = try? decoder.container(keyedBy: Keys.self), let id = try? c.decode(String.self, forKey: .id),
                  let name = try? c.decode(String.self, forKey: .name), !id.isEmpty,
                  !name.trimmingCharacters(in: .whitespaces).isEmpty
            else { api = nil; return }
            let host = (try? c.decode(String.self, forKey: .baseUrl)).flatMap { URL(string: $0)?.host() }
            api = CustomAPI(id: id, name: name.trimmingCharacters(in: .whitespaces), host: host)
        }
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        var seen: Set<String> = []
        connections = ((try? c.decode([Row].self, forKey: .connections)) ?? []).compactMap(\.api).filter { seen.insert($0.id).inserted }
    }
}

/// Which built-in accounts bill as a subscription; the rest are pay-as-you-go keys.
func usageBilling(_ provider: ProviderAccount) -> UsageAccount.Billing {
    switch provider {
    case .claude, .chatgpt, .cursor, .grok, .antigravity, .opencodeGo: .subscription
    case .openrouter, .opencode, .compatible, .fal: .payAsYouGo
    }
}

/// The connected accounts, from the core's own auth status and saved custom APIs only, never inferred from a balance:
/// subscriptions first (built-ins in Settings order, then catalog plans), then pay-as-you-go by name. A saved
/// credential the provider now refuses stays listed with what to do. OpenCode Go has no sign-in of its own; it is
/// listed while the OpenCode key is. A keyless model server counts while it lists models.
func usageAccounts(auth: [ProviderAccount: ProviderAuthState], catalog: [CatalogProvider],
                   catalogAuth: [String: ProviderAuthState], modelProviders: Set<String>, custom: [CustomAPI] = []) -> [UsageAccount] {
    func attention(_ state: ProviderAuthState, keyed: Bool) -> String? {
        state.phase == .needsReauth ? (keyed ? "Key rejected. Replace it in Settings." : "Sign in again in Settings.") : nil
    }
    func listed(_ state: ProviderAuthState?) -> Bool { state?.phase == .connected || state?.phase == .needsReauth }

    var accounts: [UsageAccount] = []
    for provider in ProviderAccount.allCases {
        let state = provider == .opencodeGo ? auth[.opencode] : auth[provider]
        let keylessServer = provider == .compatible && modelProviders.contains("openai-compatible")
        guard listed(state) || keylessServer else { continue }
        let refused = state.flatMap { attention($0, keyed: provider.usesKey) }
        accounts.append(UsageAccount(
            id: provider.rawValue, name: provider.name, billing: usageBilling(provider),
            read: refused == nil ? usageRead(provider) : nil,
            account: provider == .opencodeGo ? nil : state?.account?.label,
            plan: provider == .opencodeGo ? nil : state?.account?.plan.map(planLabel),
            attention: refused))
    }
    for provider in catalog {
        guard let state = catalogAuth[provider.id], listed(state) else { continue }
        accounts.append(UsageAccount(
            id: "catalog:\(provider.id)", name: provider.name, billing: provider.plan ? .subscription : .payAsYouGo,
            read: state.phase == .connected ? usageRead(openRouterProvider: provider.id) : nil,
            account: state.account?.label, plan: state.account?.plan.map(planLabel),
            attention: attention(state, keyed: true)))
    }
    // The legacy model server can also appear as a custom API; it is listed once.
    let compatibleListed = accounts.contains { $0.id == ProviderAccount.compatible.rawValue }
    for api in custom where !(compatibleListed && api.id == "openai-compatible") {
        accounts.append(UsageAccount(id: "custom:\(api.id)", name: api.name, billing: .payAsYouGo, read: nil,
                                     account: api.host, plan: "Custom API", attention: nil))
    }
    let payg = accounts.filter { $0.billing == .payAsYouGo }
        .sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    return accounts.filter { $0.billing == .subscription } + payg
}

/// One account's readings on this screen. A failed read keeps the last good report and says when it was taken.
struct UsageEntry: Equatable, Sendable {
    /// The last report the provider answered with data.
    var report: UsageReport?
    /// Why the latest read failed; nil after a good one.
    var failure: String?
    /// The latest read found no saved key or sign-in.
    var disconnected = false
    /// The provider is connected but offers no usage read Apollo implements.
    var unsupported = false
    var loading = false
    /// The provider's reply to the last reset spent here.
    var notice: String?

    /// Shows `report`'s data while the latest read failed.
    var isStale: Bool { failure != nil && report != nil }

    /// A finished read for `name`: a report with data replaces the last one; a failure, thrown or reported, keeps
    /// it. An unsupported answer is no reading at all, so nothing older shows under it.
    func finishing(_ reading: UsageReport?, failure thrown: String?, name: String = "this provider") -> UsageEntry {
        var next = self
        next.loading = false
        next.disconnected = reading?.status == .disconnected
        next.unsupported = reading?.status == .unsupported
        if next.unsupported {
            next.report = nil
            next.failure = nil
        } else if let reading, !reading.isFailure {
            next.report = reading
            next.failure = nil
        } else {
            next.failure = reading?.failureText(name) ?? thrown ?? "Couldn't read \(name) usage. Try again."
        }
        return next
    }

    /// `reading` as `read` may show it: a report naming another provider is an older core's OpenRouter fallback,
    /// so this account reads as unsupported instead.
    static func checked(_ reading: UsageReport, for read: UsageAccount.Read) -> UsageReport {
        guard let expects = read.expects, reading.provider != expects else { return reading }
        return UsageReport(provider: expects, fetchedAt: reading.fetchedAt, status: .unsupported)
    }
}

/// When a stale report was taken: the time today, else the date and time.
func usageTimestamp(_ fetchedAt: Double, now: Date = .now, calendar: Calendar = .current) -> String {
    let date = Date(timeIntervalSince1970: fetchedAt / 1000)
    return calendar.isDate(date, inSameDayAs: now)
        ? date.formatted(date: .omitted, time: .shortened)
        : date.formatted(date: .abbreviated, time: .shortened)
}

/// A balance in the provider's words. A reported zero reads as zero; only an absent balance reads "Not provided".
/// Several currencies are listed side by side, never summed.
func balanceText(_ balance: UsageReport.Balance?) -> String {
    guard let balance else { return "Not provided" }
    if let label = balance.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
    let amounts = (balance.amounts ?? []).filter { $0.available.isFinite && !$0.currency.isEmpty }
    if !amounts.isEmpty {
        return amounts.map { $0.available.formatted(.currency(code: $0.currency)) }.joined(separator: " · ") + " left"
    }
    if let usd = balance.usd, usd.isFinite { return usd.formatted(.currency(code: "USD")) + " left" }
    if let credits = balance.credits, credits.isFinite { return "\(credits.formatted(.number.precision(.fractionLength(0)))) credits" }
    return "Not provided"
}

/// A window's remaining allowance: counted when the provider counts, else the share left.
func usageWindowValue(_ window: UsageReport.Window) -> String {
    if window.status == "exhausted" { return "Used up" }
    if let unit = window.unit, unit != "percent", let used = window.used, let limit = window.limit {
        if unit == "usd" { return "\(used.formatted(.currency(code: "USD"))) of \(limit.formatted(.currency(code: "USD")))" }
        return "\(Int(used)) of \(Int(limit))"
    }
    let left = max(0, min(1, 1 - window.usedFraction))
    return "\(Int((left * 100).rounded(.down)))% left"
}

/// Credits the account already holds, as the provider reported them: a finite count above zero that it did not call
/// unusable. Zero, unlimited, missing or unreadable credits are nil; nothing is estimated or spent here.
func existingCredits(_ report: UsageReport) -> Double? {
    guard let balance = report.balance, balance.usable != false, let credits = balance.credits, credits.isFinite, credits > 0 else { return nil }
    return credits
}

/// The line for a used-up window. A plan window with credits the account already holds is past its plan allowance,
/// not out of usage; a model-scoped window keeps its own wording.
func exhaustedText(_ window: UsageReport.Window, credits: Double?, stale: Bool = false) -> String {
    if let scope = window.scope { return "\(scope) is out of usage" }
    guard let credits else { return "Out of usage · \(window.label)" }
    let count = credits.formatted(.number.precision(.fractionLength(0...(credits < 1 ? 2 : 0))))
    return "Plan allowance used up · \(window.label) · \(count) existing credits \(stale ? "at last check" : "left")"
}

/// A reset's count in words: how many can be spent now, and how many are saved when that differs.
func resetCount(_ reset: UsageReport.Reset) -> String {
    if let saved = reset.saved, saved != reset.usable { return "\(reset.usable) of \(saved) usable" }
    return "\(reset.usable) usable"
}

// MARK: - Screen

/// Settings → Usage. Only accounts the core says are connected, as subscriptions and pay-as-you-go. Each provider
/// reports its own limits and balance; nothing is estimated, and an account Apollo can't read says so. A failed read
/// keeps the last reading with its time. Spending a saved reset asks first. Apollo's own recorded spend is Analytics.
struct UsageScreen: View {
    @Environment(ApolloStore.self) private var store
    @State private var entries: [String: UsageEntry] = [:]
    /// Accounts whose status check failed this time.
    @State private var unchecked: [String] = []
    /// Status checks have answered at least once on this screen.
    @State private var checked = false
    @State private var redeeming: String?
    @State private var confirming: PendingReset?
    @State private var failure: String?
    /// Saved custom APIs; empty on a core without them.
    @State private var custom: [CustomAPI] = []
    /// When the last full refresh finished on this screen.
    @State private var refreshedAt: Date?
    @State private var refreshing = false

    private struct PendingReset: Identifiable {
        let account: UsageAccount
        let read: UsageAccount.Read
        let reset: UsageReport.Reset
        var id: String { "\(account.id)/\(reset.id)" }
    }

    private var accounts: [UsageAccount] {
        usageAccounts(auth: store.providerAuth, catalog: store.catalogProviders, catalogAuth: store.catalogAuth,
                      modelProviders: Set(store.models.compactMap(\.provider)), custom: custom)
    }

    var body: some View {
        let accounts = accounts
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                if !unchecked.isEmpty {
                    VStack(alignment: .leading, spacing: 8) {
                        ErrorLine(message: "Couldn't check \(unchecked.formatted(.list(type: .and))).")
                        Button("Check Again") { Task { await load() } }
                            .font(.subheadline.weight(.semibold))
                            .frame(minHeight: 44)
                            .accessibilityIdentifier("usage.recheck")
                    }
                    .usageCard()
                }
                if accounts.isEmpty {
                    Group {
                        if checked {
                            Text(unchecked.isEmpty ? "No connected accounts. Sign in to a subscription or save an API key in Settings, then pull down to check again." : "No connected accounts found yet.")
                                .font(.subheadline)
                                .foregroundStyle(Palette.secondary)
                        } else {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Checking accounts…").foregroundStyle(Palette.secondary)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .usageCard()
                }
                group("Subscriptions", accounts.filter { $0.billing == .subscription },
                      footer: "Plan limits each provider reports for the account signed in on your Apollo server.")
                group("Pay as you go", accounts.filter { $0.billing == .payAsYouGo },
                      footer: "Balances as each provider reports them for the saved key. Nothing is estimated.")
                UsageSectionTitle(title: "Apollo")
                NavigationLink {
                    AnalyticsScreen()
                } label: {
                    HStack {
                        Text("Apollo Spend").font(.body.weight(.medium)).foregroundStyle(Palette.primary)
                        Spacer()
                        Text("Analytics").font(.subheadline).foregroundStyle(Palette.secondary)
                        Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(Palette.secondary)
                    }
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .usageCard(vertical: 2)
                .accessibilityIdentifier("usage.analytics")
                Text("Balances here come from each provider's account. What Apollo itself recorded, tokens and reported cost by model, is in Analytics.")
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                    .padding(.horizontal, 4)
            }
            .padding(.horizontal, 16)
            .padding(.top, 4)
            .padding(.bottom, 24)
        }
        .background(Palette.canvas.ignoresSafeArea())
        .navigationTitle("Usage")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text("Usage").font(.headline).foregroundStyle(Palette.primary)
                    if let refreshedAt {
                        Text("Refreshed \(usageTimestamp(refreshedAt.timeIntervalSince1970 * 1000))")
                            .font(.caption)
                            .foregroundStyle(Palette.secondary)
                    }
                }
                .accessibilityElement(children: .combine)
            }
            ToolbarItem(placement: .primaryAction) {
                Button("Refresh", systemImage: "arrow.clockwise") { Task { await load(models: true) } }
                    .disabled(refreshing)
                    .accessibilityIdentifier("usage.refresh")
            }
        }
        .refreshable { await load(models: true) }
        // On open, and again after every reconnect.
        .task(id: store.attachCount) { await load() }
        // Each card's provider mark, each provider asked about once per server.
        .task(id: accounts.map(\.id)) { await store.loadLogos(accounts.map(usageMarkId)) }
        .alert("Spend a saved reset?", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
               presenting: confirming) { pending in
            Button("Spend 1 Reset") { Task { await redeem(pending) } }
            Button("Cancel", role: .cancel) {}
        } message: { pending in
            Text("\(pending.account.name) spends one \(pending.reset.label.lowercased()) (\(resetCount(pending.reset))). Apollo can't give it back.")
        }
        .alert("Reset not spent", isPresented: Binding(get: { failure != nil }, set: { if !$0 { failure = nil } })) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(failure ?? "")
        }
    }

    /// Subscriptions as one card each; pay-as-you-go as rows in one card.
    @ViewBuilder private func group(_ title: String, _ accounts: [UsageAccount], footer: String) -> some View {
        if !accounts.isEmpty {
            UsageSectionTitle(title: title)
            if accounts.first?.billing == .subscription {
                ForEach(accounts) { account in
                    row(account, compact: false).usageCard()
                }
            } else {
                VStack(spacing: 0) {
                    ForEach(Array(accounts.enumerated()), id: \.element.id) { index, account in
                        if index > 0 { Hairline() }
                        row(account, compact: true).padding(.horizontal, 14).padding(.vertical, 10)
                    }
                }
                .usageCard(horizontal: 0, vertical: 0)
            }
            Text(footer)
                .font(.footnote)
                .foregroundStyle(Palette.secondary)
                .padding(.horizontal, 4)
        }
    }

    private func row(_ account: UsageAccount, compact: Bool) -> some View {
        UsageAccountRow(account: account, entry: entries[account.id] ?? UsageEntry(loading: account.read != nil),
                        compact: compact, redeeming: redeeming,
                        retry: { Task { await read(account) } },
                        spend: { reset in
                            if let read = account.read { confirming = PendingReset(account: account, read: read, reset: reset) }
                        })
        .accessibilityIdentifier("usage.account.\(account.id)")
    }

    /// Asks every account how it stands, all at once, then reads usage for each connected one as it answers.
    private func load(models: Bool = false) async {
        refreshing = true
        defer { refreshing = false }
        let builtIns = ProviderAccount.allCases.filter { $0 != .opencodeGo }
        let checks = builtIns.map { provider in
            Task { () -> String? in
                do { try await store.auth(provider, .status); return nil } catch { return provider.name }
            }
        }
        let catalog = Task { await store.refreshCatalog() }
        let customAPIs = Task { () -> Result<[CustomAPI], any Error> in
            do { return .success((try await store.call("plugin/model-litellm/connections/list") as CustomAPIList).connections) }
            catch { return .failure(error) }
        }
        if models { await store.refreshModels() }
        var failed: [String] = []
        for check in checks { if let name = await check.value { failed.append(name) } }
        await catalog.value
        let catalogChecks = store.catalogProviders.map { provider in
            Task { () -> String? in
                do { try await store.auth(provider, .status); return nil } catch { return provider.name }
            }
        }
        for check in catalogChecks { if let name = await check.value { failed.append(name) } }
        switch await customAPIs.value {
        case .success(let list): custom = list
        // A core or plugin without custom APIs has none; any other failure keeps the last list and says so.
        case .failure(let error as RPCError) where error.code == .pluginUnavailable || error.message.hasPrefix("unknown rpc: "): custom = []
        case .failure: failed.append("Custom APIs")
        }
        unchecked = failed
        checked = true
        let reads = accounts.filter { $0.read != nil }.map { account in Task { await read(account) } }
        for read in reads { await read.value }
        refreshedAt = .now
    }

    /// One account's usage read; a failure keeps its last reading.
    private func read(_ account: UsageAccount) async {
        guard let read = account.read else { return }
        entries[account.id, default: UsageEntry()].loading = true
        do {
            let report: UsageReport = try await store.call(read.method, read.params)
            entries[account.id, default: UsageEntry()] = entries[account.id, default: UsageEntry()]
                .finishing(UsageEntry.checked(report, for: read), failure: nil, name: account.name)
        } catch {
            entries[account.id, default: UsageEntry()] = entries[account.id, default: UsageEntry()]
                .finishing(nil, failure: describe(error), name: account.name)
        }
    }

    /// Spends exactly the confirmed reset, then reads that account again.
    private func redeem(_ pending: PendingReset) async {
        redeeming = pending.id
        defer { redeeming = nil }
        var params = pending.read.params
        params["id"] = .string(pending.reset.id)
        do {
            let result: UsageRedeemResult = try await store.call(pending.read.redeemMethod, params)
            guard result.ok else { failure = result.message; return }
            entries[pending.account.id, default: UsageEntry()].notice = result.message
            await read(pending.account)
        } catch {
            failure = "Couldn't reach \(pending.account.name), so no reset was spent. \(describe(error))"
        }
    }
}

/// The provider id a card's mark is drawn for: a built-in account's model provider, a catalog or custom API's own id.
private func usageMarkId(_ account: UsageAccount) -> String {
    if let provider = ProviderAccount(rawValue: account.id) { return provider.modelProvider ?? provider.rawValue }
    if let colon = account.id.firstIndex(of: ":") { return String(account.id[account.id.index(after: colon)...]) }
    return account.id
}

/// An uppercase group label above the cards.
private struct UsageSectionTitle: View {
    let title: String

    var body: some View {
        Text(title)
            .font(.caption.weight(.semibold))
            .tracking(0.6)
            .textCase(.uppercase)
            .foregroundStyle(Palette.secondary)
            .padding(.horizontal, 4)
            .padding(.top, 12)
            .accessibilityAddTraits(.isHeader)
    }
}

private extension View {
    /// A raised card on the canvas.
    func usageCard(horizontal: CGFloat = 16, vertical: CGFloat = 14) -> some View {
        padding(.horizontal, horizontal)
            .padding(.vertical, vertical)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.raised, in: .rect(cornerRadius: 18))
            .overlay(RoundedRectangle(cornerRadius: 18).strokeBorder(Palette.hairline, lineWidth: 1))
    }
}

/// One connected account: a subscription's card (mark and name, then its limits and saved resets) or a pay-as-you-go
/// row (mark and name, then its balance in the provider's words).
private struct UsageAccountRow: View {
    let account: UsageAccount
    let entry: UsageEntry
    let compact: Bool
    let redeeming: String?
    let retry: () -> Void
    let spend: (UsageReport.Reset) -> Void
    @Environment(\.dynamicTypeSize) private var size

    private var report: UsageReport? { entry.report }
    private var noRead: Bool { account.read == nil || entry.unsupported }

    var body: some View {
        VStack(alignment: .leading, spacing: compact ? 6 : 12) {
            header
            if let attention = account.attention {
                Label(attention, systemImage: "exclamationmark.triangle")
                    .font(.footnote)
                    .foregroundStyle(Palette.approval)
            } else if noRead {
                if !compact { UsageValueLine(title: "Limits", value: "Not provided", faint: true) }
                Text("\(account.name) doesn't report usage to Apollo.")
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
            } else {
                readings
            }
        }
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 8) {
            ProviderMarkView(provider: usageMarkId(account), name: account.name, size: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(account.name)
                    .font(compact ? .body.weight(.medium) : .headline)
                    .foregroundStyle(Palette.primary)
                if let who = report?.account ?? account.account, !who.isEmpty {
                    Text(who)
                        .font(.caption)
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                        .textSelection(.enabled)
                }
            }
            Spacer(minLength: 8)
            trailing
        }
        .frame(minHeight: compact ? 28 : 0)
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var trailing: some View {
        if entry.loading && report == nil {
            ProgressView().controlSize(.small).accessibilityLabel("Reading usage")
        } else if compact {
            if account.attention == nil {
                if noRead {
                    Text("Not provided").font(.subheadline).foregroundStyle(Palette.secondary.opacity(0.8))
                } else if let report {
                    Text(balanceText(report.balance))
                        .font(.subheadline)
                        .foregroundStyle(report.balance == nil ? Palette.secondary.opacity(0.8) : Palette.primary)
                        .multilineTextAlignment(.trailing)
                        .lineLimit(2)
                }
            }
        } else if let badge = UsageCards.badge(account: account, entry: entry) {
            switch badge {
            case .resets:
                Text(UsageCards.badgeText(badge))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Palette.approval)
                    .padding(.horizontal, 10)
                    .frame(minHeight: 26)
                    .background(Palette.approval.opacity(0.12), in: .capsule)
                    .overlay(Capsule().strokeBorder(Palette.approval.opacity(0.35), lineWidth: 1))
            case .stale, .plan:
                Text(UsageCards.badgeText(badge)).font(.caption).foregroundStyle(Palette.secondary)
            }
        }
    }

    @ViewBuilder private var readings: some View {
        if let failure = entry.failure {
            VStack(alignment: .leading, spacing: 6) {
                Label(entry.isStale ? "Couldn't refresh. Showing the \(usageTimestamp(report!.fetchedAt)) reading." : failure,
                      systemImage: entry.disconnected ? "link.badge.plus" : "exclamationmark.circle")
                    .font(.footnote)
                    .foregroundStyle(entry.disconnected ? Palette.approval : Palette.danger)
                if entry.isStale {
                    Text(failure).font(.caption).foregroundStyle(Palette.secondary).lineLimit(3)
                }
                Button("Try Again", action: retry)
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44)
                    .disabled(entry.loading)
                    .accessibilityIdentifier("usage.retry.\(account.id)")
            }
        }
        if let report {
            let out = report.windows.filter(\.exhausted)
            let credits = existingCredits(report)
            ForEach(out) { window in
                let pastPlan = window.scope == nil && credits != nil
                Label(exhaustedText(window, credits: credits, stale: entry.isStale), systemImage: pastPlan ? "exclamationmark.circle" : "exclamationmark.circle.fill")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(pastPlan ? Palette.approval : Palette.danger)
            }
            if !compact, report.balance != nil {
                UsageValueLine(title: "Balance", value: balanceText(report.balance))
            }
            ForEach(report.windows) { window in UsageLimitLine(limit: UsageCards.limit(window)) }
            ForEach(report.resets) { reset in resetLine(reset) }
            if let notice = entry.notice {
                Text(notice).font(.footnote).foregroundStyle(Palette.secondary)
            }
            if report.windows.isEmpty, report.balance == nil, report.resets.isEmpty, account.billing == .subscription {
                Text("No limits reported.").font(.footnote).foregroundStyle(Palette.secondary)
            }
            if let error = report.error, !error.isEmpty, !report.isFailure, entry.failure == nil {
                Text(error).font(.caption).foregroundStyle(Palette.secondary)
            }
        } else if entry.failure == nil, !entry.loading {
            Text("Reading usage…").font(.footnote).foregroundStyle(Palette.secondary)
        }
    }

    private func resetLine(_ reset: UsageReport.Reset) -> some View {
        let busy = redeeming == "\(account.id)/\(reset.id)"
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 8)) : AnyLayout(HStackLayout(alignment: .center))
        return layout {
            VStack(alignment: .leading, spacing: 2) {
                Text(reset.label).font(.subheadline).foregroundStyle(Palette.primary)
                Text(reset.note ?? resetCount(reset)).font(.caption).foregroundStyle(Palette.secondary)
            }
            if !size.isAccessibilitySize { Spacer(minLength: 8) }
            if busy {
                ProgressView().controlSize(.small)
            } else {
                Button("Reset…") { spend(reset) }
                    .font(.subheadline.weight(.semibold))
                    .buttonStyle(.glass)
                    .frame(minHeight: 44)
                    .disabled(reset.usable < 1 || redeeming != nil)
                    .accessibilityLabel("Spend \(reset.label)")
                    .accessibilityIdentifier("usage.reset.\(account.id).\(reset.id)")
            }
        }
    }
}

/// A title and its value on one line, stacking at accessibility text sizes.
private struct UsageValueLine: View {
    let title: String
    let value: String
    var faint = false
    @Environment(\.dynamicTypeSize) private var size

    var body: some View {
        let layout = size.isAccessibilitySize ? AnyLayout(VStackLayout(alignment: .leading, spacing: 2)) : AnyLayout(HStackLayout(alignment: .firstTextBaseline))
        layout {
            Text(title).font(.subheadline).foregroundStyle(Palette.primary)
            if !size.isAccessibilitySize { Spacer(minLength: 8) }
            Text(value).font(.subheadline).foregroundStyle(faint ? Palette.secondary.opacity(0.8) : Palette.secondary)
                .multilineTextAlignment(size.isAccessibilitySize ? .leading : .trailing)
        }
        .accessibilityElement(children: .combine)
    }
}

/// One limit window: its label, what is used and when it resets, and a 4 pt meter of the share used.
private struct UsageLimitLine: View {
    let limit: UsageCards.Limit

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            UsageValueLine(title: limit.label, value: limit.detail)
            GeometryReader { proxy in
                ZStack(alignment: .leading) {
                    Capsule().fill(Palette.primary.opacity(0.18))
                    Capsule().fill(limit.warn ? Palette.approval : Palette.primary)
                        .frame(width: max(limit.used > 0 ? 4 : 0, proxy.size.width * limit.used))
                }
            }
            .frame(height: 4)
            .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
    }
}
