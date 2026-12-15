import Foundation
import Testing
@testable import Apollo

// The same cut rules the web client's redzone.test.tsx checks, and a feed in the shape the core sends.

private func agent(_ id: String, status: String = "running", content: String = "message", contentId: String? = nil) -> RedzoneAgent {
    let cid = contentId ?? "\(id)-c0"
    let picture = content == "picture"
        ? RedzonePicture(id: cid, agentId: id, agentName: id.uppercased(), caption: "p", name: "a.png", at: "2026-11-09T10:00:00.000Z", attachment: nil, path: "/x/a.png")
        : nil
    return RedzoneAgent(id: id, name: id.uppercased(), title: id, status: status, activity: "\(id) working", needs: nil, done: nil, total: nil, startedAt: "2026-11-09T10:00:00.000Z", endedAt: nil, content: RedzoneContent(id: cid, kind: content, caption: "c", picture: picture, heading: nil, lines: nil))
}
private let start = Date(timeIntervalSince1970: 1000)
private func at(_ seconds: TimeInterval) -> Date { start.addingTimeInterval(seconds) }

@Suite struct RedzoneTests {
    @Test func opensOnWhoNeedsTheOwnerThenAPicture() {
        var a = RedzoneDirector()
        a.observe([agent("a"), agent("b", content: "picture")], now: start)
        #expect(a.mainId == "b")
        var b = RedzoneDirector()
        b.observe([agent("a", content: "picture"), agent("b", status: "waiting")], now: start)
        #expect(b.mainId == "b")
    }

    @Test func waitsOutTheHoldThenCutsInTheAgreedOrder() {
        var d = RedzoneDirector()
        d.observe([agent("m"), agent("u"), agent("d"), agent("p"), agent("f")], now: start)
        #expect(d.mainId == "m")
        d.observe([agent("m"), agent("u", contentId: "u2"), agent("d", status: "done"), agent("p", content: "picture"), agent("f", status: "failed")], now: at(1))
        d.tick(now: at(9.9))
        #expect(d.mainId == "m")
        var order: [String?] = []
        for step in 1...4 {
            d.tick(now: at(TimeInterval(step) * 10))
            order.append(d.mainId)
        }
        #expect(order == ["f", "p", "d", "u"])
    }

    @Test func needsCutsAtOnceUnlessPinned() {
        var d = RedzoneDirector()
        d.observe([agent("a"), agent("b")], now: start)
        var cut = d
        cut.observe([agent("a"), agent("b", status: "waiting")], now: at(1))
        #expect(cut.mainId == "b")
        #expect(cut.moment?.kind == .needs)
        d.togglePin(now: at(1))
        d.observe([agent("a"), agent("b", status: "waiting")], now: at(2))
        #expect(d.mainId == "a")
        d.tick(now: at(100))
        #expect(d.mainId == "a")
        d.togglePin(now: at(100))
        d.tick(now: at(101.5))
        #expect(d.mainId == "b")
    }

    @Test func steadyUpdatesDoNotHoldTheScreen() {
        var d = RedzoneDirector()
        d.observe([agent("a"), agent("b")], now: start)
        d.observe([agent("a"), agent("b", content: "picture")], now: at(1))
        d.observe([agent("a", contentId: "a2"), agent("b", content: "picture")], now: at(9.5))
        d.tick(now: at(10))
        #expect(d.mainId == "b")
    }

    @Test func tileAndSwipePinAndALeavingAgentFreesTheScreen() {
        let list = [agent("a"), agent("b"), agent("c")]
        var d = RedzoneDirector()
        d.observe(list, now: start)
        d.pin("c", now: at(1))
        #expect(d.mainId == "c" && d.pinned)
        d.swipe(list, by: 1, now: at(2))
        #expect(d.mainId == "a" && d.pinned)
        d.swipe(list, by: -1, now: at(3))
        #expect(d.mainId == "c")
        d.observe([agent("a"), agent("b")], now: at(4))
        #expect(d.mainId == "a" && !d.pinned)
    }

    @Test func decodesTheCoresFeedAndCounts() throws {
        let json = #"{"version":7,"agents":[{"id":"a","name":"A","title":"a","status":"waiting","activity":"Publish?","needs":"question","done":3,"total":7,"startedAt":"2026-11-09T10:00:00.000Z","endedAt":null,"content":{"id":"p1","kind":"picture","caption":"Gate","picture":{"id":"p1","agentId":"a","agentName":"A","caption":"Gate","name":"a.png","at":"2026-11-09T10:00:00.000Z","attachment":{"id":"p1","name":"a.png","mimeType":"image/png","size":4}}}},{"id":"b","name":"B","title":"b","status":"failed","activity":"x","needs":null,"done":null,"total":null,"startedAt":"2026-11-09T10:00:00.000Z","endedAt":"2026-11-09T10:01:00.000Z","content":{"id":"t","kind":"terminal","caption":"c","heading":"$ run","lines":[{"kind":"err","text":"FAIL"}]}}],"highlights":[]}"#
        let feed = try JSONDecoder().decode(RedzoneFeedReply.self, from: Data(json.utf8))
        #expect(feed.agents?.first?.steps == "3/7")
        #expect(feed.agents?.first?.content?.picture?.attachment?.id == "p1")
        #expect(feed.agents?.last?.hasPreview == true)
        #expect(redzoneCounts(feed.agents ?? []) == "1 live · 1 needs you · 1 failed")
        let same = try JSONDecoder().decode(RedzoneFeedReply.self, from: Data(#"{"version":7,"unchanged":true}"#.utf8))
        #expect(same.unchanged == true && same.agents == nil)
    }
}
