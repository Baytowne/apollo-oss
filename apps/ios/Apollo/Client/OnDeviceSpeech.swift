@preconcurrency import AVFoundation
import Foundation
import Speech

/// Dictation on the iPhone itself: the microphone through AVAudioEngine into SpeechAnalyzer, with SpeechTranscriber
/// where this phone has it and DictationTranscriber otherwise. Both run on the device; audio never leaves the phone.
/// A missing permission or on-device model is reported in words, never skipped.
@MainActor
final class OnDeviceSpeech: SpeechRecognizing {
    private let engine = AVAudioEngine()
    private var analyzer: SpeechAnalyzer?
    private var input: AsyncStream<AnalyzerInput>.Continuation?
    private var results: Task<Void, Never>?
    private var running = false
    /// A model download that failed after the owner was told it started; said on the next press.
    private static var downloadFailure: String?

    func start(heard: @escaping @MainActor @Sendable (String, Bool) -> Void,
               level: @escaping @MainActor @Sendable (Float) -> Void,
               ended: @escaping @MainActor @Sendable (DictationFailure?) -> Void) async throws {
        guard await AVAudioApplication.requestRecordPermission() else { throw DictationFailure.microphoneDenied }
        guard await Self.speechAuthorized() else { throw DictationFailure.speechDenied }
        if let failure = Self.downloadFailure {
            Self.downloadFailure = nil
            throw DictationFailure.failed("the speech model download failed (\(failure)). Try the mic again to retry it.")
        }
        let locale = Locale.current
        let language = locale.localizedString(forLanguageCode: locale.language.languageCode?.identifier ?? "") ?? locale.identifier

        // SpeechTranscriber where the phone supports it, else the keyboard's own dictation model.
        let module: any SpeechModule
        if SpeechTranscriber.isAvailable, let supported = await SpeechTranscriber.supportedLocale(equivalentTo: locale) {
            module = SpeechTranscriber(locale: supported, preset: .progressiveTranscription)
        } else if let supported = await DictationTranscriber.supportedLocale(equivalentTo: locale) {
            module = DictationTranscriber(locale: supported, preset: .progressiveShortDictation)
        } else {
            throw DictationFailure.unavailable("On-device dictation isn't available for \(language) on this iPhone.")
        }
        switch await AssetInventory.status(forModules: [module]) {
        case .installed: break
        case .unsupported:
            throw DictationFailure.unavailable("On-device dictation isn't available for \(language) on this iPhone.")
        case .downloading:
            throw DictationFailure.noOnDeviceModel(language: language, downloading: true)
        case .supported:
            // Not on the phone yet: ask the system for it and say so; this press does not wait for the download.
            if let request = try? await AssetInventory.assetInstallationRequest(supporting: [module]) {
                Task.detached {
                    do { try await request.downloadAndInstall() }
                    catch { await MainActor.run { OnDeviceSpeech.downloadFailure = error.localizedDescription } }
                }
                throw DictationFailure.noOnDeviceModel(language: language, downloading: true)
            }
            throw DictationFailure.noOnDeviceModel(language: language, downloading: false)
        @unknown default:
            throw DictationFailure.unavailable("On-device dictation isn't available on this iPhone.")
        }

        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
        } catch {
            throw DictationFailure.failed("the microphone couldn't start (\(error.localizedDescription))")
        }

        let analyzer = SpeechAnalyzer(modules: [module])
        let micFormat = engine.inputNode.outputFormat(forBus: 0)
        guard micFormat.sampleRate > 0, micFormat.channelCount > 0 else {
            deactivate()
            throw DictationFailure.unavailable("This iPhone has no microphone input right now.")
        }
        let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [module], considering: micFormat) ?? micFormat
        let (stream, continuation) = AsyncStream.makeStream(of: AnalyzerInput.self)
        let pump = AudioPump(from: micFormat, to: format, input: continuation, level: level)
        engine.inputNode.installTap(onBus: 0, bufferSize: 2048, format: micFormat, block: Self.tap(pump))
        do {
            try await analyzer.start(inputSequence: stream)
            engine.prepare()
            try engine.start()
        } catch {
            engine.inputNode.removeTap(onBus: 0)
            continuation.finish()
            await analyzer.cancelAndFinishNow()
            deactivate()
            throw DictationFailure.failed(error.localizedDescription)
        }
        self.analyzer = analyzer
        self.input = continuation
        running = true

        results = Task { @MainActor [weak self] in
            var failure: DictationFailure?
            do {
                if let transcriber = module as? SpeechTranscriber {
                    for try await result in transcriber.results { heard(String(result.text.characters), result.isFinal) }
                } else if let transcriber = module as? DictationTranscriber {
                    for try await result in transcriber.results { heard(String(result.text.characters), result.isFinal) }
                }
            } catch is CancellationError {
            } catch {
                failure = .failed(error.localizedDescription)
            }
            self?.stopAudio()
            ended(failure)
        }
    }

    func finish() async {
        guard running else { return }
        stopAudio()
        input?.finish()
        input = nil
        // The last words arrive through `results`, which then ends and reports.
        try? await analyzer?.finalizeAndFinishThroughEndOfInput()
    }

    func cancel() async {
        stopAudio()
        input?.finish()
        input = nil
        results?.cancel()
        await analyzer?.cancelAndFinishNow()
    }

    private func stopAudio() {
        guard running else { return }
        running = false
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        deactivate()
    }

    private func deactivate() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private static func speechAuthorized() async -> Bool {
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .denied, .restricted: return false
        default:
            return await withCheckedContinuation { done in
                SFSpeechRecognizer.requestAuthorization { done.resume(returning: $0 == .authorized) }
            }
        }
    }

    /// Built outside the main actor: the engine calls it on its own audio thread.
    nonisolated private static func tap(_ pump: AudioPump) -> AVAudioNodeTapBlock {
        { buffer, _ in pump.push(buffer) }
    }
}

/// Converts microphone buffers to the analyzer's format and measures their level, on the audio thread.
private final class AudioPump: @unchecked Sendable {
    private let converter: AVAudioConverter?
    private let format: AVAudioFormat
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private let level: @MainActor @Sendable (Float) -> Void

    init(from source: AVAudioFormat, to format: AVAudioFormat, input: AsyncStream<AnalyzerInput>.Continuation,
         level: @escaping @MainActor @Sendable (Float) -> Void) {
        converter = source == format ? nil : AVAudioConverter(from: source, to: format)
        self.format = format
        self.input = input
        self.level = level
    }

    func push(_ buffer: AVAudioPCMBuffer) {
        let value = Self.rms(buffer)
        let level = level
        Task { @MainActor in level(value) }
        guard let converter else {
            input.yield(AnalyzerInput(buffer: buffer))
            return
        }
        let ratio = format.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up)) + 16
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
        var fed = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if fed { status.pointee = .noDataNow; return nil }
            fed = true
            status.pointee = .haveData
            return buffer
        }
        if error == nil, out.frameLength > 0 { input.yield(AnalyzerInput(buffer: out)) }
    }

    /// 0...1 from the buffer's RMS on a rough decibel scale, for the waveform.
    private static func rms(_ buffer: AVAudioPCMBuffer) -> Float {
        guard let data = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        var sum: Float = 0
        for i in 0..<Int(buffer.frameLength) { sum += data[i] * data[i] }
        let rms = (sum / Float(buffer.frameLength)).squareRoot()
        let db = 20 * log10(max(rms, 0.000_01))
        return max(0, min(1, (db + 50) / 45))
    }
}
