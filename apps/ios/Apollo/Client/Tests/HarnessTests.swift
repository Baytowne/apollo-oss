import Foundation
import SwiftUI
import Testing
@testable import Apollo

private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

private let at = "2026-10-10T10:00:00.000Z"

private func threadJSON(_ id: String, extra: String = "") -> String {
    #"{"id":"\#(id)","title":"Chat \#(id)","projectRoot":null,"projectLabel":null,"connectionId":"c1","model":"m","mode":"normal","autonomy":"low","status":"idle","createdAt":"\#(at)","updatedAt":"\#(at)","usage":null\#(extra)}"#
}

private func base(_ kind: String, _ id: String) -> String {
    #""kind":"\#(kind)","id":"\#(id)","threadId":"t1","turnId":"u1","createdAt":"\#(at)""#
}

private let planJSON = #"{\#(base("plan_proposal", "p1")),"title":"Ship it","text":"1. Do\n2. Check","decision":null}"#
private let requestJSON = #"{\#(base("model_request", "r1")),"model":"m","thinking":null,"startedAt":"\#(at)","firstTokenAt":null,"endedAt":null,"inputTokens":null,"outputTokens":null,"cacheReadTokens":null,"toolCalls":0,"error":null}"#

struct HarnessDecodingTests {
    @Test func unknownAndUnreadableItemsAreSkippedWithoutFailingTheChat() throws {
        let items = [
            #"{\#(base("user_message", "m1")),"text":"hi"}"#,
            #"{\#(base("canvas", "x1")),"shapes":[1,2]}"#,
            // A known kind in a shape this client can't read: kept as an unshown item, never fatal.
            #"{\#(base("assistant_message", "a1")),"text":42}"#,
            // Not even an id: skipped.
            #"{"kind":"mystery"}"#,
            planJSON,
            requestJSON,
        ]
        let snapshot = try decode(ThreadSnapshot.self, #"{"thread":\#(threadJSON("t1")),"turns":[],"items":[\#(items.joined(separator: ","))],"pendingApprovals":[],"seq":3}"#)
        #expect(snapshot.items.map(\.id) == ["m1", "x1", "a1", "p1", "r1"])
        guard case .other(let unknown) = snapshot.items[1], case .other(let unreadable) = snapshot.items[2] else {
            Issue.record("expected other items")
            return
        }
        #expect(unknown.kind == "canvas" && unreadable.kind == "assistant_message")
        guard case .plan(let plan) = snapshot.items[3], case .modelRequest(let request) = snapshot.items[4] else {
            Issue.record("expected plan and model request")
            return
        }
        #expect(plan.title == "Ship it" && plan.decision == nil)
        #expect(request.model == "m" && request.threadId == "t1")

        // Model requests and unknown kinds never reach the chat; the plan does.
        let sections = TurnSection.build(items: snapshot.items, turns: [], expired: [], openQuestions: [])
        #expect(sections.flatMap(\.parts).map(\.id) == ["m1", "p1"])
        guard case .plan(_, let latest) = sections.first?.parts.last else { Issue.record("missing plan"); return }
        #expect(latest)
    }

    @Test func newEventItemsDecodeAndAPlanDecisionFromANewerCoreStillReadsAsDecided() throws {
        let started = try decode(EventEnvelope.self, #"{"seq":4,"threadId":"t1","event":{"type":"item/started","item":\#(requestJSON)}}"#)
        guard case .itemStarted(.modelRequest) = started.event else { Issue.record("expected a model request"); return }
        #expect(started.event.threadId == "t1")
        let decided = try decode(Item.self, planJSON.replacingOccurrences(of: #""decision":null"#, with: #""decision":"shelved""#))
        guard case .plan(let plan) = decided else { Issue.record("expected plan"); return }
        #expect(plan.decision == .resolved)
        let approved = try decode(Item.self, planJSON.replacingOccurrences(of: #""decision":null"#, with: #""decision":"keep_planning""#))
        guard case .plan(let kept) = approved else { Issue.record("expected plan"); return }
        #expect(kept.decision == .keepPlanning)
    }

    @Test func threadQueueGoalAndTodosAreOptionalAndAMalformedOneNeverDropsTheThread() throws {
        let old = try decode(ChatThread.self, threadJSON("old"))
        #expect(old.queue == nil && old.goal == nil && old.todos == nil)
        let extra = ###","queue":[{"id":"q1","text":"next","attachmentIds":["f1"],"createdAt":"\###(at)"}],"goal":{"objective":"## Objective\nShip the port\n## Success criteria\nTests pass","status":"paused","tokenBudget":null,"tokensUsed":1200,"createdAt":"\###(at)"},"todos":[{"id":"1","text":"read","status":"done"},{"id":"2","text":"write","status":"in_progress"},{"id":"3","text":"test","status":"blocked"}]"###
        let thread = try decode(ChatThread.self, threadJSON("t1", extra: extra))
        #expect(thread.queue?.map(\.text) == ["next"] && thread.queue?.first?.attachmentIds == ["f1"])
        #expect(thread.goal?.status == .paused && thread.goal?.tokensUsed == 1200 && thread.goal?.tokenBudget == nil)
        #expect(thread.goal?.headline == "Ship the port")
        #expect(thread.todos?.map(\.status) == [.done, .inProgress, .pending])

        let broken = try decode(ChatThread.self, threadJSON("t2", extra: #","queue":"soon","goal":{"objective":7},"todos":null"#))
        #expect(broken.id == "t2" && broken.queue == nil && broken.goal == nil && broken.todos == nil)
        let list = try decode(ThreadList.self, #"{"threads":[\#(threadJSON("a")),{"id":"half"}]}"#)
        #expect(list.threads.map(\.id) == ["a"])
    }

    @Test func userMessagesKeepSteeredAndDirective() throws {
        let plain = try decode(Item.self, #"{\#(base("user_message", "m1")),"text":"hi"}"#)
        let guided = try decode(Item.self, #"{\#(base("user_message", "m2")),"text":"idea","steered":true,"directive":"guided-plan"}"#)
        guard case .user(let first) = plain, case .user(let second) = guided else { Issue.record("expected user messages"); return }
        #expect(first.steered == nil && first.directive == nil)
        #expect(second.steered == true && second.directive == "guided-plan")
    }
}

struct MagicKeywordTests {
    private func words(_ text: String) -> [String] { findMagicKeywords(text).map(\.keyword.id) }

    @Test func standaloneProseWordsMatchAsTheCoreDoes() {
        #expect(words("ultrathink about this") == ["ultrathink"])
        #expect(words("please orchestrate the refactor") == ["orchestrate"])
        #expect(words("run a workflowz over the repo") == ["workflow"])
        #expect(words("jevify these logs.") == ["jevify"])
        #expect(words("jevify then ultrathink, then ultrathink again and orchestrate") == ["jevify", "ultrathink", "ultrathink", "orchestrate"])
    }

    @Test func codeSpansFencesPathsFlagsAndIdentifiersNeverMatch() {
        for text in ["`ultrathink`", "```\norchestrate\n```", "see src/orchestrate.ts", "/jevify", "--ultrathink", "my_jevify", "Orchestrate", "workflow",
                     "```swift\nultrathink", "ultrathink.md", "#jevify", "@orchestrate", "$ultrathink", "a\\ultrathink", "ultrathink/", "orchestrated"] {
            #expect(words(text).isEmpty, "\(text)")
        }
        // A sentence-ending dot is prose; a dot before a letter is a file name.
        #expect(words("then ultrathink.") == ["ultrathink"])
    }

    @Test func theWebComposerAndBubbleCasesMatchWithExactOffsets() {
        #expect(words("ultrathink, then orchestrate `jevify` and run workflowz") == ["ultrathink", "orchestrate", "workflow"])
        #expect(words("nothing special in src/orchestrate.ts").isEmpty)
        let text = "please jevify these and ultrathink\nnot `orchestrate`"
        let found = findMagicKeywords(text)
        #expect(found.map(\.keyword.id) == ["jevify", "ultrathink"])
        #expect(found.map(\.start) == [7, 24] && found.map(\.end) == [13, 34])
        // Offsets are UTF-16, as in the core: an emoji counts twice.
        #expect(findMagicKeywords("🙂 jevify").first?.start == 3)
    }

    @Test func highlightingPaintsOnlyTheKeywordAndKeepsTheText() {
        let text = "please jevify 🙂 and ultrathink"
        let painted = highlightKeywords(text)
        #expect(String(painted.characters) == text)
        let colored = painted.runs.filter { $0[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] != nil }.map { String(painted[$0.range].characters) }.joined()
        #expect(colored == "jevifyultrathink")
    }
}

struct QueueMatchTests {
    @Test func onlyTheSameTrimmedTextSteersAQueuedMessage() throws {
        let queue = try decode([QueuedMessage].self, #"[{"id":"q1","text":"run the tests","createdAt":"\#(at)"},{"id":"q2","text":"  then deploy\n","createdAt":"\#(at)"}]"#)
        #expect(queuedMatch(queue, " run the tests\n")?.id == "q1")
        #expect(queuedMatch(queue, "then deploy")?.id == "q2")
        #expect(queuedMatch(queue, "run the test") == nil)
        #expect(queuedMatch(queue, "   ") == nil)
        #expect(queuedMatch([], "run the tests") == nil)
    }

    @Test func anEmptyBoxSteersTheOldestQueuedMessage() throws {
        let queue = try decode([QueuedMessage].self, #"[{"id":"q1","text":"run the tests","createdAt":"\#(at)"},{"id":"q2","text":"then deploy","createdAt":"\#(at)"}]"#)
        #expect(steerTarget(queue, text: "", hasFiles: false)?.id == "q1")
        #expect(steerTarget(queue, text: " \n", hasFiles: false)?.id == "q1")
        #expect(steerTarget(queue, text: "then deploy", hasFiles: false)?.id == "q2")
        #expect(steerTarget(queue, text: "something new", hasFiles: false) == nil)
        #expect(steerTarget(queue, text: "", hasFiles: true) == nil)
        #expect(steerTarget([], text: "", hasFiles: false) == nil)
    }
}

struct VibeAdvisorDecodingTests {
    @Test func vibeAdvisorAndAdvisorNotesDecodeAndStayOptional() throws {
        let plain = try decode(ChatThread.self, threadJSON("a"))
        #expect(plain.vibe == nil && plain.advisor == nil)
        let on = try decode(ChatThread.self, threadJSON("b", extra: #","vibe":{"on":true},"advisor":{"on":true,"model":"claude/opus"},"autoresearch":{"x":1}"#))
        #expect(on.vibe?.on == true && on.advisor == AdvisorSettings(on: true, model: "claude/opus"))
        // A shape this client can't read is off, never a lost chat.
        let odd = try decode(ChatThread.self, threadJSON("c", extra: #","vibe":"yes","advisor":null"#))
        #expect(odd.vibe == nil && odd.advisor == nil)
        let note = try decode(Notice.self, #"{"id":"n1","threadId":"t1","turnId":"u1","level":"info","text":"Check the null case","context":null,"advisor":{"severity":"concern"}}"#)
        #expect(note.advisor?.severity == "concern")
        let plainNote = try decode(Notice.self, #"{"id":"n2","threadId":"t1","turnId":"u1","level":"info","text":"hi","context":null}"#)
        #expect(plainNote.advisor == nil)
        let result = try decode(AutoresearchResult.self, #"{"thread":\#(threadJSON("d")),"notice":"On branch autoresearch/x"}"#)
        #expect(result.notice == "On branch autoresearch/x")
    }
}

struct SlashCommandTests {
    @Test func commandsFollowTheWebOrderLessDesktopOnlyOnes() {
        let web = ["switch", "btw", "new", "clear", "mcp", "plan", "compact", "resume", "models", "goal", "vibe", "advisor", "rename", "model", "effort", "queue", "usage", "context",
                   "fork", "pin", "unpin", "handoff", "dump", "delete", "plan-review", "normal", "orchestrate", "guided-goal", "guided-plan", "autoresearch", "settings"]
        let names = SlashCommand.all.map(\.name)
        #expect(names == web.filter { names.contains($0) })
        #expect(Set(web).subtracting(names) == ["mcp", "resume", "settings"])
    }

    @Test func slashAtTheStartOpensAFilteredListPrefixMatchesFirst() {
        #expect(SlashCommand.query("/") == "")
        #expect(SlashCommand.query("/pl") == "pl")
        #expect(SlashCommand.query("/plan ") == nil)
        #expect(SlashCommand.query("/Users/x") == nil)
        #expect(SlashCommand.query("hi /plan") == nil)
        #expect(SlashCommand.filter("").count == SlashCommand.all.count)
        #expect(SlashCommand.filter("pl").map(\.name) == ["plan", "plan-review", "guided-plan"])
        #expect(SlashCommand.filter("PIN").map(\.name) == ["pin", "unpin"])
        #expect(SlashCommand.filter("zzz").isEmpty)
    }

    @Test func onlyAKnownCommandParsesAndEverythingElseIsText() {
        #expect(SlashCommand.parse("/compact")?.command.name == "compact")
        let goal = SlashCommand.parse("  /Goal ship the port\nwith tests  ")
        #expect(goal?.command.name == "goal" && goal?.args == "ship the port\nwith tests")
        #expect(SlashCommand.parse("/rename")?.args == "")
        #expect(SlashCommand.parse("/plan-review")?.command.name == "plan-review")
        #expect(SlashCommand.parse("/frobnicate now") == nil)
        #expect(SlashCommand.parse("/Users/x/notes.md") == nil)
        #expect(SlashCommand.parse("please /compact") == nil)
        #expect(SlashCommand.parse("/btw")?.command.requiresArgs == true)
        #expect(SlashCommand.parse("/rename")?.command.requiresArgs == false)
        #expect(SlashCommand.all.filter { $0.need == .idle }.map(\.name) == ["compact", "fork", "handoff"])
    }

    @Test func fuzzyModelsLevelsAndGeneratedTitles() throws {
        let models = try decode([ModelInfo].self, #"[{"id":"claude/opus"},{"id":"claude/opus-4-1-extended"},{"id":"openai/gpt-5.5"},{"id":"or-glm-4.7-flash"}]"#)
        #expect(matchModel(models, "opus")?.id == "claude/opus")
        #expect(matchModel(models, "gpt 5.5")?.id == "openai/gpt-5.5")
        #expect(matchModel(models, "glm")?.id == "or-glm-4.7-flash")
        #expect(matchModel(models, "zzz") == nil)
        #expect(matchModel(models, "") == nil)
        #expect(SlashCommand.levels["med"] == ThinkingLevel.medium && SlashCommand.levels["off"] == ThinkingLevel.none)
        #expect(SlashCommand.cleanTitle("**“Port Harness Features.”**\nmore") == "Port Harness Features")
        #expect(SlashCommand.cleanTitle("  ") == "")
    }
}

@MainActor
struct DrawerListTests {
    @Test func subagentChatsNeverShowInTheDrawerOrItsSearch() throws {
        let store = ApolloStore()
        let child = threadJSON("child", extra: #","parentThreadId":"parent","lineageKind":"subagent","pinned":true"#)
        let fork = threadJSON("fork", extra: #","parentThreadId":"parent","lineageKind":"fork""#)
        let orphan = threadJSON("agent-free", extra: #","lineageKind":"subagent""#)
        let list = try decode(ThreadList.self, #"{"threads":[\#(threadJSON("parent")),\#(child),\#(fork),\#(orphan)]}"#)
        store.applyThreadList(list.threads, requestedAt: 0)
        #expect(store.threads.count == 4)
        let shown = Set((store.pinnedThreads + store.recentThreads).map(\.id))
        #expect(shown == ["parent", "fork"])
        // Still reachable from the parent chat.
        #expect(store.threads.values.filter { $0.parentThreadId == "parent" && $0.isSubagent }.map(\.id) == ["child"])
    }

    @Test func foldersOnlySubagentChatsUsedNeverShowInProjects() throws {
        let inFolder = { (json: String, root: String) in json.replacingOccurrences(of: #""projectRoot":null"#, with: #""projectRoot":"\#(root)""#) }
        let mine = inFolder(threadJSON("mine"), "/work/app")
        let worker = inFolder(threadJSON("worker", extra: #","parentThreadId":"mine","lineageKind":"subagent","vibeWorker":{"cli":"fast"}"#), "/work/scratch")
        let helper = inFolder(threadJSON("helper", extra: #","parentThreadId":"mine","lineageKind":"subagent""#), "/work/app")
        let list = try decode(ThreadList.self, #"{"threads":[\#(mine),\#(worker),\#(helper)]}"#)
        let store = ApolloStore()
        store.applyThreadList(list.threads, requestedAt: 0)
        #expect(store.projects.map(\.path) == ["/work/app"])
    }
}
