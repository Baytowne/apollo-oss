// Will a model fit in GPU memory? Need (measured resident size, else weights + estimated KV cache) against the
// budget: macOS's iogpu.wired_limit_mb when set, otherwise its default of about two thirds of RAM.
import { execFile } from "node:child_process";
import { totalmem } from "node:os";
import type { KvShape } from "./ollama.js";

export type BudgetSource = "iogpu.wired_limit_mb" | "default 2/3 of RAM" | "settings";

export interface Budget {
  budgetBytes: number;
  budgetSource: BudgetSource;
  totalRamBytes: number | null;
}

/** Ollama server settings that change memory use, as this computer reports them. */
export interface ServerEnv {
  /** OLLAMA_KV_CACHE_TYPE: f16 (default), q8_0 or q4_0. */
  kvCacheType: string;
  /** OLLAMA_MAX_LOADED_MODELS, or null when unset (Ollama then decides by memory). */
  maxLoaded: number | null;
  /** OLLAMA_CONTEXT_LENGTH, or null when unset. */
  contextLength: number | null;
}

export interface FitResult {
  state: "fits" | "fits_unloads" | "too_big";
  needBytes: number;
  budgetBytes: number;
  /** True when `needBytes` is a resident size Ollama reported; false for weights + estimated KV cache. */
  measured: boolean;
  /** Loaded models Ollama would have to unload first. */
  unloads: string[];
}

export interface LoadedModel { name: string; sizeBytes: number; expiresAt: string | null }

/** Bytes per cached element for Ollama's KV cache types (q8_0 and q4_0 blocks carry a scale per 32 values). */
export const KV_BYTES: Record<string, number> = { f16: 2, q8_0: 34 / 32, q4_0: 18 / 32 };

export function kvCacheBytes(kv: KvShape | null, context: number, cacheType: string): number | null {
  if (!kv || !context) return null;
  const elements = kv.full * context + kv.swa * Math.min(context, kv.window ?? context);
  return Math.round(elements * (Object.hasOwn(KV_BYTES, cacheType) ? KV_BYTES[cacheType]! : 2));
}

type Exec = (cmd: string, args: string[]) => Promise<string>;
const run: Exec = (cmd, args) =>
  new Promise((resolve) => execFile(cmd, args, { timeout: 3000 }, (err, stdout) => resolve(err ? "" : String(stdout).trim())));

/** This computer's GPU memory budget. `exec` is injectable for tests. */
export async function localBudget(exec: Exec = run, ram: number = totalmem(), platform: string = process.platform): Promise<Budget> {
  if (platform === "darwin") {
    const mb = Number(await exec("sysctl", ["-n", "iogpu.wired_limit_mb"]));
    if (Number.isFinite(mb) && mb > 0) return { budgetBytes: mb * 1024 * 1024, budgetSource: "iogpu.wired_limit_mb", totalRamBytes: ram };
  }
  return { budgetBytes: Math.floor((ram * 2) / 3), budgetSource: "default 2/3 of RAM", totalRamBytes: ram };
}

/** OLLAMA_* variables of the running `ollama serve` process (macOS and Linux `ps` show a process's environment to its owner). */
export async function serveProcessEnv(exec: Exec = run): Promise<Record<string, string>> {
  const pid = (await exec("pgrep", ["-f", "ollama serve"])).split(/\s+/).find((p) => /^\d+$/.test(p));
  if (!pid) return {};
  const line = await exec("ps", ["eww", "-o", "command=", "-p", pid]);
  const out: Record<string, string> = {};
  for (const m of line.matchAll(/(?:^|\s)(OLLAMA_[A-Z_]+)=(\S*)/g)) out[m[1]!] = m[2]!;
  return out;
}

/**
 * Ollama's memory-relevant settings, first from the running server's own environment (the macOS app passes its
 * context-length setting there), then launchd (`launchctl setenv`), then this plugin's environment.
 */
export async function localServerEnv(exec: Exec = run, env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): Promise<ServerEnv> {
  const serve = platform === "win32" ? {} : await serveProcessEnv(exec);
  const read = async (name: string) => serve[name] || (platform === "darwin" ? await exec("launchctl", ["getenv", name]) : "") || env[name] || "";
  const [kv, max, ctx] = await Promise.all([read("OLLAMA_KV_CACHE_TYPE"), read("OLLAMA_MAX_LOADED_MODELS"), read("OLLAMA_CONTEXT_LENGTH")]);
  const int = (s: string) => (/^\d+$/.test(s) && Number(s) > 0 ? Number(s) : null);
  return { kvCacheType: Object.hasOwn(KV_BYTES, kv.toLowerCase()) ? kv.toLowerCase() : "f16", maxLoaded: int(max), contextLength: int(ctx) };
}

/**
 * Fit of a model needing `needBytes` next to what is loaded now. A model already loaded fits as it is. Otherwise
 * others unload soonest-expiring first (Ollama evicts the least recently used) until both memory and the
 * loaded-model limit allow it.
 */
export function fitOf(opts: { name: string; needBytes: number; measured: boolean; budgetBytes: number; loaded: LoadedModel[]; maxLoaded: number | null }): FitResult {
  const { name, needBytes, measured, budgetBytes, loaded, maxLoaded } = opts;
  const base = { needBytes, budgetBytes, measured };
  if (loaded.some((m) => m.name === name)) return { ...base, state: needBytes > budgetBytes ? "too_big" : "fits", unloads: [] };
  if (needBytes > budgetBytes) return { ...base, state: "too_big", unloads: [] };
  const queue = [...loaded].sort((a, b) => (a.expiresAt ?? "").localeCompare(b.expiresAt ?? ""));
  const unloads: string[] = [];
  let used = queue.reduce((s, m) => s + m.sizeBytes, 0);
  while (queue.length && (needBytes + used > budgetBytes || (maxLoaded !== null && queue.length >= maxLoaded))) {
    const out = queue.shift()!;
    used -= out.sizeBytes;
    unloads.push(out.name);
  }
  return { ...base, state: unloads.length ? "fits_unloads" : "fits", unloads };
}

const GIB = 1024 ** 3;
/**
 * On the llama.cpp/GGML runners Ollama's reported size leaves out compute buffers: Flint reports 12.8 GB and its load
 * log adds up to 17.7 GB. The MLX runner's size is already the real footprint (Inkling 2 Mini at 22.2 GB ran at 100%
 * GPU with no swap on a 32 GB Mac), so it gets no factor.
 */
const REAL_SIZE_FACTOR = 1.4;
const realSizeFactor = (runner: string | null | undefined) => (runner === "mlx" ? 1 : REAL_SIZE_FACTOR);
/** This much swap in use means this Mac is already over what it holds. Too low costs only an extra reload. */
const TIGHT_SWAP_BYTES = 6 * GIB;
/** How long an idle model stays loaded on a tight machine, instead of Ollama's 10 minutes. Long enough to survive a chat's tool calls. */
export const TIGHT_KEEP_ALIVE = "1m";

export interface MemoryNow { availableBytes: number; swapUsedBytes: number }

/** From `vm_stat` and `sysctl -n vm.swapusage`. Inactive and speculative pages are what macOS can hand out first. */
export function parseMemory(vmStat: string, swapUsage: string): MemoryNow | null {
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmStat)?.[1]);
  const pages = (label: string) => Number(new RegExp(`^Pages ${label}:\\s+(\\d+)`, "m").exec(vmStat)?.[1]);
  const swap = /used = ([\d.]+)M/.exec(swapUsage);
  const available = (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
  if (!Number.isFinite(available) || !swap) return null;
  return { availableBytes: available, swapUsedBytes: Number(swap[1]) * 1024 * 1024 };
}

/** This Mac's memory right now, or null where it cannot be read. `exec` is injectable for tests. */
export async function memoryNow(exec: Exec = run, platform: string = process.platform): Promise<MemoryNow | null> {
  if (platform !== "darwin") return null;
  const [vm, swap] = await Promise.all([exec("vm_stat", []), exec("sysctl", ["-n", "vm.swapusage"])]);
  return parseMemory(vm, swap);
}

/**
 * Refuse a load that will not fit, and let the model go soon whenever the machine is short. A load past what is free
 * pushes this Mac into swap until everything on it, Apollo included, stalls for minutes; a model already loaded is
 * already paid for.
 */
export function memoryAdvice(memory: MemoryNow, needBytes: number, loaded: boolean, runner?: string | null): { realNeedBytes: number; refuse: boolean; unloadSoon: boolean } {
  const realNeedBytes = needBytes * realSizeFactor(runner);
  const refuse = !loaded && realNeedBytes > memory.availableBytes;
  return { realNeedBytes, refuse, unloadSoon: memory.swapUsedBytes >= TIGHT_SWAP_BYTES };
}

export interface AppMemory { name: string; bytes: number }

/** The apps holding the most memory on this Mac, by resident size summed over each app's processes. */
export async function largestApps(exec: Exec = run, platform: string = process.platform, count = 3): Promise<AppMemory[]> {
  if (platform !== "darwin") return [];
  const sums = new Map<string, number>();
  for (const line of (await exec("ps", ["-axm", "-o", "rss=,comm="])).split("\n")) {
    const m = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const name = m[2]!.trim().split("/").pop()!;
    sums.set(name, (sums.get(name) ?? 0) + Number(m[1]) * 1024);
  }
  return [...sums].map(([name, bytes]) => ({ name, bytes })).sort((a, b) => b.bytes - a.bytes).slice(0, count);
}

/** Why a load was refused, with what it needs, what is free and what to close. */
export function refusalText(model: string, realNeedBytes: number, memory: MemoryNow, apps: AppMemory[]): string {
  const gb = (bytes: number) => Math.max(1, Math.round(bytes / 1024 ** 3));
  const biggest = apps.length ? ` The largest now: ${apps.map((a) => `${a.name} (${gb(a.bytes)} GB)`).join(", ")}.` : "";
  return `Not loading ${model}: it needs about ${gb(realNeedBytes)} GB and this Mac has about ${gb(memory.availableBytes)} GB free, so loading it would push the Mac into swap and freeze Apollo and other apps. ` +
    `Close apps or unload other models to free about ${gb(realNeedBytes - memory.availableBytes)} GB, or pick a smaller model, then send again.${biggest}`;
}

