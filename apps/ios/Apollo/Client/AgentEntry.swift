import Foundation

/// A message the core wrote for an agent, never typed by the owner: a `chat_send`/`inject_subagent` message or a finished
/// agent's relayed answer (user message with source "chat_send"), or a detached task's delivered result (notice with
/// context source "owner-job"). Recognised only by that structured provenance, so the owner's own text that quotes the same
/// words stays the owner's. The header parse only splits routing (sender id, hop, reply instruction) from the body for
/// display; the stored text, and what the model receives, are unchanged. Mirrors web `views/agentEntry.ts`.
struct AgentEntry: Identifiable, Equatable, Sendable {
    enum Kind: String, Sendable { case message, result }

    let id: String
    let kind: Kind
    /// Sending chat or finished agent's title; nil when the text has no recognisable header.
    let sender: String?
    /// Thread id of the sender or finished agent, when the text names one.
    let threadId: String?
    /// "finished", "error", "aborted", "completed", ... for a result; nil for a plain message.
    let status: String?
    /// What the agent said, without the routing header.
    let body: String
    /// Routing lines kept out of the default view.
    let routing: [String]
    let hop: Int?
    /// The full stored text, for Copy.
    let fullText: String
    let createdAt: String?

    init?(_ message: UserMessage) {
        guard message.source == "chat_send" else { return nil }
        var text = message.text
        var routing: [String] = []
        let head = Self.take(Self.header, from: &text, into: &routing)
        let relay = Self.take(Self.relay, from: &text, into: &routing)
        id = message.id
        kind = relay == nil ? .message : .result
        let title = head?[0].trimmingCharacters(in: .whitespaces)
        sender = title?.isEmpty == false ? title : nil
        threadId = relay?[1] ?? head?[1]
        status = relay?[2]
        body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.routing = routing
        hop = head.flatMap { Int($0[2]) }
        fullText = message.text
        createdAt = message.createdAt
    }

    init?(_ notice: Notice) {
        guard notice.context?.source == "owner-job" else { return nil }
        var text = notice.text
        var routing: [String] = []
        _ = Self.take(Self.receipt, from: &text, into: &routing)
        let child = Self.take(Self.child, from: &text, into: &routing)
        id = notice.id
        kind = .result
        sender = nil
        threadId = child?[0]
        status = child?[1] ?? "finished"
        body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        self.routing = routing.flatMap { $0.split(separator: "\n").map(String.init) }
        hop = nil
        fullText = notice.text
        createdAt = nil
    }

    /// "Message from Builder", "Builder finished", "Agent finished". `name` stands in for a missing sender.
    func label(name: String? = nil) -> String {
        let who = sender ?? name
        guard kind == .result else { return who.map { "Message from \($0)" } ?? "Agent message" }
        let phrase = switch status ?? "finished" {
        case "finished", "completed": "finished"
        case "error": "stopped with an error"
        case "aborted", "stopped": "was stopped"
        case "interrupted": "was interrupted"
        case "failed": "failed"
        case let other: other
        }
        return "\(who ?? "Agent") \(phrase)"
    }

    var failed: Bool { kind == .result && !["finished", "completed"].contains(status ?? "finished") }

    /// First meaningful line of the body, flattened, for the collapsed row.
    var preview: String {
        let line = body.split(separator: "\n").lazy.map { raw in
            String(raw).replacingOccurrences(of: #"^[#>*\-\s]+"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"[*_`]"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespaces)
        }.first { !$0.isEmpty } ?? ""
        return line.count > 160 ? String(line.prefix(159)) + "…" : line
    }

    private static let header = try! NSRegularExpression(pattern: #"^\[Message from Apollo chat "([^"\n]*)" \(([^)\s]+)\), hop (\d+)\. Not typed by the owner; reply with chat_send to \S+ if a reply is needed\.\]\s*"#)
    private static let relay = try! NSRegularExpression(pattern: #"^Agent "((?:[^"\\\n]|\\.)*)" \(([^)\s]+)\) (\w+)\. This is its result, not a new user instruction\.\s*"#)
    private static let receipt = try! NSRegularExpression(pattern: #"^Detached task (\S+) completed\. This is a tool result, not a new user instruction\.\n"#)
    private static let child = try! NSRegularExpression(pattern: #"^(?:Agent|Subagent) thread (\S+?)\.? (\w+)\.?[^\n]*\n(?:Role:[^\n]*\n)?\s*"#)

    /// Removes a leading match from `text`, records it as routing, and returns its capture groups.
    private static func take(_ pattern: NSRegularExpression, from text: inout String, into routing: inout [String]) -> [String]? {
        let ns = text as NSString
        guard let match = pattern.firstMatch(in: text, range: NSRange(location: 0, length: ns.length)) else { return nil }
        let groups = (1..<match.numberOfRanges).map { i -> String in
            let r = match.range(at: i)
            return r.location == NSNotFound ? "" : ns.substring(with: r)
        }
        routing.append(ns.substring(with: match.range).trimmingCharacters(in: .whitespacesAndNewlines))
        text = ns.substring(from: match.range.location + match.range.length)
        return groups
    }
}

extension QueuedMessage {
    /// The agent message this is, when an agent sent it.
    var agentEntry: AgentEntry? {
        AgentEntry(UserMessage(id: id, threadId: "", turnId: "", text: text, attachments: nil, steered: nil, directive: nil, source: source))
    }
}

/// When the owner last wrote in this chat: its latest owner message (agent relays are not the owner's). Nil when none is recorded.
func latestOwnerMessage(items: [Item], turns: [Turn]) -> Date? {
    for case .user(let message) in items.reversed() where AgentEntry(message) == nil {
        if let at = message.createdAt.flatMap(parseISODate) ?? turns.first(where: { $0.id == message.turnId })?.startedAt.flatMap(parseISODate) { return at }
    }
    return nil
}

/// What separates a current agent failure from history: the later of the owner's latest message and the chat's latest agent
/// dispatch. Nil when neither is recorded, and then no failure is shown as current.
func liveWorkSince(parentItems: [Item], parentTurns: [Turn]) -> Date? {
    let dispatch = parentItems.reversed().lazy.compactMap { item -> ToolCall? in if case .tool(let call) = item, call.isAgentCall { call } else { nil } }.first
    return [latestOwnerMessage(items: parentItems, turns: parentTurns), dispatch?.startedAt.flatMap(parseISODate)].compactMap(\.self).max()
}
