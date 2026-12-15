import Foundation
import os

/// Provider marks and model search, the web client's rules (`providerMarks.tsx`, `modelSearch.ts`) without SwiftUI, so
/// the headless test runs them on macOS. Marks come from the core (`providers/logos`): Apollo's own marks, the
/// models.dev snapshot, a custom API's site icon or the owner's upload; a provider with none draws a monogram.

private let marksLog = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "provider-marks")

// MARK: - Monograms

/// The same letter and hue the web app draws for a name: FNV-1a over the trimmed, lower-cased UTF-8, hue = hash % 360.
enum Monogram {
    static func hash(_ name: String) -> UInt32 {
        var h: UInt32 = 0x811c9dc5
        for b in name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased().utf8 {
            h = (h ^ UInt32(b)) &* 0x01000193
        }
        return h
    }
    static func hue(_ name: String) -> Double { Double(hash(name) % 360) }
    static func letter(_ name: String) -> String {
        name.first(where: { $0.isLetter || $0.isNumber }).map { String($0).uppercased() } ?? "?"
    }
}

// MARK: - Glyph path data

/// One step of a glyph's path, in viewBox units.
enum GlyphSegment: Equatable, Sendable {
    case move(Double, Double)
    case line(Double, Double)
    case curve(Double, Double, Double, Double, Double, Double)
    case close
}

enum GlyphPath {
    /// Absolute M/L/C/Z path data as segments; nil for anything else, so a glyph that is not plain shapes never draws.
    static func parse(_ d: String) -> [GlyphSegment]? {
        var out: [GlyphSegment] = []
        var numbers: [Double] = []
        var command: Character?
        var token = ""
        func flushNumber() -> Bool {
            guard !token.isEmpty else { return true }
            guard let v = Double(token), v.isFinite else { return false }
            numbers.append(v)
            token = ""
            return true
        }
        func flushCommand() -> Bool {
            guard let c = command else { return numbers.isEmpty }
            let arity = c == "C" ? 6 : c == "Z" ? 0 : 2
            if arity == 0 { if !numbers.isEmpty { return false }; out.append(.close); return true }
            guard !numbers.isEmpty, numbers.count % arity == 0 else { return false }
            var i = 0
            while i < numbers.count {
                let n = numbers[i..<(i + arity)].map { $0 }
                switch c {
                case "M": out.append(i == 0 ? .move(n[0], n[1]) : .line(n[0], n[1]))
                case "L": out.append(.line(n[0], n[1]))
                default: out.append(.curve(n[0], n[1], n[2], n[3], n[4], n[5]))
                }
                i += arity
            }
            numbers = []
            return true
        }
        for ch in d {
            switch ch {
            case "M", "L", "C", "Z":
                guard flushNumber(), flushCommand() else { return nil }
                command = ch
            case "-":
                // A minus starts a new number unless it follows an exponent.
                if !token.isEmpty, !token.hasSuffix("e") { guard flushNumber() else { return nil } }
                token.append(ch)
            case "0"..."9", ".", "e":
                token.append(ch)
            case " ", ",", "\n", "\t":
                guard flushNumber() else { return nil }
            default:
                return nil
            }
        }
        guard flushNumber(), flushCommand() else { return nil }
        return out
    }

    /// A paint the app may draw: `#rrggbb`, `currentColor` or `none`.
    static func isSafePaint(_ v: String?) -> Bool {
        guard let v else { return true }
        return v == "currentColor" || v == "none" || v.range(of: "^#[0-9a-f]{6}$", options: .regularExpression) != nil
    }
}

extension ProviderLogo {
    static let imageTypes: Set<String> = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/x-icon", "image/vnd.microsoft.icon"]

    /// Checked again on this side: a glyph of anything but plain path data and colours, or bytes of another type, is dropped.
    var usable: Bool {
        if let glyph {
            return glyph.viewBox.count == 4 && glyph.viewBox[2] > 0 && glyph.viewBox[3] > 0 && !glyph.paths.isEmpty
                && glyph.paths.allSatisfy { GlyphPath.parse($0.d) != nil && GlyphPath.isSafePaint($0.fill) && GlyphPath.isSafePaint($0.stroke) }
        }
        if let image { return Self.imageTypes.contains(image.mimeType) && Data(base64Encoded: image.dataBase64) != nil }
        return false
    }
}

// MARK: - Model facts and search

/// What a row can say about a model: the provider's report first, the catalog only where the provider said nothing.
struct ModelFacts: Equatable, Sendable {
    var context: Double?
    var inPrice: Double?
    var outPrice: Double?
    var reasoning = false
    var vision = false
    var tools = false
    var open = false
    var free = false

    /// `plan`: a subscription bills no per-token price, so catalog prices never show for it.
    init(_ m: ModelInfo, plan: Bool) {
        let c = m.catalog_v1
        context = m.contextWindow ?? c?.contextWindow
        inPrice = plan ? nil : c?.inputPerMTok
        outPrice = plan ? nil : c?.outputPerMTok
        reasoning = (m.thinkingLevels?.isEmpty == false) || m.adaptiveThinking == true || c?.reasoning == true
        if let inputs = m.inputModalities, !inputs.isEmpty { vision = inputs.contains { $0.hasPrefix("image") } } else { vision = c?.vision == true }
        tools = c?.tools == true
        open = c?.openWeights == true
        free = (inPrice == 0 && outPrice == 0) || m.id.range(of: "(^|[-:_/ ])free($|[-:_/ )])", options: [.regularExpression, .caseInsensitive]) != nil
    }

    /// "$3 / $15 per 1M", "Free", or nil when the catalog has no price.
    var priceLabel: String? {
        guard let inPrice, let outPrice else { return nil }
        if inPrice == 0, outPrice == 0 { return "Free" }
        func dollars(_ n: Double) -> String {
            let v = n >= 10 ? n.rounded() : n >= 1 ? (n * 100).rounded() / 100 : (n * 1000).rounded() / 1000
            return "$" + (v == v.rounded() ? String(Int(v)) : String(v))
        }
        return "\(dollars(inPrice)) / \(dollars(outPrice)) per 1M"
    }
}

struct ModelQuery: Equatable, Sendable {
    enum Tag: String, Sendable { case vision, reasoning, tools, free, open }
    var text = ""
    var tags: [Tag] = []
    /// What was typed for each tag: a model named with that word matches too.
    var words: [String] = []
    var minContext: Double?

    private static let tagWords: [String: Tag] = ["vision": .vision, "image": .vision, "images": .vision, "reasoning": .reasoning, "thinking": .reasoning, "reasoner": .reasoning,
                                                  "tools": .tools, "tool": .tools, "free": .free, "open": .open, "open-weights": .open, "oss": .open]

    /// Tag words ("vision", "free", "1M"…) become filters; the rest is matched as one phrase.
    init(_ raw: String) {
        var rest: [String] = []
        for w in raw.lowercased().split(whereSeparator: \.isWhitespace).map(String.init) {
            if let tag = Self.tagWords[w] { tags.append(tag); words.append(w); continue }
            if let m = w.wholeMatch(of: /(\d+(?:\.\d+)?)([km])\+?/), let n = Double(m.1) {
                minContext = max(minContext ?? 0, n * (m.2 == "m" ? 1e6 : 1e3) * 0.97)
                continue
            }
            rest.append(w)
        }
        text = rest.joined(separator: " ")
    }

    var isEmpty: Bool { text.isEmpty && tags.isEmpty && minContext == nil }

    /// 0 = no match; a label from its start beats a word start beats anywhere, then id and detail, then the provider's name.
    func score(_ m: ModelInfo, label: String, detail: String, providerName: String, plan: Bool) -> Int {
        let f = ModelFacts(m, plan: plan)
        let named = (label + " " + m.id).lowercased()
        for (i, tag) in tags.enumerated() {
            let has = switch tag { case .vision: f.vision; case .reasoning: f.reasoning; case .tools: f.tools; case .free: f.free; case .open: f.open }
            if !has, !named.contains(words[i]) { return 0 }
        }
        if let minContext, (f.context ?? 0) < minContext { return 0 }
        guard !text.isEmpty else { return 1 }
        let l = label.lowercased()
        if l.hasPrefix(text) { return 5 }
        let boundary = l.ranges(of: text).contains { r in r.lowerBound == l.startIndex || " (/._-".contains(l[l.index(before: r.lowerBound)]) }
        if boundary { return 4 }
        if l.contains(text) { return 3 }
        if (m.id + " " + detail + " " + (m.catalog_v1?.name ?? "")).lowercased().contains(text) { return 2 }
        return providerName.lowercased().contains(text) ? 1 : 0
    }
}

/// Picker headings: plans first (built-in order, then catalog plans), then local, then the popular API providers, then
/// everything else by the name it shows (a custom API by its own name).
enum ProviderOrder {
    static let popular = ["anthropic", "openrouter", "opencode", "openai", "google", "xai", "deepseek", "mistral", "groq"]
    static let local: Set<String> = ["ollama"]

    static func sorted(_ ids: Set<String>, isPlan: (String) -> Bool, name: (String) -> String) -> [String] {
        let builtIn = ModelHeadings.builtIn.map(\.id)
        func rank(_ id: String) -> (Int, Int, String) {
            if isPlan(id) { return (0, builtIn.firstIndex(of: id) ?? 99, name(id).lowercased()) }
            if local.contains(id) { return (1, 0, id) }
            if let i = popular.firstIndex(of: id) { return (2, i, id) }
            return (3, 0, name(id).lowercased())
        }
        return ids.sorted { a, b in
            let x = rank(a), y = rank(b)
            return x.0 != y.0 ? x.0 < y.0 : x.1 != y.1 ? x.1 < y.1 : x.2.localizedStandardCompare(y.2) == .orderedAscending
        }
    }
}

// MARK: - Loading

extension ApolloStore {
    /// Asks the core for the marks of providers not asked about yet; an older core's refusal leaves monograms.
    func loadLogos(_ ids: [String]) async {
        var seen = Set<String>()
        let ask = ids.filter { !$0.isEmpty && !askedLogos.contains($0) && seen.insert($0).inserted }.prefix(400).map { $0 }
        guard !ask.isEmpty else { return }
        askedLogos.formUnion(ask)
        do {
            let list: ProviderLogoList = try await call("providers/logos", ["providers": .array(ask.map { .string($0) })])
            for logo in list.logos where ask.contains(logo.provider) && logo.usable {
                providerLogos[logo.provider] = logo
            }
        } catch {
            marksLog.error("providers/logos failed: \(error.localizedDescription, privacy: .public)")
        }
    }
}
