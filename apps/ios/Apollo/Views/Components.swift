import SwiftUI

/// Desk dark (SPEC: Tokens): main #151515, sidebar and drawer #1b1b1b, composer field #212121, menus #262626, white
/// hairlines, text #ececec / #b2b2b2 / #8e8e8e. Colour only marks state: Apollo's blue for running work, focus and
/// links, orange for approvals, red for errors and the unread rule, green and red for diff counts.
enum Palette {
    static let canvas = Color(white: 0.082)
    static let drawer = Color(white: 0.106)
    /// The composer box (#212121).
    static let field = Color(white: 0.129)
    /// Menus and the activity sheet's popovers (#262626).
    static let popover = Color(white: 0.149)
    /// The owner's message bubble on Desk: white at 6.5 % over the main colour.
    static let bubble = Color.white.opacity(0.065)
    /// Card rings and borders (white 12 %).
    static let line = Color.white.opacity(0.12)
    /// Apollo's accent (#3b82f6): the running dot, focus, Auto mode; emphasis #6aa4fa for text on dark.
    static let accent = Color(red: 0.231, green: 0.510, blue: 0.965)
    static let accentText = Color(red: 0.416, green: 0.643, blue: 0.980)
    /// Done checks (#46b866).
    static let done = Color(red: 0.275, green: 0.722, blue: 0.400)
    /// The unread "New" rule (#e5534b).
    static let newRule = Color(red: 0.898, green: 0.325, blue: 0.294)
    /// Permission modes: Plan #4fd1c5, Accept edits #b794f6, Full access #f2b45a (Auto uses the accent text colour).
    static let modePlan = Color(red: 0.310, green: 0.820, blue: 0.773)
    static let modeEdits = Color(red: 0.718, green: 0.580, blue: 0.965)
    static let modeFull = Color(red: 0.949, green: 0.706, blue: 0.353)
    /// Code, diffs and inline cards: one quiet step above the canvas.
    static let inset = Color(white: 0.125)
    /// The composer, menus and docked cards (#242424).
    static let raised = Color(white: 0.141)
    /// The owner's message bubble (#2a2a2a).
    static let userCard = Color(white: 0.165)
    static let hairline = Color.white.opacity(0.08)
    static let primary = Color(white: 0.925)
    static let secondary = Color(white: 0.698)
    static let tertiary = Color(white: 0.557)
    static let approval = Color(red: 0.961, green: 0.620, blue: 0.043)
    static let danger = Color(red: 0.973, green: 0.443, blue: 0.443)
    static let added = Color(red: 0.361, green: 0.788, blue: 0.541)
    /// Removed lines in diff counts (#f2837d).
    static let removed = Color(red: 0.949, green: 0.514, blue: 0.490)
    /// Blue (#4aa3ff): running work and links.
    static let lilac = Color(red: 0.290, green: 0.639, blue: 1.0)
}

/// A line of text with a soft light band sweeping across it, Codex's live "Thinking" state. Reduce Motion shows it still.
struct ShimmerText: View {
    let text: String
    var font: Font = .subheadline
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let label = Text(text).font(font).lineLimit(1)
        if reduceMotion {
            label.foregroundStyle(Palette.secondary)
        } else {
            TimelineView(.animation) { context in
                // One sweep every 1.8 s, left to right, with a pause folded into the off-screen part of the band.
                let phase = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.8) / 1.8
                label
                    .foregroundStyle(Palette.tertiary)
                    .overlay {
                        label
                            .foregroundStyle(Palette.primary)
                            .mask {
                                GeometryReader { proxy in
                                    let width = proxy.size.width
                                    LinearGradient(colors: [.clear, .white, .clear], startPoint: .leading, endPoint: .trailing)
                                        .frame(width: max(40, width * 0.5))
                                        .offset(x: -width * 0.5 + (width * 2) * phase)
                                }
                            }
                    }
            }
        }
    }
}

/// The Apollo capsule (`apollo-logo-C.svg`) as a line glyph, on the web client's 24-unit grid.
struct ApolloMark: Shape {
    func path(in rect: CGRect) -> Path {
        let unit = min(rect.width, rect.height) / 24
        let origin = CGPoint(x: rect.midX - 12 * unit, y: rect.midY - 12 * unit)
        func point(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: origin.x + x * unit, y: origin.y + y * unit) }
        var path = Path()
        path.move(to: point(10.6, 5.2))
        path.addQuadCurve(to: point(13.4, 5.2), control: point(12, 4.7))
        path.addLine(to: point(17.2, 15.6))
        path.addQuadCurve(to: point(6.8, 15.6), control: point(12, 16.8))
        path.closeSubpath()
        path.move(to: point(6.6, 18.2))
        path.addQuadCurve(to: point(17.4, 18.2), control: point(12, 19.5))
        path.addEllipse(in: CGRect(origin: point(10.3, 9.5), size: CGSize(width: 3.4 * unit, height: 3.4 * unit)))
        return path
    }
}

/// A 44 pt icon control on Liquid Glass.
struct GlassIconButton: View {
    let systemImage: String
    let label: String
    var diameter: CGFloat = 44
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemImage)
                .font(.body.weight(.medium))
                .frame(width: diameter, height: diameter)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: .circle)
        .accessibilityLabel(label)
    }
}

/// The one filled action on a surface: white capsule, black label.
struct PrimaryButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Color.black)
            .padding(.horizontal, 18)
            .frame(minHeight: 44)
            .background(Palette.primary.opacity(isEnabled ? (configuration.isPressed ? 0.75 : 1) : 0.35), in: .capsule)
    }
}

/// A secondary action beside the one primary: a hairline capsule (or bare text) in the label's own colour, so a card
/// keeps a single filled button.
struct QuietButtonStyle: ButtonStyle {
    var tint: Color = Palette.primary
    var outlined = true
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.medium))
            .foregroundStyle(tint)
            .padding(.horizontal, outlined ? 16 : 10)
            .frame(minHeight: 44)
            .background(Palette.primary.opacity(configuration.isPressed ? 0.06 : 0), in: .capsule)
            .overlay {
                if outlined { Capsule().strokeBorder(Palette.primary.opacity(0.16), lineWidth: 1) }
            }
            .contentShape(.capsule)
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
    }
}

/// "Needs your input": a translucent amber capsule with a concentric target dot, for a stream or chat waiting on the
/// owner.
struct NeedsInputPill: View {
    var label = "Needs your input"
    /// What VoiceOver reads when the visible label is shorter than the meaning ("Approval" → "Approval needed, bash").
    var spokenLabel: String?

    var body: some View {
        HStack(spacing: 6) {
            ZStack {
                Circle().fill(Palette.approval.opacity(0.28)).frame(width: 12, height: 12)
                Circle().fill(Palette.approval).frame(width: 6, height: 6)
            }
            Text(label)
                .font(.caption.weight(.medium))
                .foregroundStyle(Palette.approval)
                .lineLimit(1)
        }
        .padding(.leading, 8)
        .padding(.trailing, 10)
        .padding(.vertical, 4)
        .background(Palette.approval.opacity(0.14), in: .capsule)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel ?? label)
    }
}

/// A checklist step's state as one calm circular triad: muted filled check when done, a bright ellipsis ring while in
/// progress, a faint dashed ring while pending. No green: done work steps back rather than celebrating.
struct ChecklistMark: View {
    let status: TodoStatus

    var body: some View {
        Image(systemName: Self.symbol(status))
            .font(.footnote)
            .foregroundStyle(Self.color(status))
            .accessibilityHidden(true)
    }

    static func symbol(_ status: TodoStatus) -> String {
        switch status {
        case .done: "checkmark.circle.fill"
        case .inProgress: "ellipsis.circle"
        case .pending: "circle.dashed"
        }
    }

    static func color(_ status: TodoStatus) -> Color {
        switch status {
        case .done: Palette.secondary
        case .inProgress: Palette.primary
        case .pending: Palette.secondary.opacity(0.55)
        }
    }

    /// Step text: only the step in progress is bright and medium; the rest stay muted, with no strikethrough.
    static func textColor(_ status: TodoStatus) -> Color { status == .inProgress ? Palette.primary : Palette.secondary }
    static func textWeight(_ status: TodoStatus) -> Font.Weight { status == .inProgress ? .medium : .regular }
}

/// Copies `text` and confirms with a checkmark for a moment.
struct CopyButton: View {
    let text: String
    var label = "Copy"
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = text
            copied = true
        } label: {
            Image(systemName: copied ? "checkmark" : "doc.on.doc")
                .font(.footnote.weight(.medium))
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .foregroundStyle(Palette.secondary)
        .accessibilityLabel(copied ? "Copied" : label)
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.5))
            copied = false
        }
    }
}

/// Thread status, shown only while something needs attention.
struct StatusDot: View {
    let status: ThreadStatus
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        switch status {
        case .idle:
            EmptyView()
        case .running:
            dot(Palette.lilac)
                .symbolEffect(.pulse, options: .repeating, isActive: !reduceMotion)
                .accessibilityLabel("Working")
        case .waitingApproval:
            dot(Palette.approval).accessibilityLabel("Needs input")
        case .error:
            dot(Palette.danger).accessibilityLabel("Error")
        }
    }

    private func dot(_ color: Color) -> some View {
        Image(systemName: "circle.fill")
            .font(.system(size: 7))
            .foregroundStyle(color)
    }
}

/// A chat's own agents at work: a ring and a short label, so it never reads as the chat itself generating.
struct AgentsIndicator: View {
    let summary: AgentsSummary
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: "circle")
                .font(.system(size: 7, weight: .heavy))
                .foregroundStyle(summary.state == .waiting ? Palette.approval : summary.state == .working ? Palette.primary : Palette.secondary)
                .symbolEffect(.pulse, options: .repeating, isActive: summary.state == .working && !reduceMotion)
            Text(summary.label)
                .font(.footnote)
                .foregroundStyle(summary.state == .waiting ? Palette.approval : Palette.secondary)
                .lineLimit(1)
                .fixedSize()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(summary.label)
    }
}

/// An inline error that names the problem.
struct ErrorLine: View {
    let message: String

    var body: some View {
        Label(message, systemImage: "exclamationmark.circle")
            .font(.footnote)
            .foregroundStyle(Palette.danger)
            .frame(maxWidth: .infinity, alignment: .leading)
            .onAppear { AccessibilityNotification.Announcement(message).post() }
    }
}

/// A one-point graphite rule that stays horizontal in any container.
struct Hairline: View {
    var body: some View {
        Rectangle()
            .fill(Palette.hairline)
            .frame(maxWidth: .infinity)
            .frame(height: 1)
            .accessibilityHidden(true)
    }
}

/// How a model is offered rather than what it is (web `common.tsx`): Cursor's bracketed route parameters
/// (`[context=272k,fast=false]`; `[1m]` names a Claude context tier and stays), OpenRouter routing suffixes (`:free`;
/// an Ollama size tag like `qwen3:8b` is part of the name) and snapshot dates.
private let routeParams = #"\[(?!1m\])[^\]]*\]$"#
private let routeSuffix = #":(free|nitro|floor|online|extended|thinking|exacto|beta|batch)$"#
private let routeSnapshot = #"-(\d{8}|\d{4}-\d{2}-\d{2})$"#
/// Trailing words that pick an effort, speed or billing lane of the same model (`gpt-x-high`, `-fast`, `-batch`).
private let routeLanes: Set<String> = ["minimal", "low", "medium", "high", "xhigh", "fast", "thinking", "batch", "flex", "priority"]

/// One catalog id as a model plus the route variant on top (web `modelVariant`). Ids sharing `key` are one model
/// offered several ways; `notes` reads the parameters, routing and date out for the variant's row.
func modelVariant(_ id: String) -> (key: String, notes: [String]) {
    let cut = id.lastIndex(of: "/").map { id.index(after: $0) } ?? id.startIndex
    var name = String(id[cut...])
    var notes: [String] = []
    if let r = name.range(of: routeParams, options: [.regularExpression, .caseInsensitive]) {
        for pair in name[r].dropFirst().dropLast().split(separator: ",") {
            let kv = pair.split(separator: "=", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            guard let k = kv.first, !k.isEmpty else { continue }
            let key = k.prefix(1).uppercased() + k.dropFirst()
            let v = kv.count > 1 ? kv[1] : "true"
            notes.append(v == "true" ? key : v == "false" ? "\(key) off" : k == "context" ? "\(v.uppercased()) context" : "\(key) \(v)")
        }
        name.removeSubrange(r)
    }
    if let r = name.range(of: routeSuffix, options: [.regularExpression, .caseInsensitive]) {
        notes.append(name[r].dropFirst().lowercased().capitalized)
        name.removeSubrange(r)
    }
    if let r = name.range(of: routeSnapshot, options: .regularExpression) {
        let d = String(name[r].dropFirst())
        notes.append("\(d.count == 8 ? "\(d.prefix(4))-\(d.dropFirst(4).prefix(2))-\(d.suffix(2))" : d) snapshot")
        name.removeSubrange(r)
    }
    var words = name.lowercased().split(separator: "-").map(String.init)
    while words.count > 1, let last = words.last, routeLanes.contains(last) { words.removeLast() }
    return (String(id[..<cut]) + words.joined(separator: "-"), notes)
}

/// The runtime's own name for a model when its catalog gives one (`Opus 5.5`), else `modelLabel`.
func modelName(_ id: String, in models: [ModelInfo]) -> String {
    if id == "auto" { return "Provider default" }
    return models.first { $0.id == id }?.displayName ?? modelLabel(id)
}

/// Human label; route ids remain searchable in the model list but are not the primary UI. Version numbers read as
/// "4.5", route parameters, routing suffixes and snapshot dates drop, and the separately billed Claude API path says so.
func modelLabel(_ id: String) -> String {
    if id == "auto" { return "Provider default" }
    var route = id.split(separator: "/").last.map(String.init) ?? id
    for pattern in [routeParams, routeSuffix, routeSnapshot] {
        if let r = route.range(of: pattern, options: [.regularExpression, .caseInsensitive]) { route.removeSubrange(r) }
    }
    let other = route.hasPrefix("or-")
    var parts: [String] = []
    for word in (other ? String(route.dropFirst(3)) : route).split(separator: "-") {
        if word.count == 8, word.allSatisfy(\.isNumber) { continue }
        if word.allSatisfy(\.isNumber), let last = parts.last, last.allSatisfy({ $0.isNumber || $0 == "." }) {
            parts[parts.count - 1] = "\(last).\(word)"
            continue
        }
        let label: String = switch word.lowercased() {
        case "gpt": "GPT"
        case "glm": "GLM"
        case "mimo": "MiMo"
        case "qwen": "Qwen"
        default: word.prefix(1).uppercased() + word.dropFirst()
        }
        parts.append(label)
    }
    let words = parts.joined(separator: " ")
    if id.hasPrefix("anthropic/") { return "\(words) · API" }
    // Subscription aliases (`claude/opus`) name only the family.
    if id.hasPrefix("claude/"), !route.lowercased().hasPrefix("claude") { return "Claude \(words)" }
    if id.hasPrefix("openai-compatible/") { return "\(words) on Your Server" }
    if id.hasPrefix("cursor/") { return "\(words) via Cursor" }
    if id.hasPrefix("antigravity/") { return "\(words) via Antigravity" }
    return other || id.hasPrefix("openrouter/") ? "\(words) via OpenRouter" : words
}

func tokenCount(_ value: Double) -> String {
    guard value.isFinite, value >= 0, value < Double(Int.max) else { return "—" }
    return Int(value).formatted(.number.notation(.compactName).precision(.fractionLength(0...1)))
}

/// User-facing copy for a failed call: the problem, then the way out.
func describe(_ error: any Error) -> String {
    guard let rpc = error as? RPCError else { return error.localizedDescription }
    switch rpc.code {
    case .sessionBusy: return "Apollo is still working on this chat. Stop it or wait for the turn to finish."
    case .requestExpired: return "This request expired or was already answered."
    case .disconnected: return "Couldn't reach Apollo. Check the connection and try again."
    default: return rpc.message
    }
}

/// One readable line from a provider or core failure. Provider bodies nest JSON inside JSON strings, so the innermost
/// message wins; nothing is inferred beyond what the provider said, and the full text stays available as details.
func errorSummary(_ raw: String) -> String {
    var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.hasPrefix("Provider error: ") { text = String(text.dropFirst("Provider error: ".count)) }
    let status = text.range(of: #"HTTP \d{3}"#, options: .regularExpression).map { String(text[$0].suffix(3)) }
    for _ in 0..<4 {
        guard let message = jsonMessage(in: text) else { break }
        text = message
    }
    if let prefix = text.range(of: #"^(?:[\w.]+(?:Error|Exception)\s*[:\-–]\s*)+"#, options: .regularExpression) {
        text.removeSubrange(prefix)
    }
    text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    if text.isEmpty { text = raw.split(whereSeparator: \.isNewline).first.map(String.init) ?? raw }
    if let status, !text.contains(status) { text = "HTTP \(status) · \(text)" }
    return text.count > 200 ? String(text.prefix(199)) + "…" : text
}

private func jsonMessage(in text: String) -> String? {
    guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
          let object = try? JSONSerialization.jsonObject(with: Data(text[start...end].utf8)) as? [String: Any]
    else { return nil }
    let error = object["error"]
    return ((error as? [String: Any])?["message"] as? String) ?? (object["message"] as? String) ?? (error as? String)
}

/// Dismisses the keyboard before covering the composer.
@MainActor func endEditing() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}
