import Foundation

// Turn checkpoints: the Git working tree the core captured before each turn of a project chat. Pure mapping from the
// held turns and items; previews and restores are the core's (`thread/checkpoint/preview`, `thread/checkpoint/restore`).

/// One turn's checkpoint in Work → Checkpoints.
struct CheckpointRow: Identifiable, Hashable, Sendable {
    let turnId: String
    /// The turn's 0-based index; titles count from 1, as the core's own restore notice does.
    let turnIndex: Int
    let checkpoint: TurnCheckpoint
    /// The owner's prompt that started the turn, on one line; nil when the turn's prompt is not held or was an agent's.
    let prompt: String?

    var id: String { turnId }
    var title: String { "Before Turn \(turnIndex + 1)" }
    var shortTree: String { String(checkpoint.tree.prefix(7)) }
    var shortHead: String? { checkpoint.head.map { String($0.prefix(7)) } }

    static let promptLimit = 140

    /// Turns that recorded a checkpoint, newest first.
    static func rows(turns: [Turn], items: [Item]) -> [CheckpointRow] {
        var prompts: [String: String] = [:]
        for case .user(let message) in items where prompts[message.turnId] == nil && AgentEntry(message) == nil {
            let line = message.text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            guard !line.isEmpty else { continue }
            prompts[message.turnId] = line.count > promptLimit ? String(line.prefix(promptLimit - 1)) + "…" : line
        }
        return turns
            .compactMap { turn in
                turn.checkpoint.map { CheckpointRow(turnId: turn.id, turnIndex: turn.index, checkpoint: $0, prompt: prompts[turn.id]) }
            }
            .sorted { $0.turnIndex > $1.turnIndex }
    }

    /// "today 4:12 AM", "yesterday 9:03 PM", "Mon 8:00 AM", "Nov 28 10:15 AM": when the tree was captured, in the
    /// owner's calendar. Nil when the core's timestamp does not parse.
    static func time(_ iso: String, now: Date = .now, calendar: Calendar = .current, locale: Locale = .current) -> String? {
        guard let date = parseISODate(iso) else { return nil }
        let day = HomeInbox.day(date, now: now, calendar: calendar, locale: locale)
        let clock = date.formatted(Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone).hour().minute())
        return "\(day) \(clock)"
    }
}

/// The A/M/D mark a changed file carries.
enum CheckpointFileStatus: String, Sendable {
    case added, modified, deleted, other

    init(_ file: CheckpointDiffFile) {
        self = CheckpointFileStatus(rawValue: file.status) ?? .other
    }

    var letter: String {
        switch self {
        case .added: "A"
        case .modified: "M"
        case .deleted: "D"
        case .other: "?"
        }
    }

    /// For VoiceOver: what restoring does to the file is the reverse, so the label names only how it differs now.
    var label: String {
        switch self {
        case .added: "Added since"
        case .modified: "Modified since"
        case .deleted: "Deleted since"
        case .other: "Changed since"
        }
    }
}

/// "3 restored, 1 removed": a restore's outcome in the core's own words.
func checkpointRestoreSummary(_ result: CheckpointRestore) -> String {
    let parts = [
        result.restored.isEmpty ? nil : "\(result.restored.count) restored",
        result.removed.isEmpty ? nil : "\(result.removed.count) removed",
    ].compactMap(\.self)
    return parts.isEmpty ? "Working tree already matched" : parts.joined(separator: ", ")
}
