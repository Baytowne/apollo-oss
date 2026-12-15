// What this plugin has measured, kept in <home>/model-ollama/state.json: generation speed per model, and resident
// sizes Ollama reported for a model loaded at a given context (so the next fit check uses a real number).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** How many recent samples the rolling average covers. */
export const SPEED_WINDOW = 20;

export interface SpeedStats { last: number; avg: number; samples: number }

interface SpeedRecord { last: number; recent: number[]; samples: number; at: string }
export interface ResidentRecord { sizeBytes: number; vramBytes: number; contextLength: number; seenAt: string }

interface StateFile {
  version: 1;
  speed: Record<string, SpeedRecord>;
  /** Key: `<host>/<name>@<digest>@<context>`. */
  resident: Record<string, ResidentRecord>;
}

const empty = (): StateFile => ({ version: 1, speed: {}, resident: {} });
const round = (n: number) => Math.round(n * 10) / 10;

export class Stats {
  private state: StateFile;

  /** `path` null keeps everything in memory (no home directory). */
  constructor(private path: string | null) {
    this.state = empty();
    if (!path) return;
    try {
      const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<StateFile>;
      if (raw && raw.version === 1) this.state = { ...empty(), ...raw } as StateFile;
    } catch {
      // Missing or unreadable: start fresh; the next write replaces it.
    }
  }

  private save(): void {
    if (!this.path) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      renameSync(tmp, this.path);
    } catch {
      // Stats are a convenience; a read-only home must not fail a model turn.
    }
  }

  recordSpeed(host: string, name: string, tokensPerSecond: number): void {
    if (!Number.isFinite(tokensPerSecond) || tokensPerSecond <= 0) return;
    const key = `${host}/${name}`;
    const prev = this.state.speed[key];
    const recent = [...(prev?.recent ?? []), round(tokensPerSecond)].slice(-SPEED_WINDOW);
    this.state.speed[key] = { last: round(tokensPerSecond), recent, samples: (prev?.samples ?? 0) + 1, at: new Date().toISOString() };
    this.save();
  }

  speed(host: string, name: string): SpeedStats | null {
    const r = this.state.speed[`${host}/${name}`];
    if (!r || !r.recent.length) return null;
    return { last: r.last, avg: round(r.recent.reduce((a, b) => a + b, 0) / r.recent.length), samples: r.samples };
  }

  /** Records a resident size seen in /api/ps; writes only when it changed. */
  recordResident(host: string, name: string, digest: string, rec: Omit<ResidentRecord, "seenAt">): void {
    const key = `${host}/${name}@${digest.slice(0, 12)}@${rec.contextLength}`;
    const prev = this.state.resident[key];
    if (prev && prev.sizeBytes === rec.sizeBytes && prev.vramBytes === rec.vramBytes) return;
    this.state.resident[key] = { ...rec, seenAt: new Date().toISOString() };
    this.save();
  }

  resident(host: string, name: string, digest: string, contextLength: number): ResidentRecord | null {
    return this.state.resident[`${host}/${name}@${digest.slice(0, 12)}@${contextLength}`] ?? null;
  }
}
