import Foundation
import Testing
@testable import Apollo

struct RequestStatusTests {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
    private func thread(_ extra: String = "", status: String = "running") throws -> ChatThread {
        try decode(ChatThread.self, #"{"id":"t","title":"","connectionId":"c","model":"primary","thinking":"high","mode":"normal","autonomy":"low","status":"\#(status)","updatedAt":"2026-01-01T00:00:00Z"\#(extra)}"#)
    }
    private func request(_ id: String, turn: String, model: String = "fallback") throws -> Item {
        try decode(Item.self, #"{"kind":"model_request","id":"\#(id)","threadId":"t","turnId":"\#(turn)","model":"\#(model)","thinking":"low","startedAt":"2026-01-01T00:00:00Z","firstTokenAt":"2026-01-01T00:00:02Z","cacheReadTokens":123,"inputTokens":456,"outputTokens":78}"#)
    }

    @Test func oldPayloadsKeepUnknownsAndEmptyFallbacks() throws {
        let old = try thread()
        #expect(old.fallbackChain_v1 == nil)
        let request = try decode(ModelRequest.self, #"{"id":"r","threadId":"t","turnId":"u"}"#)
        #expect(request.model == nil && request.thinking == nil && request.costUsd == nil)
        let workspace = try decode(ThreadWorkspace.self, #"{"branch":"main","staged":0,"unstaged":1,"untracked":0,"pr":null}"#)
        #expect(workspace.repositoryRoot == nil && workspace.worktreePath == nil && workspace.branch == "main")
    }

    @Test func fallbackOrderEffortAndWireEncodingRoundTrip() throws {
        let chat = try thread(#","fallbackChain_v1":[{"model":"second","thinking":"xhigh"},{"model":"third"}]"#)
        #expect(chat.fallbackChain_v1?.map(\.model) == ["second", "third"])
        #expect(chat.fallbackChain_v1?.first?.thinking == .xhigh)
        let chain = try #require(chat.fallbackChain_v1)
        let encoded = try JSONEncoder().encode(chain)
        #expect(try JSONDecoder().decode([ModelFallback].self, from: encoded) == chain)
        #expect(chain[0].json == .object(["model": .string("second"), "thinking": .string("xhigh")]))
    }

    @Test func currentRequestUsesActualFallbackAndNeverNextTurnSettings() throws {
        let chat = try thread()
        let turn = try decode(Turn.self, #"{"id":"u2","threadId":"t","index":2,"status":"running"}"#)
        let records = try [request("r1", turn: "u1", model: "old"), request("r2", turn: "u2")]
        let status = RequestStatus(thread: chat, items: records, turns: [turn])
        #expect(status.actualModel == "fallback" && status.request?.thinking == .low)
        #expect(status.thread.model == "primary" && status.thread.thinking == .high)
        #expect(status.firstTokenSeconds == 2 && status.requestSeconds == nil)
        #expect(status.streamState == "Streaming")
        let starting = RequestStatus(thread: chat, items: [records[0]], turns: [turn])
        #expect(starting.actualModel == nil && starting.streamState == "Starting")
        #expect(status.request?.cacheReadTokens == 123)
    }

    @Test func contextNeverAttributesPreviousModelUsageToFallback() throws {
        let chat = try thread(#","usage":{"modelId":"primary","inputTokens":80000,"contextWindow":100000}"#, status: "idle")
        let unmeasured = try decode(Item.self, #"{"kind":"model_request","id":"r","threadId":"t","turnId":"u","model":"fallback"}"#)
        let status = RequestStatus(thread: chat, items: [unmeasured], turns: [])
        #expect(status.actualModel == "fallback")
        #expect(status.reportedInputTokens == nil && status.reportedContextWindow == nil)
        let measured = RequestStatus(thread: chat, items: [try request("r2", turn: "u")], turns: [])
        #expect(measured.reportedInputTokens == 456)
        #expect(measured.reportedContextWindow == nil)
    }

    @Test func effortsUseNativeCatalogAndWrapAtDefault() throws {
        let model = try decode(ModelInfo.self, #"{"id":"m","thinkingLevels":["low","high","max"]}"#)
        let choices = effortChoices(model: "m", models: [model])
        #expect(choices == [.auto, .low, .high, .max])
        #expect(nextEffort(.auto, choices: choices) == .low)
        #expect(nextEffort(.max, choices: choices) == .auto)
        #expect(effortChoices(model: "unknown", models: [model]) == [.auto])
        #expect(ThinkingLevel.auto.label == "Auto")
    }

    @Test func aLiveReadToolNamesItsFileAndLines() throws {
        let items = try decode([Item].self, #"[{"kind":"tool_call","id":"c","threadId":"t","turnId":"u","name":"read_file","title":"read","tier":"read","status":"in_progress","input":{"path":"/src/a.swift"},"content":[{"type":"text","text":"12\tlet a = 1\n13\tlet b = 2"}]}]"#)
        guard case .tool(let call) = items.first else { Issue.record("Tool call missing"); return }
        #expect(call.status == .inProgress)
        #expect(toolLocation(call) == "/src/a.swift:12–13")
    }

    @Test func numberedDiffsKeepRemovedAddedAndFoldedLinePositions() {
        let lines = [
            DiffLine(op: .skipped, text: "8 unchanged lines"),
            DiffLine(op: .same, text: "same"),
            DiffLine(op: .removed, text: "old"),
            DiffLine(op: .added, text: "new"),
        ]
        #expect(diffLineNumbers(lines) == [
            DiffLineNumber(old: nil, new: nil), DiffLineNumber(old: 9, new: 9),
            DiffLineNumber(old: 10, new: nil), DiffLineNumber(old: nil, new: 10),
        ])
    }
}
