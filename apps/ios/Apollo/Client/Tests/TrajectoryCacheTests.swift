import Foundation
import Testing
@testable import Apollo

@Suite @MainActor
struct TrajectoryCacheTests {
    private func snapshot() throws -> ThreadSnapshot {
        try JSONDecoder().decode(ThreadSnapshot.self, from: Data(#"""
        {"thread":{"id":"chat","title":"Chat","projectRoot":null,"projectLabel":null,"connectionId":"local","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"now","updatedAt":"now","usage":null},
         "turns":[{"id":"turn","threadId":"chat","index":0,"status":"completed"}],
         "items":[{"kind":"user_message","id":"prompt","threadId":"chat","turnId":"turn","text":"Hello"},
                  {"kind":"assistant_message","id":"reply","threadId":"chat","turnId":"turn","text":"Cached answer","complete":true}],
         "pendingApprovals":[],"seq":10}
        """#.utf8))
    }

    private func rows(_ transcript: Transcript) -> [TrajectoryRow] {
        TrajectoryRow.rows(TurnSection.build(items: transcript.items, turns: transcript.turns,
                                            expired: transcript.expiredRequests, openQuestions: transcript.openQuestions))
    }

    @Test func cachedRowsSurviveReconnectFailureRetryAndRecovery() throws {
        let transcript = Transcript(threadId: "chat")
        let snapshot = try snapshot()
        transcript.applySnapshot(snapshot)
        let cached = rows(transcript)
        #expect(cached.map(\.id) == ["prompt", "reply", "answer:turn"])
        transcript.prepareForReconnect()
        #expect(transcript.phase == .empty)
        #expect(rows(transcript) == cached)
        transcript.beginLoad()
        #expect(transcript.phase == .loading)
        #expect(rows(transcript) == cached)
        transcript.failLoad("Connection lost")
        #expect(transcript.phase == .failed("Connection lost"))
        #expect(rows(transcript) == cached)
        transcript.beginLoad()
        #expect(rows(transcript) == cached)
        transcript.applySnapshot(snapshot)
        #expect(transcript.phase == .ready)
        #expect(rows(transcript) == cached)
    }

    @Test func initialTranscriptStaysEmptyUntilRecovery() throws {
        let transcript = Transcript(threadId: "chat")
        #expect(transcript.phase == .empty)
        #expect(rows(transcript).isEmpty)
        transcript.beginLoad()
        #expect(transcript.phase == .loading)
        #expect(rows(transcript).isEmpty)
        transcript.failLoad("Connection lost")
        #expect(transcript.phase == .failed("Connection lost"))
        #expect(rows(transcript).isEmpty)
        transcript.beginLoad()
        transcript.applySnapshot(try snapshot())
        #expect(rows(transcript).map(\.id) == ["prompt", "reply", "answer:turn"])
    }
}
