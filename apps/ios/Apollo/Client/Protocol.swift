import Foundation
import os

/// Wire types for Apollo client protocol v1 (`packages/protocol/src/index.ts`).
/// Decode-only: the core's store is the source of truth and the app never re-encodes its state.
enum ApolloProtocol {
    static let version = 1
}

let protocolLog = Logger(subsystem: Bundle.main.bundleIdentifier ?? "apollo", category: "protocol")

// MARK: - JSON

/// Arbitrary JSON: request params, tool input and connection settings.
enum JSONValue: Codable, Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int)
    case number(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    init(from decoder: any Decoder) throws {
        let c = try decoder.singleValueContainer()
        if c.decodeNil() { self = .null }
        else if let v = try? c.decode(Bool.self) { self = .bool(v) }
        else if let v = try? c.decode(Int.self) { self = .int(v) }
        else if let v = try? c.decode(Double.self) { self = .number(v) }
        else if let v = try? c.decode(String.self) { self = .string(v) }
        else if let v = try? c.decode([JSONValue].self) { self = .array(v) }
        else { self = .object(try c.decode([String: JSONValue].self)) }
    }

    func encode(to encoder: any Encoder) throws {
        var c = encoder.singleValueContainer()
        switch self {
        case .null: try c.encodeNil()
        case .bool(let v): try c.encode(v)
        case .int(let v): try c.encode(v)
        case .number(let v): try c.encode(v)
        case .string(let v): try c.encode(v)
        case .array(let v): try c.encode(v)
        case .object(let v): try c.encode(v)
        }
    }

    /// `.string`, or `.null` for nil (the core distinguishes null from an omitted key).
    static func optional(_ value: String?) -> JSONValue {
        value.map(JSONValue.string) ?? .null
    }

    subscript(key: String) -> JSONValue? {
        guard case .object(let object) = self else { return nil }
        return object[key]
    }

    /// Scalars as bare text, containers as JSON.
    var text: String {
        switch self {
        case .null: ""
        case .bool(let v): String(v)
        case .int(let v): String(v)
        case .number(let v): String(v)
        case .string(let v): v
        case .array, .object: pretty
        }
    }

    var pretty: String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) } ?? ""
    }

    var isEmpty: Bool {
        switch self {
        case .null: true
        case .object(let v): v.isEmpty
        case .array(let v): v.isEmpty
        default: false
        }
    }
}

// MARK: - Enums

/// String enums that decode a value added by a newer core to a safe fallback instead of failing the event.
protocol WireEnum: RawRepresentable, Decodable, Sendable, Hashable where RawValue == String {
    static var fallback: Self { get }
}

extension WireEnum {
    init(from decoder: any Decoder) throws {
        self = Self(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .fallback
    }
}

enum ThreadStatus: String, WireEnum {
    case idle, running, waitingApproval = "waiting_approval", error
    static let fallback = ThreadStatus.idle
}

enum ThreadMode: String, WireEnum, CaseIterable {
    case plan, normal, orchestrate
    static let fallback = ThreadMode.normal
}

enum ThinkingLevel: String, WireEnum, CaseIterable, Encodable {
    case auto, none, low, medium, high, xhigh, max, ultra, persistent
    static let fallback = ThinkingLevel.auto

    var label: String {
        switch self {
        case .auto: "Auto"
        case .none: "Off"
        case .low: "Low"
        case .medium: "Medium"
        case .high: "High"
        case .xhigh: "Extra high"
        case .max: "Maximum"
        case .ultra: "Ultra"
        case .persistent: "Persistent (up to 24 h)"
        }
    }
}

enum Autonomy: String, WireEnum, CaseIterable {
    case off, low, medium, high
    /// Unknown levels read as the strictest one.
    static let fallback = Autonomy.off

    /// "max" (Unrestricted) existed briefly on 2026-11-17 and is Full access now; an older core may still send it.
    init(from decoder: any Decoder) throws {
        let raw = try decoder.singleValueContainer().decode(String.self)
        self = raw == "max" ? .high : Autonomy(rawValue: raw) ?? .fallback
    }
}

/// `Thread.surface_v1`: the simple Chat side or the full Work side. Unknown values read as Work, like omission.
enum ThreadSurface: String, WireEnum, CaseIterable {
    case chat, work
    static let fallback = ThreadSurface.work
}

enum TurnStatus: String, WireEnum {
    case running, completed, aborted, error
    static let fallback = TurnStatus.error
}

enum ToolTier: String, WireEnum {
    case read, write, exec
    /// Unknown tiers fail closed, like the core.
    static let fallback = ToolTier.exec
}

enum ToolStatus: String, WireEnum {
    case pending, inProgress = "in_progress", completed, failed, denied
    static let fallback = ToolStatus.pending
}

enum ApprovalDecision: String, WireEnum {
    case allowOnce = "allow_once", allowSession = "allow_session", deny
    /// A decision this client does not know; the request is still resolved.
    case resolved
    static let fallback = ApprovalDecision.resolved
}

enum ConnectionKind: String, WireEnum {
    case local, ssh
    /// A kind contributed by a plugin this client does not know.
    case other
    static let fallback = ConnectionKind.other
}

enum ConnectionHealth: String, WireEnum {
    case unknown, ok, error
    static let fallback = ConnectionHealth.unknown
}

enum NoticeLevel: String, WireEnum {
    case info, warning, error
    static let fallback = NoticeLevel.info
}

enum GoalStatus: String, WireEnum {
    case active, paused, complete
    /// An unknown status offers no controls that could change it.
    static let fallback = GoalStatus.complete
}

enum TodoStatus: String, WireEnum {
    case pending, inProgress = "in_progress", done
    static let fallback = TodoStatus.pending
}

enum PlanDecision: String, WireEnum {
    case approved, refine, keepPlanning = "keep_planning"
    /// A decision this client does not know; the plan is still decided.
    case resolved
    static let fallback = PlanDecision.resolved
}

/// An optional field that reads as nil when a newer core sends a shape this client cannot decode, so one new field
/// never drops the whole thread.
@propertyWrapper
struct Lenient<Value: Decodable & Equatable & Sendable>: Decodable, Equatable, Sendable {
    var wrappedValue: Value?

    init(wrappedValue: Value?) {
        self.wrappedValue = wrappedValue
    }

    init(from decoder: any Decoder) throws {
        wrappedValue = try? decoder.singleValueContainer().decode(Value.self)
    }
}

extension KeyedDecodingContainer {
    func decode<Value>(_ type: Lenient<Value>.Type, forKey key: Key) throws -> Lenient<Value> {
        try decodeIfPresent(type, forKey: key) ?? Lenient(wrappedValue: nil)
    }
}

// MARK: - Threads and turns

struct UsageSnapshot: Decodable, Equatable, Sendable {
    let inputTokens: Double
    let outputTokens: Double?
    let cacheReadTokens: Double?
    let contextWindow: Double?
    let modelId: String?
    let costUsd: Double?
}

struct ModelFallback: Codable, Equatable, Sendable {
    var model: String
    var thinking: ThinkingLevel?

    var json: JSONValue {
        var fields: [String: JSONValue] = ["model": .string(model)]
        if let thinking { fields["thinking"] = .string(thinking.rawValue) }
        return .object(fields)
    }
}

struct ThreadWorkspace: Decodable, Equatable, Sendable {
    let repositoryRoot: String?
    let worktreePath: String?
    let branch: String?
    let staged: Int?
    let unstaged: Int?
    let untracked: Int?
    let pr: String?
}

/// A protocol `Thread` (renamed: Foundation already has one).
struct ChatThread: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let title: String
    let projectRoot: String?
    let projectLabel: String?
    let connectionId: String
    let model: String
    let thinking: ThinkingLevel?
    @Lenient var fallbackChain_v1: [ModelFallback]? = nil
    let mode: ThreadMode
    let autonomy: Autonomy
    let status: ThreadStatus
    let updatedAt: String
    /// Older payloads may omit it; agent cards use it to match a `task` call to the child it started.
    let createdAt: String?
    let usage: UsageSnapshot?
    let parentThreadId: String?
    let lineageKind: String?
    /// Older threads omit it; omission means unpinned.
    let pinned: Bool?
    /// Where a pinned thread sits among the pins, lower first; omitted, null or unreadable sorts after the ordered pins.
    /// Unpinning clears it and pinning appends to the end (core). Written with `thread/update { pinOrder_v1 }`.
    @Lenient var pinOrder_v1: Double? = nil
    /// Messages sent while a run was busy, oldest first.
    @Lenient var queue: [QueuedMessage]?
    /// Goal mode's one objective; nil when none is set.
    @Lenient var goal: Goal?
    /// The agent's todo list (core `todo` tool).
    @Lenient var todos: [TodoItem]?
    /// Vibe mode (`/vibe`); omitted or null: off.
    @Lenient var vibe: VibeState?
    /// The advisor (`/advisor`); omitted or null: off.
    @Lenient var advisor: AdvisorSettings?
    /// Set on a vibe worker (a subagent child): its flavor, session name and whether its director killed it.
    @Lenient var vibeWorker: VibeWorkerInfo?
    /// Agent threads only: parked by pause_subagent until resumed, stopped or the core restarts. Omitted: not paused.
    var agentPaused: Bool? = nil
    /// Chat mode: "chat" for a simple everyday chat (no project, the core's own connection), "work" or omitted for the
    /// full workspace view. A Chat thread moves to Work one way, through `thread/update { surface_v1: "work" }`.
    @Lenient var surface_v1: ThreadSurface? = nil
    /// Desk: the session works in its own Git worktree (`thread/worktree/*`). Omitted, null or unreadable: none.
    @Lenient var worktree_v1: SessionWorktree? = nil
    /// Desk: the newest rewind, until a later message is sent or it is undone. Omitted, null or unreadable: none.
    @Lenient var lastRewind_v1: RewindSummary? = nil

    /// This thread's own surface; omitted (every chat before Chat mode) is Work.
    var surface: ThreadSurface { surface_v1 == .chat ? .chat : .work }
    var isChat: Bool { surface == .chat }
    /// The project folder the session belongs to: its checkout while it works in its own worktree, so it lists (and a
    /// new session there starts) with the project rather than in a folder of its own.
    var homeRoot: String? { worktree_v1?.checkoutRoot ?? projectRoot }
    var isPinned: Bool { pinned ?? false }
    var isSubagent: Bool { lineageKind == "subagent" }
    var displayTitle: String { title.isEmpty ? "Untitled" : title }
    var isBusy: Bool { status == .running || status == .waitingApproval }
}

struct VibeWorkerInfo: Decodable, Equatable, Sendable {
    /// "fast" or "good".
    let cli: String
    let name: String
    let killed: Bool?
}

struct VibeState: Decodable, Equatable, Sendable {
    let on: Bool
}

struct AdvisorSettings: Decodable, Equatable, Sendable {
    let on: Bool
    /// Reviewing model; nil: the chat's own model.
    let model: String?
}

struct QueuedMessage: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let text: String
    let attachmentIds: [String]?
    /// "chat_send" for an agent's message, which the core delivers at the run's next model request; nil when the owner's.
    var source: String? = nil
    /// Desk: a queued `thread/command/run`; `text` is already expanded. Omitted or unreadable: a plain message.
    @Lenient var command_v1: SentCommand? = nil
}

struct Goal: Decodable, Equatable, Sendable {
    /// Markdown with an Objective section first.
    let objective: String
    let status: GoalStatus
    let tokenBudget: Double?
    let tokensUsed: Double

    /// First non-empty line of the objective, without a leading "## Objective" heading.
    var headline: String {
        let lines = objective.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
        let first = lines.first ?? ""
        if first.range(of: #"^#+\s*objective$"#, options: [.regularExpression, .caseInsensitive]) != nil {
            return lines.count > 1 ? lines[1] : first
        }
        return first.replacingOccurrences(of: #"^#+\s*"#, with: "", options: .regularExpression)
    }
}

struct TodoItem: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let text: String
    let status: TodoStatus
}

struct Turn: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let threadId: String
    let index: Int
    let status: TurnStatus
    let error: String?
    /// Omitted by older payloads; agent cards time a child's turn with them.
    let startedAt: String?
    let endedAt: String?
    /// The working tree captured before this turn ran; nil for turns outside a Git project and on older cores.
    /// `turn/checkpoint` replaces it in place (a restore stamps `restoredAt`).
    var checkpoint: TurnCheckpoint? = nil
}

/// A non-destructive Git working-tree snapshot taken before a turn started (`refs/apollo/checkpoints/...`).
struct TurnCheckpoint: Codable, Hashable, Sendable {
    let tree: String
    let head: String?
    let branch: String?
    let capturedAt: String
    let ref: String
    var restoredAt: String? = nil
}

/// A file that differs between a checkpoint and the working tree now: `added`, `modified` or `deleted`.
struct CheckpointDiffFile: Codable, Equatable, Sendable, Identifiable {
    let path: String
    let status: String
    var id: String { path }
}

/// `thread/checkpoint/preview`: what restoring `tree` would change.
struct CheckpointPreview: Decodable, Equatable, Sendable {
    let tree: String
    let files: [CheckpointDiffFile]
}

/// `thread/checkpoint/restore`: `backupTree` is the working tree just before the restore, so restoring it undoes this.
struct CheckpointRestore: Decodable, Equatable, Sendable {
    let ok: Bool
    let tree: String
    let backupTree: String
    let restored: [String]
    let removed: [String]
}

// MARK: - Items

struct AttachmentInfo: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let name: String
    let mimeType: String
    /// Bytes; every core sends it, older fixtures may not.
    var size: Int? = nil

    var isVideo: Bool { mimeType.hasPrefix("video/") }
}

enum ToolContent: Decodable, Equatable, Sendable {
    case text(String)
    case diff(path: String, oldText: String, newText: String)
    case terminal(command: String, output: String, exitCode: Int?)
    case unsupported(String)

    private enum Key: String, CodingKey { case type, text, path, oldText, newText, command, output, exitCode }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "text":
            self = try .text(c.decode(String.self, forKey: .text))
        case "diff":
            self = try .diff(path: c.decode(String.self, forKey: .path), oldText: c.decode(String.self, forKey: .oldText), newText: c.decode(String.self, forKey: .newText))
        case "terminal":
            self = try .terminal(command: c.decode(String.self, forKey: .command), output: c.decode(String.self, forKey: .output), exitCode: c.decodeIfPresent(Int.self, forKey: .exitCode))
        default:
            self = .unsupported(type)
        }
    }
}

struct UserMessage: Decodable, Equatable, Sendable {
    let id: String
    let threadId: String
    let turnId: String
    var text: String
    let attachments: [AttachmentInfo]?
    /// Sent into a running turn.
    let steered: Bool?
    /// `guided-goal` or `guided-plan` when sent as a guided interview.
    let directive: String?
    /// The channel a plugin brought it in from (`imessage`, `phone`); nil when typed in the app.
    var source: String? = nil
    /// Recorded message instant; absent in older histories.
    var createdAt: String? = nil
    /// Desk: sent with `thread/command/run`; `text` holds the expanded prompt. Omitted or unreadable: a plain message.
    @Lenient var command_v1: SentCommand? = nil
}

/// `assistant_message` and `reasoning` share this shape.
struct AgentText: Decodable, Equatable, Sendable {
    let id: String
    let threadId: String
    let turnId: String
    var text: String
    let complete: Bool
    /// Optional for forward-compatible assistant payloads; generated images normally arrive on tool calls.
    let attachments: [AttachmentInfo]?
    /// Recorded message instant, preserved through streamed deltas.
    var createdAt: String? = nil
}

struct ToolCall: Decodable, Equatable, Sendable {
    let id: String
    let threadId: String
    let turnId: String
    let name: String
    var title: String
    let tier: ToolTier
    var status: ToolStatus
    let input: JSONValue?
    var content: [ToolContent]
    /// Files the tool produced (images), fetched by id; absent on older items.
    let attachments: [AttachmentInfo]?
    let output: String?
    let error: String?
    let startedAt: String?
    let endedAt: String?
    /// The claude.ai artifact a Claude Code `Artifact` call acted on, when the core recorded it; absent on every other
    /// call and on older cards (`claudeArtifact` then derives it).
    var artifact: ProviderArtifact? = nil
}

struct ApprovalRequest: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let createdAt: String
    let threadId: String
    let turnId: String
    let requestId: String
    let toolName: String
    let tier: ToolTier
    let title: String
    /// Why Apollo asks, in plain words ("Make a commit: …", "Delete ~/.ssh, a protected folder in your home"), for a
    /// protected delete or one of the owner's gates. Absent from older cores and for ordinary approvals.
    var reason: String? = nil
    /// The exact command or diff the core will run if allowed.
    let content: [ToolContent]
    var decision: ApprovalDecision?
    let expiresAt: String
}

/// A question the agent asked (`ask_user`). `answer` is nil while the core waits and stays nil when its turn ended
/// without one (a steer, a stop, a restart), so only `pendingQuestions` and `question/answered` tell the two apart.
struct QuestionRequest: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let createdAt: String
    let threadId: String
    let turnId: String
    let requestId: String
    let question: String
    /// 2–5 distinct choices as offered; the only answers the core accepts, verbatim.
    let options: [String]
    /// The owner's own written text, or (single choice) the chosen option.
    var answer: String?
    /// Only from cores before Dec 8 2026, whose questions expired. A current core's question has no deadline and no
    /// such field: requiring it made every question fail to decode, so none was shown.
    var expiresAt: String? = nil
    /// True when any number of options may be ticked together. Absent from older cores: one choice.
    var multiple: Bool? = nil
    /// Ticked options of a multiple-choice question, in option order. Absent from older cores.
    var answers: [String]? = nil
}

struct Notice: Decodable, Equatable, Sendable {
    /// Who an imported notice came from when it was not the owner: an agent, a reminder, an incoming message.
    struct Context: Decodable, Equatable, Sendable {
        let source: String
        let speaker: String
    }

    let id: String
    let threadId: String
    let turnId: String
    let level: NoticeLevel
    let text: String
    let context: Context?
    /// Set on an advisor note: shown with an "Advisor" label.
    @Lenient var advisor: AdvisorNote?
}

/// Who left an advisor note and how much it matters ("nit", "concern" or "blocker").
struct AdvisorNote: Decodable, Equatable, Sendable {
    let severity: String?
    let model: String?
}

/// Plan mode's finished plan, waiting for the owner: approve and run it, refine it, or keep planning.
struct PlanProposal: Decodable, Equatable, Sendable {
    let id: String
    let threadId: String
    let turnId: String
    let title: String
    /// The plan, markdown.
    let text: String
    var decision: PlanDecision?
}

/// Recorded provider request metadata; omissions remain unknown on older cores.
struct ModelRequest: Decodable, Equatable, Sendable {
    let id: String
    let threadId: String
    let turnId: String
    let model: String?
    var thinking: ThinkingLevel? = nil
    /// On Auto: "adaptive" (the model decided) or "picked" (Apollo chose `thinking` from the message).
    var autoEffort: String? = nil
    var firstTokenAt: String? = nil
    var cacheReadTokens: Double? = nil
    var costUsd: Double? = nil
    var contextWindow: Double? = nil
    var toolCalls: Int? = nil
    let startedAt: String?
    let endedAt: String?
    let error: String?
    let inputTokens: Double?
    let outputTokens: Double?
}

/// An item kind added by a newer core; kept so ordering and ids stay exact.
struct OtherItem: Decodable, Equatable, Sendable {
    let id: String
    let threadId: String
    let turnId: String
    let kind: String
}

enum Item: Decodable, Identifiable, Equatable, Sendable {
    case user(UserMessage)
    case assistant(AgentText)
    case reasoning(AgentText)
    case tool(ToolCall)
    case approval(ApprovalRequest)
    case question(QuestionRequest)
    case notice(Notice)
    case plan(PlanProposal)
    case modelRequest(ModelRequest)
    case other(OtherItem)

    private enum Key: String, CodingKey { case kind }

    /// Unknown kinds, and known kinds in a shape this client cannot read, become `.other`: never shown, never fatal.
    init(from decoder: any Decoder) throws {
        let kind = try decoder.container(keyedBy: Key.self).decode(String.self, forKey: .kind)
        do {
            switch kind {
            case "user_message": self = .user(try UserMessage(from: decoder))
            case "assistant_message": self = .assistant(try AgentText(from: decoder))
            case "reasoning": self = .reasoning(try AgentText(from: decoder))
            case "tool_call": self = .tool(try ToolCall(from: decoder))
            case "approval_request": self = .approval(try ApprovalRequest(from: decoder))
            case "question_request": self = .question(try QuestionRequest(from: decoder))
            case "notice": self = .notice(try Notice(from: decoder))
            case "plan_proposal": self = .plan(try PlanProposal(from: decoder))
            case "model_request": self = .modelRequest(try ModelRequest(from: decoder))
            default: self = .other(try OtherItem(from: decoder))
            }
        } catch {
            let detail = String(describing: error)
            protocolLog.error("\(kind, privacy: .public) item did not decode: \(detail, privacy: .public)")
            self = .other(try OtherItem(from: decoder))
        }
    }

    var id: String {
        switch self {
        case .user(let i): i.id
        case .assistant(let i), .reasoning(let i): i.id
        case .tool(let i): i.id
        case .approval(let i): i.id
        case .question(let i): i.id
        case .notice(let i): i.id
        case .plan(let i): i.id
        case .modelRequest(let i): i.id
        case .other(let i): i.id
        }
    }

    var turnId: String {
        switch self {
        case .user(let i): i.turnId
        case .assistant(let i), .reasoning(let i): i.turnId
        case .tool(let i): i.turnId
        case .approval(let i): i.turnId
        case .question(let i): i.turnId
        case .notice(let i): i.turnId
        case .plan(let i): i.turnId
        case .modelRequest(let i): i.turnId
        case .other(let i): i.turnId
        }
    }

    var threadId: String {
        switch self {
        case .user(let i): i.threadId
        case .assistant(let i), .reasoning(let i): i.threadId
        case .tool(let i): i.threadId
        case .approval(let i): i.threadId
        case .question(let i): i.threadId
        case .notice(let i): i.threadId
        case .plan(let i): i.threadId
        case .modelRequest(let i): i.threadId
        case .other(let i): i.threadId
        }
    }

    /// Folds `item/delta` exactly like the core's `fold`, so a live view equals a later snapshot.
    ///
    /// Each case moves its payload out and parks `self` on a storage-free placeholder before mutating, so the
    /// payload's String/Array buffer stays uniquely referenced and appends in place. Matching `(self, delta)` and
    /// mutating the bound copy while `self` still held the buffer copied the whole reply on every token.
    mutating func apply(_ delta: ItemDelta) {
        switch delta {
        case .text(let text):
            switch self {
            case .assistant(var message):
                self = Self.vacant
                message.text += text
                self = .assistant(message)
            case .reasoning(var message):
                self = Self.vacant
                message.text += text
                self = .reasoning(message)
            default:
                break
            }
        case .toolStatus(let status, let title):
            guard case .tool(var call) = self else { return }
            self = Self.vacant
            call.status = status
            if let title { call.title = title }
            self = .tool(call)
        case .toolContent(let content):
            guard case .tool(var call) = self else { return }
            self = Self.vacant
            // Terminal progress is a rolling tail: a frame replaces the previous one for the same command.
            if case .terminal(let command, _, _) = content {
                call.content.removeAll { existing in
                    guard case .terminal(let other, _, _) = existing else { return false }
                    return other == command
                }
            }
            call.content.append(content)
            self = .tool(call)
        case .unsupported:
            break
        }
    }

    /// Placeholder held only inside `apply` while a payload is moved out; empty strings allocate nothing.
    private static var vacant: Item { .other(OtherItem(id: "", threadId: "", turnId: "", kind: "")) }
}

enum ItemDelta: Decodable, Sendable {
    case text(String)
    case toolStatus(ToolStatus, title: String?)
    case toolContent(ToolContent)
    case unsupported

    private enum Key: String, CodingKey { case type, text, status, title, content }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        switch try c.decode(String.self, forKey: .type) {
        case "text": self = try .text(c.decode(String.self, forKey: .text))
        case "tool_status": self = try .toolStatus(c.decode(ToolStatus.self, forKey: .status), title: c.decodeIfPresent(String.self, forKey: .title))
        case "tool_content": self = try .toolContent(c.decode(ToolContent.self, forKey: .content))
        default: self = .unsupported
        }
    }
}

// MARK: - Events

/// Durable work belongs to a home chat, but never changes that chat's running state.
struct BackgroundJob: Decodable, Identifiable, Equatable, Sendable {
    enum Status: String, Decodable, Sendable {
        case queued, running, waiting, done, failed, cancelled
        var canCancel: Bool { self == .queued || self == .running || self == .waiting }
        var label: String {
            switch self {
            case .queued: "Queued"
            case .running: "Working"
            case .waiting: "Needs your input"
            case .done: "Done"
            case .failed: "Failed"
            case .cancelled: "Cancelled"
            }
        }
    }
    let id: String
    let pluginId: String
    let homeThreadId: String
    let childThreadId: String
    let status: Status
    let summary: String
    let error: String?
    let createdAt: String
    let updatedAt: String
}

/// `settings/get`'s new-chat defaults.
struct DefaultsSnapshot: Decodable, Sendable {
    struct Settings: Decodable, Sendable {
        let defaultMode: ThreadMode?
        let defaultAutonomy: Autonomy?
    }
    let settings: Settings
}

struct ActivityList: Decodable, Sendable {
    let activity: [ThreadActivity]
}

struct ThreadActivity: Decodable, Sendable {
    let threadId: String
    let readSeq: Int
    let replySeq: Int
    let status: String?
}

enum ApolloEvent: Decodable, Sendable {
    case threadRead(threadId: String, throughSeq: Int)
    case backgroundUpdated(BackgroundJob)
    case threadCreated(ChatThread)
    case threadUpdated(ChatThread)
    case threadDeleted(threadId: String)
    case turnStarted(Turn)
    case turnEnded(Turn)
    /// The working tree captured before `turnId` (or the same checkpoint stamped `restoredAt` after a restore).
    case turnCheckpoint(threadId: String, turnId: String, checkpoint: TurnCheckpoint)
    case itemStarted(Item)
    case itemCompleted(Item)
    case itemDelta(threadId: String, itemId: String, delta: ItemDelta)
    case approvalRequested(ApprovalRequest)
    case approvalResolved(threadId: String, requestId: String, decision: ApprovalDecision)
    case questionRequested(QuestionRequest)
    /// `answer` and `answers` both nil: the question expired or its turn ended without one. `answers` holds the
    /// ticked options of a multiple-choice question; `answer` any written text.
    case questionAnswered(threadId: String, requestId: String, answer: String?, answers: [String]? = nil)
    case connectionsChanged
    case unsupported(String)

    private enum Key: String, CodingKey { case type, thread, threadId, turn, turnId, checkpoint, item, itemId, delta, request, requestId, decision, answer, answers, job, throughSeq }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let type = try c.decode(String.self, forKey: .type)
        switch type {
        case "background/updated": self = try .backgroundUpdated(c.decode(BackgroundJob.self, forKey: .job))
        case "thread/created": self = try .threadCreated(c.decode(ChatThread.self, forKey: .thread))
        case "thread/updated": self = try .threadUpdated(c.decode(ChatThread.self, forKey: .thread))
        case "thread/deleted": self = try .threadDeleted(threadId: c.decode(String.self, forKey: .threadId))
        case "thread/read": self = try .threadRead(threadId: c.decode(String.self, forKey: .threadId), throughSeq: c.decode(Int.self, forKey: .throughSeq))
        case "turn/started": self = try .turnStarted(c.decode(Turn.self, forKey: .turn))
        case "turn/ended": self = try .turnEnded(c.decode(Turn.self, forKey: .turn))
        case "turn/checkpoint":
            self = try .turnCheckpoint(threadId: c.decode(String.self, forKey: .threadId), turnId: c.decode(String.self, forKey: .turnId),
                                       checkpoint: c.decode(TurnCheckpoint.self, forKey: .checkpoint))
        case "item/started": self = try .itemStarted(c.decode(Item.self, forKey: .item))
        case "item/completed": self = try .itemCompleted(c.decode(Item.self, forKey: .item))
        case "item/delta":
            self = try .itemDelta(threadId: c.decode(String.self, forKey: .threadId), itemId: c.decode(String.self, forKey: .itemId), delta: c.decode(ItemDelta.self, forKey: .delta))
        case "approval/requested": self = try .approvalRequested(c.decode(ApprovalRequest.self, forKey: .request))
        case "approval/resolved":
            self = try .approvalResolved(threadId: c.decode(String.self, forKey: .threadId), requestId: c.decode(String.self, forKey: .requestId), decision: c.decode(ApprovalDecision.self, forKey: .decision))
        case "question/requested": self = try .questionRequested(c.decode(QuestionRequest.self, forKey: .request))
        case "question/answered":
            self = try .questionAnswered(threadId: c.decode(String.self, forKey: .threadId), requestId: c.decode(String.self, forKey: .requestId), answer: c.decodeIfPresent(String.self, forKey: .answer),
                                         answers: c.decodeIfPresent([String].self, forKey: .answers))
        case "connections/changed": self = .connectionsChanged
        default: self = .unsupported(type)
        }
    }

    /// The thread an event belongs to (the core's `threadIdOf`).
    var threadId: String? {
        switch self {
        case .backgroundUpdated(let job): job.homeThreadId
        case .threadCreated(let t), .threadUpdated(let t): t.id
        case .threadDeleted(let id), .threadRead(let id, _): id
        case .turnStarted(let turn), .turnEnded(let turn): turn.threadId
        case .turnCheckpoint(let id, _, _): id
        case .itemStarted(let item), .itemCompleted(let item): item.threadId
        case .itemDelta(let id, _, _): id
        case .approvalRequested(let request): request.threadId
        case .approvalResolved(let id, _, _): id
        case .questionRequested(let request): request.threadId
        case .questionAnswered(let id, _, _, _): id
        case .connectionsChanged, .unsupported: nil
        }
    }
}

struct EventEnvelope: Sendable {
    let seq: Int
    let threadId: String?
    let event: ApolloEvent
}

extension EventEnvelope: Decodable {
    private enum Key: String, CodingKey { case seq, threadId, event }

    /// A body this client cannot decode still advances the cursor; the snapshot on next load repairs the view.
    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let seq = try c.decode(Int.self, forKey: .seq)
        self.seq = seq
        threadId = try c.decodeIfPresent(String.self, forKey: .threadId)
        do {
            event = try c.decode(ApolloEvent.self, forKey: .event)
        } catch {
            let detail = String(describing: error)
            protocolLog.error("event \(seq) did not decode: \(detail, privacy: .public)")
            event = .unsupported("undecodable")
        }
    }
}

// MARK: - Connections, models, server

struct Connection: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let kind: ConnectionKind
    /// User-chosen; the core never invents labels.
    let name: String
    let settings: [String: JSONValue]
    let health: ConnectionHealth
    let lastError: String?
}

struct ConnectionTestResult: Decodable, Equatable, Sendable {
    let ok: Bool
    let latencyMs: Double?
    let detail: String
}

struct ModelInfo: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    /// `anthropic` is the separately billed Claude API path; subscription routes keep their own provider.
    let provider: String?
    let contextWindow: Double?
    let thinkingLevels: [ThinkingLevel]?
    /// The runtime's own name for the model (`Opus 5.5`), when its catalog reports one.
    let displayName: String?
    /// The heading for `provider` when the app has no name of its own for it: a custom API's name as the owner typed it.
    var providerName: String? = nil
    /// Advertised input modalities; missing or empty means unknown, not text-only.
    var inputModalities: [String]? = nil
    var adaptiveThinking: Bool? = nil
    /// What the core's bundled models.dev catalog knows about the model, beside what the provider reported (which wins).
    @Lenient var catalog_v1: ModelCatalogInfo? = nil

    /// The row name without the provider's name in front, since the heading already says which provider it is. A
    /// custom API names its rows by raw model id; the catalog's name reads better there when it knows the model.
    var rowLabel: String? {
        let synthetic = displayName != nil && providerName != nil && displayName!.hasPrefix(providerName! + " · ")
        if synthetic || displayName == nil, provider?.hasPrefix("custom-") == true, let name = catalog_v1?.name { return name }
        guard let displayName, let providerName, synthetic else { return displayName }
        return String(displayName.dropFirst(providerName.count + 3))
    }
}

/// One model's entry in the core's bundled models.dev snapshot (MIT, models.dev). Prices are USD per million tokens.
struct ModelCatalogInfo: Decodable, Equatable, Sendable {
    let provider: String
    var name: String? = nil
    var contextWindow: Double? = nil
    var maxOutputTokens: Double? = nil
    var inputPerMTok: Double? = nil
    var outputPerMTok: Double? = nil
    var reasoning: Bool? = nil
    var vision: Bool? = nil
    var tools: Bool? = nil
    var openWeights: Bool? = nil
    var releaseDate: String? = nil
}

/// A provider mark as plain shapes: absolute M/L/C/Z path data with solid colours or `currentColor`; no markup.
struct ProviderGlyph: Decodable, Equatable, Sendable {
    struct Shape: Decodable, Equatable, Sendable {
        let d: String
        var fill: String? = nil
        var evenOdd: Bool? = nil
        var opacity: Double? = nil
        var stroke: String? = nil
        var strokeWidth: Double? = nil
    }
    let viewBox: [Double]
    let paths: [Shape]
}

/// `providers/logos`: a mark as a glyph or image bytes (PNG, JPEG, GIF, WebP or ICO). A provider with neither is left
/// out, and the app draws a monogram.
struct ProviderLogo: Decodable, Equatable, Sendable {
    struct Image: Decodable, Equatable, Sendable {
        let mimeType: String
        let dataBase64: String
    }
    let provider: String
    let source: String
    var glyph: ProviderGlyph? = nil
    var image: Image? = nil
    let version: String
}
struct ProviderLogoList: Decodable, Sendable { let logos: [ProviderLogo] }

/// A plugin secret's status (`plugins/secrets/status`); its value never leaves the core. `app`: saved from an app (wins
/// over the environment), `env`: the core's environment.
struct PluginSecretInfo: Decodable, Identifiable, Equatable, Sendable {
    enum Source: String, WireEnum {
        case app, env, unknown
        /// Unknown sources are neither removable nor labelled as the environment.
        static let fallback = Source.unknown
    }
    let name: String
    let configured: Bool
    let source: Source?
    var id: String { name }
}

struct PluginSecrets: Decodable, Sendable {
    let secrets: [PluginSecretInfo]
}

struct PluginSummary: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let state: String
    let error: String?
    let version: String?
    /// Host capabilities its manifest asks for; absent from older cores.
    let permissions: [String]?
    /// JSON Schema of its `pluginSettings` entry; absent from older cores.
    let settingsSchema: JSONValue?
    /// Secret names it receives (`plugins/secret/set`); present only with the `secrets` permission.
    let secretRefs: [String]?
    /// The manifest's display name; absent for plugins without one and from older cores.
    var title: String? = nil
    /// Built into the core (no plugin folder or process); still disable-able. Absent for ordinary plugins and from older cores.
    var builtin: Bool? = nil
    /// Where it came from: core, bundled (Apollo's plugins folder) or owner (the owner added it). Absent from older cores.
    var origin_v1: String? = nil
}

struct ServerInfo: Decodable, Equatable, Sendable {
    let serverVersion: String
    let protocolVersion: Int
    let plugins: [PluginSummary]
    /// Highest durable seq when hello ran.
    let seq: Int
}

/// A provider account on the core (`plugin/<pluginId>/auth/*`, owner only): the phase, who is signed in, and a sign-in
/// flow's official link and code. Sign-in tokens stay with the provider's own runtime on the core; nothing else in a
/// reply is decoded or kept.
struct ProviderAuthState: Decodable, Equatable, Sendable {
    enum Phase: String, WireEnum {
        case signedOut = "signed_out", pending, connected, needsReauth = "needs_reauth", unavailable, error
        /// A phase from a newer core never reads as signed in or as a flow to continue.
        static let fallback = Phase.error
    }

    struct Account: Decodable, Equatable, Sendable {
        let label: String?
        let plan: String?
    }

    struct Flow: Decodable, Equatable, Sendable {
        enum Mode: String, WireEnum {
            /// Open the link and enter `userCode` there (ChatGPT).
            case device
            /// Open the link, then paste back the code the provider's page shows (Claude).
            case code
            static let fallback = Mode.device
        }

        let id: String
        let url: String
        let mode: Mode
        let userCode: String?
        /// Epoch milliseconds.
        let expiresAt: Double

        var expires: Date { Date(timeIntervalSince1970: expiresAt / 1000) }
    }

    let phase: Phase
    let account: Account?
    let flow: Flow?
    let message: String?
}

struct ThreadSnapshot: Decodable, Sendable {
    let thread: ChatThread
    let turns: [Turn]
    let items: [Item]
    let pendingApprovals: [ApprovalRequest]
    /// Absent from cores older than questions.
    let pendingQuestions: [QuestionRequest]?
    /// Attach with `subscribe { after: seq }` for a gap-free stream.
    let seq: Int
    /// Which page of the chat this is, when one was asked for (`turnLimit_v1`). nil: every item is here, as from a core
    /// that predates pages.
    let history: SnapshotHistory?

    private enum Key: String, CodingKey { case thread, turns, items, pendingApprovals, pendingQuestions, seq, history = "history_v1" }

    /// An item that cannot be read at all (not even its id) is skipped instead of failing the whole chat.
    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        thread = try c.decode(ChatThread.self, forKey: .thread)
        turns = try c.decode([Turn].self, forKey: .turns)
        items = try c.decode([Skippable<Item>].self, forKey: .items).compactMap(\.value)
        pendingApprovals = try c.decode([Skippable<ApprovalRequest>].self, forKey: .pendingApprovals).compactMap(\.value)
        pendingQuestions = try c.decodeIfPresent([Skippable<QuestionRequest>].self, forKey: .pendingQuestions)?.compactMap(\.value)
        seq = try c.decode(Int.self, forKey: .seq)
        history = try c.decodeIfPresent(SnapshotHistory.self, forKey: .history)
    }
}

/// A windowed `thread/get`'s place in the chat (`history_v1`).
struct SnapshotHistory: Decodable, Equatable, Sendable {
    /// Nothing older than this reply exists.
    let complete: Bool
    /// Lowest turn index in this reply: `thread/get { beforeTurnIndex_v1 }` with it returns the page before.
    let beforeTurnIndex: Int?
    /// Turns older than this reply.
    let olderTurns: Int
    /// The chat's newest plan proposal, loaded or not.
    let latestPlanId: String?

    static let whole = SnapshotHistory(complete: true, beforeTurnIndex: nil, olderTurns: 0, latestPlanId: nil)

    init(complete: Bool, beforeTurnIndex: Int?, olderTurns: Int, latestPlanId: String?) {
        self.complete = complete
        self.beforeTurnIndex = beforeTurnIndex
        self.olderTurns = olderTurns
        self.latestPlanId = latestPlanId
    }

    private enum Key: String, CodingKey { case complete, beforeTurnIndex, olderTurns, latestPlanId }

    /// An incomplete page without a cursor to page from reads as complete: nothing could load the rest.
    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        let before = try c.decodeIfPresent(Int.self, forKey: .beforeTurnIndex)
        let reported = try c.decode(Bool.self, forKey: .complete)
        let older = try c.decodeIfPresent(Int.self, forKey: .olderTurns) ?? 0
        let whole = reported || before == nil
        complete = whole
        beforeTurnIndex = whole ? nil : before
        olderTurns = whole ? 0 : max(0, older)
        latestPlanId = try c.decodeIfPresent(String.self, forKey: .latestPlanId)
    }
}

/// One list element that decodes to nil instead of failing its list.
struct Skippable<Value: Decodable & Sendable>: Decodable, Sendable {
    let value: Value?

    init(from decoder: any Decoder) throws {
        do {
            value = try Value(from: decoder)
        } catch {
            let detail = String(describing: error)
            protocolLog.error("skipped an undecodable \(String(describing: Value.self), privacy: .public): \(detail, privacy: .public)")
            value = nil
        }
    }
}

struct ReplayPage: Decodable, Sendable {
    let events: [EventEnvelope]
    let nextAfter: Int
    let done: Bool
}

struct DirEntry: Decodable, Hashable, Sendable {
    let name: String
    let kind: String
    let isRepo: Bool?
}

struct DirListing: Decodable, Sendable {
    let path: String
    let entries: [DirEntry]
}

// MARK: - Result envelopes

struct ThreadList: Decodable, Sendable {
    let threads: [ChatThread]

    private enum Key: String, CodingKey { case threads }

    init(from decoder: any Decoder) throws {
        threads = try decoder.container(keyedBy: Key.self).decode([Skippable<ChatThread>].self, forKey: .threads).compactMap(\.value)
    }
}
struct ThreadResult: Decodable, Sendable { let thread: ChatThread }
struct ModelList: Decodable, Sendable {
    let models: [ModelInfo]
    let `default`: String?
}
struct ConnectionList: Decodable, Sendable { let connections: [Connection] }
struct ConnectionResult: Decodable, Sendable { let connection: Connection }
struct TurnStarted: Decodable, Sendable { let turnId: String }
struct SteeredItem: Decodable, Sendable { let itemId: String }
/// `thread/queue/add`: queued while busy, or started at once (`queued` nil) on an idle chat.
struct QueueAdded: Decodable, Sendable {
    let queued: QueuedMessage?
    let turnId: String?
}
struct BtwAnswer: Decodable, Sendable { let answer: String }
struct AutoresearchResult: Decodable, Sendable {
    let thread: ChatThread
    let notice: String?
}
struct Compacted: Decodable, Sendable { let throughSeq: Int }
struct Cursor: Decodable, Sendable { let seq: Int }
/// `{ ok: true }`.
struct Ack: Decodable, Sendable {}
/// `claude/key/status` and `claude/key/set`: whether a key is saved, never the key itself.
struct KeyStatus: Decodable, Sendable {
    let configured: Bool
    let requiresRestart: Bool?
}
/// `settings/get` and `settings/update`, reduced to the one setting the app changes: plugins the core keeps off.
struct PluginSwitches: Decodable, Sendable {
    struct Settings: Decodable, Sendable { let disabledPlugins: [String] }
    let settings: Settings
}

// MARK: - Errors

struct RPCError: LocalizedError, Equatable, Sendable {
    enum Code: String, Sendable {
        case unauthorized
        case notFound = "not_found"
        case staleCursor = "stale_cursor"
        case historyGap = "history_gap"
        case sessionBusy = "session_busy"
        case requestExpired = "request_expired"
        case invalidParams = "invalid_params"
        case pluginUnavailable = "plugin_unavailable"
        case internalError = "internal"
        /// Client side: the socket closed before a reply arrived.
        case disconnected
        case unknown
    }

    let code: Code
    let message: String

    var errorDescription: String? { message }

    static let disconnected = RPCError(code: .disconnected, message: "Not connected to Apollo.")
}

// MARK: - Dates

private let isoWithFraction = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
private let isoPlain = Date.ISO8601FormatStyle()

/// Core timestamps are `toISOString()` output.
func parseISODate(_ text: String) -> Date? {
    (try? isoWithFraction.parse(text)) ?? (try? isoPlain.parse(text))
}
