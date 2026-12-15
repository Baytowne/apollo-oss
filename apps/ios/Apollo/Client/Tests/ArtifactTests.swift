import Foundation
import Testing
@testable import Apollo

private let newURL = "https://claude.ai/code/artifact/4f6c2a8e-1b7d-4e0a-9c3f-2d5e8b1a7c90"

private func jsonString(_ text: String?) -> String {
    guard let text else { return "null" }
    let data = try! JSONEncoder().encode(text)
    return String(decoding: data, as: UTF8.self)
}

/// A recorded tool card as the core sends it; `artifact` is the raw JSON of the field, or nil to leave it out.
private func artifactCall(_ id: String = "a1", turn: String = "turn", name: String = "Artifact", status: String = "completed",
                          input: String = #"{"file_path":"/Users/alex/Reports/q3.html","title":"Q3 Report","label":"Draft to legal"}"#,
                          output: String? = nil, error: String? = nil, artifact: String? = nil) throws -> Item {
    let out = output ?? "Published Q3 Report: \(newURL) (version 1)."
    let field = artifact.map { #","artifact":\#($0)"# } ?? ""
    let json = #"{"kind":"tool_call","id":"\#(id)","threadId":"chat","turnId":"\#(turn)","toolCallId":"toolu_\#(id)","name":"\#(name)","title":"\#(name)","tier":"read","status":"\#(status)","input":\#(input),"content":[],"output":\#(jsonString(out)),"error":\#(jsonString(error)),"startedAt":"2026-11-11T17:00:00.000Z","endedAt":"2026-11-11T17:00:01.000Z"\#(field)}"#
    return try JSONDecoder().decode(Item.self, from: Data(json.utf8))
}

private func call(_ item: Item) -> ToolCall? {
    guard case .tool(let call) = item else { return nil }
    return call
}

struct ArtifactCardTests {
    @Test func aRecordedArtifactIsReadAsTheCoreSentIt() throws {
        let item = try artifactCall(artifact: #"{"action":"publish","url":"\#(newURL)","title":"Q3 Report (structured)","label":"Draft to legal","updated":false,"refused":false}"#)
        let tool = try #require(call(item))
        let artifact = try #require(tool.claudeArtifact)
        #expect(artifact == ProviderArtifact(action: "publish", url: newURL, title: "Q3 Report (structured)", label: "Draft to legal", updated: false, refused: false))
        #expect(tool.artifactTitle == "Q3 Report (structured)")
        #expect(artifact.headline(status: tool.status) == "Published")
        #expect(artifact.openURL?.absoluteString == newURL)
        #expect(tool.isArtifactDeliverable)
    }

    @Test func anOlderCardDerivesTheSameFieldsFromItsInputAndOutput() throws {
        let tool = try #require(call(try artifactCall()))
        #expect(tool.artifact == nil)
        #expect(tool.claudeArtifact == ProviderArtifact(action: "publish", url: newURL, title: "Q3 Report", label: "Draft to legal", updated: false, refused: false))
        let update = try #require(call(try artifactCall(input: #"{"file_path":"/r/plan.html","url":"https://claude.ai/artifact/9b1e7d2c4a"}"#,
                                                        output: "Updated the Artifact at https://claude.ai/artifact/9b1e7d2c4a.")))
        #expect(update.claudeArtifact?.headline(status: update.status) == "Updated")
        #expect(update.artifactTitle == "plan.html", "the file name when the publish had no title")
    }

    @Test func aRefusedPublishNeverReadsAsDoneAndOffersNoLink() throws {
        let denial = "Permission to use Artifact has been denied because Claude Code is running in don't ask mode."
        let error = "Claude Code refused this Artifact publish: it needs an approval Claude Code cannot ask for inside Apollo, so nothing was published."
        let recorded = try #require(call(try artifactCall(status: "failed", input: #"{"file_path":"/x/secret.html","title":"Secret"}"#, output: denial, error: error,
                                                          artifact: #"{"action":"publish","url":null,"title":"Secret","label":null,"updated":false,"refused":true}"#)))
        let derived = try #require(call(try artifactCall(status: "failed", input: #"{"file_path":"/x/secret.html","title":"Secret"}"#, output: denial, error: error)))
        for tool in [recorded, derived] {
            let artifact = try #require(tool.claudeArtifact)
            #expect(artifact.refused)
            #expect(artifact.openURL == nil)
            #expect(artifact.headline(status: tool.status) == "Publish refused")
            #expect(tool.isArtifactDeliverable)
        }
        // A completed publish that says nothing was published is a refusal too.
        let quiet = try #require(call(try artifactCall(output: "An Edit permission check requires approval here: nothing was published and the file is unchanged.")))
        #expect(quiet.claudeArtifact?.refused == true)
        #expect(quiet.claudeArtifact?.headline(status: quiet.status) == "Publish refused")
    }

    @Test func onlyClaudeArtifactLinksAreEverOpened() throws {
        #expect(ProviderArtifact.link("see claude.ai/artifact/abc123 now") == "https://claude.ai/artifact/abc123")
        #expect(ProviderArtifact.link("http://claude.ai/code/artifact/0f-1e") == "https://claude.ai/code/artifact/0f-1e")
        for bad in ["https://claude.ai.evil.com/artifact/x", "https://evilclaude.ai/artifact/x", "https://claude.ai/chat/abc", "https://example.com/claude.ai", ""] {
            #expect(ProviderArtifact.link(bad) == nil, "\(bad)")
        }
        let foreign = try #require(call(try artifactCall(output: "Published: https://evil.example/code/artifact/4f6c")))
        #expect(foreign.claudeArtifact?.url == nil)
        #expect(foreign.claudeArtifact?.headline(status: foreign.status) == "Publish returned no link")
        // A recorded field is re-checked too, and a malformed one never breaks the card.
        let odd = try #require(call(try artifactCall(artifact: #"{"action":"publish","url":"https://evil.example/x","updated":"yes","refused":false}"#)))
        #expect(odd.claudeArtifact == ProviderArtifact(action: "publish", url: nil, title: nil, label: nil, updated: false, refused: false))
        // Other tools have no artifact.
        let design = try #require(call(try artifactCall(name: "ClaudeDesign", input: #"{"operation":"list_projects"}"#, output: "[]")))
        #expect(design.claudeArtifact == nil && !design.isArtifactDeliverable)
    }

    @Test func aPublishIsARowOfItsOwnWhileReadsStayInTheRun() throws {
        let bash = try JSONDecoder().decode(Item.self, from: Data(#"{"kind":"tool_call","id":"b1","threadId":"chat","turnId":"turn","toolCallId":"b1","name":"bash","title":"Ran build","tier":"exec","status":"completed","input":{},"content":[],"output":"ok","error":null,"startedAt":null,"endedAt":null}"#.utf8))
        let publish = try artifactCall("pub")
        let read = try artifactCall("read", input: #"{"action":"read","url":"https://claude.ai/artifact/shared1"}"#, output: "Totals: $4,200.")
        let replayed = try artifactCall("pub", status: "failed", output: "Permission to use Artifact has been denied.", error: "refused")
        let sections = TurnSection.build(items: [bash, publish, read, replayed], turns: [], expired: [], openQuestions: [])
        #expect(sections.count == 1)
        let parts = sections[0].parts
        #expect(parts.map(\.id) == ["run:b1", "pub", "run:read"])
        guard case .claudeArtifact(let row) = parts[1], case .run(let run) = parts[2] else { Issue.record("Missing artifact row or run: \(parts)"); return }
        #expect(row.status == .failed, "a replayed call updates its row in place")
        #expect(run.tools.map(\.id) == ["read"])
        #expect(run.tools[0].claudeArtifact?.openURL?.absoluteString == "https://claude.ai/artifact/shared1")
        #expect(TrajectoryRow.rows(sections).map(\.id) == ["run:b1", "pub", "run:read"])
    }
}
