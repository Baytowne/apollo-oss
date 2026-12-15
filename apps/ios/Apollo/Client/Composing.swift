import Foundation

// MARK: - Magic keywords

/// Standalone lowercase prose words that add a hidden notice to that one message (`MAGIC_KEYWORDS`).
struct MagicKeyword: Equatable, Sendable {
    let id: String
    let word: String
    /// Start and end hue in degrees; the end may pass 360 and wraps.
    let hue: (Double, Double)

    static func == (lhs: MagicKeyword, rhs: MagicKeyword) -> Bool { lhs.id == rhs.id }

    static let all: [MagicKeyword] = [
        MagicKeyword(id: "ultrathink", word: "ultrathink", hue: (0, 330)),
        MagicKeyword(id: "orchestrate", word: "orchestrate", hue: (150, 280)),
        MagicKeyword(id: "workflow", word: "workflowz", hue: (30, 150)),
        MagicKeyword(id: "jevify", word: "jevify", hue: (300, 420)),
    ]
}

struct KeywordMatch: Equatable, Sendable {
    let keyword: MagicKeyword
    /// UTF-16 offsets, like the core's.
    let start: Int
    let end: Int
}

/// Code spans and fences, masked so their contents never match.
nonisolated(unsafe) private let codePattern = try! NSRegularExpression(pattern: "```[\\s\\S]*?(```|$)|`[^`\\n]*`")
/// JavaScript's `\w` is ASCII only; spelled out so non-ASCII letters next to a keyword behave as in the core.
nonisolated(unsafe) private let keywordPatterns: [(MagicKeyword, NSRegularExpression)] = MagicKeyword.all.map { keyword in
    let pattern = "(?<![A-Za-z0-9_./\\\\@#$-])\(keyword.word)(?![A-Za-z0-9_/\\\\@#$-]|\\.[A-Za-z0-9_])"
    return (keyword, try! NSRegularExpression(pattern: pattern))
}

/// The core's `findMagicKeywords`: exact lowercase words standing alone as prose, so not inside `code`, fenced blocks,
/// paths, flags or identifiers (`/orchestrate`, `--ultrathink`, `my_jevify`, `orchestrate.ts` do not count).
func findMagicKeywords(_ text: String) -> [KeywordMatch] {
    let masked = NSMutableString(string: text)
    let whole = NSRange(location: 0, length: masked.length)
    for match in codePattern.matches(in: text, range: whole).reversed() {
        masked.replaceCharacters(in: match.range, with: String(repeating: " ", count: match.range.length))
    }
    let plain = masked as String
    var out: [KeywordMatch] = []
    for (keyword, regex) in keywordPatterns {
        for match in regex.matches(in: plain, range: NSRange(location: 0, length: masked.length)) {
            out.append(KeywordMatch(keyword: keyword, start: match.range.location, end: match.range.location + match.range.length))
        }
    }
    return out.sorted { $0.start < $1.start }
}

// MARK: - Queue

/// Sending the text of a queued message again steers that message instead of queueing a copy.
func queuedMatch(_ queue: [QueuedMessage], _ text: String) -> QueuedMessage? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return nil }
    return queue.first { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed }
}

/// The queued message a send steers: the one the text repeats, or with an empty box the oldest. Files make it a new
/// message, so a send with files never steers.
func steerTarget(_ queue: [QueuedMessage], text: String, hasFiles: Bool) -> QueuedMessage? {
    guard !hasFiles else { return nil }
    // Agent messages are delivered by the core at the next model request; the owner never steers them in.
    let owned = queue.filter { $0.source != "chat_send" }
    return text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? owned.first : queuedMatch(owned, text)
}

// MARK: - Slash commands

/// One composer slash command; what it does lives with the chat screen. Names, order and wording follow the web
/// client (`apps/web/src/views/slash.ts`), less the commands that only make sense on a desktop.
struct SlashCommand: Identifiable, Equatable, Sendable {
    enum Need: Sendable { case none, idle }

    let name: String
    /// Shown after the name: `<required>` or `[optional]`.
    let args: String?
    let description: String
    var need: Need = .none

    var id: String { name }
    var requiresArgs: Bool { args?.hasPrefix("<") ?? false }

    static let all: [SlashCommand] = [
        SlashCommand(name: "switch", args: "[model]", description: "Switch model for this chat; fuzzy ids, model:level"),
        SlashCommand(name: "btw", args: "<question>", description: "Ask a side question without adding it to the chat"),
        SlashCommand(name: "new", args: nil, description: "Clear this chat and start fresh in the same tab"),
        SlashCommand(name: "clear", args: nil, description: "Clear this chat and start fresh in the same tab"),
        SlashCommand(name: "plan", args: nil, description: "Toggle plan mode (agent plans before executing)"),
        SlashCommand(name: "compact", args: nil, description: "Manually compact the chat context", need: .idle),
        SlashCommand(name: "models", args: "[model]", description: "Switch model for this chat"),
        SlashCommand(name: "goal", args: "[objective | pause | resume | drop]", description: "Set, pause, resume or drop the chat's goal"),
        SlashCommand(name: "vibe", args: nil, description: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)"),
        SlashCommand(name: "advisor", args: "[on | off | status]", description: "Toggle the advisor (a second model that reviews each turn and injects notes)"),
        SlashCommand(name: "rename", args: "[title]", description: "Rename this chat (omit title to generate)"),
        SlashCommand(name: "model", args: "[model]", description: "Switch model for this chat"),
        SlashCommand(name: "effort", args: "<level>", description: "Set thinking effort for this chat"),
        SlashCommand(name: "queue", args: "<message>", description: "Queue a message for after the agent yields"),
        SlashCommand(name: "usage", args: nil, description: "Show token use and cost of the last request"),
        SlashCommand(name: "context", args: nil, description: "Show how full the context window is"),
        SlashCommand(name: "fork", args: nil, description: "Fork this chat into a new one", need: .idle),
        SlashCommand(name: "pin", args: nil, description: "Pin this chat at the top of the list"),
        SlashCommand(name: "unpin", args: nil, description: "Unpin this chat"),
        SlashCommand(name: "handoff", args: nil, description: "Summarize the chat into a handoff and compact in place", need: .idle),
        SlashCommand(name: "dump", args: nil, description: "Copy the chat transcript to the clipboard"),
        SlashCommand(name: "delete", args: nil, description: "Delete this chat"),
        SlashCommand(name: "plan-review", args: nil, description: "Jump to the latest plan for review"),
        SlashCommand(name: "normal", args: nil, description: "Switch to normal mode"),
        SlashCommand(name: "orchestrate", args: nil, description: "Switch to orchestrate mode"),
        SlashCommand(name: "guided-goal", args: "[rough objective]", description: "Have the agent interview you, then set up goal mode"),
        SlashCommand(name: "guided-plan", args: "[rough idea]", description: "Have the agent interview you, then write a plan"),
        SlashCommand(name: "autoresearch", args: "[idea | resume | stop]", description: "Run an autonomous benchmark-and-keep experiment loop"),
    ]

    /// What follows "/" while only a name is typed (`/na`), or nil once anything else is (a space, a path).
    static func query(_ text: String) -> String? {
        // Command files may be namespaced (`frontend:component`).
        guard text.range(of: #"^/[\w.:-]*$"#, options: .regularExpression) != nil else { return nil }
        return String(text.dropFirst())
    }

    /// Name prefix matches first, then names containing the query, in registry order.
    static func filter(_ query: String, in commands: [SlashCommand] = all) -> [SlashCommand] {
        let q = query.lowercased()
        return commands.filter { $0.name.hasPrefix(q) } + commands.filter { !$0.name.hasPrefix(q) && $0.name.contains(q) }
    }

    /// `/name rest` → the command and its arguments; nil for anything else, so "/Users/x" or an unknown `/word` is an
    /// ordinary message.
    static func parse(_ text: String, in commands: [SlashCommand] = all) -> (command: SlashCommand, args: String)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = trimmed.firstMatch(of: /^\/([\w.-]+)(?:\s+([\s\S]*))?$/),
              let command = commands.first(where: { $0.name == match.1.lowercased() }) else { return nil }
        return (command, match.2.map(String.init) ?? "")
    }

    /// Effort words OMP accepts, as thinking levels.
    static let levels: [String: ThinkingLevel] = [
        "auto": .auto, "off": .none, "none": .none, "low": .low, "medium": .medium, "med": .medium, "high": .high, "xhigh": .xhigh, "max": .max, "ultra": .ultra, "persistent": .persistent,
    ]

    /// Asked through `thread/btw` when `/rename` has no title.
    static let titlePrompt = "Reply with only a short 3-6 word title for this chat, no quotes."

    /// A generated title's first line without markdown or wrapping quotes, at most 80 characters.
    static func cleanTitle(_ answer: String) -> String {
        let line = answer.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "\n", omittingEmptySubsequences: false).first.map(String.init) ?? ""
        let bare = line.replacingOccurrences(of: #"[*_`#]"#, with: "", options: .regularExpression)
            .replacingOccurrences(of: #"^["'“‘\s]+|["'”’.\s]+$"#, with: "", options: .regularExpression)
        return String(bare.prefix(80))
    }
}

/// Lowercase without spaces, dots, dashes or underscores, for fuzzy model names.
private func squash(_ text: String) -> String {
    text.lowercased().replacingOccurrences(of: #"[\s_.-]+"#, with: "", options: .regularExpression)
}

private func isSubsequence(_ query: String, of text: String) -> Bool {
    var rest = Substring(query)
    for character in text where character == rest.first { rest = rest.dropFirst() }
    return rest.isEmpty
}

/// Best model for a fuzzy query over ids, bare names and labels: exact, then prefix, then substring, then in-order
/// letters; shorter ids win ties (the web client's `matchModel`).
func matchModel(_ models: [ModelInfo], _ query: String) -> ModelInfo? {
    let q = squash(query)
    guard !q.isEmpty else { return nil }
    var best: ModelInfo?
    var bestScore = 0
    for model in models {
        let hay = [model.id, lastPathComponent(model.id), modelLabel(model.id)].map(squash)
        let score = hay.contains(q) ? 4 : hay.contains { $0.hasPrefix(q) } ? 3 : hay.contains { $0.contains(q) } ? 2 : hay.contains { isSubsequence(q, of: $0) } ? 1 : 0
        if score > bestScore || (score == bestScore && score > 0 && best.map { model.id.count < $0.id.count } == true) {
            best = model
            bestScore = score
        }
    }
    return best
}
