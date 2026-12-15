import Observation
import SwiftTerm
import SwiftUI
import UIKit

private struct TerminalOpened: Decodable, Sendable { let token: String }
private struct TerminalAck: Decodable, Sendable { let ok: Bool }
private struct TerminalFrame: Decodable, Sendable {
    struct Event: Decodable, Sendable { let cursor: Int; let data: String }
    let events: [Event]
    let cursor: Int
    let reset: Bool
    let exited: Bool
    let exitCode: Int?
}

@MainActor @Observable
private final class TerminalController {
    var status = "Connect to start a terminal."
    var error: String?
    var connecting = false
    private(set) var connected = false
    @ObservationIgnored weak var surface: TerminalView?
    @ObservationIgnored private var token: String?
    @ObservationIgnored private var cursor = 0
    @ObservationIgnored private var cols = 80
    @ObservationIgnored private var rows = 24
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private var sendTail: Task<Void, Never>?
    @ObservationIgnored private weak var store: ApolloStore?

    func attach(_ view: TerminalView) { surface = view }

    func connect(_ connection: Connection, store: ApolloStore) async {
        guard !connected, !connecting else { return }
        connecting = true
        error = nil
        status = "Connecting…"
        self.store = store
        let id = UUID()
        generation = id
        do {
            let reply: TerminalOpened = try await store.call("plugin/terminal-sessions/open", [
                "connectionId": .string(connection.id), "cols": .int(cols), "rows": .int(rows)
            ])
            guard generation == id else {
                let _: TerminalAck? = try? await store.call("plugin/terminal-sessions/close", ["token": .string(reply.token)])
                return
            }
            token = reply.token
            cursor = 0
            surface?.feed(text: "\u{001B}c")
            startPolling(token: reply.token, id: id, store: store)
        } catch {
            guard generation == id else { return }
            connecting = false
            status = "Connection failed"
            self.error = error.localizedDescription
        }
    }

    func disconnect() {
        generation = UUID()
        poll?.cancel(); poll = nil
        sendTail?.cancel(); sendTail = nil
        let old = token
        token = nil
        connected = false
        connecting = false
        status = "Disconnected"
        if let old, let store {
            Task { let _: TerminalAck? = try? await store.call("plugin/terminal-sessions/close", ["token": .string(old)]) }
        }
    }

    func send(_ bytes: [UInt8]) {
        guard connected, let token, let store else { return }
        let data = String(decoding: bytes, as: UTF8.self)
        let previous = sendTail
        sendTail = Task { [weak self] in
            _ = await previous?.value
            guard let self, self.connected, self.token == token else { return }
            do {
                let _: TerminalAck = try await store.call("plugin/terminal-sessions/input", ["token": .string(token), "data": .string(data)])
            } catch { self.error = error.localizedDescription }
        }
    }

    func resize(cols: Int, rows: Int) {
        self.cols = max(20, min(400, cols))
        self.rows = max(5, min(200, rows))
        guard connected, let token, let store else { return }
        let width = self.cols, height = self.rows
        Task { let _: TerminalAck? = try? await store.call("plugin/terminal-sessions/resize", [
            "token": .string(token), "cols": .int(width), "rows": .int(height)
        ]) }
    }

    private func startPolling(token: String, id: UUID, store: ApolloStore) {
        poll?.cancel()
        poll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.token == token, self.generation == id else { return }
                do {
                    let frame: TerminalFrame = try await store.call("plugin/terminal-sessions/read", [
                        "token": .string(token), "after": .int(self.cursor)
                    ])
                    guard !Task.isCancelled, self.generation == id else { return }
                    if frame.reset { self.surface?.feed(text: "\u{001B}c") }
                    for event in frame.events { self.surface?.feed(text: event.data) }
                    if self.connecting && !frame.events.isEmpty {
                        self.connecting = false
                        self.connected = true
                        self.status = "Connected"
                    }
                    self.cursor = frame.cursor
                    if frame.exited {
                        self.connecting = false
                        self.connected = false
                        self.status = "Session ended" + (frame.exitCode.map { " · exit \($0)" } ?? "")
                        return
                    }
                    try await Task.sleep(for: .milliseconds(240))
                } catch {
                    guard self.generation == id, !Task.isCancelled else { return }
                    self.connecting = false
                    self.connected = false
                    self.status = "Connection lost"
                    self.error = error.localizedDescription
                    return
                }
            }
        }
    }
}

struct TerminalScreen: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    let connection: Connection
    @State private var terminal = TerminalController()

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(terminal.status)
                    .font(.footnote)
                    .foregroundStyle(Palette.secondary)
                Spacer()
                if terminal.connected {
                    Button("Disconnect", role: .destructive) { terminal.disconnect() }
                } else {
                    Button("Connect") { Task { await terminal.connect(connection, store: store) } }
                        .disabled(terminal.connecting)
                }
            }
            if let error = terminal.error { ErrorLine(message: error) }
            NativeTerminal(controller: terminal)
                .background(.black, in: .rect(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(Palette.hairline, lineWidth: 1))
                .accessibilityIdentifier("connections.terminal.surface")
        }
        .padding(16)
        .background(Palette.canvas)
        .navigationTitle(connection.name)
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear { terminal.disconnect() }
        .onChange(of: scenePhase) { _, next in if next == .background { terminal.disconnect() } }
    }
}

private struct NativeTerminal: UIViewRepresentable {
    let controller: TerminalController

    func makeCoordinator() -> Coordinator { Coordinator(controller: controller) }
    func makeUIView(context: Context) -> TerminalView {
        let view = TerminalView(frame: .zero)
        view.terminalDelegate = context.coordinator
        view.font = .monospacedSystemFont(ofSize: 13, weight: .regular)
        view.nativeBackgroundColor = .black
        view.nativeForegroundColor = .white
        view.caretColor = .white
        view.keyboardAppearance = .dark
        view.isUserInteractionEnabled = false
        controller.attach(view)
        return view
    }
    func updateUIView(_ view: TerminalView, context: Context) { controller.attach(view); view.isUserInteractionEnabled = controller.connected }

    final class Coordinator: NSObject, TerminalViewDelegate {
        private let controller: TerminalController
        init(controller: TerminalController) { self.controller = controller }
        func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
            Task { @MainActor [controller] in controller.resize(cols: newCols, rows: newRows) }
        }
        func send(source: TerminalView, data: ArraySlice<UInt8>) {
            let bytes = Array(data)
            Task { @MainActor [controller] in controller.send(bytes) }
        }
        func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
            guard let url = URL(string: link) else { return }
            Task { @MainActor in await UIApplication.shared.open(url) }
        }
        func clipboardCopy(source: TerminalView, content: Data) {
            guard let text = String(data: content, encoding: .utf8) else { return }
            Task { @MainActor in UIPasteboard.general.string = text }
        }
        func clipboardRead(source: TerminalView) -> Data? { nil }
        func setTerminalTitle(source: TerminalView, title: String) {}
        func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
        func scrolled(source: TerminalView, position: Double) {}
        func bell(source: TerminalView) {}
        func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
        func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}
    }
}
