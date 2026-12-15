import Foundation
import Testing
@testable import Apollo

// The artifact list model, the transcript card and the sandbox rules, with payloads in the shape the core sends
// (packages/core/src/artifacts.ts). These prove the parsing and the rules, not that WebKit drew a page.

private let ID = "art_0123456789abcdef"
private let OTHER = "art_fedcba9876543210"

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private func versionJSON(_ v: Int, id: String = ID, title: String = "Sales dashboard", external: String = "[]") -> String {
    #"{"id":"\#(id)","threadId":"t1","publishedBy":"t1","title":"\#(title)","version":\#(v),"bytes":\#(2048 * v),"sha256":"\#(String(repeating: "a", count: 64))","at":"2026-11-11T17:0\#(v):00.000Z","path":"/work/site/index.html","external":\#(external)}"#
}

private func publish(_ output: String, status: ToolStatus = .completed, action: String = "publish", turn: String = "u1", id: String = "c1") -> ToolCall {
    ToolCall(id: id, threadId: "t1", turnId: turn, name: "artifact", title: "artifact index.html", tier: .write, status: status,
             input: .object(["action": .string(action), "path": .string("index.html")]), content: [], attachments: nil,
             output: output, error: nil, startedAt: nil, endedAt: nil)
}

private let published = #"{"id":"\#(ID)","title":"Sales dashboard","version":2,"url":"apollo://artifact/\#(ID)","bytes":10,"external":["https://cdn.example.com/chart.js"],"note":"Published v2."}"#

@Suite struct ArtifactsTests {
    @Test func decodesTheCoresListAndPage() throws {
        let list = try decode(ArtifactList.self, #"{"artifacts":[{"id":"\#(ID)","threadId":"t1","title":"Sales dashboard","versions":[\#(versionJSON(1)),\#(versionJSON(2, external: #"["https://cdn.example.com/a.js"]"#))]}]}"#)
        #expect(list.artifacts.count == 1)
        #expect(list.artifacts[0].newest?.version == 2)
        #expect(list.artifacts[0].newest?.external == ["https://cdn.example.com/a.js"])
        #expect(list.artifacts[0].newest?.fileName == "index.html")
        let page = try decode(ArtifactPage.self, #"{"artifact":\#(versionJSON(1)),"versions":[\#(versionJSON(1)),\#(versionJSON(2))],"html":"<h1>v1</h1>"}"#)
        #expect(page.html == "<h1>v1</h1>")
        #expect(ArtifactsModel.pickerVersions(page.versions).map(\.version) == [2, 1])
        // A version from a core that leaves optional fields out still reads.
        let sparse = try decode(ArtifactVersion.self, #"{"id":"\#(ID)","threadId":"t1","title":"x","version":1}"#)
        #expect(sparse.external.isEmpty && sparse.bytes == 0 && sparse.publishedBy == nil)
    }

    @Test func selectsTheRequestedArtifactElseTheNewestAndListsOneOpenedFromElsewhere() throws {
        let mine = ArtifactSummary(id: ID, threadId: "t1", title: "Sales dashboard", versions: [try decode(ArtifactVersion.self, versionJSON(1))])
        #expect(ArtifactsModel.selection([mine], requested: nil) == ArtifactRef(id: ID))
        #expect(ArtifactsModel.selection([mine], requested: ArtifactRef(id: OTHER, version: 3)) == ArtifactRef(id: OTHER, version: 3))
        #expect(ArtifactsModel.selection([], requested: nil) == nil)
        let theirs = try decode(ArtifactPage.self, #"{"artifact":\#(versionJSON(1, id: OTHER, title: "Logo sheet")),"versions":[\#(versionJSON(1, id: OTHER, title: "Logo sheet"))],"html":"<p/>"}"#)
        #expect(ArtifactsModel.merged([mine], with: theirs).map(\.id) == [OTHER, ID])
        let own = try decode(ArtifactPage.self, #"{"artifact":\#(versionJSON(1)),"versions":[\#(versionJSON(1))],"html":"<p/>"}"#)
        #expect(ArtifactsModel.merged([mine], with: own).map(\.id) == [ID])
    }

    @Test func warnsOnlyWhenThePageReferencesOutsideURLs() {
        #expect(ArtifactsModel.warning([]) == nil)
        #expect(ArtifactsModel.warning(["https://a"]) == "This page references 1 external URL. The viewer has no network, so it does not load.")
        #expect(ArtifactsModel.warning(["https://a", "//b"]) == "This page references 2 external URLs. The viewer has no network, so they do not load.")
    }

    @Test func parsesOnlyArtifactLinks() {
        #expect(ArtifactRef.parse("apollo://artifact/\(ID)") == ArtifactRef(id: ID))
        #expect(ArtifactRef.parse("APOLLO://artifact/\(ID.uppercased())?v=3") == ArtifactRef(id: ID, version: 3))
        for bad in ["apollo://artifact/", "apollo://artifact/art_123", "apollo://artifact/\(ID)/x", "apollo://artifact/\(ID)?v=0", "apollo://thread/t1", "https://artifact/\(ID)"] {
            #expect(ArtifactRef.parse(bad) == nil, "\(bad)")
        }
    }

    @Test func aCompletedPublishIsACardAnythingElseIsNot() {
        let card = PublishedArtifact(publish(published))
        #expect(card?.label == "Published Sales dashboard v2")
        #expect(card?.ref == ArtifactRef(id: ID, version: 2))
        #expect(card?.external == ["https://cdn.example.com/chart.js"])
        #expect(PublishedArtifact(publish(published, status: .failed)) == nil)
        #expect(PublishedArtifact(publish(published, action: "list")) == nil)
        #expect(PublishedArtifact(publish("Error: too big")) == nil)
    }

    @Test func thePublishIsItsOwnPartBetweenRunsInTheTranscript() {
        let read = ToolCall(id: "r1", threadId: "t1", turnId: "u1", name: "read_file", title: "read", tier: .read, status: .completed,
                            input: nil, content: [], attachments: nil, output: "x", error: nil, startedAt: nil, endedAt: nil)
        let failed = publish("Error: nope", status: .failed, id: "c2")
        let sections = TurnSection.build(items: [.tool(read), .tool(publish(published)), .tool(failed)], turns: [], expired: [], openQuestions: [])
        #expect(sections.count == 1)
        #expect(sections[0].parts.map(\.id) == ["run:r1", "artifact:c1", "run:c2"])
        guard case .artifact(let call) = sections[0].parts[1] else { Issue.record("expected the card"); return }
        #expect(call.id == "c1")
        #expect(TrajectoryRow.rows(sections).map(\.id).contains("artifact:c1"))
    }

    @Test func theSandboxBlocksEveryNetworkAndFileLoadAndWritesItsPolicyFirst() throws {
        let rules = try JSONSerialization.jsonObject(with: Data(ArtifactSandbox.blockRules.utf8)) as? [[String: [String: String]]]
        let filters = rules?.map { $0["trigger"]?["url-filter"] }
        #expect(filters == ["^https?:", "^wss?:", "^ftp:", "^file:"])
        #expect(rules?.allSatisfy { $0["action"]?["type"] == "block" } == true)
        let doc = ArtifactSandbox.document("<h1>Hi</h1>")
        #expect(doc.hasPrefix("<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none';"))
        #expect(doc.hasSuffix("<h1>Hi</h1>"))
        #expect(!ArtifactSandbox.policy.contains("connect-src") && !ArtifactSandbox.policy.contains("http"))
        #expect(ArtifactSandbox.guardScript.contains("RTCPeerConnection"))
    }

    @Test @MainActor func aPublishedEventMarksOnlyItsChatForARefresh() throws {
        let store = ApolloStore()
        let env = try decode(EventEnvelope.self, #"{"seq":7,"threadId":"t1","at":"2026-11-11T17:00:00.000Z","event":{"type":"artifact/published",\#(versionJSON(1).dropFirst().dropLast())}}"#)
        store.apply(env)
        #expect(store.artifactSeq == ["t1": 7])
        #expect(store.lastSeq == 7)
    }
}
