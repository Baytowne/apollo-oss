import Foundation

// Rich replies on the phone, Foundation-only so the Markdown parser stays testable without SwiftUI. Mirrors
// apps/web/src/views/rich.tsx: ```chart JSON, math and file chips. Nothing an agent writes runs as code here.

// MARK: - Charts

struct ChartSpec: Equatable, Sendable {
    enum Kind: String, Sendable { case bar, line, pie }
    struct Series: Equatable, Sendable {
        let name: String
        let values: [Double]
    }
    let kind: Kind
    let title: String?
    let labels: [String]
    let series: [Series]
    let unit: String?

    static let maxPoints = 200
    static let maxSeries = 8

    /// A ```chart block's JSON, checked like the web's `parseChart`; the failure says what is wrong.
    static func parse(_ text: String) -> Result<ChartSpec, ChartError> {
        guard let data = text.data(using: .utf8), let raw = try? JSONSerialization.jsonObject(with: data) else {
            return .failure(ChartError("the block is not valid JSON"))
        }
        guard let object = raw as? [String: Any] else { return .failure(ChartError("expected an object")) }
        let typeName = object["type"] as? String ?? (object["type"] == nil ? "bar" : "")
        guard let kind = Kind(rawValue: typeName) else { return .failure(ChartError("type must be bar, line or pie")) }
        guard let rawLabels = object["labels"] as? [Any], !rawLabels.isEmpty, rawLabels.count <= maxPoints else {
            return .failure(ChartError("labels must be 1–\(maxPoints) items"))
        }
        let labels = rawLabels.map { String(describing: $0).prefix(60) }.map(String.init)
        let rawSeries: [Any]? = (object["series"] as? [Any]) ?? ((object["values"] as? [Any]).map { [["name": "", "values": $0]] })
        guard let rawSeries, !rawSeries.isEmpty, rawSeries.count <= maxSeries else {
            return .failure(ChartError("series must be 1–\(maxSeries) items"))
        }
        var series: [Series] = []
        for item in rawSeries {
            let entry = item as? [String: Any]
            guard let values = entry?["values"] as? [Any], values.count == labels.count,
                  let numbers = numbers(values) else {
                return .failure(ChartError("each series needs one finite number per label"))
            }
            let name = (entry?["name"]).map { String(describing: $0) } ?? ""
            series.append(Series(name: String(name.prefix(60)), values: numbers))
        }
        if kind == .pie, series.count != 1 || series[0].values.contains(where: { $0 < 0 }) {
            return .failure(ChartError("a pie takes one series of non-negative numbers"))
        }
        return .success(ChartSpec(kind: kind, title: (object["title"] as? String).map { String($0.prefix(120)) },
                                  labels: labels, series: series, unit: (object["unit"] as? String).map { String($0.prefix(12)) }))
    }

    /// JSON numbers only: booleans (which NSNumber also carries) and non-finite values are refused.
    private static func numbers(_ values: [Any]) -> [Double]? {
        var out: [Double] = []
        for value in values {
            guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(), number.doubleValue.isFinite else { return nil }
            out.append(number.doubleValue)
        }
        return out
    }
}

struct ChartError: Error, Equatable, Sendable {
    let message: String
    init(_ message: String) { self.message = message }
}

// MARK: - File chips

enum FileChip {
    /// The line (or range) a link points at: `:973`, `:973:5`, `#L973` or `#L10-L20`; nil without one. Like the web.
    static func lineHint(_ href: String) -> String? {
        let value = href.removingPercentEncoding ?? href
        guard let range = value.range(of: #"(?::([0-9]+)(?::[0-9]+)?|#L([0-9]+)(?:-L?([0-9]+))?)$"#, options: .regularExpression) else { return nil }
        let hint = value[range]
        let numbers = hint.split(whereSeparator: { !$0.isNumber }).map(String.init)
        guard let start = numbers.first else { return nil }
        if hint.hasPrefix("#L"), numbers.count > 1 { return "L\(start)–\(numbers[1])" }
        return "L\(start)"
    }

    /// The chip's text for a local file link, or nil when it should stay an ordinary link (prose that names a document).
    /// A chip needs a line hint, or link text that is itself a file name.
    static func label(text: String, href: String, path: String) -> String? {
        let line = lineHint(href)
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let fileNamed = !trimmed.isEmpty && !trimmed.contains(where: \.isWhitespace)
            && trimmed.range(of: #"\.[A-Za-z0-9]{1,8}$"#, options: .regularExpression) != nil
        guard line != nil || fileNamed else { return nil }
        let name = path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
        let shown = trimmed.isEmpty || trimmed == href || trimmed == path || trimmed.contains("/") || trimmed.contains("\\") ? name : trimmed
        // No-break spaces keep a chip on one line.
        return (line.map { "\(shown) · \($0)" } ?? shown).replacingOccurrences(of: " ", with: "\u{00A0}")
    }
}

// MARK: - Inline math

/// Inline LaTeX as plain Unicode for a native text run: superscripts, subscripts, Greek, common operators, fractions and
/// roots. Anything it does not know stays as written, so nothing is lost. Display math goes to KaTeX instead.
enum InlineMath {
    static func unicode(_ latex: String) -> String {
        var parser = Parser(chars: Array(latex))
        return parser.sequence(until: nil).replacingOccurrences(of: "  ", with: " ").trimmingCharacters(in: .whitespaces)
    }

    private struct Parser {
        let chars: [Character]
        var i = 0

        mutating func sequence(until close: Character?) -> String {
            var out = ""
            while i < chars.count {
                let c = chars[i]
                if let close, c == close { i += 1; return out }
                switch c {
                case "\\": out += command()
                case "{": i += 1; out += sequence(until: "}")
                case "^": i += 1; out += script(argument(), map: InlineMath.superscripts, mark: "^")
                case "_": i += 1; out += script(argument(), map: InlineMath.subscripts, mark: "_")
                case "~": i += 1; out += " "
                default: i += 1; out.append(c)
                }
            }
            return out
        }

        /// One argument: a braced group, a command, or a single character.
        mutating func argument() -> String {
            while i < chars.count, chars[i] == " " { i += 1 }
            guard i < chars.count else { return "" }
            if chars[i] == "{" { i += 1; return sequence(until: "}") }
            if chars[i] == "\\" { return command() }
            defer { i += 1 }
            return String(chars[i])
        }

        mutating func command() -> String {
            i += 1
            guard i < chars.count else { return "\\" }
            if !chars[i].isLetter {
                let c = chars[i]
                i += 1
                switch c {
                case ",", ":", ";", " ": return " "
                case "!": return ""
                case "\\": return " "
                default: return String(c)
                }
            }
            var name = ""
            while i < chars.count, chars[i].isLetter { name.append(chars[i]); i += 1 }
            switch name {
            case "frac", "dfrac", "tfrac":
                let top = argument(), bottom = argument()
                return "\(wrap(top))/\(wrap(bottom))"
            case "sqrt": return "√" + wrap(argument())
            case "text", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "operatorname", "textbf", "textit", "mathcal", "mathbb", "boldsymbol":
                return argument()
            case "left", "right", "big", "Big", "bigl", "bigr", "Bigl", "Bigr", "displaystyle", "limits":
                return ""
            case "quad", "qquad": return "  "
            default:
                if let symbol = InlineMath.symbols[name] { return symbol }
                return "\\" + name
            }
        }

        func script(_ text: String, map: [Character: Character], mark: String) -> String {
            let mapped = text.compactMap { map[$0] }
            if mapped.count == text.count, !text.isEmpty { return String(mapped) }
            return text.count == 1 ? mark + text : "\(mark)(\(text))"
        }

        func wrap(_ text: String) -> String {
            text.count <= 1 || text.allSatisfy({ $0.isLetter || $0.isNumber }) ? text : "(\(text))"
        }
    }

    static let superscripts: [Character: Character] = Dictionary(uniqueKeysWithValues: zip(
        "0123456789+-=()abcdefghijklmnoprstuvwxyzABDEGHIJKLMNOPRTUVW",
        "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻᴬᴮᴰᴱᴳᴴᴵᴶᴷᴸᴹᴺᴼᴾᴿᵀᵁⱽᵂ"))
    static let subscripts: [Character: Character] = Dictionary(uniqueKeysWithValues: zip(
        "0123456789+-=()aehijklmnoprstuvx",
        "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ"))
    static let symbols: [String: String] = [
        "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "varepsilon": "ε", "zeta": "ζ", "eta": "η",
        "theta": "θ", "vartheta": "ϑ", "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ", "nu": "ν", "xi": "ξ", "pi": "π",
        "rho": "ρ", "sigma": "σ", "tau": "τ", "upsilon": "υ", "phi": "φ", "varphi": "φ", "chi": "χ", "psi": "ψ", "omega": "ω",
        "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ", "Xi": "Ξ", "Pi": "Π", "Sigma": "Σ", "Phi": "Φ", "Psi": "Ψ",
        "Omega": "Ω", "times": "×", "cdot": "·", "div": "÷", "pm": "±", "mp": "∓", "le": "≤", "leq": "≤", "ge": "≥",
        "geq": "≥", "neq": "≠", "ne": "≠", "approx": "≈", "sim": "∼", "equiv": "≡", "propto": "∝", "infty": "∞", "sum": "∑",
        "prod": "∏", "int": "∫", "oint": "∮", "partial": "∂", "nabla": "∇", "to": "→", "rightarrow": "→", "leftarrow": "←",
        "Rightarrow": "⇒", "Leftarrow": "⇐", "leftrightarrow": "↔", "iff": "⇔", "implies": "⇒", "mapsto": "↦", "in": "∈",
        "notin": "∉", "subset": "⊂", "subseteq": "⊆", "supset": "⊃", "cup": "∪", "cap": "∩", "emptyset": "∅", "forall": "∀",
        "exists": "∃", "neg": "¬", "land": "∧", "lor": "∨", "cdots": "⋯", "ldots": "…", "dots": "…", "circ": "∘",
        "degree": "°", "prime": "′", "langle": "⟨", "rangle": "⟩", "lfloor": "⌊", "rfloor": "⌋", "lceil": "⌈", "rceil": "⌉",
        "hbar": "ℏ", "ell": "ℓ", "Re": "ℜ", "Im": "ℑ", "aleph": "ℵ", "log": "log", "ln": "ln", "exp": "exp", "sin": "sin",
        "cos": "cos", "tan": "tan", "lim": "lim", "max": "max", "min": "min", "det": "det", "mid": "∣", "parallel": "∥",
        "perp": "⊥", "angle": "∠", "star": "⋆", "ast": "∗", "bullet": "•", "oplus": "⊕", "otimes": "⊗", "vert": "|",
        "lbrace": "{", "rbrace": "}", "%": "%",
    ]

    /// Inline math spans in prose (`$$…$$` and `\(…\)` on one line), outside code spans. Single `$` stays text.
    /// Returns the text with each span replaced by a private-use marker, and the spans' LaTeX in order.
    static func extract(_ text: String) -> (text: String, spans: [String]) {
        guard text.contains("$$") || text.contains("\\(") else { return (text, []) }
        let chars = Array(text)
        var out = ""
        var spans: [String] = []
        var i = 0
        while i < chars.count {
            if chars[i] == "`" {
                var open = i
                while open < chars.count, chars[open] == "`" { open += 1 }
                let width = open - i
                var j = open, end = open
                while j < chars.count {
                    guard chars[j] == "`" else { j += 1; continue }
                    var run = j
                    while run < chars.count, chars[run] == "`" { run += 1 }
                    if run - j == width { end = run; break }
                    j = run
                }
                if end == open { end = open }
                out.append(contentsOf: chars[i..<end])
                i = end
                continue
            }
            let opener: [Character]? = chars[i] == "$" && i + 1 < chars.count && chars[i + 1] == "$" ? ["$", "$"]
                : chars[i] == "\\" && i + 1 < chars.count && chars[i + 1] == "(" && (i == 0 || chars[i - 1] != "\\") ? ["\\", "("] : nil
            if let opener {
                let closer: [Character] = opener == ["$", "$"] ? ["$", "$"] : ["\\", ")"]
                var j = i + 2
                var found: Int?
                while j + 1 < chars.count, !chars[j].isNewline {
                    if chars[j] == closer[0], chars[j + 1] == closer[1] { found = j; break }
                    j += 1
                }
                if let found, found > i + 2 {
                    out += "\u{E000}\(spans.count)\u{E001}"
                    spans.append(String(chars[(i + 2)..<found]))
                    i = found + 2
                    continue
                }
            }
            out.append(chars[i])
            i += 1
        }
        return (out, spans)
    }
}
