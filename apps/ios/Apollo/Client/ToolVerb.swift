import Foundation

/// A tool call as Desk's compact list reads it: a past-tense verb and its target ("Read" · `BRIEF.md`,
/// "Ran" · `npm test`). The title's own leading verb is dropped when it repeats the kind.
enum ToolVerb {
    /// Leading words a tool title may start with, which the verb column already says.
    private static let leading: Set<String> = [
        "read", "edit", "edited", "write", "wrote", "fetch", "fetched", "search", "searched", "grep", "glob", "list",
        "view", "viewed", "run", "ran", "open", "opened", "find",
    ]

    static func verb(_ kind: ToolKind) -> String {
        switch kind {
        case .ask: "Asked"
        case .agent: "Started"
        case .search: "Searched"
        case .read: "Read"
        case .edit: "Edited"
        case .run, .git: "Ran"
        case .web: "Fetched"
        case .image: "Made"
        case .memory: "Memory"
        }
    }

    static func split(_ call: ToolCall) -> (verb: String, target: String) {
        let title = call.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let verb = verb(ToolKind(call))
        guard !title.isEmpty else { return (verb, call.name) }
        let words = title.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
        if words.count == 2, leading.contains(words[0].lowercased()) { return (verb, String(words[1])) }
        return (verb, title.hasPrefix("$ ") ? String(title.dropFirst(2)) : title)
    }
}
