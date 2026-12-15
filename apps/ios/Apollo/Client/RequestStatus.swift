import Foundation

/// A view of durable request records, never inferred from the configured next-turn model.
struct RequestStatus {
    let thread: ChatThread
    let request: ModelRequest?
    let turn: Turn?

    init(thread: ChatThread, items: [Item], turns: [Turn]) {
        self.thread = thread
        let latestTurn = turns.max { $0.index < $1.index }
        turn = latestTurn
        request = items.reversed().compactMap { item -> ModelRequest? in
            guard case .modelRequest(let value) = item else { return nil }
            return value
        }.first { !thread.isBusy || $0.turnId == latestTurn?.id }
    }

    var actualModel: String? { request?.model }
    private var matchingUsage: UsageSnapshot? {
        guard let actualModel, thread.usage?.modelId == actualModel else { return nil }
        return thread.usage
    }
    var reportedInputTokens: Double? { request?.inputTokens ?? matchingUsage?.inputTokens }
    var reportedContextWindow: Double? { request?.contextWindow ?? matchingUsage?.contextWindow }

    var streamState: String {
        if thread.status == .waitingApproval { return "Waiting for input" }
        if thread.isBusy {
            guard let request else { return "Starting" }
            if request.endedAt != nil { return "Working between requests" }
            return request.firstTokenAt == nil ? "Waiting for first token" : "Streaming"
        }
        if request?.error == "aborted" { return "Stopped" }
        if request?.error == "steered" { return "Interrupted by a steer" }
        if request?.error != nil || thread.status == .error { return "Failed" }
        return "Idle"
    }
    var firstTokenSeconds: Double? {
        guard let start = request?.startedAt.flatMap(parseISODate),
              let first = request?.firstTokenAt.flatMap(parseISODate) else { return nil }
        return max(0, first.timeIntervalSince(start))
    }
    var requestSeconds: Double? {
        guard let start = request?.startedAt.flatMap(parseISODate),
              let end = request?.endedAt.flatMap(parseISODate) else { return nil }
        return max(0, end.timeIntervalSince(start))
    }
}

/// Both the picker and Shift+Tab use this exact catalog order.
func effortChoices(model: String?, models: [ModelInfo]) -> [ThinkingLevel] {
    [.auto] + (models.first { $0.id == model }?.thinkingLevels ?? []).filter { $0 != .auto }
}

func nextEffort(_ current: ThinkingLevel, choices: [ThinkingLevel]) -> ThinkingLevel {
    guard !choices.isEmpty else { return .auto }
    guard let index = choices.firstIndex(of: current) else { return choices[0] }
    return choices[(index + 1) % choices.count]
}
