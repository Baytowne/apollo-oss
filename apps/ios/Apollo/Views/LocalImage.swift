import Photos
import SwiftUI
import UIKit

/// Decoded local pictures, per server, path and modification time. NSCache evicts under memory pressure and past its
/// bounds; `versions` remembers the last modification time seen so a re-rendered row shows its picture at once.
@MainActor
final class LocalImageCache {
    static let shared = LocalImageCache()
    private let images = NSCache<NSString, UIImage>()
    private var versions: [String: Double] = [:]

    init() {
        images.countLimit = 40
        images.totalCostLimit = 96 * 1024 * 1024
    }

    func latest(source: String, path: String) -> UIImage? {
        versions[source + "\u{0}" + path].flatMap { image(source: source, path: path, modifiedAt: $0) }
    }

    func image(source: String, path: String, modifiedAt: Double) -> UIImage? {
        images.object(forKey: Self.key(source, path, modifiedAt))
    }

    func store(_ image: UIImage, source: String, path: String, modifiedAt: Double) {
        let pixels = image.size.width * image.scale * image.size.height * image.scale
        images.setObject(image, forKey: Self.key(source, path, modifiedAt), cost: Int(min(pixels * 4, Double(Int.max / 2))))
        if versions.count >= 256 { versions.removeAll(keepingCapacity: true) }
        versions[source + "\u{0}" + path] = modifiedAt
    }

    private static func key(_ source: String, _ path: String, _ modifiedAt: Double) -> NSString {
        "\(source)\u{0}\(path)\u{0}\(modifiedAt)" as NSString
    }
}

extension ApolloStore {
    /// Reads a picture from the authenticated core's filesystem in 256 KiB chunks and verifies its size.
    /// A server switch mid-read is refused so one core's private path never resolves against another.
    func loadLocalImage(_ path: String) async throws -> UIImage {
        if path.hasPrefix("~") { throw LocalImageFile.Failure.homeRelative }
        let source = coreURLString
        let info: LocalImageFile.Info = try await call("media/info", ["path": .string(path)])
        guard coreURLString == source else { throw CancellationError() }
        if let cached = LocalImageCache.shared.image(source: source, path: path, modifiedAt: info.modifiedAt) { return cached }
        let data = try await LocalImageFile.read(info) { offset in
            let chunk: LocalImageFile.Chunk = try await self.call("media/chunk", [
                "path": .string(path), "offset": .int(offset), "modifiedAt": .number(info.modifiedAt),
            ])
            return chunk
        }
        guard coreURLString == source else { throw CancellationError() }
        let decoded = await Task.detached(priority: .userInitiated) { () -> UIImage? in
            guard let image = UIImage(data: data) else { return nil }
            return image.preparingForDisplay() ?? image
        }.value
        guard let decoded else { throw LocalImageFile.Failure.undecodable }
        LocalImageCache.shared.store(decoded, source: source, path: path, modifiedAt: info.modifiedAt)
        return decoded
    }
}

/// A Markdown image of a local file: a placeholder while it loads, then the picture fitted to the width; a tap opens
/// it full size. A failure reads as the alt text and the path, never as raw Markdown.
struct LocalImageView: View {
    @Environment(ApolloStore.self) private var store
    let alt: String
    let path: String
    @State private var image: UIImage?
    @State private var failed = false
    @State private var full = false

    private var label: String { alt.isEmpty ? (path as NSString).lastPathComponent : alt }

    var body: some View {
        Group {
            if let image {
                Button { full = true } label: {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .frame(maxWidth: image.size.width, maxHeight: min(420, image.size.height))
                        .clipShape(.rect(cornerRadius: 12))
                }
                .buttonStyle(.plain)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityLabel(label)
                .accessibilityHint("Opens the image full size")
            } else if failed {
                VStack(alignment: .leading, spacing: 2) {
                    Label(label, systemImage: "photo")
                        .font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                    Text(path)
                        .font(.caption.monospaced())
                        .foregroundStyle(Palette.secondary.opacity(0.8))
                        .lineLimit(2)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityElement(children: .combine)
                .accessibilityLabel("\(label), image unavailable, \(path)")
            } else {
                RoundedRectangle(cornerRadius: 12)
                    .fill(Palette.inset)
                    .frame(maxWidth: .infinity, minHeight: 140, maxHeight: 140)
                    .overlay { ProgressView() }
                    .accessibilityElement()
                    .accessibilityLabel("Loading \(label)")
            }
        }
        .task(id: path) { await load() }
        .fullScreenCover(isPresented: $full) {
            if let image { FullImage(image: image, name: label) }
        }
    }

    private func load() async {
        if let cached = LocalImageCache.shared.latest(source: store.coreURLString, path: path) { image = cached }
        do {
            let loaded = try await store.loadLocalImage(path)
            guard !Task.isCancelled else { return }
            image = loaded
            failed = false
        } catch {
            guard !Task.isCancelled, !(error is CancellationError) else { return }
            if image == nil { failed = true }
        }
    }
}

struct LocalPicture: Identifiable, Hashable {
    let path: String
    var id: String { path }
}

/// A tapped link to a local picture, loaded and shown full size.
struct LocalImageSheet: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let path: String
    @State private var image: UIImage?
    @State private var failure: String?

    private var name: String { (path as NSString).lastPathComponent }

    var body: some View {
        if let image {
            FullImage(image: image, name: name)
        } else {
            NavigationStack {
                Group {
                    if let failure {
                        VStack(spacing: 8) {
                            Text(failure).font(.subheadline).foregroundStyle(Palette.secondary)
                            Text(path).font(.caption.monospaced()).foregroundStyle(Palette.secondary).textSelection(.enabled)
                        }
                        .multilineTextAlignment(.center)
                        .padding()
                    } else {
                        ProgressView().accessibilityLabel("Loading \(name)")
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .navigationTitle(name)
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(role: .close) { dismiss() } }
                }
            }
            .task(id: path) {
                do {
                    let loaded = try await store.loadLocalImage(path)
                    if !Task.isCancelled { image = loaded }
                } catch {
                    if !Task.isCancelled, !(error is CancellationError) { failure = describe(error) }
                }
            }
        }
    }
}

/// Adds a picture to the owner's photo library, asking for add-only access the first time. Any failure is thrown so
/// the screen can say so; a save never fails quietly.
enum PhotoSaver {
    struct Failure: Error {
        var message: String
        var needsPermission = false
    }

    static func save(_ image: UIImage, name: String) async throws {
        let access = await PHPhotoLibrary.requestAuthorization(for: .addOnly)
        guard access == .authorized || access == .limited else {
            throw Failure(message: "Apollo isn’t allowed to add to your photos. You can turn it on in Settings.", needsPermission: true)
        }
        // PNG is lossless, so screenshots and renders keep every pixel.
        guard let data = await Task.detached(priority: .userInitiated, operation: { image.pngData() }).value else {
            throw Failure(message: "This picture couldn’t be prepared for saving.")
        }
        let filename = (name as NSString).deletingPathExtension + ".png"
        try await PHPhotoLibrary.shared().performChanges {
            let options = PHAssetResourceCreationOptions()
            options.originalFilename = filename
            PHAssetCreationRequest.forAsset().addResource(with: .photo, data: data, options: options)
        }
    }
}

/// The native zoomable picture: pinch, pan, rubber-banding and double-tap come from UIScrollView.
struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    let label: String
    let onSwipeAway: () -> Void

    func makeUIView(context: Context) -> ImageZoomView { ImageZoomView(image: image) }

    func updateUIView(_ view: ImageZoomView, context: Context) {
        view.accessibilityLabel = label
        view.onSwipeAway = onSwipeAway
    }
}

final class ImageZoomView: UIScrollView, UIScrollViewDelegate {
    var onSwipeAway: () -> Void = {}
    private let imageView: UIImageView
    private var fittedTo: CGSize = .zero

    private var atFit: Bool { zoomScale <= minimumZoomScale * 1.01 }

    init(image: UIImage) {
        imageView = UIImageView(image: image)
        super.init(frame: .zero)
        addSubview(imageView)
        contentSize = image.size
        delegate = self
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        contentInsetAdjustmentBehavior = .never
        decelerationRate = .fast
        // Bouncing at fit size is what makes the swipe down to close feel attached to the finger.
        alwaysBounceVertical = true
        // A zoomed picture may run under the bars, and can still be panned fully clear of them.
        clipsToBounds = false
        isAccessibilityElement = true
        accessibilityIdentifier = "image.zoom"
        accessibilityTraits = .image
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.size != fittedTo, bounds.width > 0, bounds.height > 0, let size = imageView.image?.size, size.width > 0, size.height > 0 {
            // Rotation keeps a zoomed-in view; only a picture at fit size refits.
            let refit = fittedTo == .zero || atFit
            fittedTo = bounds.size
            let fit = min(bounds.width / size.width, bounds.height / size.height)
            maximumZoomScale = max(fit * 8, 2)
            minimumZoomScale = fit
            if refit { zoomScale = fit }
            reportZoom()
        }
        centerImage()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerImage()
        reportZoom()
    }

    func scrollViewWillEndDragging(_ scrollView: UIScrollView, withVelocity velocity: CGPoint, targetContentOffset: UnsafeMutablePointer<CGPoint>) {
        // The finger's own travel: the bounce understates a pull, and most of all a short flick.
        let moved = panGestureRecognizer.translation(in: self)
        guard atFit, moved.y > abs(moved.x) else { return }
        if moved.y > 110 || (moved.y > 40 && velocity.y < -0.5) { onSwipeAway() }
    }

    /// Double tap zooms in on that spot, and back out to fit.
    @objc private func doubleTapped(_ tap: UITapGestureRecognizer) {
        guard atFit else { return setZoomScale(minimumZoomScale, animated: true) }
        let scale = min(minimumZoomScale * 3, maximumZoomScale)
        let point = tap.location(in: imageView)
        let size = CGSize(width: bounds.width / scale, height: bounds.height / scale)
        zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
    }

    private func centerImage() {
        let x = max(0, (bounds.width - imageView.frame.width) / 2)
        let y = max(0, (bounds.height - imageView.frame.height) / 2)
        let inset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
        if contentInset != inset { contentInset = inset }
    }

    private func reportZoom() {
        accessibilityValue = "\(Int((zoomScale / max(minimumZoomScale, .leastNonzeroMagnitude) * 100).rounded()))% zoom"
    }
}
