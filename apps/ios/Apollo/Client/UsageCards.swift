import Foundation

/// How the Usage screen draws one account as a card, from the same entries and reports it always read. Pure, so the
/// wording is tested without a screen. Nothing is estimated: a value the provider did not report is not shown.
enum UsageCards {
    /// The trailing label of a subscription card's header.
    enum Badge: Equatable, Sendable {
        /// Saved resets the provider says can be spent now (amber).
        case resets(Int)
        /// The latest read failed and the card shows an older reading.
        case stale(String)
        /// The plan the provider or the sign-in names.
        case plan(String)
    }

    /// One limit line: its label, what is used and when it resets, and its meter.
    struct Limit: Equatable, Sendable, Identifiable {
        let id: String
        let label: String
        let detail: String
        /// 0...1 of the allowance used.
        let used: Double
        /// At or past 85 % used: the meter turns amber.
        let warn: Bool
    }

    static let warnAt = 0.85

    /// Resets that can be spent now in a reading; never negative.
    static func usableResets(_ report: UsageReport?) -> Int {
        (report?.resets ?? []).reduce(0) { $0 + max(0, $1.usable) }
    }

    static func badge(account: UsageAccount, entry: UsageEntry, now: Date = .now) -> Badge? {
        let report = entry.unsupported ? nil : entry.report
        let resets = usableResets(report)
        if resets > 0 { return .resets(resets) }
        if entry.isStale, let report { return .stale(staleLabel(report.fetchedAt, now: now)) }
        let plan = report?.plan.map(planLabel) ?? account.plan
        if let plan, !plan.isEmpty { return .plan(plan) }
        return nil
    }

    static func badgeText(_ badge: Badge) -> String {
        switch badge {
        case .resets(let n): n == 1 ? "1 reset available" : "\(n) resets available"
        case .stale(let text), .plan(let text): text
        }
    }

    /// "Stale · 3 min", "Stale · 2 h", or the day it was read when that is longer ago than today.
    static func staleLabel(_ fetchedAt: Double, now: Date = .now, calendar: Calendar = .current) -> String {
        let taken = Date(timeIntervalSince1970: fetchedAt / 1000)
        let minutes = max(0, Int(now.timeIntervalSince(taken) / 60))
        if minutes < 1 { return "Stale · just now" }
        if minutes < 60 { return "Stale · \(minutes) min" }
        if calendar.isDate(taken, inSameDayAs: now) { return "Stale · \(minutes / 60) h" }
        return "Stale · since \(taken.formatted(.dateTime.month(.abbreviated).day()))"
    }

    /// When a window resets: the time today, the weekday within the week, else the date.
    static func resetWhen(_ resetsAt: Double, now: Date = .now, calendar: Calendar = .current) -> String {
        let date = Date(timeIntervalSince1970: resetsAt / 1000)
        if calendar.isDate(date, inSameDayAs: now) { return date.formatted(date: .omitted, time: .shortened) }
        let days = calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: date)).day ?? 0
        if days > 0 && days < 7 { return date.formatted(.dateTime.weekday(.abbreviated)) }
        return date.formatted(.dateTime.month(.abbreviated).day())
    }

    /// "62% used · resets 4:00 PM", "210 of 500 · resets Thu", "Used up · back 4:00 PM".
    static func limit(_ window: UsageReport.Window, now: Date = .now, calendar: Calendar = .current) -> Limit {
        let used = max(0, min(1, window.usedFraction.isFinite ? window.usedFraction : 0))
        let when = window.resetsAt.map { resetWhen($0, now: now, calendar: calendar) }
        let amount: String
        if window.status == "exhausted" {
            amount = "Used up"
        } else if let unit = window.unit, unit != "percent", let spent = window.used, let cap = window.limit {
            amount = unit == "usd"
                ? "\(spent.formatted(.currency(code: "USD"))) of \(cap.formatted(.currency(code: "USD")))"
                : "\(Int(spent)) of \(Int(cap))"
        } else {
            amount = "\(Int((used * 100).rounded()))% used"
        }
        let detail = when.map { "\(amount) · \(window.status == "exhausted" ? "back" : "resets") \($0)" } ?? amount
        return Limit(id: window.id, label: window.label, detail: detail, used: window.exhausted ? 1 : used,
                     warn: window.exhausted || used >= warnAt)
    }
}
