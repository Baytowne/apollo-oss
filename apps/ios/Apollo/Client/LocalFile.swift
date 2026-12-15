import Foundation

/// A file a reply links by absolute path on the Apollo core's computer, saved to this device through the owner-only
/// `files/info` and `files/chunk` RPCs. Bytes go straight into a private temporary file and are never logged.
enum LocalFile {
    /// The core's `files/chunk` size.
    static let chunkBytes = 256 * 1024
    /// The core's download limit.
    static let maxBytes = 512 * 1024 * 1024
    /// Each download gets its own folder here, so a file keeps its own name and never replaces another.
    static var directory: URL { FileManager.default.temporaryDirectory.appendingPathComponent("Apollo Downloads", isDirectory: true) }

    struct Info: Decodable, Equatable, Sendable {
        let path: String
        let name: String
        let size: Int
        let mimeType: String
        /// Echoed back to `files/chunk` unchanged so a file replaced mid-download is refused.
        let modifiedAt: Double
        /// The computer the file is on: the Apollo core's host, never a chat's SSH connection.
        let host: String
    }

    struct Chunk: Decodable, Sendable { let dataBase64: String }

    enum Failure: LocalizedError, Equatable {
        case homeRelative
        case tooLarge
        case sizeMismatch

        var errorDescription: String? {
            switch self {
            case .homeRelative: "Home-relative paths cannot be read from the server"
            case .tooLarge: "The file is too large to download through Apollo (limit 512 MB)"
            case .sizeMismatch: "The file changed while it was downloading"
            }
        }
    }

    /// Mirrors TEXT_EXTENSIONS in packages/core/src/documents.ts: links the document reader can show. Anything else downloads.
    static let readableExtensions: Set<String> = Set((
        "md markdown mdx txt text log json jsonl yaml yml toml ini cfg conf csv tsv xml html htm svg css scss sass js jsx ts " +
        "tsx mjs cjs sql py sh bash zsh ps1 bat cmd rs go java c cpp h hpp cs swift kt lua luau rb php r vue svelte"
    ).split(separator: " ").map(String.init))

    static func isReadableDocument(_ path: String) -> Bool {
        let ext = (path as NSString).pathExtension.lowercased()
        return ext.isEmpty || readableExtensions.contains(ext)
    }

    /// The server's file name, made safe to create here: no separators or control characters, never empty or a dot name.
    static func safeName(_ name: String) -> String {
        let kept = String(String.UnicodeScalarView(name.unicodeScalars.filter { $0.value >= 32 && $0.value != 127 }))
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: .whitespaces)
        return kept.isEmpty || kept == "." || kept == ".." ? "download" : kept
    }

    /// Writes exactly `info.size` bytes in order into `directory/<new folder>/<name>`. A short, empty, undecodable or
    /// overlong chunk deletes the partial file and fails the whole download.
    static func download(
        _ info: Info,
        into directory: URL,
        chunk: @Sendable (_ offset: Int) async throws -> Chunk,
        progress: @Sendable (Double) -> Void = { _ in }
    ) async throws -> URL {
        guard info.size >= 0, info.size <= maxBytes else { throw Failure.tooLarge }
        let folder = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent(safeName(info.name), isDirectory: false)
        do {
            guard FileManager.default.createFile(atPath: url.path, contents: nil) else { throw CocoaError(.fileWriteUnknown) }
            let handle = try FileHandle(forWritingTo: url)
            defer { try? handle.close() }
            var written = 0
            while written < info.size {
                try Task.checkCancellation()
                let piece = try await chunk(written)
                guard let bytes = Data(base64Encoded: piece.dataBase64), !bytes.isEmpty,
                      bytes.count <= chunkBytes, written + bytes.count <= info.size else { throw Failure.sizeMismatch }
                try handle.write(contentsOf: bytes)
                written += bytes.count
                progress(Double(written) / Double(info.size))
            }
            try handle.synchronize()
            let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
            guard (attributes[.size] as? NSNumber)?.intValue == info.size else { throw Failure.sizeMismatch }
        } catch {
            try? FileManager.default.removeItem(at: folder)
            throw error
        }
        return url
    }
}
