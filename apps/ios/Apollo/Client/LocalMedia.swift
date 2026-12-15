import Foundation

/// A local image a reply shows by absolute path, read from the authenticated core's filesystem through the owner-only
/// `media/info` and `media/chunk` RPCs. Bytes stay in memory for decoding and are never logged.
enum LocalImageFile {
    /// The raster types the core serves as media; SVG stays a document.
    static let extensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp"]
    /// The core's `media/chunk` size.
    static let chunkBytes = 256 * 1024
    /// Inline pictures stay well under the core's 128 MB media limit.
    static let maxBytes = 40 * 1024 * 1024

    struct Info: Decodable, Equatable, Sendable {
        let size: Int
        let mimeType: String
        /// Echoed back to `media/chunk` unchanged so a file replaced mid-read is refused.
        let modifiedAt: Double
    }

    struct Chunk: Decodable, Sendable { let dataBase64: String }

    enum Failure: LocalizedError, Equatable {
        case homeRelative
        case tooLarge
        case notImage
        case sizeMismatch
        case undecodable

        var errorDescription: String? {
            switch self {
            case .homeRelative: "Home-relative paths cannot be read from the server"
            case .tooLarge: "The image is too large to show here"
            case .notImage: "The file is not a supported image"
            case .sizeMismatch: "The image changed while it was loading"
            case .undecodable: "The image could not be decoded"
            }
        }
    }

    static func isImagePath(_ path: String) -> Bool {
        extensions.contains((path as NSString).pathExtension.lowercased())
    }

    /// Reads exactly `info.size` bytes in order; a short, empty, undecodable or overlong chunk fails the whole read.
    static func read(_ info: Info, chunk: @Sendable (_ offset: Int) async throws -> Chunk) async throws -> Data {
        guard info.mimeType.hasPrefix("image/") else { throw Failure.notImage }
        guard info.size <= maxBytes else { throw Failure.tooLarge }
        guard info.size > 0 else { throw Failure.sizeMismatch }
        var data = Data()
        data.reserveCapacity(info.size)
        while data.count < info.size {
            try Task.checkCancellation()
            let piece = try await chunk(data.count)
            guard let bytes = Data(base64Encoded: piece.dataBase64), !bytes.isEmpty,
                  bytes.count <= chunkBytes, data.count + bytes.count <= info.size else { throw Failure.sizeMismatch }
            data.append(bytes)
        }
        guard data.count == info.size else { throw Failure.sizeMismatch }
        return data
    }
}
