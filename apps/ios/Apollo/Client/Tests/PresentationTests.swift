import Foundation
import Testing
@testable import Apollo

private func presentationQuestion(multiple: Bool = false) -> QuestionRequest {
    QuestionRequest(id: "item", createdAt: "2026-10-23T10:00:00Z", threadId: "chat", turnId: "turn",
                    requestId: "question", question: "Choose a check", options: ["Types", "Tests", "Docs"],
                    expiresAt: "2026-10-23T10:30:00Z", multiple: multiple)
}

struct QuestionDraftPresentationTests {
    @Test func singleSelectionIsALocalDraftUntilAnAttemptIsRequested() {
        let question = presentationQuestion()
        var draft = QuestionDraft()
        #expect(draft.attempt(for: question) == nil)
        draft.select("Types", for: question)
        #expect(draft.choices == ["Types"])
        // No answer is written onto the durable question by selecting or preparing a submission.
        #expect(question.answer == nil && question.answers == nil)
        #expect(draft.attempt(for: question) == .init(choices: [], text: "Types"))
        draft.select("Tests", for: question)
        #expect(draft.choices == ["Tests"])
        #expect(draft.attempt(for: question)?.text == "Tests")
        draft.select("Invented", for: question)
        #expect(draft.choices == ["Tests"])
    }

    @Test func singleOwnAnswerAndOptionAreExclusiveWithoutLosingTheWrittenDraft() {
        let question = presentationQuestion()
        var draft = QuestionDraft()
        draft.select("Types", for: question)
        draft.toggleWriting(for: question)
        #expect(draft.choices.isEmpty)
        #expect(draft.attempt(for: question) == nil)
        draft.text = "  A different check  "
        let attempt = draft.attempt(for: question)!
        #expect(question.resolution(attempt.text, choosing: attempt.choices)?["answer"] == .string("A different check"))
        draft.select("Docs", for: question)
        #expect(!draft.writing && draft.text == "  A different check  ")
        #expect(draft.attempt(for: question)?.text == "Docs")
        draft.toggleWriting(for: question)
        #expect(draft.writing && draft.choices.isEmpty)
        #expect(draft.attempt(for: question)?.text == draft.text)
    }

    @Test func multipleKeepsChoicesAndFreeTextAndUsesTheExistingWireOrder() {
        let question = presentationQuestion(multiple: true)
        var draft = QuestionDraft()
        draft.select("Docs", for: question)
        draft.select("Types", for: question)
        draft.toggleWriting(for: question)
        draft.text = "  More  "
        let attempt = draft.attempt(for: question)!
        #expect(question.resolution(attempt.text, choosing: attempt.choices) == [
            "threadId": .string("chat"), "requestId": .string("question"),
            "answers": .array([.string("Types"), .string("Docs")]), "answer": .string("More"),
        ])
        draft.select("Types", for: question)
        #expect(draft.choices == ["Docs"] && draft.writing)
        draft.toggleWriting(for: question)
        #expect(draft.attempt(for: question) == .init(choices: ["Docs"], text: ""))
    }

    @Test func emptyAndOversizedTextCannotBecomeASubmission() {
        let question = presentationQuestion()
        var draft = QuestionDraft()
        draft.toggleWriting(for: question)
        draft.text = " \n "
        #expect(draft.attempt(for: question) == nil)
        draft.text = String(repeating: "e\u{301}", count: 4001)
        #expect(draft.text.count == 4001)
        #expect(draft.attempt(for: question) == nil, "The core counts Unicode scalars, not graphemes")
    }
}

struct CodeSyntaxPresentationTests {
    @Test func tokensRoundTripUnicodeAndDoNotColorKeywordsInsideStringsOrComments() {
        let source = "let café = \"return 🧭\" // if true\nreturn 42"
        let tokens = CodeSyntax.tokens(source, language: "swift")
        #expect(tokens.map(\.text).joined() == source)
        #expect(tokens.filter { $0.kind == .keyword }.map(\.text) == ["let", "return"])
        #expect(tokens.filter { $0.kind == .string }.map(\.text) == ["\"return 🧭\""])
        #expect(tokens.filter { $0.kind == .comment }.map(\.text) == ["// if true"])
        #expect(tokens.filter { $0.kind == .number }.map(\.text) == ["42"])
    }

    @Test func aliasesJsonAndMultilineStringsRetainTheirBoundaries() {
        let js = "const value = `let // text`;"
        #expect(CodeSyntax.tokens(js, language: "TS").filter { $0.kind == .keyword }.map(\.text) == ["const"])
        let json = #"{"value":"true // text","enabled":false}"#
        #expect(CodeSyntax.tokens(json, language: "json").filter { $0.kind == .keyword }.map(\.text) == ["false"])
        let python = "value = \"\"\"if\nreturn 2\"\"\"\nreturn value"
        #expect(CodeSyntax.tokens(python, language: "py").filter { $0.kind == .keyword }.map(\.text) == ["return"])
        for (source, language) in [(js, "TS"), (json, "json"), (python, "py")] {
            #expect(CodeSyntax.tokens(source, language: language).map(\.text).joined() == source)
        }
    }

    @Test func unknownLanguagesToolOutputAndLargeDocumentsStayPlain() {
        for language in [nil, "", "unknown"] as [String?] {
            #expect(CodeSyntax.tokens("let x = 2", language: language) == [.init(text: "let x = 2", kind: .plain)])
        }
        let large = String(repeating: "let x = 2\n", count: 20_000)
        #expect(CodeSyntax.tokens(large, language: "swift") == [.init(text: large, kind: .plain)])
    }
}

struct MarkdownPresentationTests {
    @Test func nestedTasksAndTabsRetainTheirHierarchy() {
        let blocks = MarkdownBlock.parse("- Parent\n  - [x] Done\n\t- [ ] Next\n    more detail")
        guard blocks.count == 3, case .item(.bullet, 0, _) = blocks[0],
              case .item(.task(true), 1, _) = blocks[1],
              case .item(.task(false), 2, let next) = blocks[2] else {
            Issue.record("Unexpected list hierarchy: \(blocks)")
            return
        }
        #expect(String(next.characters) == "Next\nmore detail")
    }

    @Test func tablePipesInsideCodeAndEscapedPipesDoNotSplitColumns() {
        let blocks = MarkdownBlock.parse(#"""
        | Value | Result |
        | :--- | ---: |
        | `a|b` | left\|right |
        """#)
        guard blocks.count == 1, case .table(let header, let rows) = blocks[0] else {
            Issue.record("Expected one table")
            return
        }
        #expect(header.count == 2 && rows.count == 1 && rows[0].count == 2)
        #expect(rows[0].map { String($0.characters) } == ["a|b", "left|right"])
        #expect(rows[0][0].runs.contains { $0.inlinePresentationIntent?.contains(.code) == true })
        #expect(!MarkdownBlock.parse("a | b\n| - | nonsense |").contains { if case .table = $0 { true } else { false } })
    }

    @Test func streamingCodeAndLocalMediaKeepTheirContentAndOrder() {
        let blocks = MarkdownBlock.parse("## Result\n\n[file](/Volumes/My Drive/result.zip)\n![Preview](/Volumes/My Drive/image.png)\n\n```swift\nlet image = \"🧭\"")
        guard blocks.count == 4, case .heading(2, _) = blocks[0], case .paragraph(let file) = blocks[1],
              case .image("Preview", "/Volumes/My Drive/image.png") = blocks[2],
              case .code("swift", "let image = \"🧭\"") = blocks[3] else {
            Issue.record("Unexpected blocks: \(blocks)")
            return
        }
        #expect(file.runs.compactMap(\.link).first.flatMap { DocumentLink.parse($0.absoluteString) }?.path == "/Volumes/My Drive/result.zip")
    }
}

struct TurnAgentPresentationTests {
    private func call(_ id: String, turn: String = "turn", status: ToolStatus = .completed) -> ToolCall {
        ToolCall(id: id, threadId: "chat", turnId: turn, name: "task", title: id, tier: .read,
                 status: status, input: nil, content: [], attachments: nil, output: nil, error: nil,
                 startedAt: nil, endedAt: nil)
    }

    private func commentary(_ id: String) -> Item {
        .assistant(AgentText(id: id, threadId: "chat", turnId: "turn", text: id, complete: true, attachments: nil))
    }

    @Test func separatedLaunchesStayInOneGroupWithinTheirOwningTurn() {
        let items: [Item] = [.tool(call("first")), commentary("progress"), .tool(call("second")), .tool(call("other", turn: "next"))]
        let sections = TurnSection.build(items: items, turns: [], expired: [], openQuestions: [])
        #expect(sections.count == 2)
        guard case .agents(let calls) = sections[0].parts[0], case .assistant = sections[0].parts[1],
              case .agents(let next) = sections[1].parts[0] else {
            Issue.record("Missing owning-turn groups")
            return
        }
        #expect(calls.map(\.id) == ["first", "second"])
        #expect(next.map(\.id) == ["other"])
        #expect(TrajectoryRow.rows(sections).map(\.id) == ["agents:turn", "progress", "agents:next"])
    }

    @Test func groupIdentityBelongsToTheTurnAsLaunchHistoryHydrates() {
        let partial = TurnSection.build(items: [.tool(call("second"))], turns: [], expired: [], openQuestions: [])
        let complete = TurnSection.build(items: [.tool(call("first")), .tool(call("second"))], turns: [], expired: [], openQuestions: [])
        #expect(partial[0].parts[0].id == "agents:turn")
        #expect(complete[0].parts[0].id == partial[0].parts[0].id)
    }

    @Test func replayedCallUpdatesTheGroupWithoutDuplicatingItsRow() {
        let sections = TurnSection.build(items: [.tool(call("same", status: .inProgress)), commentary("progress"), .tool(call("same"))],
                                         turns: [], expired: [], openQuestions: [])
        guard case .agents(let calls) = sections[0].parts[0] else { Issue.record("Missing group"); return }
        #expect(calls.count == 1 && calls[0].status == .completed)
    }
}

struct AgentEffortPresentationTests {
    private func details(auto: String?, effort: String = "low", record: Bool = true) throws -> AgentRequestDetails {
        let thread = try JSONDecoder().decode(ChatThread.self, from: Data(#"{"id":"child","title":"Agent","connectionId":"local","model":"codex/next","thinking":"max","mode":"normal","autonomy":"low","status":"running","updatedAt":"now"}"#.utf8))
        let turn = try JSONDecoder().decode(Turn.self, from: Data(#"{"id":"turn","threadId":"child","index":0,"status":"running"}"#.utf8))
        let autoField = auto.map { #", "autoEffort":"\#($0)""# } ?? ""
        let request = try JSONDecoder().decode(ModelRequest.self, from: Data(#"{"id":"request","threadId":"child","turnId":"turn","model":"claude/actual","thinking":"\#(effort)"\#(autoField)}"#.utf8))
        return AgentRequestDetails(thread: thread, items: record ? [.modelRequest(request)] : [], turns: [turn])
    }

    @Test func automaticEffortUsesTheRecordedRequestNotConfiguredNextEffort() throws {
        let adaptive = try details(auto: "adaptive", effort: "high")
        #expect(adaptive.effortLabel == "Auto · adaptive (≤ high)")
        #expect(adaptive.model == "claude/actual" && adaptive.source == "Model")
        let picked = try details(auto: "picked")
        #expect(picked.effortLabel == "Auto → Low")
        #expect(picked.label.contains("Auto → Low"))
        #expect(try details(auto: "picked", effort: "auto").effortLabel == "Auto · level not recorded")
        let explicit = try details(auto: nil)
        #expect(explicit.effortLabel == "Low")
        let configured = try details(auto: "adaptive", record: false)
        #expect(configured.source == "Configured" && configured.autoEffort == nil)
        #expect(configured.effortLabel == "Maximum" && configured.model == "codex/next")
    }
}

struct AgentGroupStatusPresentationTests {
    @Test func queuedAndStoppedGroupsNeverReadAsZeroDone() {
        #expect(agentGroupSummary([.queued, .queued]) == "2 agents · 2 queued")
        #expect(agentGroupSummary([.stopped]) == "1 agent · 1 stopped")
        #expect(agentGroupSummary([.running, .queued]) == "2 agents · 1 working · 1 queued")
        #expect(agentGroupSummary([.failed, .done]) == "2 agents · 1 finished · 1 failed")
    }
}
