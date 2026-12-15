import AVFoundation
import Foundation
import UIKit

/// Video attachments: the same rules as the core and the web client (packages/core/src/video.ts): MP4, MOV or WebM up
/// to 512 MB, sent through the chunked `attachment/begin` / `chunk` / `finish` RPCs, with still frames taken here.
enum VideoAttachment {
    static let maxBytes = 512 * 1024 * 1024
    /// Raw bytes per `attachment/chunk`; the core takes at most 4 MiB.
    static let chunkBytes = 4 * 1024 * 1024
    static let maxFrames = 8
    static let frameEdge = 768

    static func mimeType(forExtension ext: String) -> String? {
        switch ext.lowercased() {
        case "mp4", "m4v": "video/mp4"
        case "mov", "qt": "video/quicktime"
        case "webm": "video/webm"
        default: nil
        }
    }

    /// One frame per second of video, at least 1 and at most 8, at the middle of equal slices, in tenths of a second.
    static func frameTimes(_ duration: Double?) -> [Double] {
        guard let duration, duration > 0 else { return [0] }
        let count = min(maxFrames, max(1, Int(duration.rounded())))
        return (0..<count).map { (duration * (Double($0) + 0.5) / Double(count) * 10).rounded() / 10 }
    }

    /// The video's own size when it fits, else scaled so the long side is 768 px; never enlarged.
    static func frameSize(width: Int, height: Int) -> (width: Int, height: Int) {
        let scale = min(1, Double(frameEdge) / Double(max(width, height, 1)))
        return (max(1, Int((Double(width) * scale).rounded())), max(1, Int((Double(height) * scale).rounded())))
    }

    /// A temporary copy of a picked file, so the upload can read it after the picker's access ends.
    static func temporaryCopy(of url: URL) throws -> URL {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("apollo-video-upload", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let copy = dir.appendingPathComponent("\(UUID().uuidString)-\(url.lastPathComponent)")
        try FileManager.default.copyItem(at: url, to: copy)
        return copy
    }
}

struct VideoFrame: Sendable, Equatable {
    let jpeg: Data
    let atSeconds: Double
}

struct VideoFrames: Sendable {
    let duration: Double?
    let width: Int
    let height: Int
    let frames: [VideoFrame]
}

extension VideoAttachment {
    /// Still frames with AVAssetImageGenerator (the track's orientation applied). Nil when the file has no video track
    /// iOS can decode (WebM, for one); the core then takes frames with ffmpeg where it has it.
    static func extractFrames(from url: URL) async -> VideoFrames? {
        let asset = AVURLAsset(url: url)
        do {
            guard let track = try await asset.loadTracks(withMediaType: .video).first else { return nil }
            let (natural, transform) = try await track.load(.naturalSize, .preferredTransform)
            let shown = natural.applying(transform)
            let width = Int(abs(shown.width).rounded()), height = Int(abs(shown.height).rounded())
            guard width > 0, height > 0 else { return nil }
            let seconds = try await asset.load(.duration).seconds
            let duration = seconds.isFinite && seconds > 0 ? seconds : nil
            let size = frameSize(width: width, height: height)
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: size.width, height: size.height)
            let tolerance = CMTime(seconds: 0.1, preferredTimescale: 600)
            generator.requestedTimeToleranceBefore = tolerance
            generator.requestedTimeToleranceAfter = tolerance
            var frames: [VideoFrame] = []
            for at in frameTimes(duration) {
                let time = CMTime(seconds: min(at, max(0, (duration ?? at) - 0.05)), preferredTimescale: 600)
                guard let (image, _) = try? await generator.image(at: time),
                      let jpeg = UIImage(cgImage: image).jpegData(compressionQuality: 0.8) else { continue }
                frames.append(VideoFrame(jpeg: jpeg, atSeconds: at))
            }
            return frames.isEmpty ? nil : VideoFrames(duration: duration, width: width, height: height, frames: frames)
        } catch {
            return nil
        }
    }
}

private struct UploadBegun: Decodable, Sendable { let uploadId: String; let chunkBytes: Int? }
private struct ChunkReceived: Decodable, Sendable { let received: Int }
private struct UploadAborted: Decodable, Sendable { let aborted: Bool? }

extension ApolloStore {
    /// A video through the chunked upload: `attachment/begin`, the frames (each `attachment/put`), 4 MiB chunks read
    /// from `file` in order, then `attachment/finish` with the frames. `progress` gets the fraction sent. A failure or
    /// `isCancelled()` aborts the upload on the core; a cancelled upload returns nil.
    func uploadVideo(name: String, mimeType: String, file: URL, frames: VideoFrames?, progress: @escaping @MainActor (Double) -> Void, isCancelled: @escaping @MainActor () -> Bool = { false }) async throws -> AttachmentInfo? {
        let size = (try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
        guard size > 0 else { throw VideoUploadError.empty }
        guard size <= VideoAttachment.maxBytes else { throw VideoUploadError.tooLarge }
        let begun: UploadBegun = try await call("attachment/begin", ["name": .string(name), "mimeType": .string(mimeType), "size": .int(size)])
        let abort = { [self] in _ = try? await (call("attachment/abort", ["uploadId": .string(begun.uploadId)]) as UploadAborted) }
        do {
            var sent: [JSONValue] = []
            for (index, frame) in (frames?.frames ?? []).enumerated() {
                let label = "\(name.prefix(200)) frame \(index + 1) at \(Self.seconds(frame.atSeconds))s.jpg"
                if let info = try? await upload(name: label, mimeType: "image/jpeg", data: frame.jpeg) {
                    sent.append(.object(["attachmentId": .string(info.id), "atSeconds": .number(frame.atSeconds)]))
                }
            }
            let step = min(begun.chunkBytes ?? VideoAttachment.chunkBytes, VideoAttachment.chunkBytes)
            let handle = try FileHandle(forReadingFrom: file)
            defer { try? handle.close() }
            var offset = 0
            while offset < size {
                if isCancelled() { await abort(); return nil }
                guard let data = try handle.read(upToCount: step), !data.isEmpty else { throw VideoUploadError.changed }
                let _: ChunkReceived = try await call("attachment/chunk", ["uploadId": .string(begun.uploadId), "offset": .int(offset), "dataBase64": .string(data.base64EncodedString())])
                offset += data.count
                progress(Double(offset) / Double(size))
            }
            if isCancelled() { await abort(); return nil }
            var params: [String: JSONValue] = ["uploadId": .string(begun.uploadId)]
            if let frames, !sent.isEmpty {
                params["frames"] = .array(sent)
                params["width"] = .int(frames.width)
                params["height"] = .int(frames.height)
                if let duration = frames.duration { params["durationSeconds"] = .number(duration) }
            }
            let info: AttachmentInfo = try await call("attachment/finish", params)
            return info
        } catch {
            await abort()
            throw error
        }
    }

    /// An attachment's metadata without its bytes (`attachment/info`), as the web client reads it: a queued message's
    /// files go back into the tray this way, videos included (`attachment/get` refuses a video, which it would load
    /// whole). A core older than video attachments has no `attachment/info` and no videos, so `attachment/get` serves.
    func attachmentInfo(_ id: String) async throws -> AttachmentInfo {
        do {
            return try await call("attachment/info", ["id": .string(id)])
        } catch let error as RPCError where error.message.hasPrefix("unknown rpc: ") {
            return try await call("attachment/get", ["id": .string(id)])
        }
    }

    private static func seconds(_ value: Double) -> String {
        value == value.rounded() ? String(Int(value)) : String(value)
    }
}

enum VideoUploadError: LocalizedError, Equatable {
    case tooLarge, empty, changed, unreadable
    var errorDescription: String? {
        switch self {
        case .tooLarge: "Larger than 512 MB"
        case .empty: "The video is empty"
        case .changed: "The video changed while uploading"
        case .unreadable: "Couldn't read this video"
        }
    }
}

/// A sent video, fetched once into Caches through `attachment/chunk-read` so AVPlayer can play it from a file.
enum VideoCache {
    static func file(for attachment: AttachmentInfo) -> URL {
        let ext = attachment.mimeType == "video/quicktime" ? "mov" : attachment.mimeType == "video/webm" ? "webm" : "mp4"
        return FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("apollo-video", isDirectory: true)
            .appendingPathComponent("\(attachment.id).\(ext)")
    }

    /// Reads `size` bytes in 1 MiB slices; `progress` gets the fraction read. A finished file is reused.
    @MainActor
    static func load(_ attachment: AttachmentInfo, size: Int, read: (Int, Int) async throws -> Data, progress: (Double) -> Void) async throws -> URL {
        let url = file(for: attachment)
        if let existing = try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber, existing.intValue == size { return url }
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let part = url.appendingPathExtension("part")
        FileManager.default.createFile(atPath: part.path, contents: nil)
        let handle = try FileHandle(forWritingTo: part)
        do {
            var offset = 0
            while offset < size {
                let data = try await read(offset, min(1024 * 1024, size - offset))
                guard !data.isEmpty else { throw VideoUploadError.changed }
                try handle.write(contentsOf: data)
                offset += data.count
                progress(Double(offset) / Double(size))
            }
            try handle.close()
            try? FileManager.default.removeItem(at: url)
            try FileManager.default.moveItem(at: part, to: url)
            return url
        } catch {
            try? handle.close()
            try? FileManager.default.removeItem(at: part)
            throw error
        }
    }
}
