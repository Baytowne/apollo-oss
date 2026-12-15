import Foundation

// Apollo artifacts on iPhone: the wire shapes of `artifact/list` and `artifact/get`, the transcript card a completed
// `artifact` publish shows, `apollo://artifact/<id>` links, and the sandbox the sheet renders a page in. Pure, so the
// rules are unit-tested; ArtifactsSheet.swift draws them.

struct ArtifactVersion: Decodable, Equatable, Hashable, Sendable {
    /// The artifact's id, shared by every version.
    let id: String
    /// The owning chat (the root chat of an agent tree).
    let threadId: String
    /// The chat whose agent published this version; absent from no core, kept optional for safety.
    let publishedBy: String?
    let title: String
    let version: Int
    let bytes: Int
    let sha256: String?
    let at: String
    let path: String
    /// http(s) URLs the page references; the viewer loads none of them.
    let external: [String]

    private enum Key: String, CodingKey { case id, threadId, publishedBy, title, version, bytes, sha256, at, path, external }

    init(id: String, threadId: String, publishedBy: String? = nil, title: String, version: Int, bytes: Int, sha256: String? = nil, at: String, path: String, external: [String] = []) {
        self.id = id
        self.threadId = threadId
        self.publishedBy = publishedBy
        self.title = title
        self.version = version
        self.bytes = bytes
        self.sha256 = sha256
        self.at = at
        self.path = path
        self.external = external
    }

    init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: Key.self)
        id = try c.decode(String.self, forKey: .id)
        threadId = try c.decode(String.self, forKey: .threadId)
        publishedBy = try c.decodeIfPresent(String.self, forKey: .publishedBy)
        title = try c.decode(String.self, forKey: .title)
        version = try c.decode(Int.self, forKey: .version)
        bytes = try c.decodeIfPresent(Int.self, forKey: .bytes) ?? 0
        sha256 = try c.decodeIfPresent(String.self, forKey: .sha256)
        at = try c.decodeIfPresent(String.self, forKey: .at) ?? ""
        path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        external = try c.decodeIfPresent([String].self, forKey: .external) ?? []
    }

    var fileName: String { path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path }
}

/// An artifact with every version, newest last (as `artifact/list` sends it).
struct ArtifactSummary: Decodable, Equatable, Identifiable, Sendable {
    let id: String
    let threadId: String
    let title: String
    let versions: [ArtifactVersion]

    var newest: ArtifactVersion? { versions.last }
}

struct ArtifactList: Decodable, Sendable {
    let artifacts: [ArtifactSummary]
}

/// `artifact/get`: one version's HTML with every version's metadata.
struct ArtifactPage: Decodable, Equatable, Sendable {
    let artifact: ArtifactVersion
    let versions: [ArtifactVersion]
    let html: String
}

/// What to open: an artifact, at a version or (nil) its newest.
struct ArtifactRef: Equatable, Hashable, Identifiable, Sendable {
    let id: String
    var version: Int?

    var identity: String { "\(id):\(version.map(String.init) ?? "newest")" }

    /// `apollo://artifact/<id>`, optionally `?v=<n>`; nil for anything else.
    static func parse(_ link: String) -> ArtifactRef? {
        let text = link.trimmingCharacters(in: .whitespaces)
        guard let match = text.wholeMatch(of: /(?i)apollo:\/\/artifact\/(art_[0-9a-f]{16})(?:\?v=([1-9][0-9]{0,5}))?/) else { return nil }
        return ArtifactRef(id: String(match.1).lowercased(), version: match.2.flatMap { Int($0) })
    }
}

/// A completed `artifact` publish call, read from its result: the transcript shows it as "Published <title> v2".
struct PublishedArtifact: Equatable, Sendable {
    let id: String
    let title: String
    let version: Int
    let external: [String]

    init?(_ call: ToolCall) {
        guard call.name == "artifact", call.status == .completed, call.input?["action"] == .string("publish"),
              let output = call.output, let data = output.data(using: .utf8),
              case .object(let o)? = try? JSONDecoder().decode(JSONValue.self, from: data),
              case .string(let id)? = o["id"], case .string(let title)? = o["title"], case .int(let version)? = o["version"]
        else { return nil }
        self.id = id
        self.title = title
        self.version = version
        if case .array(let urls)? = o["external"] {
            external = urls.compactMap { if case .string(let u) = $0 { u } else { nil } }
        } else {
            external = []
        }
    }

    var label: String { "Published \(title) v\(version)" }
    var ref: ArtifactRef { ArtifactRef(id: id, version: version) }
}

enum ArtifactSandbox {
    /// The page's own policy, written ahead of its markup: inline code runs, nothing loads or connects. The same
    /// policy as the web viewer and the ```widget host.
    static let policy = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'"

    /// WKContentRuleList: every network or file load is blocked, whatever the page or a later navigation asks for.
    /// data: and blob: stay (the policy above limits them to images, fonts and media).
    static let blockRules = """
    [{"trigger":{"url-filter":"^https?:"},"action":{"type":"block"}},\
    {"trigger":{"url-filter":"^wss?:"},"action":{"type":"block"}},\
    {"trigger":{"url-filter":"^ftp:"},"action":{"type":"block"}},\
    {"trigger":{"url-filter":"^file:"},"action":{"type":"block"}}]
    """
    static let ruleListId = "apollo-artifact-no-network-v1"

    /// Runs before the page at document start: no peer connections, which no content policy covers.
    static let guardScript = "['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel','RTCSessionDescription','RTCIceCandidate'].forEach(function(k){try{Object.defineProperty(window,k,{value:undefined,writable:false,configurable:false})}catch(e){}});"

    /// The page as the web view loads it (about:blank, no base URL): the policy first, then the page unchanged.
    static func document(_ html: String, desktopWidth: Int? = nil) -> String {
        let viewport = desktopWidth.map { "width=\($0),user-scalable=yes" } ?? "width=device-width,initial-scale=1"
        return "<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"\(policy)\"><meta http-equiv=\"x-dns-prefetch-control\" content=\"off\">"
            + "<meta name=\"viewport\" content=\"\(viewport)\">" + html
    }
}

enum ArtifactsModel {
    /// The artifact to show: what was asked for, else the most recently published.
    static func selection(_ list: [ArtifactSummary], requested: ArtifactRef?) -> ArtifactRef? {
        requested ?? list.first.map { ArtifactRef(id: $0.id) }
    }

    /// The list with an artifact opened from elsewhere (an agent's card, a link) in front when it is not there.
    static func merged(_ list: [ArtifactSummary], with page: ArtifactPage?) -> [ArtifactSummary] {
        guard let page, !list.contains(where: { $0.id == page.artifact.id }) else { return list }
        return [ArtifactSummary(id: page.artifact.id, threadId: page.artifact.threadId, title: page.versions.last?.title ?? page.artifact.title, versions: page.versions)] + list
    }

    /// Versions for the picker, newest first.
    static func pickerVersions(_ versions: [ArtifactVersion]) -> [ArtifactVersion] {
        versions.sorted { $0.version > $1.version }
    }

    /// The warning for a page that references outside URLs; nil when it references none.
    static func warning(_ external: [String]) -> String? {
        guard !external.isEmpty else { return nil }
        let n = external.count
        return "This page references \(n) external URL\(n == 1 ? "" : "s"). The viewer has no network, so \(n == 1 ? "it does" : "they do") not load."
    }

    static func size(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
    }

    /// "v2 · Nov 11, 2026 at 5:00 PM" in the device's zone.
    static func versionLabel(_ v: ArtifactVersion) -> String {
        guard let date = ISO8601DateFormatter.fractional.date(from: v.at) ?? ISO8601DateFormatter().date(from: v.at) else { return "v\(v.version)" }
        return "v\(v.version) · \(date.formatted(date: .abbreviated, time: .shortened))"
    }
}

private extension ISO8601DateFormatter {
    nonisolated(unsafe) static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}
