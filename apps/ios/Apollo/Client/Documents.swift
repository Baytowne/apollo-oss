import Foundation
import Observation

/// Desktop document links address the authenticated core's filesystem, never a thread's SSH workspace.
struct DocumentLink: Hashable, Identifiable, Sendable {
    let path: String
    let line: Int?
    var id: Self { self }

    static func parse(_ href: String, relativeTo basePath: String? = nil) -> Self? {
        guard let decoded = href.removingPercentEncoding,
              !decoded.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              !matches(#"^[\\/]{2}"#, decoded.trimmingCharacters(in: .whitespaces)) else { return nil }
        var path = decoded
        var line: Int?
        if let range = path.range(of: #"(?::[0-9]+(?::[0-9]+)?|#L[0-9]+(?:-L?[0-9]+)?)$"#, options: .regularExpression) {
            let hint = String(path[range])
            line = Int(hint.drop(while: { !$0.isNumber }).prefix(while: \.isNumber))
            if let number = line, number < 1 { line = nil }
            path.removeSubrange(range)
        }
        if !path.hasPrefix("/") && !isDrive(path) {
            guard let basePath, !path.isEmpty, !path.hasPrefix("#"), !path.hasPrefix("\\"),
                  !matches(#"^[a-z][a-z0-9+.-]*:"#, path) else { return nil }
            guard let end = basePath.lastIndex(where: { $0 == "/" || $0 == "\\" }) else { return nil }
            let separator = basePath[end]
            path = String(basePath[...end]) + path.replacingOccurrences(of: "\\", with: String(separator)).replacingOccurrences(of: "/", with: String(separator))
        }
        let windows = isDrive(path)
        guard path.hasPrefix("/") || windows else { return nil }
        let prefix = windows ? String(path.prefix(3)) : "/"
        let separator: Character = windows ? Array(path)[2] : "/"
        var segments: [Substring] = []
        for part in path.dropFirst(prefix.count).split(whereSeparator: { $0 == "/" || (windows && $0 == "\\") }) {
            if part == "." { continue }
            if part == ".." { if !segments.isEmpty { segments.removeLast() } }
            else { segments.append(part) }
        }
        return Self(path: prefix + segments.joined(separator: String(separator)), line: line)
    }

    /// Only these external schemes leave Apollo. Unsafe and unsupported links are consumed locally.
    static func externalURL(_ href: String) -> URL? {
        guard let decoded = href.removingPercentEncoding,
              !decoded.unicodeScalars.contains(where: { $0.value < 32 || $0.value == 127 }),
              let url = URL(string: decoded), let scheme = url.scheme?.lowercased(),
              ["http", "https", "mailto"].contains(scheme) else { return nil }
        if scheme != "mailto", url.host == nil { return nil }
        return URL(string: href)
    }

    private static func isDrive(_ path: String) -> Bool { matches(#"^[a-z]:[\\/]"#, path) }
    private static func matches(_ expression: String, _ text: String) -> Bool {
        text.range(of: expression, options: [.regularExpression, .caseInsensitive]) != nil
    }
}

struct LocalDocument: Decodable, Equatable, Sendable {
    let path: String
    let text: String
    var isMarkdown: Bool { ["md", "markdown"].contains((path as NSString).pathExtension.lowercased()) }
    var lines: [String] {
        text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
            .components(separatedBy: "\n")
    }
}

extension ApolloStore {
    func readDocument(_ target: DocumentLink, from source: String) async throws -> LocalDocument {
        // A reader opened on one server must never retry a private path against a newly selected server.
        guard coreURLString == source else { throw DocumentSourceChanged() }
        let result: LocalDocument = try await call("documents/read", ["path": .string(target.path)])
        guard coreURLString == source else { throw DocumentSourceChanged() }
        return result
    }
}

private struct DocumentSourceChanged: LocalizedError {
    var errorDescription: String? { "The Apollo server changed. Close this document and open it again from its original chat." }
}

/// A dismissed or superseded read cannot replace the current document or its error.
@MainActor @Observable
final class DocumentReaderState {
    enum Phase: Equatable {
        case loading
        case ready(LocalDocument)
        case failed(String)
    }
    private(set) var phase: Phase = .loading
    private var generation = 0

    func load(_ read: () async throws -> LocalDocument) async {
        generation += 1
        let current = generation
        phase = .loading
        do {
            let document = try await read()
            guard current == generation, !Task.isCancelled else { return }
            phase = .ready(document)
        } catch {
            guard current == generation, !Task.isCancelled else { return }
            phase = .failed(describe(error))
        }
    }

    func invalidate() { generation += 1 }
}
