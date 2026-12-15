import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DictationStatus_v1 } from "@apollo/protocol";
import { RpcError } from "./store.js";
import { findTool } from "./video.js";

/**
 * Desktop/web dictation (`dictation/*`): the composer records with MediaRecorder and sends the webm/opus pieces here;
 * ffmpeg turns them into 16 kHz PCM for the on-device engine (Apple's SpeechAnalyzer through the Swift helper in
 * native/apollo-dictation.swift), whose words go back in each chunk's reply. Audio stays in memory and pipes, never on
 * disk, and never leaves this computer. One take per socket; every take ends by stop, cancel, idle, close or limit.
 */

export const MAX_TAKE_SECONDS = 120;
/** Opus from a browser runs 32–64 kbit/s: 120 s is under 1 MB, so 4 MiB is generous. */
export const MAX_TAKE_BYTES = 4 * 1024 * 1024;
const MAX_CHUNK_BYTES = 512 * 1024;
const MAX_TAKES = 4;
const IDLE_MS = 20_000;
const FINISH_MS = 15_000;
const LOCALE = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/;

/** A running transcription: audio in, words out. */
export interface EngineTake {
  write(chunk: Buffer): void;
  /** Ends the audio; resolves with the final text. */
  finish(): Promise<string>;
  /** Stops at once; nothing more is reported. */
  kill(): void;
}

export interface DictationEngine {
  /** Null when it can run, else why not in plain words. */
  check(): Promise<string | null>;
  open(opts: { locale: string; mimeType?: string; onPartial(text: string): void; onError(reason: string): void }): EngineTake;
}

interface Take {
  id: string;
  engine: EngineTake;
  text: string;
  seq: number;
  bytes: number;
  full: boolean;
  error: string | null;
  finishing: Promise<string> | null;
  idle: NodeJS.Timeout;
  limit: NodeJS.Timeout;
}

const unavailable = (reason: string) => new RpcError("plugin_unavailable", `Dictation unavailable: ${reason}`);

export class Dictations {
  private takes = new Map<object, Take>();
  private checked: { reason: string | null; at: number } | null = null;

  constructor(private engine: DictationEngine, private opts: { idleMs?: number; maxSeconds?: number; maxBytes?: number; finishMs?: number } = {}) {}

  get maxSeconds() { return this.opts.maxSeconds ?? MAX_TAKE_SECONDS; }

  /** A working engine is remembered; a failed check is asked again after 30 s (the owner may have just fixed it). */
  async status(): Promise<DictationStatus_v1> {
    if (!this.checked || (this.checked.reason !== null && Date.now() - this.checked.at > 30_000)) {
      let reason: string | null;
      try {
        reason = await this.engine.check();
      } catch (e) {
        reason = e instanceof Error ? e.message : String(e);
      }
      this.checked = { reason, at: Date.now() };
    }
    return { available: this.checked.reason === null, reason: this.checked.reason, maxSeconds: this.maxSeconds };
  }

  /** Active takes, for tests and leak checks. */
  get active() { return this.takes.size; }

  async start(owner: object, p: { locale?: unknown; mimeType?: unknown }): Promise<{ takeId: string; maxSeconds: number }> {
    if (p.locale !== undefined && (typeof p.locale !== "string" || !LOCALE.test(p.locale))) throw new RpcError("invalid_params", "locale must be a BCP-47 tag such as en-US");
    if (p.mimeType !== undefined && (typeof p.mimeType !== "string" || p.mimeType.length > 100)) throw new RpcError("invalid_params", "mimeType must be a short string");
    this.cancelOwner(owner);
    const { available, reason } = await this.status();
    if (!available) throw unavailable(reason ?? "unknown reason");
    if (this.takes.size >= MAX_TAKES) throw new RpcError("session_busy", `Dictation is busy: ${MAX_TAKES} takes are already running on this computer`);
    // Another start on this socket may have run while the status was checked.
    this.cancelOwner(owner);
    const id = randomUUID();
    const take: Take = {
      id, text: "", seq: 0, bytes: 0, full: false, error: null, finishing: null,
      engine: this.engine.open({
        locale: (p.locale as string | undefined) ?? "en-US",
        ...(typeof p.mimeType === "string" && { mimeType: p.mimeType }),
        onPartial: (text) => { if (this.takes.get(owner) === take) take.text = text; },
        onError: (reason) => { take.error ??= reason; },
      }),
      idle: setTimeout(() => this.drop(owner, take), this.opts.idleMs ?? IDLE_MS),
      limit: setTimeout(() => this.fill(take), this.maxSeconds * 1000),
    };
    take.idle.unref?.();
    take.limit.unref?.();
    this.takes.set(owner, take);
    return { takeId: id, maxSeconds: this.maxSeconds };
  }

  chunk(owner: object, p: { takeId?: unknown; seq?: unknown; dataBase64?: unknown }): { text: string; full: boolean } {
    const take = this.take(owner, p.takeId);
    if (take.error) throw this.fail(owner, take);
    if (p.seq !== take.seq) throw new RpcError("invalid_params", `chunk ${String(p.seq)} is out of order; expected ${take.seq}`);
    if (typeof p.dataBase64 !== "string") throw new RpcError("invalid_params", "dataBase64 must be a string");
    const data = Buffer.from(p.dataBase64, "base64");
    if (data.length > MAX_CHUNK_BYTES) throw new RpcError("invalid_params", `a chunk is at most ${MAX_CHUNK_BYTES} bytes`);
    take.seq++;
    take.idle.refresh();
    if (!take.full) {
      if (take.bytes + data.length > (this.opts.maxBytes ?? MAX_TAKE_BYTES)) this.fill(take);
      else {
        take.bytes += data.length;
        take.engine.write(data);
      }
    }
    return { text: take.text, full: take.full };
  }

  async stop(owner: object, p: { takeId?: unknown }): Promise<{ text: string }> {
    const take = this.take(owner, p.takeId);
    if (take.error) throw this.fail(owner, take);
    clearTimeout(take.idle);
    clearTimeout(take.limit);
    take.finishing ??= take.engine.finish();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("the speech engine took too long to finish")), this.opts.finishMs ?? FINISH_MS); });
    try {
      const text = await Promise.race([take.finishing, timeout]);
      return { text };
    } catch (e) {
      throw new RpcError("plugin_unavailable", `Dictation failed: ${take.error ?? (e instanceof Error ? e.message : String(e))}`);
    } finally {
      clearTimeout(timer);
      this.drop(owner, take);
    }
  }

  cancel(owner: object, p: { takeId?: unknown }): { ok: true } {
    if (typeof p.takeId !== "string") throw new RpcError("invalid_params", "takeId must be a string");
    const take = this.takes.get(owner);
    if (take?.id === p.takeId) this.drop(owner, take);
    return { ok: true };
  }

  /** The socket closed: its take goes with it. */
  cancelOwner(owner: object) {
    const take = this.takes.get(owner);
    if (take) this.drop(owner, take);
  }

  private take(owner: object, takeId: unknown): Take {
    if (typeof takeId !== "string") throw new RpcError("invalid_params", "takeId must be a string");
    const take = this.takes.get(owner);
    if (!take || take.id !== takeId) throw new RpcError("not_found", "no such dictation take (it ended or timed out)");
    return take;
  }

  /** Reached its length or size bound: stop listening and start the final pass now. */
  private fill(take: Take) {
    if (take.full) return;
    take.full = true;
    take.finishing ??= take.engine.finish();
    // Seen by stop; never an unhandled rejection meanwhile.
    take.finishing.catch(() => {});
  }

  private fail(owner: object, take: Take): RpcError {
    this.drop(owner, take);
    return new RpcError("plugin_unavailable", `Dictation failed: ${take.error}`);
  }

  private drop(owner: object, take: Take) {
    clearTimeout(take.idle);
    clearTimeout(take.limit);
    take.engine.kill();
    if (this.takes.get(owner) === take) this.takes.delete(owner);
  }
}

// ---------- The final pass: Whisper on this Mac ----------

/**
 * Rewrites a finished take's words. Apple's live engine is quick but often wrong, so the words shown while the owner
 * talks are its guesses and the text the composer keeps comes from Whisper large-v3-turbo (MLX, on this Mac, ~0.4 s
 * for 8 s of speech once warm). Apple's text stays the fallback when Whisper is missing, slow or fails.
 */
export interface FinalPass {
  /** Starts the helper and loads the model, so a take's final pass does not wait for it. */
  warm(): void;
  transcribe(pcm: Buffer, language: string): Promise<string>;
}

/** How long a take waits for Whisper before keeping Apple's text (Dictations.stop allows FINISH_MS in all). */
export const WHISPER_WAIT_MS = 11_000;
export const WHISPER_SCRIPT = fileURLToPath(new URL("../native/apollo-whisper.py", import.meta.url));

/** The resident helper (native/apollo-whisper.py) in `<home>/whisper/.venv`; null when that venv is not installed. */
export function whisperPass(home: string, opts: { python?: string; script?: string } = {}): FinalPass | null {
  const python = opts.python ?? join(home, "whisper", ".venv", "bin", "python");
  const script = opts.script ?? WHISPER_SCRIPT;
  if (!executable(python) || !existsSync(script)) return null;
  let proc: ChildProcessWithoutNullStreams | null = null;
  const waiting = new Map<string, PromiseWithResolvers<string>>();
  const helper = (): ChildProcessWithoutNullStreams => {
    if (proc) return proc;
    const p = spawn(python, ["-I", script], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, HF_HUB_OFFLINE: "1", TOKENIZERS_PARALLELISM: "false" } });
    proc = p;
    let lines = "";
    p.stdin.on("error", () => {});
    p.stderr.on("data", () => {});
    p.stdout.on("data", (d: Buffer) => {
      lines += d.toString();
      let nl: number;
      while ((nl = lines.indexOf("\n")) >= 0) {
        const line = lines.slice(0, nl);
        lines = lines.slice(nl + 1);
        let msg: { id?: string; text?: string; error?: string };
        try { msg = JSON.parse(line); } catch { continue; }
        const w = msg.id ? waiting.get(msg.id) : undefined;
        if (!w) continue;
        waiting.delete(msg.id!);
        if (typeof msg.text === "string") w.resolve(msg.text);
        else w.reject(new Error(msg.error ?? "Whisper gave no text"));
      }
    });
    const gone = (why: string) => {
      if (proc === p) proc = null;
      for (const w of waiting.values()) w.reject(new Error(why));
      waiting.clear();
    };
    p.on("error", (e) => gone(`Whisper didn't start (${e.message})`));
    p.on("exit", (code) => gone(`Whisper stopped (${code ?? "signal"})`));
    return p;
  };
  const send = (header: Record<string, unknown>, pcm?: Buffer): Promise<string> => {
    const id = randomUUID();
    const w = Promise.withResolvers<string>();
    waiting.set(id, w);
    const p = helper();
    p.stdin.write(JSON.stringify({ id, bytes: pcm?.length ?? 0, ...header }) + "\n");
    if (pcm?.length) p.stdin.write(pcm);
    return w.promise;
  };
  return {
    warm() { send({ warm: true }).catch(() => {}); },
    transcribe: (pcm, language) => send({ language }, pcm),
  };
}

// ---------- The on-device engine: ffmpeg into Apple's SpeechAnalyzer ----------

/** The helper `npm run build` compiles on a Mac (scripts/build-dictation.mjs). */
export const DICTATION_HELPER = fileURLToPath(new URL("./native/apollo-dictation", import.meta.url));

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

export function appleEngine(opts: { helper?: string; ffmpeg?: string | null; platform?: NodeJS.Platform; finalPass?: FinalPass | null; finalWaitMs?: number } = {}): DictationEngine {
  const finalPass = opts.finalPass ?? null;
  const helper = opts.helper ?? DICTATION_HELPER;
  const ffmpeg = opts.ffmpeg === undefined ? findTool("ffmpeg") : opts.ffmpeg;
  return {
    async check() {
      if ((opts.platform ?? process.platform) !== "darwin") return "Apollo's computer isn't a Mac, and dictation uses the Mac's on-device speech";
      if (!executable(helper)) return "the speech helper isn't built on Apollo's Mac (it needs Xcode's command-line tools when the release is built)";
      if (!ffmpeg) return "ffmpeg isn't installed on Apollo's Mac (brew install ffmpeg)";
      // A missing speech model downloads here once, so this can take a while the first time.
      const out = await new Promise<string>((resolve) => {
        execFile(helper, ["--check"], { timeout: 120_000 }, (err, stdout) => resolve(stdout || (err ? JSON.stringify({ ok: false, reason: `the speech helper failed to start (${err.message.split("\n")[0]})` }) : "")));
      });
      try {
        const res = JSON.parse(out.trim().split("\n").pop() ?? "") as { ok?: boolean; reason?: string };
        return res.ok ? null : (res.reason ?? "the speech helper gave no reason");
      } catch {
        return "the speech helper gave an unreadable answer";
      }
    },

    open({ locale, onPartial, onError }) {
      if (!ffmpeg) throw new Error("ffmpeg missing");
      // Low probe and per-packet flush: decoded audio reaches the engine within a chunk, not after ffmpeg's 32 KB buffer.
      const decoder = spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-probesize", "4096", "-analyzeduration", "0", "-fflags", "nobuffer",
        "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "s16le", "-flush_packets", "1", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
      const engine = spawn(helper, ["--locale", locale], { stdio: ["pipe", "pipe", "pipe"] });
      let killed = false;
      let decodeErr = "";
      let final: PromiseWithResolvers<string> | null = null;
      const report = (reason: string) => {
        if (killed) return;
        onError(reason);
        final?.reject(new Error(reason));
      };
      decoder.stdout.pipe(engine.stdin);
      // The same PCM, kept in memory for the final pass (120 s of 16 kHz s16le is 3.8 MB).
      const pcm: Buffer[] = [];
      let pcmBytes = 0;
      const decoded = new Promise<void>((resolve) => decoder.stdout.once("close", () => resolve()));
      if (finalPass) {
        finalPass.warm();
        decoder.stdout.on("data", (d: Buffer) => { if (pcmBytes < 8 * 1024 * 1024) { pcm.push(d); pcmBytes += d.length; } });
      }
      for (const s of [decoder.stdin, engine.stdin]) s.on("error", () => {}); // EPIPE after a kill or early exit
      decoder.stderr.on("data", (d: Buffer) => { if (decodeErr.length < 2000) decodeErr += d.toString(); });
      decoder.on("error", (e) => report(`ffmpeg didn't start (${e.message})`));
      decoder.on("exit", (code) => { if (code) report(`the recording couldn't be decoded${decodeErr ? ` (${decodeErr.trim().split("\n")[0]})` : ""}`); });
      engine.on("error", (e) => report(`the speech helper didn't start (${e.message})`));
      let lines = "";
      let finalText: string | null = null;
      engine.stdout.on("data", (d: Buffer) => {
        lines += d.toString();
        let nl: number;
        while ((nl = lines.indexOf("\n")) >= 0) {
          const line = lines.slice(0, nl);
          lines = lines.slice(nl + 1);
          let msg: { partial?: string; final?: string; error?: string };
          try { msg = JSON.parse(line); } catch { continue; }
          if (typeof msg.partial === "string" && !killed) onPartial(msg.partial);
          if (typeof msg.final === "string") { finalText = msg.final; final?.resolve(msg.final); }
          if (typeof msg.error === "string") report(msg.error);
        }
      });
      engine.on("exit", (code, signal) => {
        if (finalText === null) report(code ? "the speech helper stopped unexpectedly" : `the speech helper ended without words${signal ? ` (${signal})` : ""}`);
      });
      return {
        write(chunk) { if (!killed) decoder.stdin.write(chunk); },
        finish() {
          final ??= Promise.withResolvers<string>();
          if (finalText !== null) final.resolve(finalText);
          decoder.stdin.end();
          if (!finalPass) return final.promise;
          const apple = final.promise;
          apple.catch(() => {});
          return (async () => {
            await decoded;
            let timer: NodeJS.Timeout | undefined;
            try {
              const text = await Promise.race([
                finalPass.transcribe(Buffer.concat(pcm), locale.split(/[-_]/)[0]!.toLowerCase()),
                new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Whisper took too long")), opts.finalWaitMs ?? WHISPER_WAIT_MS); }),
              ]);
              if (text.trim() || !pcmBytes) return text.trim();
            } catch {
              // Apple's words below.
            } finally {
              clearTimeout(timer);
            }
            return apple;
          })();
        },
        kill() {
          if (killed) return;
          killed = true;
          decoder.kill("SIGKILL");
          engine.kill("SIGKILL");
        },
      };
    },
  };
}
