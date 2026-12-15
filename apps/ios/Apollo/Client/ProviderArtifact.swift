import Foundation

/// Claude Code's built-in tool name for claude.ai artifacts (Claude chats; plugins/claude-agent).
let artifactToolName = "Artifact"

/// The claude.ai artifact a Claude Code `Artifact` call published, updated or read: protocol `ProviderArtifact`
/// (packages/protocol/src/artifact.ts). The core records it on the tool card when it has it; older cards derive the
/// same fields from their recorded input and output with `derive(from:)`, which mirrors the TypeScript parser.
struct ProviderArtifact: Decodable, Equatable, Sendable {
    /// `publish` (the tool's default), `read`, `list`, `upload_asset`, `pin`, …
    var action: String
    /// Always a claude.ai artifact link (https), or nil.
    var url: String?
    var title: String?
    var label: String?
    /// A publish that updated an existing artifact in place.
    var updated: Bool
    /// Claude Code refused the call (an approval it could not ask for in Apollo): nothing was published or changed.
    var refused: Bool

    init(action: String, url: String?, title: String?, label: String?, updated: Bool, refused: Bool) {
        self.action = action
        self.url = url
        self.title = title
        self.label = label
        self.updated = updated
        self.refused = refused
    }

    /// Lenient: a field of the wrong type is dropped rather than failing the whole tool card.
    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        action = ((try? c.decodeIfPresent(String.self, forKey: .action)) ?? nil).flatMap { $0.isEmpty ? nil : $0 } ?? "publish"
        url = ((try? c.decodeIfPresent(String.self, forKey: .url)) ?? nil).flatMap(Self.link)
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? nil
        label = (try? c.decodeIfPresent(String.self, forKey: .label)) ?? nil
        updated = ((try? c.decodeIfPresent(Bool.self, forKey: .updated)) ?? nil) ?? false
        refused = ((try? c.decodeIfPresent(Bool.self, forKey: .refused)) ?? nil) ?? false
    }

    private enum CodingKeys: String, CodingKey { case action, url, title, label, updated, refused }

    private static let linkPattern = #"(?:https?://)?(?<![A-Za-z0-9.-])claude\.ai/(?:code/)?artifact/[A-Za-z0-9][A-Za-z0-9_-]{0,127}"#
    private static let refusalPattern = #"has been denied|requires interactive approval|permission prompts are not available|needs (?:a|the) (?:consent surface|approval card)|nothing was published|was NOT performed"#

    /// The first claude.ai artifact link in `text`, as an https URL string; nil for anything else.
    static func link(_ text: String?) -> String? {
        guard let text, let range = text.range(of: linkPattern, options: [.regularExpression, .caseInsensitive]) else { return nil }
        var raw = String(text[range])
        if raw.lowercased().hasPrefix("http://") { raw = "https://" + raw.dropFirst("http://".count) }
        else if !raw.lowercased().hasPrefix("https://") { raw = "https://" + raw }
        guard let url = URL(string: raw), url.scheme?.lowercased() == "https", url.host?.lowercased() == "claude.ai" else { return nil }
        return "https://claude.ai\(url.path)"
    }

    static func isRefusal(_ text: String?) -> Bool {
        guard let text, !text.isEmpty else { return false }
        return text.range(of: refusalPattern, options: [.regularExpression, .caseInsensitive]) != nil
    }

    private static func string(_ value: JSONValue?) -> String? {
        guard case .string(let text)? = value else { return nil }
        return text
    }

    private static func clean(_ value: JSONValue?, max: Int) -> String? {
        guard let raw = string(value) else { return nil }
        let text = raw.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        guard !text.isEmpty else { return nil }
        return text.count > max ? String(text.prefix(max - 1)) + "…" : text
    }

    /// The artifact an `Artifact` call acted on, from its recorded input and output; nil for any other tool.
    static func derive(from call: ToolCall) -> ProviderArtifact? {
        guard call.name == artifactToolName else { return nil }
        var input: [String: JSONValue] = [:]
        if case .object(let object)? = call.input { input = object }
        let rawAction = string(input["action"])?.trimmingCharacters(in: .whitespaces) ?? ""
        let action = rawAction.isEmpty ? "publish" : rawAction
        let publish = action == "publish"
        let failed = call.status == .failed || call.status == .denied
        let said = [call.error, call.output].compactMap { $0 }.joined(separator: "\n")
        let target = link(string(input["url"]))
        let outputLink = link(call.output)
        let refused = failed ? isRefusal(said) : publish && outputLink == nil && isRefusal(said)
        let url = refused || failed ? target : publish ? (outputLink ?? target) : target
        return ProviderArtifact(action: action, url: url,
                                title: publish ? clean(input["title"], max: 200) : nil,
                                label: publish ? clean(input["label"], max: 60) : nil,
                                updated: publish && !refused && !failed && target != nil,
                                refused: refused)
    }

    private static let actionWords: [String: String] = [
        "read": "Read", "list": "Listed artifacts", "list_types": "Listed artifact types", "upload_asset": "Uploaded assets",
        "list_assets": "Listed assets", "read_asset": "Saved an asset", "delete_asset": "Deleted an asset",
        "pin": "Pinned", "unpin": "Unpinned", "watch": "Watch", "unwatch": "Unwatch", "status": "Watch status",
    ]

    /// What happened, in words; a refused publish never reads as done.
    func headline(status: ToolStatus) -> String {
        let publish = action == "publish"
        let word = Self.actionWords[action] ?? action
        if refused { return publish ? "Publish refused" : "\(word) refused" }
        switch status {
        case .failed, .denied: return publish ? "Publish failed" : "\(word) failed"
        case .pending, .inProgress: return publish ? "Publishing" : word
        case .completed: return publish ? (url == nil ? "Publish returned no link" : updated ? "Updated" : "Published") : word
        }
    }

    /// The link to open, re-checked as claude.ai.
    var openURL: URL? { url.flatMap(Self.link).flatMap(URL.init(string:)) }
}

extension ToolCall {
    /// The artifact this call acted on when it is Claude Code's `Artifact`: the core's recorded fields, else derived.
    var claudeArtifact: ProviderArtifact? {
        guard name == artifactToolName else { return nil }
        return artifact ?? ProviderArtifact.derive(from: self)
    }

    /// A publish (done, refused or failed) is the turn's deliverable: a row of its own, never folded into a run.
    var isArtifactDeliverable: Bool {
        guard let artifact = claudeArtifact else { return false }
        return artifact.action == "publish" || artifact.refused
    }

    /// The title to show: the artifact's, else the published file's name.
    var artifactTitle: String? {
        guard let artifact = claudeArtifact else { return nil }
        if let title = artifact.title { return title }
        if case .object(let input)? = self.input, case .string(let path)? = input["file_path"],
           let name = path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last {
            return String(name)
        }
        return artifact.action == "publish" ? "Untitled artifact" : nil
    }
}
