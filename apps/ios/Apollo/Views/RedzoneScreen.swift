import SwiftUI
import UIKit

private struct RedzoneBytes: Decodable, Sendable { let dataBase64: String }
private nonisolated(unsafe) let redzoneImages: NSCache<NSString, UIImage> = {
    let cache = NSCache<NSString, UIImage>()
    cache.countLimit = 40
    cache.totalCostLimit = 96 * 1024 * 1024
    return cache
}()

extension ApolloStore {
    /// One picture of the broadcast, by attachment or by the path a message showed.
    fileprivate func redzoneImage(_ picture: RedzonePicture) async throws -> UIImage {
        if let path = picture.path { return try await loadLocalImage(path) }
        guard let attachment = picture.attachment else { throw LocalImageFile.Failure.undecodable }
        if let cached = redzoneImages.object(forKey: attachment.id as NSString) { return cached }
        let bytes: RedzoneBytes = try await call("attachment/get", ["id": .string(attachment.id)])
        let decoded = await Task.detached(priority: .userInitiated) { () -> UIImage? in
            guard let data = Data(base64Encoded: bytes.dataBase64), let image = UIImage(data: data) else { return nil }
            return image.preparingForDisplay() ?? image
        }.value
        guard let decoded else { throw LocalImageFile.Failure.undecodable }
        let pixels = decoded.size.width * decoded.scale * decoded.size.height * decoded.scale
        redzoneImages.setObject(decoded, forKey: attachment.id as NSString, cost: Int(min(pixels * 4, Double(Int.max / 2))))
        return decoded
    }
}

/// A chat's agents as a broadcast: one on the main screen, the rest as tiles, cutting to whatever is worth seeing.
struct RedzoneScreen: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let rootId: String
    @State private var agents: [RedzoneAgent] = []
    @State private var highlights: [RedzonePicture] = []
    @State private var loaded = false
    @State private var failure: String?
    @State private var director = RedzoneDirector()
    @State private var known: Int?
    @State private var viewing: RedzonePicture?

    private var main: RedzoneAgent? { agents.first { $0.id == director.mainId } ?? agents.first }

    var body: some View {
        VStack(spacing: 0) {
            header
            if let needing = agents.first(where: { $0.status == "waiting" }) { needBar(needing) }
            if let main {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        stage(main)
                        lower(main)
                        dots(main)
                        tiles(main)
                        film
                        if let failure {
                            Text("Could not refresh: \(failure)")
                                .font(.footnote)
                                .foregroundStyle(Palette.danger)
                                .padding(12)
                        }
                    }
                }
                .accessibilityIdentifier("redzone.scroll")
            } else {
                empty
            }
        }
        .background(Palette.canvas)
        .preferredColorScheme(.dark)
        .task(id: rootId) {
            while !Task.isCancelled {
                await load()
                try? await Task.sleep(for: .seconds(3))
            }
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(500))
                director.tick(now: .now)
            }
        }
        .task(id: director.moment?.key) {
            guard director.moment != nil else { return }
            try? await Task.sleep(for: .seconds(1.8))
            if !Task.isCancelled { director.clearMoment() }
        }
        .fullScreenCover(item: $viewing) { RedzoneFullPicture(picture: $0) }
    }

    private func load() async {
        var params: [String: JSONValue] = ["threadId": .string(rootId)]
        if let known { params["knownVersion"] = .int(known) }
        do {
            let reply: RedzoneFeedReply = try await store.call("redzone/feed", params)
            failure = nil
            known = reply.version
            loaded = true
            guard reply.unchanged != true else { return }
            agents = reply.agents ?? []
            highlights = reply.highlights ?? []
            director.observe(agents, now: .now)
        } catch is CancellationError {
        } catch {
            failure = describe(error)
        }
    }

    private func openChat(_ id: String) {
        dismiss()
        store.open(id)
    }

    private var header: some View {
        HStack(spacing: 8) {
            Button { dismiss() } label: {
                Image(systemName: "chevron.left")
                    .font(.body.weight(.semibold))
                    .frame(width: 40, height: 40)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Back to the chat")
            .accessibilityIdentifier("redzone.back")
            VStack(alignment: .leading, spacing: 0) {
                Text("Redzone").font(.subheadline.weight(.semibold))
                if !agents.isEmpty {
                    Text(redzoneCounts(agents))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Palette.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 0)
        }
        .foregroundStyle(Palette.primary)
        .padding(.horizontal, 6)
        .frame(minHeight: 46)
    }

    private func needBar(_ agent: RedzoneAgent) -> some View {
        Button { openChat(agent.id) } label: {
            HStack(spacing: 10) {
                (Text(agent.name).fontWeight(.semibold) + Text(" \(agent.activity)"))
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Answer ›").fontWeight(.semibold)
            }
            .font(.footnote)
            .foregroundStyle(Palette.approval)
            .padding(.horizontal, 12)
            .frame(minHeight: 36)
            .background(Palette.approval.opacity(0.13))
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("redzone.need")
    }

    private var empty: some View {
        VStack(spacing: 6) {
            if loaded {
                Text("No agents working right now").font(.headline).foregroundStyle(Palette.primary)
                Text("Agents show up here while they work, and for 30 minutes after they finish.")
                    .font(.subheadline)
                    .multilineTextAlignment(.center)
                    .foregroundStyle(Palette.secondary)
            } else if let failure {
                Text(failure).font(.subheadline).multilineTextAlignment(.center).foregroundStyle(Palette.secondary)
            } else {
                ProgressView().accessibilityLabel("Loading Redzone")
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func stage(_ agent: RedzoneAgent) -> some View {
        ZStack {
            Group {
                if let picture = agent.content?.picture {
                    RedzonePictureView(picture: picture, fill: false) { viewing = picture }
                } else {
                    RedzoneCode(content: agent.content, fallback: agent.activity)
                }
            }
            .id(director.cut)
            .transition(reduceMotion ? .opacity : .asymmetric(insertion: .move(edge: .trailing), removal: .opacity))
        }
        .frame(maxWidth: .infinity)
        .aspectRatio(16 / 9, contentMode: .fit)
        .clipped()
        .background(Palette.inset)
        .overlay(alignment: .top) { badges }
        .overlay {
            if let moment = director.moment {
                Text(moment.kind.title)
                    .font(.title3.weight(.heavy))
                    .tracking(3)
                    .foregroundStyle(Palette.canvas)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 9)
                    .background(moment.kind == .needs ? Palette.approval : moment.kind == .failed ? Palette.danger : Palette.added)
                    .transition(.opacity)
                    .allowsHitTesting(false)
                    .accessibilityIdentifier("redzone.moment")
            }
        }
        .animation(reduceMotion ? nil : .snappy(duration: 0.32), value: director.cut)
        .animation(.easeInOut(duration: 0.2), value: director.moment?.key)
        .simultaneousGesture(
            DragGesture(minimumDistance: 24).onEnded { drag in
                guard abs(drag.translation.width) > 45, abs(drag.translation.width) > abs(drag.translation.height) else { return }
                director.swipe(agents, by: drag.translation.width < 0 ? 1 : -1, now: .now)
            }
        )
    }

    private var badges: some View {
        HStack(spacing: 6) {
            HStack(spacing: 6) {
                Circle().fill(Palette.primary).frame(width: 7, height: 7)
                Text(director.pinned ? "PINNED" : "LIVE").font(.caption2.weight(.bold)).tracking(1)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(.ultraThinMaterial, in: .rect(cornerRadius: 7))
            .accessibilityIdentifier("redzone.live")
            Spacer(minLength: 0)
            Button(director.pinned ? "Back to live" : "Pin") { director.togglePin(now: .now) }
                .font(.caption.weight(.semibold))
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(.ultraThinMaterial, in: .rect(cornerRadius: 9))
                .buttonStyle(.plain)
                .accessibilityIdentifier("redzone.pin")
        }
        .foregroundStyle(Palette.primary)
        .padding(8)
    }

    private func lower(_ agent: RedzoneAgent) -> some View {
        HStack(alignment: .bottom, spacing: 10) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text(agent.name).font(.footnote.weight(.bold)).tracking(0.7).lineLimit(1)
                    Text(agent.statusLabel)
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(tint(agent))
                        .padding(.horizontal, 7)
                        .padding(.vertical, 1)
                        .background(tint(agent).opacity(0.15), in: .rect(cornerRadius: 6))
                }
                Text(agent.content?.caption ?? agent.activity)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(3)
                    .accessibilityIdentifier("redzone.caption")
                stats(agent)
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(Palette.secondary)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button(agent.status == "waiting" ? "Answer" : "Open chat") { openChat(agent.id) }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(agent.status == "waiting" ? Palette.canvas : Palette.primary)
                .padding(.horizontal, 12)
                .frame(minHeight: 36)
                .background(agent.status == "waiting" ? Palette.approval : Palette.raised, in: .rect(cornerRadius: 9))
                .buttonStyle(.plain)
                .accessibilityIdentifier("redzone.open")
        }
        .foregroundStyle(Palette.primary)
        .padding(.horizontal, 12)
        .padding(.vertical, 9)
    }

    private func stats(_ agent: RedzoneAgent) -> some View {
        HStack(spacing: 0) {
            if let steps = agent.steps { Text("\(steps) steps · ") }
            RedzoneElapsed(agent: agent)
            if agent.content?.caption != agent.activity { Text(" · \(agent.activity)") }
        }
    }

    private func dots(_ main: RedzoneAgent) -> some View {
        HStack(spacing: 6) {
            ForEach(agents) { agent in
                Circle()
                    .fill(agent.id == main.id ? Palette.primary : Palette.secondary.opacity(0.4))
                    .frame(width: 6, height: 6)
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.bottom, 8)
        .accessibilityHidden(true)
    }

    private func tiles(_ main: RedzoneAgent) -> some View {
        LazyVGrid(columns: [GridItem(.flexible(), spacing: 8, alignment: .top), GridItem(.flexible(), spacing: 8, alignment: .top)], spacing: 8) {
            ForEach(agents.filter { $0.id != main.id }) { agent in
                Button { director.pin(agent.id, now: .now) } label: { tile(agent) }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Show \(agent.name) on the main screen")
                    .accessibilityValue("\(agent.statusLabel), \(agent.activity)")
                    .accessibilityIdentifier("redzone.tile.\(agent.name)")
            }
        }
        .padding(.horizontal, 10)
    }

    private func tile(_ agent: RedzoneAgent) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if agent.hasPreview {
                Color.clear
                    .aspectRatio(2, contentMode: .fit)
                    .overlay {
                        if let picture = agent.content?.picture {
                            RedzonePictureView(picture: picture, fill: true)
                        } else {
                            RedzoneMini(lines: agent.content?.lines ?? [])
                        }
                    }
                    .clipped()
                    .background(Palette.inset)
            }
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Circle().fill(tint(agent)).frame(width: 7, height: 7)
                    Text(agent.name).font(.caption.weight(.bold)).tracking(0.6).lineLimit(1)
                }
                Text(agent.activity)
                    .font(.caption)
                    .foregroundStyle(Palette.primary.opacity(0.85))
                    .lineLimit(agent.hasPreview ? 1 : 3)
                if let total = agent.total, total > 0 {
                    ProgressView(value: Double(agent.done ?? 0), total: Double(total))
                        .tint(tint(agent))
                        .padding(.top, 2)
                }
                HStack(spacing: 0) {
                    if let steps = agent.steps { Text("\(steps) · ") }
                    RedzoneElapsed(agent: agent)
                }
                .font(.caption2.monospacedDigit())
                .foregroundStyle(Palette.secondary)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(Palette.primary)
        .background(Palette.raised)
        .clipShape(.rect(cornerRadius: 11))
        .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(borderColor(agent), lineWidth: 1))
        .contentShape(.rect)
    }

    private func borderColor(_ agent: RedzoneAgent) -> Color {
        if agent.status == "waiting" { return Palette.approval }
        if agent.status == "failed" { return Palette.danger.opacity(0.5) }
        return director.fresh.contains(agent.id) ? Palette.primary : Palette.hairline
    }

    private func tint(_ agent: RedzoneAgent) -> Color {
        switch agent.status {
        case "waiting": Palette.approval
        case "failed", "blocked": Palette.danger
        case "done": Palette.added
        case "running": Palette.primary
        default: Palette.secondary
        }
    }

    @ViewBuilder private var film: some View {
        if !highlights.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("HIGHLIGHTS").font(.caption2.weight(.bold)).tracking(1).foregroundStyle(Palette.secondary)
                ScrollView(.horizontal, showsIndicators: false) {
                    LazyHStack(spacing: 6) {
                        ForEach(highlights) { picture in
                            Button { viewing = picture } label: {
                                RedzonePictureView(picture: picture, fill: true)
                                    .frame(width: 112, height: 64)
                                    .clipShape(.rect(cornerRadius: 7))
                                    .overlay(alignment: .bottomLeading) {
                                        Text(picture.agentName)
                                            .font(.system(size: 9, weight: .bold))
                                            .lineLimit(1)
                                            .foregroundStyle(Palette.primary)
                                            .padding(4)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .background(.black.opacity(0.5))
                                    }
                                    .clipShape(.rect(cornerRadius: 7))
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("\(picture.agentName): \(picture.caption)")
                            .accessibilityIdentifier("redzone.frame")
                        }
                    }
                    .padding(.trailing, 10)
                }
                .frame(height: 64)
            }
            .padding(.leading, 10)
            .padding(.vertical, 12)
        }
    }
}

private struct RedzoneElapsed: View {
    let agent: RedzoneAgent

    var body: some View {
        if let start = parseISODate(agent.startedAt) {
            if let end = agent.endedAt.flatMap(parseISODate) {
                Text(Self.clock(end.timeIntervalSince(start)))
            } else {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(Self.clock(context.date.timeIntervalSince(start)))
                }
            }
        }
    }

    private static func clock(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        let m = s / 60
        return m >= 60
            ? String(format: "%d:%02d:%02d", m / 60, m % 60, s % 60)
            : String(format: "%d:%02d", m, s % 60)
    }
}

private struct RedzoneLineColor {
    static func of(_ kind: String) -> Color {
        switch kind {
        case "add": Palette.added
        case "del", "err": Palette.danger
        default: Palette.primary.opacity(0.8)
        }
    }
}

private struct RedzoneCode: View {
    let content: RedzoneContent?
    let fallback: String

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            if let heading = content?.heading {
                Text(heading).foregroundStyle(Palette.secondary).lineLimit(1).truncationMode(.middle).padding(.bottom, 4)
            }
            if let lines = content?.lines, content?.kind != "message" {
                ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                    Text(line.text).foregroundStyle(RedzoneLineColor.of(line.kind)).lineLimit(2)
                }
            } else {
                Text(content?.caption ?? fallback).foregroundStyle(Palette.primary.opacity(0.85))
            }
            Spacer(minLength: 0)
        }
        .font(.caption2.monospaced())
        .padding(.horizontal, 12)
        .padding(.top, 50)
        .padding(.bottom, 6)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Palette.inset)
    }
}

private struct RedzoneMini: View {
    let lines: [RedzoneLine]

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(lines.prefix(6).enumerated()), id: \.offset) { _, line in
                Text(line.text).foregroundStyle(RedzoneLineColor.of(line.kind)).lineLimit(1)
            }
            Spacer(minLength: 0)
        }
        .font(.system(size: 9, design: .monospaced))
        .padding(6)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .accessibilityHidden(true)
    }
}

private struct RedzonePictureView: View {
    @Environment(ApolloStore.self) private var store
    let picture: RedzonePicture
    let fill: Bool
    var onOpen: (() -> Void)?
    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                if fill {
                    Color.clear.overlay { Image(uiImage: image).resizable().scaledToFill() }.clipped()
                } else {
                    // Never cropped on the main screen: the same picture, blurred, fills what is left over.
                    ZStack {
                        Color.clear.overlay { Image(uiImage: image).resizable().scaledToFill().blur(radius: 22).brightness(-0.35) }.clipped()
                        // A tap gesture, not a Button: a Button also fires when a swipe ends inside it.
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFit()
                            .contentShape(.rect)
                            .onTapGesture { onOpen?() }
                            .accessibilityElement()
                            .accessibilityAddTraits(.isButton)
                            .accessibilityLabel(picture.caption)
                            .accessibilityHint("Opens the picture full screen")
                            .accessibilityAction { onOpen?() }
                            .accessibilityIdentifier("redzone.picture")
                    }
                }
            } else if failed {
                Text("Picture unavailable").font(.caption2).foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .task(id: picture.id) {
            image = nil
            failed = false
            do { image = try await store.redzoneImage(picture) } catch is CancellationError {} catch { failed = true }
        }
    }
}

/// The full picture, with the app's usual zoom, Save to Photos and share.
private struct RedzoneFullPicture: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let picture: RedzonePicture
    @State private var image: UIImage?
    @State private var failure: String?

    var body: some View {
        Group {
            if let image {
                FullImage(image: image, name: picture.name)
            } else {
                VStack(spacing: 12) {
                    if let failure {
                        Text(failure).font(.subheadline).foregroundStyle(Palette.secondary).multilineTextAlignment(.center)
                        Button("Close") { dismiss() }
                    } else {
                        ProgressView().accessibilityLabel("Loading \(picture.name)")
                    }
                }
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.black)
            }
        }
        .task {
            do { image = try await store.redzoneImage(picture) } catch { failure = describe(error) }
        }
    }
}
