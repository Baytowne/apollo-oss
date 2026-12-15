import Foundation
import Testing
@testable import Apollo

@Suite @MainActor
struct MessageTimingTests {
    private func sections(status: String = "completed", start: String? = "2026-01-02T12:00:00Z",
                          end: String? = "2026-01-02T12:01:15Z", complete: Bool = true, finalTool: Bool = false, emptyAnswer: Bool = false) throws -> [TurnSection] {
        let user = """
        {"kind":"user_message","id":"prompt","threadId":"chat","turnId":"turn","text":"Read this","createdAt":"2026-01-02T12:00:00Z"}
        """
        let narration = """
        {"kind":"assistant_message","id":"narration","threadId":"chat","turnId":"turn","text":"I will read it.","complete":true,"createdAt":"2026-01-02T12:00:01Z"}
        """
        let tool = """
        {"kind":"tool_call","id":"tool","threadId":"chat","turnId":"turn","name":"read_file","title":"Read file","tier":"read","status":"completed","content":[]}
        """
        let answer = """
        {"kind":"assistant_message","id":"answer","threadId":"chat","turnId":"turn","text":"\(emptyAnswer ? "" : "Here is the answer.")","complete":\(complete),"createdAt":"2026-01-02T12:01:05Z"}
        """
        let notice = """
        {"kind":"notice","id":"notice","threadId":"chat","turnId":"turn","level":"info","text":"Usage recorded"}
        """
        let data = try JSONSerialization.data(withJSONObject: ["id": "turn", "threadId": "chat", "index": 0, "status": status,
            "startedAt": start as Any? ?? NSNull(), "endedAt": end as Any? ?? NSNull()])
        let turn = try JSONDecoder().decode(Turn.self, from: data)
        let rawItems = finalTool ? [user, narration, tool] : [user, narration, tool, answer, notice]
        let items = try rawItems.map { try JSONDecoder().decode(Item.self, from: Data($0.utf8)) }
        return TurnSection.build(items: items, turns: [turn], expired: [], openQuestions: [])
    }

    @Test func recordedDatesDecodeAndFinalAnswerAloneGetsWholeTurnTime() throws {
        let sections = try sections()
        let rows = TrajectoryRow.rows(sections)
        #expect(rows.filter { $0.responseTime != nil }.map(\.id) == ["answer"])
        #expect(rows.first { $0.id == "answer" }?.responseTime == 75)
        #expect(sections.first?.answer?.createdAt == "2026-01-02T12:01:05Z")
        #expect(sections.first?.prompt?.createdAt == "2026-01-02T12:00:00Z")
        #expect(MessageTiming.duration(75) == "1m 15s")
        #expect(MessageTiming.duration(3661) == "1h 1m 1s")
        #expect(MessageTiming.duration(0.5) == "<1s")
        #expect(MessageTiming.duration(0) == "0s")
    }

    @Test func narrationAndUnfinishedTurnsNeverGetCompletedResponseTime() throws {
        for status in ["running", "aborted", "error"] {
            #expect(try TrajectoryRow.rows(sections(status: status)).allSatisfy { $0.responseTime == nil })
        }
        #expect(try TrajectoryRow.rows(sections(complete: false)).allSatisfy { $0.responseTime == nil })
        #expect(try TrajectoryRow.rows(sections(finalTool: true)).allSatisfy { $0.responseTime == nil })
        #expect(try TrajectoryRow.rows(sections(emptyAnswer: true)).allSatisfy { $0.responseTime == nil })
    }

    @Test func absentInvalidAndReversedClocksStayAbsent() throws {
        for start in [nil, "", "invalid", "2026-01-02T12:02:00Z"] as [String?] {
            #expect(try TrajectoryRow.rows(sections(start: start)).allSatisfy { $0.responseTime == nil })
        }
        for end in [nil, "", "invalid"] as [String?] {
            #expect(try TrajectoryRow.rows(sections(end: end)).allSatisfy { $0.responseTime == nil })
        }
        #expect(MessageTiming.date(nil) == nil)
        #expect(MessageTiming.date("invalid") == nil)
        #expect(MessageTiming.date("۲۰۲۶-۰۱-۰۲T00:00:00Z") == nil)
        #expect(MessageTiming.date("2026-02-30T00:00:00Z") == nil)
        #expect(MessageTiming.date("2026-01-02T14:00:00+02:00") == MessageTiming.date("2026-01-02T12:00:00Z"))
    }

    @Test func olderPayloadsDoNotInventMessageTimes() throws {
        let raw = """
        {"kind":"assistant_message","id":"old","threadId":"chat","turnId":"turn","text":"Old answer","complete":true}
        """
        let item = try JSONDecoder().decode(Item.self, from: Data(raw.utf8))
        guard case .assistant(let message) = item else { Issue.record("Expected assistant"); return }
        #expect(message.createdAt == nil)
    }
}
