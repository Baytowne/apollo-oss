import Foundation
import Observation

// Dictation (SPEC: Dictation): press and hold the mic to record and release to keep the words; a quick tap (under
// ~300 ms) keeps listening until the next tap; Cancel puts the box back as it was. Words stream into the box while
// listening, marked provisional, and stay there to edit when it stops. Send (or Return) while listening stops the take,
// waits for the last words, then sends; with "Send when I let go" on, releasing a held mic sends a take of three words
// or more. Recognition runs on the iPhone itself.

/// The owner's dictation preferences, kept on the phone.
enum DictationSettings {
    /// "Send when I let go": releasing a held mic sends the take instead of keeping it in the box. Off by default.
    static let sendOnReleaseKey = "apollo.dictation.sendOnRelease"
    /// The fewest words a take needs before letting go sends it; a shorter take stays in the box.
    static let sendOnReleaseWords = 3
}

/// What happens to the words when a take ends.
enum DictationThen: Equatable, Sendable {
    /// They stay in the box to edit.
    case keep
    /// They are sent (Send or Return while listening), unless the take heard nothing.
    case send
    /// "Send when I let go": sent when the take has at least this many words, otherwise kept.
    case sendIfWords(Int)
}

/// How listening ends: on release (hold) or on the next tap (toggle).
enum DictationMode: Equatable, Sendable { case hold, toggle }

/// Why dictation could not start or stopped early, in words the owner sees.
enum DictationFailure: Error, Equatable, Sendable {
    case microphoneDenied
    case speechDenied
    /// The on-device model for this language is not on the phone; `downloading` when Apollo asked the system for it.
    case noOnDeviceModel(language: String, downloading: Bool)
    /// This phone or language has no on-device recognition at all.
    case unavailable(String)
    case failed(String)

    var message: String {
        switch self {
        case .microphoneDenied:
            "Apollo can't use the microphone. Turn it on in Settings → Apps → Apollo → Microphone."
        case .speechDenied:
            "Apollo can't use speech recognition. Turn it on in Settings → Apps → Apollo → Speech Recognition."
        case .noOnDeviceModel(let language, let downloading):
            downloading
                ? "The on-device speech model for \(language) isn't on this iPhone yet. It's downloading now; try the mic again when it finishes."
                : "The on-device speech model for \(language) isn't on this iPhone, so dictation can't run."
        case .unavailable(let reason): reason
        case .failed(let reason): "Dictation stopped: \(reason)"
        }
    }
}

/// What the machine asks the recognizer to do next.
enum DictationEffect: Equatable, Sendable {
    case start
    /// Stop listening and keep what was heard.
    case finish
    /// Stop listening and drop what was heard.
    case cancel
}

/// The dictation state machine, separate from audio so it can be tested with a fake recognizer.
struct DictationMachine: Equatable, Sendable {
    enum Phase: Equatable, Sendable {
        case idle
        /// Asked the recognizer to start; the press that began it is still down when `mode` is hold.
        case starting(DictationMode)
        case listening(DictationMode)
        /// Finishing: the last words may still arrive.
        case finishing
    }

    /// A press shorter than this is a tap: it keeps listening until the next tap.
    static let tapThreshold: TimeInterval = 0.3

    private(set) var phase: Phase = .idle
    /// The box's text before dictation began; Cancel restores it.
    private(set) var base = ""
    /// Words the recognizer has settled on this session.
    private(set) var settled = ""
    /// Words still being recognized: shown, but provisional.
    private(set) var provisional = ""
    /// The last thing the owner should be told (a failure, or "Dictation canceled"); cleared when listening starts.
    private(set) var notice: String?
    /// The failure behind `notice`, when it was one.
    private(set) var failure: DictationFailure?
    /// What happens to the words when this take ends.
    private(set) var then: DictationThen = .keep

    var isActive: Bool { phase != .idle }
    var isListening: Bool { if case .listening = phase { true } else { false } }
    var mode: DictationMode? {
        switch phase {
        case .starting(let mode), .listening(let mode): mode
        default: nil
        }
    }

    /// The box's text as it stands, settled and provisional words included.
    var text: String { Self.join(base, Self.join(settled, provisional)) }
    /// Everything but the provisional words: what the box keeps if listening ends now.
    var keptText: String { Self.join(base, settled) }
    /// This take's words alone, provisional ones included (not what the box held before).
    var heardText: String { Self.join(settled, provisional).trimmingCharacters(in: .whitespacesAndNewlines) }
    /// The take has heard at least one word, so Send has something to send.
    var hasHeard: Bool { !heardText.isEmpty }

    /// The mic went down with `text` in the box. Idle: start listening (held until release). Listening by tap: this
    /// tap ends it and keeps the words.
    mutating func press(text: String) -> DictationEffect? {
        switch phase {
        case .idle:
            base = text
            settled = ""
            provisional = ""
            notice = nil
            failure = nil
            then = .keep
            phase = .starting(.hold)
            return .start
        case .listening(.toggle), .starting(.toggle):
            return finish()
        default:
            return nil
        }
    }

    /// The mic came up after `held` seconds. A short press turns into tap-to-talk; a long one ends and keeps the words,
    /// or with `sendOnRelease` sends them when the take has at least `DictationSettings.sendOnReleaseWords`.
    mutating func release(held: TimeInterval, sendOnRelease: Bool = false) -> DictationEffect? {
        let after: DictationThen = sendOnRelease ? .sendIfWords(DictationSettings.sendOnReleaseWords) : .keep
        switch phase {
        case .starting(.hold):
            if held < Self.tapThreshold { phase = .starting(.toggle); return nil }
            return finish(then: after)
        case .listening(.hold):
            if held < Self.tapThreshold { phase = .listening(.toggle); return nil }
            return finish(then: after)
        default:
            return nil
        }
    }

    /// The recognizer is running.
    mutating func started() {
        if case .starting(let mode) = phase { phase = .listening(mode) }
    }

    /// Words from the recognizer: `final` ones settle, the rest replace the provisional tail.
    mutating func heard(_ words: String, final: Bool) {
        guard phase != .idle else { return }
        if final {
            settled = Self.join(settled, words)
            provisional = ""
        } else {
            provisional = words
        }
    }

    /// The recognizer finished on its own (after `finish`, or because audio ended): the words stay.
    mutating func ended() -> String? { end()?.kept }

    /// The recognizer finished: the box's text, and whether to send it now. Send never fires for a take that heard
    /// nothing; "Send when I let go" needs its minimum words.
    mutating func end() -> (kept: String, send: Bool)? {
        guard phase != .idle else { return nil }
        let kept = text
        let send = switch then {
        case .keep: false
        case .send: hasHeard
        case .sendIfWords(let minimum): Self.wordCount(heardText) >= minimum
        }
        reset()
        return (kept, send)
    }

    /// Stop and keep what was heard (`then` .keep), or send it once the last words arrive. Already finishing: a later
    /// Send still upgrades the take to send; nothing new is asked of the recognizer.
    mutating func finish(then after: DictationThen = .keep) -> DictationEffect? {
        switch phase {
        case .starting, .listening:
            phase = .finishing
            then = after
            return .finish
        case .finishing:
            if after != .keep { then = after }
            return nil
        default:
            return nil
        }
    }

    /// Stop and put the box back as it was ("Dictation canceled").
    mutating func cancel() -> (effect: DictationEffect, restored: String)? {
        guard phase != .idle else { return nil }
        let restored = base
        reset()
        notice = "Dictation canceled"
        return (.cancel, restored)
    }

    /// Starting or listening failed: listening ends, words heard so far stay, and the reason is said. A take that was
    /// going to be sent is not, and the notice says so.
    mutating func failed(_ failure: DictationFailure) -> String? {
        let kept = phase == .idle ? nil : Self.join(base, Self.join(settled, provisional))
        let wasSending = phase != .idle && then != .keep
        reset()
        self.failure = failure
        let message = failure.message
        let stop = message.last.map { ".!?".contains($0) } == true ? " " : ". "
        notice = wasSending ? message + stop + "Nothing was sent; the words heard so far are in the box." : message
        return kept
    }

    mutating func clearNotice() {
        notice = nil
        failure = nil
    }

    private mutating func reset() {
        phase = .idle
        then = .keep
        base = ""
        settled = ""
        provisional = ""
    }

    static func wordCount(_ text: String) -> Int { text.split(whereSeparator: \.isWhitespace).count }

    /// Joins two runs of text with one space unless either side is empty or already ends/starts with whitespace.
    static func join(_ a: String, _ b: String) -> String {
        if a.isEmpty { return b }
        if b.isEmpty { return a }
        if a.last?.isWhitespace == true || b.first?.isWhitespace == true { return a + b }
        return a + " " + b
    }
}

/// Something that turns the microphone into words on the device. `start` throws a `DictationFailure` when it cannot
/// begin (permission, no on-device model); afterwards the callbacks report words, levels and the end.
@MainActor protocol SpeechRecognizing: AnyObject {
    func start(heard: @escaping @MainActor @Sendable (String, Bool) -> Void,
               level: @escaping @MainActor @Sendable (Float) -> Void,
               ended: @escaping @MainActor @Sendable (DictationFailure?) -> Void) async throws
    /// Stop listening; the last words still arrive, then `ended(nil)`.
    func finish() async
    /// Stop now and drop anything still being recognized.
    func cancel() async
}

/// Drives one composer's dictation: the machine, the recognizer and the waveform's recent levels.
@MainActor @Observable
final class DictationController {
    private(set) var machine = DictationMachine()
    /// Recent input levels, 0...1, newest last, for the waveform.
    private(set) var levels: [Float] = Array(repeating: 0, count: DictationController.bars)
    static let bars = 14

    @ObservationIgnored private let makeRecognizer: @MainActor () -> any SpeechRecognizing
    @ObservationIgnored private var recognizer: (any SpeechRecognizing)?
    @ObservationIgnored private var pressedAt: Date?
    /// Writes the box's text when listening ends (kept words) or is canceled (the text before it began).
    @ObservationIgnored var commit: (String) -> Void = { _ in }
    /// Bumps for each session, so a late callback from an old one is ignored.
    @ObservationIgnored private var session = 0
    /// Runs once the last words are in the box, when the take ends in a send.
    @ObservationIgnored private var sendAction: (() -> Void)?
    /// How long finishing may wait for the last words before it gives up, keeps what it heard and says so.
    @ObservationIgnored private let finishTimeout: Duration

    init(recognizer: @escaping @MainActor () -> any SpeechRecognizing = { OnDeviceSpeech() }, finishTimeout: Duration = .seconds(8)) {
        makeRecognizer = recognizer
        self.finishTimeout = finishTimeout
    }

    var isActive: Bool { machine.isActive }
    var notice: String? { machine.notice }

    func pressDown(text: String, at date: Date = .now) {
        pressedAt = date
        apply(machine.press(text: text))
    }

    /// `sendOnRelease`: "Send when I let go" is on, and this is what sends; a held release then sends a take of three
    /// words or more once its last words arrive.
    func pressUp(at date: Date = .now, sendOnRelease: (() -> Void)? = nil) {
        let held = pressedAt.map { date.timeIntervalSince($0) } ?? 0
        pressedAt = nil
        let effect = machine.release(held: held, sendOnRelease: sendOnRelease != nil)
        if machine.then != .keep { sendAction = sendOnRelease }
        apply(effect)
    }

    /// Stop and keep the words (the mic, Shift+Return, leaving the chat).
    func finish() { apply(machine.finish()) }

    /// Send or Return while listening: stop, wait for the last words, put them in the box, then `send`. A take that
    /// heard nothing sends nothing; if the last words fail, what was heard stays in the box with the reason.
    func finish(thenSend send: @escaping () -> Void) {
        let effect = machine.finish(then: .send)
        if machine.then == .send { sendAction = send }
        apply(effect)
    }

    func cancel() {
        sendAction = nil
        guard let (effect, restored) = machine.cancel() else { return }
        commit(restored)
        apply(effect)
    }

    func clearNotice() { machine.clearNotice() }

    private func apply(_ effect: DictationEffect?) {
        guard let effect else { return }
        switch effect {
        case .start:
            session += 1
            let current = session
            levels = Array(repeating: 0, count: Self.bars)
            let recognizer = makeRecognizer()
            self.recognizer = recognizer
            Task {
                do {
                    try await recognizer.start(heard: { [weak self] words, final in
                        guard let self, self.session == current else { return }
                        self.machine.heard(words, final: final)
                    }, level: { [weak self] value in
                        guard let self, self.session == current else { return }
                        self.levels.removeFirst()
                        self.levels.append(max(0, min(1, value)))
                    }, ended: { [weak self] failure in
                        guard let self, self.session == current else { return }
                        self.end(failure)
                    })
                    guard session == current else { return await recognizer.cancel() }
                    machine.started()
                    // Released or tapped off while it was still starting.
                    if machine.phase == .finishing { await recognizer.finish() }
                } catch {
                    guard session == current else { return }
                    end(error as? DictationFailure ?? .failed(error.localizedDescription))
                }
            }
        case .finish:
            let recognizer = recognizer
            let current = session
            Task { await recognizer?.finish() }
            // The last words never came: keep what was heard, send nothing, and say so.
            Task { [weak self, finishTimeout] in
                try? await Task.sleep(for: finishTimeout)
                guard let self, self.session == current, self.machine.phase == .finishing else { return }
                let stuck = self.recognizer
                self.end(.failed("the last words didn't arrive."))
                await stuck?.cancel()
            }
        case .cancel:
            session += 1
            let recognizer = recognizer
            self.recognizer = nil
            Task { await recognizer?.cancel() }
        }
    }

    private func end(_ failure: DictationFailure?) {
        let action = sendAction
        sendAction = nil
        var kept: String?
        var send = false
        if let failure {
            kept = machine.failed(failure)
        } else if let ending = machine.end() {
            kept = ending.kept
            send = ending.send
        }
        recognizer = nil
        session += 1
        if let kept { commit(kept) }
        // After the box holds the final words, so the send reads them.
        if send { action?() }
    }
}
