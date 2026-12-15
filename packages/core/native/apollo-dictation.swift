// Apollo dictation helper: on-device speech-to-text with Apple's SpeechAnalyzer (macOS 26+). Audio never leaves the Mac.
//
//   apollo-dictation --check [--locale en-US]   one JSON line: {"ok":true,"locale":"en_US"} or {"ok":false,"reason":"..."}
//   apollo-dictation [--locale en-US]           reads 16 kHz mono signed 16-bit little-endian PCM on stdin; prints
//                                               {"partial":"..."} lines while it hears, then {"final":"..."} at end of input,
//                                               or {"error":"..."} and exits 1.
//
// Built by packages/core/scripts/build-dictation.mjs with swiftc. SpeechTranscriber needs no speech-recognition
// permission (no prompt under launchd); its model is a system asset, downloaded once when missing.

import AVFoundation
import Foundation
import Speech

func emit(_ object: [String: Any]) {
  guard var data = try? JSONSerialization.data(withJSONObject: object) else { return }
  data.append(0x0A)
  FileHandle.standardOutput.write(data)
}

func fail(_ reason: String) -> Never {
  emit(["error": reason])
  exit(1)
}

/// The installed (or installable) locale closest to the one asked for; the model is downloaded once when missing.
func prepare(_ requested: Locale) async throws -> (SpeechTranscriber, Locale) {
  guard SpeechTranscriber.isAvailable else { throw Problem("this Mac's speech recognizer isn't available") }
  guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested) else {
    throw Problem("on-device speech doesn't support \(requested.identifier)")
  }
  let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
  if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
    do { try await request.downloadAndInstall() } catch {
      throw Problem("the speech model for \(locale.identifier) isn't installed and couldn't be downloaded (\(error.localizedDescription))")
    }
  }
  return (transcriber, locale)
}

struct Problem: Error { let reason: String; init(_ r: String) { reason = r } }

@main struct ApolloDictation {
  static func main() async {
    let args = CommandLine.arguments
    let localeId = args.firstIndex(of: "--locale").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "en-US"
    let prepared: (SpeechTranscriber, Locale)
    do { prepared = try await prepare(Locale(identifier: localeId)) } catch {
      let reason = (error as? Problem)?.reason ?? error.localizedDescription
      if args.contains("--check") { emit(["ok": false, "reason": reason]); exit(0) }
      fail(reason)
    }
    if args.contains("--check") { emit(["ok": true, "locale": prepared.1.identifier]); exit(0) }
    await transcribe(prepared.0)
  }

  static func transcribe(_ transcriber: SpeechTranscriber) async {
    let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let (input, feed) = AsyncStream<AnalyzerInput>.makeStream()

    let results = Task { () throws -> String in
      var done = ""
      var lastSent = ""
      for try await result in transcriber.results {
        let text = String(result.text.characters)
        if result.isFinal { done += text }
        let partial = (result.isFinal ? done : done + text).trimmingCharacters(in: .whitespacesAndNewlines)
        if partial != lastSent { emit(["partial": partial]); lastSent = partial }
      }
      return done.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // stdin on its own thread: 100 ms buffers as they arrive, so words come back while the owner is still talking.
    Thread.detachNewThread {
      var carry = Data()
      while true {
        let data = FileHandle.standardInput.availableData
        if data.isEmpty { break }
        carry.append(data)
        let frames = carry.count / 2
        if frames == 0 { continue }
        let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames))!
        buffer.frameLength = AVAudioFrameCount(frames)
        carry.withUnsafeBytes { raw in
          _ = memcpy(buffer.int16ChannelData![0], raw.baseAddress!, frames * 2)
        }
        carry = carry.count % 2 == 1 ? carry.suffix(1) : Data()
        feed.yield(AnalyzerInput(buffer: buffer))
      }
      feed.finish()
    }

    do {
      try await analyzer.start(inputSequence: input)
      // Waits for stdin to close, then for the last words.
      try await analyzer.finalizeAndFinishThroughEndOfInput()
      emit(["final": try await results.value])
      exit(0)
    } catch {
      fail("speech recognition failed: \(error.localizedDescription)")
    }
  }
}
