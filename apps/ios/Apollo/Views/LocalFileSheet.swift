import AVKit
import SwiftUI
import UIKit

struct LocalFileLink: Identifiable, Hashable {
    let path: String
    var id: String { path }
}

extension ApolloStore {
    /// Copies a file from the authenticated core's filesystem into this app's temporary storage, 256 KiB at a time.
    /// A server switch mid-download is refused so one core's private path never resolves against another.
    func downloadLocalFile(_ path: String, progress: @escaping @Sendable (Double) -> Void) async throws -> (info: LocalFile.Info, url: URL) {
        if path.hasPrefix("~") { throw LocalFile.Failure.homeRelative }
        let source = coreURLString
        let info: LocalFile.Info = try await call("files/info", ["path": .string(path)])
        guard coreURLString == source else { throw CancellationError() }
        let url = try await LocalFile.download(info, into: LocalFile.directory, chunk: { offset in
            guard await self.coreURLString == source else { throw CancellationError() }
            let chunk: LocalFile.Chunk = try await self.call("files/chunk", [
                "path": .string(path), "offset": .int(offset), "modifiedAt": .number(info.modifiedAt),
            ])
            return chunk
        }, progress: progress)
        guard coreURLString == source else {
            try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
            throw CancellationError()
        }
        return (info, url)
    }
}

@MainActor @Observable
final class LocalFileDownload {
    enum Phase {
        case loading
        case ready(LocalFile.Info, URL)
        case failed(String)
    }
    var phase: Phase = .loading
    var progress = 0.0
    private(set) var image: UIImage?
    private(set) var player: AVPlayer?

    func finish(_ info: LocalFile.Info, _ url: URL) {
        if info.mimeType.hasPrefix("image/") { image = UIImage(contentsOfFile: url.path) }
        if info.mimeType.hasPrefix("video/") { player = AVPlayer(url: url) }
        phase = .ready(info, url)
    }

    /// The temporary copy goes when the sheet closes; anything the owner saved has its own copy by then.
    func discard() {
        player?.pause()
        player = nil
        image = nil
        if case .ready(_, let url) = phase { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
        phase = .loading
        progress = 0
    }
}

/// A tapped link to a file on the Apollo computer: downloads its original bytes, previews a picture or video, and
/// offers the system share sheet (Save to Files, Save Video or Image, AirDrop…) under the file's own name.
struct LocalFileSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let path: String
    @State private var download = LocalFileDownload()
    @State private var attempt = 0
    @State private var fullImage = false

    private var name: String { (path as NSString).lastPathComponent }

    var body: some View {
        NavigationStack {
            ScrollView {
                content
                    .frame(maxWidth: .infinity)
                    .padding(24)
            }
            .background(Palette.canvas)
            .foregroundStyle(Palette.primary)
            .navigationTitle(name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } }
                if case .ready(_, let url) = download.phase {
                    ToolbarItem(placement: .primaryAction) {
                        ShareLink(item: url) { Label("Save or Share", systemImage: "square.and.arrow.up") }
                    }
                }
            }
        }
        .preferredColorScheme(.dark)
        .task(id: attempt) { await load() }
        .onDisappear { download.discard() }
        .fullScreenCover(isPresented: $fullImage) {
            if let image = download.image { FullImage(image: image, name: name) }
        }
    }

    @ViewBuilder private var content: some View {
        switch download.phase {
        case .loading:
            VStack(spacing: 12) {
                ProgressView(value: download.progress)
                Text("Downloading \(name) from the Apollo computer…")
                    .font(.subheadline)
                    .foregroundStyle(Palette.secondary)
            }
            .accessibilityElement(children: .combine)
        case .failed(let message):
            VStack(spacing: 16) {
                Text("Couldn’t download file").font(.headline)
                Text(message).foregroundStyle(Palette.secondary).textSelection(.enabled)
                Text(path).font(.caption.monospaced()).foregroundStyle(Palette.secondary).textSelection(.enabled)
                Button("Try again") { attempt += 1 }
                    .buttonStyle(PrimaryButtonStyle())
            }
            .multilineTextAlignment(.center)
        case .ready(let info, let url):
            VStack(spacing: 16) {
                if let player = download.player {
                    VideoPlayer(player: player)
                        .aspectRatio(16 / 9, contentMode: .fit)
                        .clipShape(.rect(cornerRadius: 12))
                        .accessibilityLabel("Video preview of \(info.name)")
                } else if let image = download.image {
                    Button { fullImage = true } label: {
                        Image(uiImage: image).resizable().scaledToFit().frame(maxHeight: 360).clipShape(.rect(cornerRadius: 12))
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(info.name)
                    .accessibilityHint("Opens the image full size")
                } else {
                    Image(systemName: "doc").font(.system(size: 48)).foregroundStyle(Palette.secondary).accessibilityHidden(true)
                }
                Text("\(info.name) · \(ByteCountFormatter.string(fromByteCount: Int64(info.size), countStyle: .file)) · from \(info.host)")
                    .font(.subheadline)
                    .foregroundStyle(Palette.secondary)
                    .multilineTextAlignment(.center)
                    .textSelection(.enabled)
                ShareLink(item: url) { Label("Save or Share", systemImage: "square.and.arrow.up") }
                    .buttonStyle(PrimaryButtonStyle())
            }
        }
    }

    private func load() async {
        download.discard()
        let state = download
        do {
            let (info, url) = try await store.downloadLocalFile(path) { value in
                Task { @MainActor in state.progress = value }
            }
            guard !Task.isCancelled else {
                try? FileManager.default.removeItem(at: url.deletingLastPathComponent())
                return
            }
            state.finish(info, url)
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            state.phase = .failed(describe(error))
        }
    }
}
