import Foundation
import Observation

/// Draft attachments stay in the tray through loading, upload and failure, until sent or removed.
@MainActor @Observable
final class AttachmentTray {
    struct Entry: Identifiable {
        enum Phase {
            case uploading
            case ready(AttachmentInfo)
            case failed(String)
        }

        let id = UUID()
        let name: String
        var state: Phase
        var mimeType: String?
        var load: (@MainActor () async throws -> Data)?
        /// A video's upload so far (0–1), while it uploads.
        var progress: Double?
        /// A video's local copy, kept for Retry until it uploads or is removed.
        var file: URL?

        var isVideo: Bool { mimeType?.hasPrefix("video/") == true }
        var canRetry: Bool { load != nil || file != nil }

        var failure: String? {
            guard case .failed(let message) = state else { return nil }
            return message
        }
    }

    static let maxBytes = 10 * 1024 * 1024
    static let maxVideoBytes = VideoAttachment.maxBytes
    private(set) var entries: [Entry] = []

    var ids: [String] {
        var seen: Set<String> = []
        return entries.compactMap { entry in
            guard case .ready(let info) = entry.state, seen.insert(info.id).inserted else { return nil }
            return info.id
        }
    }

    var isUploading: Bool {
        entries.contains { if case .uploading = $0.state { true } else { false } }
    }
    var hasFailures: Bool { entries.contains { $0.failure != nil } }
    var isReady: Bool { !isUploading && !hasFailures }

    func clear() { entries = [] }
    func adopt(_ files: [AttachmentInfo]) {
        entries += files.map { Entry(name: $0.name, state: .ready($0)) }
    }
    func restore(_ saved: [Entry]) {
        let current = Set(entries.map(\.id))
        entries = saved.filter { !current.contains($0.id) } + entries
    }
    func remove(_ id: UUID) {
        if let file = entries.first(where: { $0.id == id })?.file { try? FileManager.default.removeItem(at: file) }
        entries.removeAll { $0.id == id }
    }
    func fail(name: String, message: String) {
        entries.append(Entry(name: name, state: .failed(message)))
    }

    func add(name: String, mimeType: String, data: Data, store: ApolloStore) {
        add(name: name, mimeType: mimeType, store: store) { data }
    }

    /// Reserve the entry synchronously, before a photo/file loader can suspend. Send stays disabled throughout.
    func add(name: String, mimeType: String, store: ApolloStore, load: @escaping @MainActor () async throws -> Data) {
        let entry = Entry(name: name, state: .uploading, mimeType: mimeType, load: load)
        entries.append(entry)
        upload(entry, store: store)
    }

    func retry(_ id: UUID, store: ApolloStore) {
        guard let index = entries.firstIndex(where: { $0.id == id }),
              entries[index].failure != nil, entries[index].canRetry else { return }
        entries[index].state = .uploading
        if let file = entries[index].file {
            entries[index].progress = 0
            uploadVideo(entries[index].id, store: store) { file }
        } else {
            upload(entries[index], store: store)
        }
    }

    /// A picked video: `source` yields a local file (a temporary copy), uploaded in 4 MiB chunks with progress and the
    /// frames this device takes. Removing the chip stops the upload and aborts it on the core.
    func addVideo(name: String, mimeType: String, store: ApolloStore, source: @escaping @MainActor () async throws -> URL) {
        var entry = Entry(name: name, state: .uploading, mimeType: mimeType)
        entry.progress = 0
        entries.append(entry)
        uploadVideo(entry.id, store: store, source: source)
    }

    private func uploadVideo(_ id: UUID, store: ApolloStore, source: @escaping @MainActor () async throws -> URL) {
        Task {
            let state: Entry.Phase
            var keep: URL?
            do {
                let file = try await source()
                keep = file
                guard let index = entries.firstIndex(where: { $0.id == id }) else { try? FileManager.default.removeItem(at: file); return }
                entries[index].file = file
                if let mime = VideoAttachment.mimeType(forExtension: file.pathExtension) { entries[index].mimeType = mime }
                let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.intValue ?? 0
                guard size <= Self.maxVideoBytes else {
                    entries[index].state = .failed("Larger than 512 MB")
                    entries[index].file = nil
                    entries[index].progress = nil
                    try? FileManager.default.removeItem(at: file)
                    return
                }
                let frames = await VideoAttachment.extractFrames(from: file)
                let name = entries[index].name, mime = entries[index].mimeType ?? "video/mp4"
                guard let info = try await store.uploadVideo(name: name, mimeType: mime, file: file, frames: frames, progress: { [weak self] fraction in
                    guard let self, let i = self.entries.firstIndex(where: { $0.id == id }) else { return }
                    self.entries[i].progress = fraction
                }, isCancelled: { [weak self] in self?.entries.contains { $0.id == id } != true }) else {
                    try? FileManager.default.removeItem(at: file)
                    return
                }
                state = .ready(info)
            } catch {
                state = .failed(describe(error))
            }
            guard let index = entries.firstIndex(where: { $0.id == id }) else {
                if let keep { try? FileManager.default.removeItem(at: keep) }
                return
            }
            entries[index].state = state
            entries[index].progress = nil
            if case .ready = state, let file = entries[index].file {
                try? FileManager.default.removeItem(at: file)
                entries[index].file = nil
            }
        }
    }

    private func upload(_ entry: Entry, store: ApolloStore) {
        Task {
            let state: Entry.Phase
            do {
                guard let load = entry.load, let mimeType = entry.mimeType else { return }
                let data = try await load()
                guard let index = entries.firstIndex(where: { $0.id == entry.id }) else { return }
                // Retain loaded bytes for retries, including security-scoped files and library photos.
                entries[index].load = { data }
                guard data.count <= Self.maxBytes else {
                    entries[index].state = .failed("Larger than 10 MB")
                    entries[index].load = nil
                    return
                }
                state = .ready(try await store.upload(name: entry.name, mimeType: mimeType, data: data))
            } catch {
                state = .failed(describe(error))
            }
            // Removal or a cleared draft must not be undone by a late load/upload.
            if let index = entries.firstIndex(where: { $0.id == entry.id }) {
                entries[index].state = state
                if case .ready = state { entries[index].load = nil }
            }
        }
    }
}
