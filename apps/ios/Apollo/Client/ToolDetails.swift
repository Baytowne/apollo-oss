import Foundation

/// Paths and ranges come from structured input/content. No timing, line count or file size is estimated.
func toolLocation(_ call: ToolCall) -> String? {
    let diffs = call.content.compactMap { content -> String? in
        guard case .diff(let path, let old, let new) = content else { return nil }
        let counts = LineDiff.counts(LineDiff.diff(old: old, new: new))
        return "\(path) · +\(counts.added) −\(counts.removed)"
    }
    if !diffs.isEmpty { return diffs.joined(separator: "\n") }
    guard case .string(let path)? = call.input?["path"], !path.isEmpty else { return nil }
    // read_file's text contains the actual numbered source lines; retain the recorded range.
    if call.name == "read_file" {
        let numbers = call.content.flatMap { content -> [Int] in
            guard case .text(let text) = content else { return [] }
            return text.split(separator: "\n").compactMap { line in
                let digits = line.prefix(while: { $0.isNumber })
                guard !digits.isEmpty, line.dropFirst(digits.count).first.map({ $0 == "\t" || $0 == ":" }) == true else { return nil }
                return Int(digits)
            }
        }
        if let first = numbers.first, let last = numbers.last { return "\(path):\(first)–\(last)" }
        if let offset = call.input?["offset"] { return "\(path) · from line \(offset.text)" }
    }
    return path
}

// MARK: - Native presentation

/// One tool parameter as a quiet chip: the key and its value on one bounded line. Raw keeps the exact input.
struct ToolParam: Equatable, Sendable, Identifiable {
    let key: String
    let value: String
    var id: String { key }
}

/// How an opened tool card reads by default: the native view for what the tool did (a diff, a `$ command` strip and its
/// output, numbered lines, search results), not its JSON input. Built only from the recorded input and content; the card's
/// Raw toggle still shows the exact input.
struct ToolPresentation: Equatable, Sendable {
    enum Kind: Equatable, Sendable { case edit, command, read, search, generic }

    let kind: Kind
    /// The line above the body: the command (`$ npm test`), a file path with its range, a search pattern and where.
    var header: String?
    /// Parameters left over for chips (search filters, a generic tool's input).
    var params: [ToolParam] = []
    /// An edit whose result carries no diff content: its own old and new text, so the card still shows a diff.
    var inputDiff: InputDiff?
    /// write_file's text when its result carries no diff content.
    var written: String?

    struct InputDiff: Equatable, Sendable {
        let path: String
        let oldText: String
        let newText: String
    }

    /// Chip values longer than this end in an ellipsis.
    static let chipLimit = 80
    /// Command output beyond this many lines keeps its last lines; Raw shows the rest.
    static let outputLines = 200

    init(kind: Kind, header: String? = nil, params: [ToolParam] = [], inputDiff: InputDiff? = nil, written: String? = nil) {
        self.kind = kind
        self.header = header
        self.params = params
        self.inputDiff = inputDiff
        self.written = written
    }

    init(_ call: ToolCall) {
        let input = call.input
        let path = Self.string(input, "path", "file_path", "notebook_path")
        let hasDiff = call.content.contains { if case .diff = $0 { true } else { false } }
        switch canonicalToolName(call.name) {
        case "edit_file":
            var diff: InputDiff?
            if !hasDiff, let path, let old = Self.string(input, "old_string", "oldText"), let new = Self.string(input, "new_string", "newText") {
                diff = InputDiff(path: path, oldText: old, newText: new)
            }
            self.init(kind: .edit, header: path, inputDiff: diff)
        case "write_file":
            self.init(kind: .edit, header: path, written: hasDiff ? nil : Self.string(input, "content", "text"))
        case "bash", "command_start":
            self.init(kind: .command, header: Self.command(call).map { "$ \($0)" },
                      params: Self.params(input, only: ["cwd", "workdir", "timeoutMs", "timeout", "connection"]))
        case "read_file":
            self.init(kind: .read, header: toolLocation(call) ?? path)
        case "grep", "glob", "list_dir":
            let pattern = Self.string(input, "pattern", "query", "regex")
            let header = [pattern.map { "“\($0)”" }, path.map { pattern == nil ? $0 : "in \($0)" }].compactMap(\.self).joined(separator: " ")
            self.init(kind: .search, header: header.isEmpty ? nil : header,
                      params: Self.params(input, except: ["pattern", "query", "regex", "path", "file_path"]))
        default:
            self.init(kind: .generic, params: Self.params(input, except: []))
        }
    }

    /// The command a shell call ran: its input's command (a string, or argv joined), a script's interpreter and first
    /// line, else the terminal frame the core recorded.
    static func command(_ call: ToolCall) -> String? {
        switch call.input?["command"] {
        case .string(let command)? where !command.isEmpty: return command
        case .array(let argv)? where !argv.isEmpty: return argv.map(\.text).joined(separator: " ")
        default: break
        }
        if let script = call.input?["script"], let source = string(script, "source") {
            let first = source.split(separator: "\n", omittingEmptySubsequences: true).first.map(String.init) ?? ""
            return [string(script, "interpreter"), first].compactMap(\.self).filter { !$0.isEmpty }.joined(separator: " ")
        }
        for case .terminal(let command, _, _) in call.content where !command.isEmpty { return command }
        return nil
    }

    /// Output kept to its last `limit` lines, with a note naming how many earlier lines Raw holds.
    static func bounded(_ output: String, limit: Int = outputLines) -> String {
        let lines = output.split(separator: "\n", omittingEmptySubsequences: false)
        guard lines.count > limit else { return output }
        let hidden = lines.count - limit
        return "… \(hidden) earlier \(hidden == 1 ? "line" : "lines") (Raw shows all)\n" + lines.suffix(limit).joined(separator: "\n")
    }

    private static func string(_ value: JSONValue?, _ keys: String...) -> String? {
        for key in keys {
            if case .string(let text)? = value?[key], !text.isEmpty { return text }
        }
        return nil
    }

    /// Scalar and container values as one bounded line each, sorted by key; `only` keeps just those keys.
    private static func params(_ input: JSONValue?, only: Set<String>? = nil, except: Set<String> = []) -> [ToolParam] {
        guard case .object(let object)? = input else { return [] }
        return object.keys.sorted().compactMap { key in
            guard !except.contains(key), only.map({ $0.contains(key) }) ?? true, let value = object[key], value != .null else { return nil }
            var text: String
            switch value {
            case .array, .object:
                let encoder = JSONEncoder()
                encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
                text = (try? encoder.encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? ""
            default:
                text = value.text
            }
            text = text.split(whereSeparator: \.isNewline).joined(separator: " ⏎ ")
            if text.count > chipLimit { text = String(text.prefix(chipLimit - 1)) + "…" }
            return ToolParam(key: key, value: text)
        }
    }
}

/// A tool name without its MCP prefix (`mcp__apollo__read_file`), with provider-native names (Claude's Read, Edit,
/// Bash; Codex's shell) mapped to Apollo's.
func canonicalToolName(_ name: String) -> String {
    var base = name
    if let range = base.range(of: "__", options: .backwards) { base = String(base[range.upperBound...]) }
    switch base.lowercased() {
    case "read", "read_file", "view": return "read_file"
    case "edit", "multiedit", "edit_file", "str_replace", "apply_patch": return "edit_file"
    case "write", "write_file", "create_file": return "write_file"
    case "bash", "shell", "exec_command", "local_shell": return "bash"
    case "command_start": return "command_start"
    case "grep": return "grep"
    case "glob": return "glob"
    case "ls", "list_dir": return "list_dir"
    default: return base.lowercased()
    }
}

struct DiffLineNumber: Equatable {
    let old: Int?
    let new: Int?
}

/// Hunks retain the exact number of unchanged lines they folded.
func diffLineNumbers(_ lines: [DiffLine]) -> [DiffLineNumber] {
    var old = 1, new = 1
    return lines.map { line in
        switch line.op {
        case .same:
            defer { old += 1; new += 1 }
            return DiffLineNumber(old: old, new: new)
        case .removed:
            defer { old += 1 }
            return DiffLineNumber(old: old, new: nil)
        case .added:
            defer { new += 1 }
            return DiffLineNumber(old: nil, new: new)
        case .skipped:
            let count = Int(line.text.prefix(while: { $0.isNumber })) ?? 0
            old += count; new += count
            return DiffLineNumber(old: nil, new: nil)
        }
    }
}
