import Foundation
@testable import Apollo

/// Synthetic long chats, deterministic and free of owner text. The default shape follows the counts of the largest real
/// chat measured read-only on the core (180 turns, about 5,200 items, about 20 MB as one `thread/get`): per turn a
/// prompt (every tenth with a picture and pasted nested Markdown), reasoning, tool calls with terminal output, file
/// diffs and generated pictures, provider request records and assistant answers in nested Markdown.
enum HistoryFixture {
    static let at = "2026-10-10T10:00:00.000Z"

    struct Shape {
        var turns = 180
        var reasoningPerTurn = 6
        var toolsPerTurn = 13
        var answersPerTurn = 4
        var requestsPerTurn = 3
        /// Terminal output per command, in bytes.
        var outputBytes = 6_000
        /// The newest turn is still running, its answer streaming and a question open.
        var runningLast = false

        static let small = Shape(turns: 30, reasoningPerTurn: 1, toolsPerTurn: 2, answersPerTurn: 1, requestsPerTurn: 1, outputBytes: 200)
    }

    /// One chat: its turns in index order and every item in fold order with its turn's index.
    struct Chat {
        let threadId: String
        let subagent: Bool
        var turns: [[String: Any]]
        var items: [(turn: Int, json: [String: Any])]

        var itemIds: [String] { items.map { $0.json["id"] as! String } }
    }

    static func thread(_ id: String, subagent: Bool = false, status: String = "idle") -> [String: Any] {
        var thread: [String: Any] = [
            "id": id, "title": "Synthetic \(id)", "projectRoot": NSNull(), "projectLabel": NSNull(), "connectionId": "local",
            "model": "fixture/model", "mode": "normal", "autonomy": "low", "status": status, "createdAt": at, "updatedAt": at,
            "usage": NSNull(),
        ]
        if subagent {
            thread["lineageKind"] = "subagent"
            thread["parentThreadId"] = "parent"
        }
        return thread
    }

    static func chat(_ shape: Shape = Shape(), threadId: String = "long", subagent: Bool = false) -> Chat {
        var chat = Chat(threadId: threadId, subagent: subagent, turns: [], items: [])
        for t in 0..<shape.turns {
            let running = shape.runningLast && t == shape.turns - 1
            let turnId = "turn\(t)"
            chat.turns.append([
                "id": turnId, "threadId": threadId, "index": t, "status": running ? "running" : "completed",
                "error": NSNull(), "startedAt": at, "endedAt": running ? NSNull() as Any : at,
            ])
            func add(_ item: [String: Any]) {
                var item = item
                item["threadId"] = threadId
                item["turnId"] = turnId
                item["createdAt"] = item["createdAt"] ?? at
                chat.items.append((t, item))
            }
            var prompt: [String: Any] = ["kind": "user_message", "id": "u\(t)", "text": "Synthetic request \(t): please continue the build step \(t)."]
            if t % 10 == 0 {
                prompt["text"] = "Synthetic pasted notes \(t)\n\n" + nestedMarkdown(t)
                prompt["attachments"] = [["id": "blob-user-\(t)", "name": "screen-\(t).png", "mimeType": "image/png"]]
            }
            add(prompt)
            for r in 0..<shape.reasoningPerTurn {
                add(["kind": "reasoning", "id": "r\(t)-\(r)", "text": String(repeating: "Considering step \(r) of turn \(t). ", count: 8), "complete": true])
            }
            for k in 0..<shape.toolsPerTurn {
                add(tool(turn: t, index: k, shape: shape, running: running && k == shape.toolsPerTurn - 1))
                if k < shape.requestsPerTurn {
                    add(["kind": "model_request", "id": "m\(t)-\(k)", "model": "fixture/model", "startedAt": at, "endedAt": at,
                         "error": NSNull(), "inputTokens": 12_000 + k, "outputTokens": 800 + k, "costUsd": 0.01])
                }
                if k % 4 == 3, k / 4 < shape.answersPerTurn - 1 {
                    add(["kind": "assistant_message", "id": "a\(t)-\(k)", "text": "Progress note \(k) for turn \(t).", "complete": true])
                }
            }
            if running {
                add(["kind": "assistant_message", "id": "a\(t)", "text": "Streaming answer so far", "complete": false])
                add(["kind": "question_request", "id": "q\(t)", "requestId": "question-\(t)", "question": "Which option?",
                     "options": ["First", "Second"], "answer": NSNull(), "expiresAt": at])
            } else {
                add(["kind": "assistant_message", "id": "a\(t)", "text": nestedMarkdown(t), "complete": true])
            }
        }
        return chat
    }

    static func tool(turn t: Int, index k: Int, shape: Shape, running: Bool) -> [String: Any] {
        let id = "tool\(t)-\(k)"
        var call: [String: Any] = [
            "kind": "tool_call", "id": id, "toolCallId": "call-\(id)", "status": running ? "in_progress" : "completed",
            "locations": [] as [Any], "error": NSNull(), "startedAt": at, "endedAt": running ? NSNull() as Any : at,
        ]
        switch k % 5 {
        case 1:
            let path = "/work/Sources/File\(k % 7).swift"
            let old = (0..<60).map { "let value\($0) = \($0 + t)" }.joined(separator: "\n")
            let new = (0..<60).map { "let value\($0) = \($0 + t + 1)" }.joined(separator: "\n")
            call.merge(["name": "edit_file", "title": "Edit \(path)", "tier": "write", "input": ["path": path],
                        "content": [["type": "diff", "path": path, "oldText": old, "newText": new]], "output": "Edited \(path)"]) { $1 }
        case 4:
            call.merge(["name": "image_generate", "title": "Draw step \(t)", "tier": "exec", "input": ["prompt": "diagram \(t)"],
                        "content": [] as [Any], "output": "Saved image",
                        "attachments": [["id": "blob-\(t)-\(k)", "name": "diagram-\(t)-\(k).png", "mimeType": "image/png"]]]) { $1 }
        default:
            let line = "synthetic output line for turn \(t) command \(k) ................................\n"
            let output = String(repeating: line, count: max(1, shape.outputBytes / line.utf8.count))
            call.merge(["name": "bash", "title": "$ make step-\(t)-\(k)", "tier": "exec", "input": ["command": "make step-\(t)-\(k)"],
                        "content": [["type": "terminal", "command": "make step-\(t)-\(k)", "output": output, "exitCode": running ? NSNull() as Any : 0]] as [[String: Any]],
                        "output": String(output.prefix(shape.outputBytes / 3))]) { $1 }
        }
        return call
    }

    /// Headings, nested lists, a task list, a quote, a table and fenced code: the blocks `MarkdownText` lays out.
    static func nestedMarkdown(_ t: Int) -> String {
        """
        ## Result \(t)

        - Built **module \(t)** with `make`
          - nested detail one with a [link](https://example.invalid/\(t))
            - deeper detail and *emphasis*
        1. First numbered step
        2. Second numbered step
        - [x] checked item
        - [ ] open item

        > Quoted note for turn \(t).

        | Column | Value |
        | --- | --- |
        | turn | \(t) |
        | status | done |

        ```swift
        let turn = \(t)
        print(turn)
        ```
        """
    }

    /// What the core's `windowFold` returns for these parameters, without its pins (running turns, open requests and
    /// the newest undecided plan sit in the newest turns here) or unknown-turn items; `packages/core` tests cover those.
    static func page(_ chat: Chat, turnLimit: Int?, before: Int? = nil, from: Int? = nil) -> (turns: [[String: Any]], items: [[String: Any]], history: [String: Any]?) {
        guard let turnLimit else { return (chat.turns, chat.items.map(\.json), nil) }
        let indices = chat.turns.map { $0["index"] as! Int }
        let first = indices.first ?? 0
        let eligible = before.map { b in indices.filter { $0 < b } } ?? indices
        var lo = eligible.count >= turnLimit ? eligible[eligible.count - turnLimit] : first
        if before == nil, let from { lo = min(lo, from) }
        let hi = before ?? Int.max
        let olderTurns = indices.filter { $0 < lo }.count
        let complete = olderTurns == 0
        return (chat.turns.filter { ($0["index"] as! Int) >= lo && ($0["index"] as! Int) < hi },
                chat.items.filter { $0.turn >= lo && $0.turn < hi }.map(\.json),
                ["complete": complete, "beforeTurnIndex": complete ? NSNull() as Any : lo, "olderTurns": olderTurns, "latestPlanId": NSNull()])
    }

    /// A `thread/get` reply body as the core would send it.
    static func snapshotData(_ chat: Chat, seq: Int, turnLimit: Int? = nil, before: Int? = nil, from: Int? = nil) -> Data {
        let page = page(chat, turnLimit: turnLimit, before: before, from: from)
        var reply: [String: Any] = [
            "thread": thread(chat.threadId, subagent: chat.subagent, status: chat.turns.contains { $0["status"] as? String == "running" } ? "running" : "idle"),
            "turns": page.turns, "items": page.items, "seq": seq,
            "pendingApprovals": [] as [Any],
            "pendingQuestions": page.items.filter { $0["kind"] as? String == "question_request" && $0["answer"] is NSNull },
        ]
        if let history = page.history { reply["history_v1"] = history }
        return try! JSONSerialization.data(withJSONObject: reply)
    }

    static func snapshot(_ chat: Chat, seq: Int, turnLimit: Int? = nil, before: Int? = nil, from: Int? = nil) throws -> ThreadSnapshot {
        try JSONDecoder().decode(ThreadSnapshot.self, from: snapshotData(chat, seq: seq, turnLimit: turnLimit, before: before, from: from))
    }

    static func envelope(_ seq: Int, _ event: [String: Any], threadId: String = "long") throws -> EventEnvelope {
        let body: [String: Any] = ["seq": seq, "threadId": threadId, "at": at, "event": event]
        let data = try JSONSerialization.data(withJSONObject: body)
        return try JSONDecoder().decode(EventEnvelope.self, from: data)
    }

    static func textDelta(_ seq: Int, item: String, _ text: String, threadId: String = "long") throws -> EventEnvelope {
        try envelope(seq, ["type": "item/delta", "threadId": threadId, "itemId": item, "delta": ["type": "text", "text": text]], threadId: threadId)
    }

    static func completed(_ seq: Int, _ item: [String: Any], threadId: String = "long") throws -> EventEnvelope {
        try envelope(seq, ["type": "item/completed", "item": item], threadId: threadId)
    }
}
