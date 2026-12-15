import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Platform pickers feed the shared, testable draft tray.
extension AttachmentTray {
    static let fileTypes: [UTType] = [.plainText, .commaSeparatedText, .png, .jpeg, .gif, .webP, .pdf, .movie] + [UTType(filenameExtension: "webm")].compactMap { $0 }

    func add(files result: Result<[URL], any Error>, store: ApolloStore) {
        switch result {
        case .failure(let error):
            if (error as NSError).code != NSUserCancelledError { fail(name: "File", message: describe(error)) }
        case .success(let urls):
            for url in urls {
                let name = url.lastPathComponent
                if let video = VideoAttachment.mimeType(forExtension: url.pathExtension) {
                    // Copied first: the upload reads it in chunks after the picker's access has ended.
                    addVideo(name: name, mimeType: video, store: store) {
                        let scoped = url.startAccessingSecurityScopedResource()
                        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                        return try VideoAttachment.temporaryCopy(of: url)
                    }
                    continue
                }
                guard let mimeType = Self.mimeType(for: url) else {
                    fail(name: name, message: "Apollo accepts text, CSV, Markdown, PNG, JPEG, GIF, WebP, PDF, MP4, MOV and WebM")
                    continue
                }
                add(name: name, mimeType: mimeType, store: store) {
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    return try Data(contentsOf: url)
                }
            }
        }
    }

    /// Library photos arrive as HEIC or JPEG; they are sent as JPEG no larger than 2048 px.
    func add(photos: [PhotosPickerItem], store: ApolloStore) {
        for (offset, item) in photos.enumerated() {
            if item.supportedContentTypes.contains(where: { $0.conforms(to: .movie) }) {
                let mp4 = item.supportedContentTypes.contains { $0.conforms(to: .mpeg4Movie) } && !item.supportedContentTypes.contains { $0.conforms(to: .quickTimeMovie) }
                addVideo(name: "video-\(offset + 1).\(mp4 ? "mp4" : "mov")", mimeType: mp4 ? "video/mp4" : "video/quicktime", store: store) {
                    guard let movie = try await item.loadTransferable(type: PickedMovie.self) else { throw VideoUploadError.unreadable }
                    return movie.url
                }
                continue
            }
            add(name: "photo-\(offset + 1).jpg", mimeType: "image/jpeg", store: store) {
                guard let data = try await item.loadTransferable(type: Data.self), let image = UIImage(data: data) else {
                    throw PhotoError.unreadable
                }
                let longest = max(image.size.width, image.size.height)
                let scale = min(1, 2048 / max(longest, 1))
                let sized = scale < 1
                    ? image.preparingThumbnail(of: CGSize(width: image.size.width * scale, height: image.size.height * scale)) ?? image
                    : image
                guard let jpeg = sized.jpegData(compressionQuality: 0.85) else { throw PhotoError.unreadable }
                return jpeg
            }
        }
    }

    /// A library video, copied out of the picker's transfer as a file (never loaded whole into memory).
    struct PickedMovie: Transferable {
        let url: URL
        static var transferRepresentation: some TransferRepresentation {
            FileRepresentation(contentType: .movie) { SentTransferredFile($0.url) } importing: { received in
                PickedMovie(url: try VideoAttachment.temporaryCopy(of: received.file))
            }
        }
    }

    private enum PhotoError: LocalizedError {
        case unreadable
        var errorDescription: String? { "Couldn't read this photo" }
    }

    private static func mimeType(for url: URL) -> String? {
        let ext = url.pathExtension.lowercased()
        if ext == "md" || ext == "markdown" { return "text/markdown" }
        guard let type = UTType(filenameExtension: ext) else { return nil }
        if type.conforms(to: .png) { return "image/png" }
        if type.conforms(to: .jpeg) { return "image/jpeg" }
        if type.conforms(to: .gif) { return "image/gif" }
        if type.conforms(to: .webP) { return "image/webp" }
        if type.conforms(to: .pdf) { return "application/pdf" }
        if type.conforms(to: .commaSeparatedText) { return "text/csv" }
        if type.conforms(to: .plainText) { return "text/plain" }
        return nil
    }
}

/// Desk's composer (SPEC: iPhone, Composer): one rounded box (radius 24) holding the text, then a row with +, Model,
/// Permission mode, a spacer, Send or Stop, and the Mic. While a run is active, Send steers it and Queue (beside Send)
/// holds the message for after it. Holding the Mic dictates on the device; the words stream into the box, provisional
/// in italics, and stay there to edit when it stops. Send (or Return on a hardware keyboard) while listening stops the
/// take, waits for its last words and sends them; the Mic or Shift+Return stops and keeps them to edit. With "Send when
/// I let go" on, releasing a held Mic sends a take of three words or more. Magic keywords show as tags above the field.
struct Composer<Accessory: View>: View {
    @Environment(ApolloStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Binding var text: String
    let tray: AttachmentTray
    let placeholder: String
    let running: Bool
    let sending: Bool
    let editingLocked: Bool
    /// A request docked above waits for an answer; a plain Send then waits in the queue.
    let waiting: Bool
    let send: () -> Void
    /// Present while a run is active: holds the message for after it (`thread/queue/add`).
    let queue: (() -> Void)?
    let stop: () -> Void
    /// Shift+Tab on a hardware keyboard: the next permission mode.
    let cycleMode: (() -> Void)?
    /// Opens the Commands screen (the + menu's Edit Commands).
    let manageCommands: (() -> Void)?
    let accessory: Accessory
    let focus: FocusState<Bool>.Binding?
    @FocusState private var fieldFocused: Bool
    @State private var dictation: DictationController
    @State private var choosingPhotos = false
    @State private var choosingFiles = false
    @State private var photos: [PhotosPickerItem] = []
    @State private var micDown = false
    @AppStorage(DictationSettings.sendOnReleaseKey) private var sendOnRelease = false

    init(
        text: Binding<String>, tray: AttachmentTray, placeholder: String, running: Bool = false, waiting: Bool = false, sending: Bool = false, editingLocked: Bool = false,
        focus: FocusState<Bool>.Binding? = nil, dictation: DictationController? = nil, send: @escaping () -> Void, queue: (() -> Void)? = nil,
        stop: @escaping () -> Void = {}, cycleMode: (() -> Void)? = nil, manageCommands: (() -> Void)? = nil, @ViewBuilder accessory: () -> Accessory
    ) {
        self.focus = focus
        _text = text
        self.tray = tray
        self.placeholder = placeholder
        self.running = running
        self.sending = sending
        self.editingLocked = editingLocked
        self.waiting = waiting
        self.send = send
        self.queue = queue
        self.stop = stop
        self.cycleMode = cycleMode
        self.manageCommands = manageCommands
        self.accessory = accessory()
        _dictation = State(initialValue: dictation ?? DictationController())
    }

    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasContent: Bool { hasText || !tray.entries.isEmpty }
    /// While listening, Send needs words from this take: a take that heard nothing sends nothing.
    private var canSend: Bool { !sending && (listening ? dictation.machine.hasHeard : hasText || !tray.ids.isEmpty) && tray.isReady }
    private var listening: Bool { dictation.isActive }
    /// Send was pressed while listening: the take is finishing and sends when its last words arrive.
    private var sendingTake: Bool { dictation.machine.then == .send }
    private var focused: Bool { focus?.wrappedValue ?? fieldFocused }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let notice = dictation.notice { dictationNotice(notice) }
            VStack(alignment: .leading, spacing: 0) {
                if !tray.entries.isEmpty {
                    chips.padding(.top, 10).disabled(editingLocked)
                }
                KeywordTags(text: listening ? dictation.machine.text : text)
                if listening { liveWords } else { field }
                row
            }
            .background(Palette.field, in: .rect(cornerRadius: 24))
            .overlay(RoundedRectangle(cornerRadius: 24).strokeBorder(ring, lineWidth: 1))
        }
        .padding(.horizontal, 10)
        .padding(.bottom, 8)
        .photosPicker(isPresented: $choosingPhotos, selection: $photos, maxSelectionCount: 5, matching: .any(of: [.images, .videos]))
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: AttachmentTray.fileTypes, allowsMultipleSelection: true) { result in
            tray.add(files: result, store: store)
        }
        .onChange(of: photos) { _, picked in
            guard !picked.isEmpty else { return }
            tray.add(photos: picked, store: store)
            photos = []
        }
        .onAppear { dictation.commit = { [binding = $text] in binding.wrappedValue = $0 } }
        .onDisappear { if listening { dictation.finish() } }
    }

    private var ring: Color {
        if listening { return Palette.accent.opacity(0.55) }
        return focused ? Color.white.opacity(0.22) : Palette.line
    }

    private var field: some View {
        TextField("", text: Binding(get: { text }, set: { if !editingLocked { text = $0 } }), prompt: Text(placeholder).foregroundStyle(Palette.tertiary), axis: .vertical)
            .lineLimit(1...9)
            .focused(focus ?? $fieldFocused)
            .onKeyPress(.tab, phases: .down) { press in
                guard press.modifiers == .shift, !editingLocked, let cycleMode else { return .ignored }
                cycleMode()
                return .handled
            }
            .onKeyPress(.escape) {
                guard listening else { return .ignored }
                dictation.cancel()
                return .handled
            }
            .font(.callout)
            .foregroundStyle(Palette.primary)
            .padding(.horizontal, 16)
            .padding(.top, 12)
            .padding(.bottom, 2)
            .accessibilityLabel(running ? (waiting ? "Message, queued for after you answer" : "Message, steers the running turn") : "Message")
            .accessibilityHint(editingLocked ? "Sending this draft. Editing is available when sending finishes." : "")
            .accessibilityIdentifier("composer.field")
    }

    /// While listening: what was there, then the words heard so far, the still-provisional ones in italics.
    private var liveWords: some View {
        let machine = dictation.machine
        let kept = machine.keptText
        let tentative = machine.provisional
        return Group {
            if kept.isEmpty && tentative.isEmpty {
                Text("Listening…").foregroundStyle(Palette.tertiary)
            } else {
                Text("\(Text(kept).foregroundStyle(Palette.primary))\(Text(kept.isEmpty || tentative.isEmpty ? "" : " "))\(Text(tentative).italic().foregroundStyle(Palette.secondary))")
            }
        }
        .font(.callout)
        .lineLimit(1...9)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 2)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Dictating")
        .accessibilityValue(machine.text.isEmpty ? "Listening" : machine.text)
        .accessibilityIdentifier("composer.dictating")
    }

    private var row: some View {
        HStack(spacing: 2) {
            attach.disabled(editingLocked || listening)
            if listening {
                // The waveform takes the chips' place while listening (the desktop chin's left side); they return after.
                Waveform(levels: dictation.levels)
                    .padding(.leading, 6)
                Spacer(minLength: 4)
                cancelDictation
                if running, let queue { queueButton(queue) }
                sendButton.background { keepWordsKey }
            } else {
                accessory.disabled(editingLocked)
                Spacer(minLength: 4)
                if running, hasContent, let queue { queueButton(queue) }
                // Stop stays beside Send while the owner types during a run (desktop does the same); Queue is an icon
                // so the row fits at 390 pt.
                if running, hasContent, !sending { stopButton(quiet: true) }
                if sending || hasContent { sendButton }
                else if running { stopButton(quiet: false) }
            }
            mic
        }
        .padding(.leading, 4)
        .padding(.trailing, 6)
        .padding(.bottom, 3)
    }

    private func dictationNotice(_ notice: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if dictation.machine.failure != nil {
                ErrorLine(message: notice)
            } else {
                Text(notice).font(.footnote).foregroundStyle(Palette.secondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            Button { dictation.clearNotice() } label: {
                Image(systemName: "xmark").font(.caption2.weight(.semibold)).foregroundStyle(Palette.secondary)
                    .frame(width: 32, height: 32).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss")
        }
        .padding(.horizontal, 12)
        .task(id: notice) {
            // "Dictation canceled" is a passing note; a failure stays until dismissed or the mic is tried again.
            guard dictation.machine.failure == nil else { return }
            try? await Task.sleep(for: .seconds(2.5))
            if dictation.notice == notice { dictation.clearNotice() }
        }
    }

    private var attach: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { choosingPhotos = true }
            Button("Files", systemImage: "folder") { choosingFiles = true }
            Button("Commands", systemImage: "slash.circle") {
                if !text.hasPrefix("/") { text = "/" + text }
                if let focus { focus.wrappedValue = true } else { fieldFocused = true }
            }
            if let manageCommands {
                Button("Edit Commands…", systemImage: "command", action: manageCommands)
                    .accessibilityIdentifier("composer.editCommands")
            }
        } label: {
            Image(systemName: "plus")
                .font(.body.weight(.regular))
                .foregroundStyle(Palette.secondary)
                .frame(width: 38, height: 38)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .accessibilityLabel("Add files, photos or commands")
        .accessibilityIdentifier("composer.attach")
    }

    /// Queue as an icon: the system's "Play Last" symbol (add to the end of the queue), so Stop fits beside Send.
    private func queueButton(_ queue: @escaping () -> Void) -> some View {
        Button {
            if listening { dictation.finish(thenSend: queue) } else { queue() }
        } label: {
            Image(systemName: "text.line.last.and.arrowtriangle.forward")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(canSend ? Palette.primary : Palette.tertiary)
                .frame(width: 32, height: 32)
                .background(Color.white.opacity(0.07), in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .disabled(!canSend)
        .accessibilityLabel("Queue")
        .accessibilityHint(listening ? "Stops dictation, then sends after this run ends" : "Send after this run ends")
        .accessibilityIdentifier("composer.queue")
    }

    /// A white circle with a black arrow. While a run is active it steers the run (or waits in the queue while a request
    /// is open).
    /// While listening it stops the take and sends once the last words arrive (Return does the same).
    private var sendButton: some View {
        let busy = sending || (listening && sendingTake)
        return Button {
            if listening { dictation.finish(thenSend: send) } else { send() }
        } label: {
            Image(systemName: "arrow.up")
                .font(.subheadline.weight(.bold))
                .opacity(busy ? 0 : 1)
                .overlay { if busy { ProgressView().controlSize(.small).tint(.black) } }
                .foregroundStyle(canSend || busy ? Color.black : Palette.tertiary)
                .frame(width: 32, height: 32)
                .background(canSend || busy ? Palette.primary : Color.white.opacity(0.08), in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .disabled(!canSend || busy)
        .keyboardShortcut(listening ? KeyboardShortcut(.return, modifiers: []) : nil)
        .accessibilityLabel(busy ? "Sending message" : running ? (waiting ? "Send after you answer" : "Steer the run") : "Send")
        .accessibilityHint(listening && !busy ? "Stops dictation, then sends the words" : "")
        .accessibilityIdentifier("composer.send")
    }

    /// Shift+Return while listening: stop and keep the words to edit, as the Mic does. A key only; the Mic is the
    /// on-screen control for it.
    private var keepWordsKey: some View {
        Button("Stop dictation and keep the words") { dictation.finish() }
            .keyboardShortcut(.return, modifiers: .shift)
            .frame(width: 0, height: 0)
            .opacity(0)
            .accessibilityHidden(true)
    }

    /// `quiet`: beside Send while typing, a dimmer circle so Send stays the primary action.
    private func stopButton(quiet: Bool) -> some View {
        Button(action: stop) {
            Image(systemName: "stop.fill")
                .font(.caption.weight(.bold))
                .foregroundStyle(quiet ? Palette.primary : Color.black)
                .frame(width: 32, height: 32)
                .background(quiet ? Color.white.opacity(0.12) : Palette.primary, in: .circle)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Stop the run")
        .accessibilityIdentifier("composer.stop")
    }

    private var cancelDictation: some View {
        Button { dictation.cancel() } label: {
            Image(systemName: "xmark")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.secondary)
                .frame(width: 44, height: 44)
                .contentShape(.circle)
        }
        .buttonStyle(.plain)
        .keyboardShortcut(.cancelAction)
        .accessibilityLabel("Cancel dictation")
        .accessibilityIdentifier("composer.dictation.cancel")
    }

    /// Press and hold to talk, release to keep; a quick tap keeps listening until the next tap.
    private var mic: some View {
        Image(systemName: "mic")
            .font(.callout.weight(listening ? .semibold : .regular))
            .foregroundStyle(listening ? Color.white : Palette.secondary)
            .frame(width: 38, height: 38)
            .background(listening ? Palette.accent : Color.clear, in: .circle)
            .background {
                if listening { Circle().fill(Palette.accent.opacity(0.22)).padding(-3) }
            }
            .frame(width: 44, height: 44)
            .contentShape(.circle)
            .gesture(
                DragGesture(minimumDistance: 0)
                    .onChanged { _ in
                        guard !micDown, !editingLocked else { return }
                        micDown = true
                        dictation.pressDown(text: text)
                    }
                    .onEnded { _ in
                        guard micDown else { return }
                        micDown = false
                        dictation.pressUp(sendOnRelease: sendOnRelease ? send : nil)
                    }
            )
            .accessibilityElement()
            .accessibilityAddTraits(.isButton)
            .accessibilityLabel(listening ? "Stop dictation" : "Dictate")
            .accessibilityValue(listening ? "Listening" : "")
            .accessibilityHint(sendOnRelease
                ? "Press and hold to record and let go to send, or tap to start and stop"
                : "Press and hold to record, or tap to start and stop")
            .accessibilityAction {
                dictation.pressDown(text: text)
                dictation.pressUp()
            }
            .accessibilityAction(named: "Cancel dictation") { dictation.cancel() }
            .accessibilityIdentifier("composer.mic")
    }

    private var chips: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(tray.entries) { entry in
                    chip(entry)
                }
            }
            .padding(.horizontal, 12)
        }
    }

    private func chip(_ entry: AttachmentTray.Entry) -> some View {
        let failure = entry.failure
        return HStack(spacing: 6) {
            switch entry.state {
            case .uploading:
                if let progress = entry.progress {
                    ProgressView(value: progress).frame(width: 36).accessibilityLabel("Uploading \(Int(progress * 100))%")
                } else {
                    ProgressView().controlSize(.mini)
                }
            case .ready: Image(systemName: entry.isVideo ? "film" : "doc").foregroundStyle(Palette.secondary)
            case .failed: Image(systemName: "exclamationmark.circle.fill").foregroundStyle(Palette.danger)
            }
            Text(entry.name)
                .foregroundStyle(Palette.primary)
                .lineLimit(1)
            if case .uploading = entry.state, let progress = entry.progress {
                Text("\(Int(progress * 100))%")
                    .foregroundStyle(Palette.secondary)
                    .monospacedDigit()
            }
            if let failure {
                Text(failure)
                    .foregroundStyle(Palette.danger)
                    .lineLimit(1)
            }
            if failure != nil, entry.canRetry {
                Button("Retry") { tray.retry(entry.id, store: store) }
                    .frame(minWidth: 44, minHeight: 44)
                    .accessibilityLabel("Retry \(entry.name)")
            }
            Button {
                tray.remove(entry.id)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Palette.secondary)
                    .frame(width: 32, height: 32)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Remove \(entry.name)")
        }
        .font(.caption)
        .padding(.leading, 12)
        .padding(.trailing, 2)
        .frame(minHeight: 36)
        .background(failure == nil ? Color.white.opacity(0.08) : Palette.danger.opacity(0.14), in: .capsule)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(failure.map { "\(entry.name), upload failed: \($0)" } ?? entry.name)
    }
}

/// The dictation level waveform: recent input levels as thin bars.
struct Waveform: View {
    let levels: [Float]

    var body: some View {
        HStack(alignment: .center, spacing: 2) {
            ForEach(levels.indices, id: \.self) { index in
                Capsule()
                    .fill(Palette.secondary)
                    .frame(width: 2, height: 3 + CGFloat(levels[index]) * 13)
            }
        }
        .frame(height: 16)
        .accessibilityHidden(true)
    }
}
