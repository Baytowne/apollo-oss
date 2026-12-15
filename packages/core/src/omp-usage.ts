import { createHash } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, renameSync } from "node:fs";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import type { ModelCallUsage } from "@apollo/plugin-sdk";
import type { EstimateGap } from "@apollo/protocol";
import { anthropicRates, priceCall, priceTotals } from "./api-prices.js";
import type { ImportedUsageRow, Store } from "./store.js";

/**
 * Usage from OMP, the harness used before Apollo: its session logs (`~/.omp/agent/sessions/**.jsonl`) keep every model
 * call's token counts. Only those counts are read, never a message's content. Each user turn's run of calls to one
 * provider becomes one ledger request (source "omp"), priced with Apollo's own rate cards; OMP's own cost figures are
 * used only to tell which cache-write lifetime a Claude call paid for.
 */

/** One OMP call's counts. `input` is OMP's uncached input; cache reads and writes are apart from it. */
export interface OmpCall {
  /** Session file, relative to the sessions folder. */
  file: string;
  /** User turn within the file; calls of one turn to one provider are one request. */
  turn: number;
  id: string;
  at: number;
  provider: string;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number | null;
  /** OMP's own USD per million for this call's uncached input and cache writes, when it priced them. */
  inputRate: number | null;
  writeRate: number | null;
}

const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

/** Reads every OMP call with token counts under `dir`. Calls that used no tokens (failed before the model) are skipped. */
export async function readOmpCalls(dir: string): Promise<OmpCall[]> {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) files.push(p);
    }
  };
  walk(dir);
  const out: OmpCall[] = [];
  for (const f of files) {
    const file = relative(dir, f).replaceAll("\\", "/");
    let turn = 0;
    const lines = createInterface({ input: createReadStream(f, { encoding: "utf8" }), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.includes('"message"')) continue;
      let o: Record<string, unknown>;
      try { o = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      const m = (o.message ?? null) as Record<string, unknown> | null;
      if (o.type !== "message" || !m) continue;
      if (m.role === "user") { turn++; continue; }
      if (m.role !== "assistant" || typeof m.provider !== "string" || typeof m.model !== "string") continue;
      const u = (m.usage ?? null) as Record<string, unknown> | null;
      const input = n(u?.input), cacheRead = n(u?.cacheRead ?? 0), cacheWrite = n(u?.cacheWrite ?? 0), output = n(u?.output);
      const at = Date.parse(String(o.timestamp ?? ""));
      if (input === null || cacheRead === null || cacheWrite === null || output === null || !Number.isFinite(at) || typeof o.id !== "string") continue;
      if (input + cacheRead + cacheWrite + output === 0) continue;
      const cost = (u?.cost ?? null) as Record<string, unknown> | null;
      const rate = (usd: unknown, tokens: number) => { const v = n(usd); return v !== null && v > 0 && tokens > 0 ? (v / tokens) * 1e6 : null; };
      out.push({
        file, turn, id: o.id, at, provider: m.provider, model: m.model, input, cacheRead, cacheWrite, output, reasoning: n(u?.reasoningTokens),
        inputRate: rate(cost?.input, input), writeRate: rate(cost?.cacheWrite, cacheWrite),
      });
    }
  }
  return out;
}

/** OMP provider ids as Apollo names the same accounts; any other keeps its OMP id. */
const PROVIDERS: Record<string, string> = {
  anthropic: "claude", "openai-codex": "codex", "google-antigravity": "antigravity", "xai-oauth": "grok",
  "opencode-go": "opencode-go", deepseek: "deepseek", openrouter: "openrouter",
};
export const ompProvider = (p: string) => (Object.hasOwn(PROVIDERS, p) ? PROVIDERS[p]! : p);

const near = (a: number, b: number) => Math.abs(a - b) <= b * 0.01;

/**
 * Which lifetime a Claude call's cache writes paid for, from the rate OMP charged them at: against its own input rate
 * (1.25x is five minutes, 2x one hour), else against Apollo's list rates for the model. Null when neither tells.
 */
export function writeLifetime(c: OmpCall): "5m" | "1h" | null {
  if (c.writeRate === null) return null;
  if (c.inputRate !== null) {
    const k = c.writeRate / c.inputRate;
    return near(k, 1.25) ? "5m" : near(k, 2) ? "1h" : null;
  }
  const r = anthropicRates(c.model);
  return r ? (near(c.writeRate, r.write5m) ? "5m" : near(c.writeRate, r.write1h) ? "1h" : null) : null;
}

/** An OMP call as Apollo prices calls. OMP records no service tier: Codex and Claude calls are priced at standard. */
export function callUsage(c: OmpCall): ModelCallUsage {
  const provider = ompProvider(c.provider);
  const ttl = c.cacheWrite > 0 && provider === "claude" ? writeLifetime(c) : null;
  return {
    model: c.model, inputTokens: c.input + c.cacheRead + c.cacheWrite, cacheReadTokens: c.cacheRead, cacheWriteTokens: c.cacheWrite, outputTokens: c.output,
    ...(c.reasoning !== null ? { reasoningTokens: c.reasoning } : {}),
    ...(ttl ? { cacheWriteByTtl: ttl === "5m" ? { "5m": c.cacheWrite, "1h": 0 } : { "5m": 0, "1h": c.cacheWrite } } : {}),
    ...(provider === "codex" ? { serviceTier: "default" } : provider === "claude" ? { serviceTier: "standard" } : {}),
  };
}

/** One call's price: its model's card, else the totals pricing for providers without per-call detail. */
function price(c: OmpCall): { usd: number; card: string; billed: boolean } | { gap: EstimateGap } {
  const p = priceCall(callUsage(c), c.at);
  if ("usd" in p) return { ...p, billed: false };
  if (p.gap !== "model") return p;
  return priceTotals(`${ompProvider(c.provider)}/${c.model}`, c.at, { inputTokens: c.input + c.cacheRead + c.cacheWrite, outputTokens: c.output, cacheReadTokens: c.cacheRead, modelCalls: null });
}

/** Writes the calls as JSON lines: what moves between machines holds counts only. */
export const callsFile = (calls: readonly OmpCall[]) => calls.map((c) => JSON.stringify(c)).join("\n") + "\n";

/**
 * Imports each `<host>.omp-calls.jsonl` waiting in `dir` (written by recover-omp-usage.js on any machine), then renames
 * it `.imported`. Runs in the core, on its own connection, so no other process holds the ledger's write lock. Returns
 * the requests added; a file imported twice adds nothing.
 */
export function importOmpFiles(store: Pick<Store, "importUsageRows">, dir: string): { files: number; added: number } {
  let names: string[];
  try { names = readdirSync(dir).filter((f) => f.endsWith(".omp-calls.jsonl")); } catch { return { files: 0, added: 0 }; }
  let added = 0;
  for (const name of names) {
    const host = name.slice(0, -".omp-calls.jsonl".length).replace(/[^\w-]/g, "") || "unknown";
    const path = join(dir, name);
    const calls = readFileSync(path, "utf8").split("\n").flatMap((l) => { try { return l ? [JSON.parse(l) as OmpCall] : []; } catch { return []; } });
    added += store.importUsageRows(ompRows(calls, host));
    renameSync(path, `${path}.imported`);
  }
  return { files: names.length, added };
}

/** Groups calls into requests (one file's turn, one provider in a row) and prices each; `host` keeps ids apart per machine. */
export function ompRows(calls: readonly OmpCall[], host: string): ImportedUsageRow[] {
  // A forked session repeats its parent's calls in a new file: one call counts once, in the first file it appears in.
  const seen = new Set<string>();
  const sorted = [...calls].sort((a, b) => a.file.localeCompare(b.file) || a.turn - b.turn || a.at - b.at).filter((c) => {
    const key = `${c.id}:${c.at}:${c.input}:${c.cacheRead}:${c.output}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  const groups: OmpCall[][] = [];
  for (const c of sorted) {
    const last = groups.at(-1)?.at(-1);
    if (last && last.file === c.file && last.turn === c.turn && ompProvider(last.provider) === ompProvider(c.provider)) groups.at(-1)!.push(c);
    else groups.push([c]);
  }
  return groups.map((g) => {
    const first = g[0]!, provider = ompProvider(first.provider);
    let usd = 0, billed = true, gap: EstimateGap | null = null;
    const cards = new Set<string>();
    for (const c of g) {
      const p = price(c);
      if ("gap" in p) { gap = p.gap; break; }
      usd += p.usd;
      cards.add(p.card);
      billed &&= p.billed;
    }
    const sum = (f: (c: OmpCall) => number) => g.reduce((s, c) => s + f(c), 0);
    const reasoning = g.every((c) => c.reasoning !== null) ? sum((c) => c.reasoning!) : null;
    const file = createHash("sha256").update(first.file).digest("hex").slice(0, 12);
    return {
      id: `omp-${host}-${file}-${first.id}`, source: "omp", model: `${provider}/${first.model}`, provider,
      startedAt: new Date(first.at).toISOString(), endedAt: new Date(g.at(-1)!.at).toISOString(),
      inputTokens: sum((c) => c.input + c.cacheRead + c.cacheWrite), outputTokens: sum((c) => c.output), cacheReadTokens: sum((c) => c.cacheRead),
      modelCalls: g.length >= 2 ? g.length : null, cacheWriteTokens: sum((c) => c.cacheWrite), reasoningTokens: reasoning,
      upstreamModels: [...new Set(g.map((c) => c.model))].join(","),
      apiEstimateUsd: gap ? null : usd, apiEstimateCards: gap ? null : [...cards].join(","), apiEstimateGap: gap, apiEstimateBilled: gap ? null : billed ? 1 : 0,
      recoveredFrom: `omp-sessions-${host}`,
    } satisfies ImportedUsageRow;
  });
}
