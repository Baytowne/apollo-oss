import SwiftUI
import UIKit

private struct AppWindowList: Decodable, Sendable { let windows: [AppWindow] }
private struct AppWindow: Decodable, Identifiable, Equatable, Sendable {
    let id: String
    let app: String
    let title: String
    let width: Int
    let height: Int
}
private struct WindowFrame: Decodable, Sendable { let mimeType: String; let dataBase64: String }
private struct ControlLease: Decodable, Sendable { let token: String; let expiresAt: String }
private struct WindowAck: Decodable, Sendable { let ok: Bool }

/// A tap belongs to the selected image, not the letterbox around it.
func normalizedWindowPoint(_ location: CGPoint, in container: CGSize, image: CGSize) -> CGPoint? {
    guard container.width > 0, container.height > 0, image.width > 0, image.height > 0 else { return nil }
    let scale = min(container.width / image.width, container.height / image.height)
    let width = image.width * scale, height = image.height * scale
    let x = (location.x - (container.width - width) / 2) / width
    let y = (location.y - (container.height - height) / 2) / height
    guard (0...1).contains(x), (0...1).contains(y) else { return nil }
    return CGPoint(x: x, y: y)
}

@MainActor @Observable
private final class WindowController {
    var windows: [AppWindow] = []
    var selected: AppWindow?
    var image: UIImage?
    var error: String?
    var loading = false
    var controlling = false
    var confirming = false
    var text = ""
    var rightClickNext = false
    @ObservationIgnored private var lease: ControlLease?
    @ObservationIgnored private var seq = 0
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private var sendTail: Task<Void, Never>?
    @ObservationIgnored private weak var store: ApolloStore?
    @ObservationIgnored private var connectionId = ""

    func refresh(connection: Connection, store: ApolloStore) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        self.store = store
        connectionId = connection.id
        do {
            let list: AppWindowList = try await store.call("plugin/window-view/windows", ["connectionId": .string(connection.id)])
            windows = list.windows
            error = nil
            if let selected, !windows.contains(where: { $0.id == selected.id }) { disconnect(); self.selected = nil }
        } catch {
            windows = []
            self.error = error.localizedDescription
        }
    }

    func select(_ window: AppWindow, connection: Connection, store: ApolloStore) {
        disconnect()
        selected = window
        image = nil
        error = nil
        self.store = store
        connectionId = connection.id
        startFrames()
    }

    func resume() { if selected != nil { startFrames() } }

    func disconnect() {
        generation = UUID()
        poll?.cancel(); poll = nil
        closeControl()
        image = nil
    }

    func closeControl() {
        let old = lease
        lease = nil
        controlling = false
        confirming = false
        rightClickNext = false
        if let old, let store {
            let id = connectionId
            Task { let _: WindowAck? = try? await store.call("plugin/window-view/control/close", ["connectionId": .string(id), "token": .string(old.token)]) }
        }
    }

    func enable() async {
        guard let selected, image != nil, !loading, let store else { return }
        let id = generation, windowId = selected.id
        loading = true
        defer { loading = false }
        do {
            let result: ControlLease = try await store.call("plugin/window-view/control/open", [
                "connectionId": .string(connectionId), "windowId": .string(windowId)
            ])
            guard generation == id, self.selected?.id == windowId else {
                let _: WindowAck? = try? await store.call("plugin/window-view/control/close", ["connectionId": .string(connectionId), "token": .string(result.token)])
                return
            }
            lease = result
            seq = 0
            controlling = true
            confirming = false
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    func send(_ event: [String: JSONValue]) {
        guard controlling, let lease, let expiry = parseISODate(lease.expiresAt), expiry > .now, let store else {
            closeControl(); return
        }
        seq += 1
        let current = seq
        let previous = sendTail
        let id = connectionId
        sendTail = Task { [weak self] in
            _ = await previous?.value
            guard let self, self.lease?.token == lease.token else { return }
            do {
                let _: WindowAck = try await store.call("plugin/window-view/control/input", [
                    "connectionId": .string(id), "token": .string(lease.token), "seq": .int(current), "event": .object(event)
                ])
            } catch {
                self.closeControl()
                self.error = "Control stopped; the last input may or may not have landed. Inspect the window before trying again. \(error.localizedDescription)"
            }
        }
    }

    private func startFrames() {
        poll?.cancel()
        guard let selected, let store else { return }
        let id = UUID(), windowId = selected.id, connection = connectionId
        generation = id
        poll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.generation == id, self.selected?.id == windowId else { return }
                do {
                    let result: WindowFrame = try await store.call("plugin/window-view/snapshot", [
                        "connectionId": .string(connection), "windowId": .string(windowId), "maxWidth": .int(1280)
                    ])
                    guard !Task.isCancelled, self.generation == id else { return }
                    guard result.mimeType == "image/jpeg", result.dataBase64.count <= 1_400_000,
                          let data = Data(base64Encoded: result.dataBase64), data.count <= 1024 * 1024,
                          let next = UIImage(data: data) else { throw WindowError.invalidImage }
                    self.image = next
                    self.error = nil
                    if let expiry = self.lease.flatMap({ parseISODate($0.expiresAt) }), expiry <= .now { self.closeControl() }
                    try await Task.sleep(for: .seconds(1))
                } catch {
                    guard self.generation == id, !Task.isCancelled else { return }
                    self.image = nil
                    self.closeControl()
                    self.error = error.localizedDescription
                    return
                }
            }
        }
    }
}
private enum WindowError: LocalizedError {
    case invalidImage
    var errorDescription: String? { "The selected window did not return a valid JPEG." }
}

struct WindowViewScreen: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let connection: Connection
    @State private var viewer = WindowController()

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                HStack {
                    Text("Choose one app window to view")
                        .font(.subheadline)
                        .foregroundStyle(Palette.secondary)
                    Spacer()
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await viewer.refresh(connection: connection, store: store) } }
                        .disabled(viewer.loading)
                }
                if let error = viewer.error { ErrorLine(message: error) }
                if viewer.loading && viewer.windows.isEmpty { ProgressView("Finding app windows…") }
                if viewer.windows.isEmpty && !viewer.loading && viewer.error == nil { ContentUnavailableView("No app windows", systemImage: "macwindow") }
                if !viewer.windows.isEmpty {
                    ScrollView(.horizontal) {
                        HStack(spacing: 8) {
                            ForEach(viewer.windows) { window in
                                Button {
                                    viewer.select(window, connection: connection, store: store)
                                } label: {
                                    VStack(alignment: .leading, spacing: 3) {
                                        Text(window.app).font(.subheadline.weight(.semibold))
                                        Text(window.title).font(.caption).lineLimit(1)
                                    }
                                    .frame(width: 150, alignment: .leading)
                                }
                                .buttonStyle(.bordered)
                                .tint(viewer.selected?.id == window.id ? Palette.primary : Palette.secondary)
                            }
                        }
                    }
                }
                if let selected = viewer.selected {
                    VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(selected.app).font(.headline)
                            Text(selected.title).font(.caption).foregroundStyle(Palette.secondary).lineLimit(2)
                        }
                        if let image = viewer.image {
                            GeometryReader { geometry in
                                Image(uiImage: image)
                                    .resizable()
                                    .scaledToFit()
                                    .frame(width: geometry.size.width, height: geometry.size.height)
                                    .contentShape(.rect)
                                    .onTapGesture(coordinateSpace: .local) { location in
                                        guard viewer.controlling,
                                              let point = normalizedWindowPoint(location, in: geometry.size, image: image.size) else { return }
                                        viewer.send(["type": .string("click"), "x": .number(Double(point.x)), "y": .number(Double(point.y)),
                                                     "button": .string(viewer.rightClickNext ? "right" : "left")])
                                        viewer.rightClickNext = false
                                    }
                            }
                            .frame(height: min(360, max(200, CGFloat(selected.height) * 0.45)))
                            .background(Palette.raised, in: .rect(cornerRadius: 12))
                            .accessibilityLabel("Selected \(selected.app) window only")
                        } else { ProgressView("Waiting for selected window…") }
                        if viewer.image != nil && !viewer.controlling && !viewer.confirming {
                            Button("Enable control…") { viewer.confirming = true }
                                .buttonStyle(.bordered)
                        }
                        if viewer.confirming {
                            VStack(alignment: .leading, spacing: 8) {
                                Text("Clicks, keys and text will reach only this app window. Control stops in 60 seconds; no other window or display is captured.")
                                    .font(.footnote)
                                HStack {
                                    Button("Enable for 60 seconds") { Task { await viewer.enable() } }
                                        .buttonStyle(PrimaryButtonStyle())
                                    Button("Cancel") { viewer.confirming = false }
                                        .buttonStyle(.glass)
                                }
                            }
                            .padding(12)
                            .background(Palette.raised, in: .rect(cornerRadius: 12))
                        }
                        if viewer.controlling {
                            Button("Stop control", role: .destructive) { viewer.closeControl() }
                            Toggle("Right-click next tap", isOn: $viewer.rightClickNext)
                            HStack {
                                Button("Scroll up") { viewer.send(["type": .string("scroll"), "x": .number(0.5), "y": .number(0.5), "deltaY": .int(-3)]) }
                                Button("Scroll down") { viewer.send(["type": .string("scroll"), "x": .number(0.5), "y": .number(0.5), "deltaY": .int(3)]) }
                            }
                            HStack {
                                TextField("Text to send", text: $viewer.text)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                Button("Send") {
                                    guard !viewer.text.isEmpty, viewer.text.unicodeScalars.count <= 1000 else { return }
                                    viewer.send(["type": .string("text"), "text": .string(viewer.text)])
                                    viewer.text = ""
                                }
                                .disabled(viewer.text.isEmpty || viewer.text.unicodeScalars.count > 1000)
                            }
                            DisclosureGroup("Keys") {
                                LazyVGrid(columns: [GridItem(.adaptive(minimum: 72))], spacing: 8) {
                                    ForEach(["Escape", "Tab", "Enter", "Backspace", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"], id: \.self) { key in
                                        Button(key.replacingOccurrences(of: "Arrow", with: "")) { viewer.send(["type": .string("key"), "key": .string(key)]) }
                                    }
                                }
                            }
                        }
                    }
                    .padding(14)
                    .background(Palette.raised, in: .rect(cornerRadius: 16))
                }
            }
            .padding(16)
        }
        .background(Palette.canvas)
        .navigationTitle("App windows · \(connection.name)")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: connection.id) { await viewer.refresh(connection: connection, store: store) }
        .onDisappear { viewer.disconnect() }
        .onChange(of: scenePhase) { _, next in
            if next == .background { viewer.disconnect() }
            else if next == .active { viewer.resume() }
        }
    }
}
