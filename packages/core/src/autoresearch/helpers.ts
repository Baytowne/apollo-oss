// Adapted from oh-my-pi (MIT, © 2025 Mario Zechner): packages/coding-agent/src/autoresearch/helpers.ts
import type { AsiValue } from "@apollo/protocol";

export type AsiData = Record<string, AsiValue>;

/** Lines and bytes of benchmark output the model sees (OMP's EXPERIMENT_MAX_LINES / EXPERIMENT_MAX_BYTES). */
export const EXPERIMENT_MAX_LINES = 10;
export const EXPERIMENT_MAX_BYTES = 4 * 1024;

const DENIED_KEY_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const METRIC_LINE = /^METRIC\s+([\w.µ-]+)=(\S+)\s*$/gm;
const ASI_LINE = /^ASI\s+([\w.-]+)=(.+)\s*$/gm;

/** `METRIC name=value` lines; the last value of a name wins, non-finite values are skipped. */
export function parseMetricLines(output: string): Map<string, number> {
  const metrics = new Map<string, number>();
  for (const m of output.matchAll(METRIC_LINE)) {
    if (DENIED_KEY_NAMES.has(m[1]!)) continue;
    const value = Number(m[2]);
    if (Number.isFinite(value)) metrics.set(m[1]!, value);
  }
  return metrics;
}

/** `ASI key=value` lines: booleans, null, numbers and JSON are decoded, anything else is kept as text. */
export function parseAsiLines(output: string): AsiData | null {
  const asi: AsiData = {};
  for (const m of output.matchAll(ASI_LINE)) if (!DENIED_KEY_NAMES.has(m[1]!)) asi[m[1]!] = parseAsiValue(m[2]!);
  return Object.keys(asi).length > 0 ? asi : null;
}

function parseAsiValue(raw: string): AsiValue {
  const value = raw.trim();
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  if (value.startsWith("{") || value.startsWith("[") || value.startsWith('"')) {
    try {
      return sanitizeAsiValue(JSON.parse(value)) ?? value;
    } catch {
      return value;
    }
  }
  return value;
}

export function mergeAsi(base: AsiData | null, override: AsiData | undefined): AsiData | null {
  if (!base && !override) return null;
  return { ...base, ...override };
}

export function inferMetricUnitFromName(name: string): string {
  if (name.endsWith("µs")) return "µs";
  if (name.endsWith("ms")) return "ms";
  if (name.endsWith("_s") || name.endsWith("_sec") || name.endsWith("_secs")) return "s";
  if (name.endsWith("kb")) return "kb";
  if (name.endsWith("mb")) return "mb";
  return "";
}

export function normalizePathSpec(value: string): string {
  const trimmed = value.trim().replaceAll("\\", "/");
  if (trimmed === "" || trimmed === "." || trimmed === "./") return ".";
  const collapsed = trimmed.replace(/^\.\/+/, "").replace(/\/+$/, "");
  return collapsed.length === 0 ? "." : collapsed;
}

export function pathMatchesSpec(pathValue: string, specValue: string): boolean {
  const p = normalizePathSpec(pathValue);
  const spec = normalizePathSpec(specValue);
  if (spec === ".") return true;
  return p === spec || p.startsWith(`${spec}/`);
}

export function dedupeStrings(values: readonly string[]): string[] {
  const out: string[] = [];
  for (const v of values) {
    const t = v.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

export function ensureNumericMetricMap(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof value !== "object" || value === null || Array.isArray(value)) return out;
  for (const [k, v] of Object.entries(value)) if (!DENIED_KEY_NAMES.has(k) && typeof v === "number" && Number.isFinite(v)) out[k] = v;
  return out;
}

export function sanitizeAsi(value: unknown): AsiData | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const out = sanitizeAsiValue(value) as AsiData;
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizeAsiValue(value: unknown): AsiValue | undefined {
  if (value === null) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) return value.map(sanitizeAsiValue).filter((v): v is AsiValue => v !== undefined);
  if (typeof value === "object") {
    const out: Record<string, AsiValue> = {};
    for (const [k, v] of Object.entries(value)) {
      if (DENIED_KEY_NAMES.has(k)) continue;
      const s = sanitizeAsiValue(v);
      if (s !== undefined) out[k] = s;
    }
    return out;
  }
  return undefined;
}

/** OMP's formatNum: integers as is, others to two decimals, thousands separated, unit appended. */
export function formatNum(value: number | null, unit: string): string {
  if (value === null) return "-";
  const text = Number.isInteger(value) ? value.toLocaleString("en-US") : value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${text}${unit}`;
}


/** The last `maxLines` lines within `maxBytes` (OMP's truncateTail), and whether anything was cut. */
export function tail(text: string, maxLines = EXPERIMENT_MAX_LINES, maxBytes = EXPERIMENT_MAX_BYTES): { content: string; truncated: boolean } {
  const lines = text.replace(/\s+$/, "").split("\n");
  let out = lines.slice(-maxLines);
  let truncated = out.length < lines.length;
  while (out.length > 1 && Buffer.byteLength(out.join("\n"), "utf8") > maxBytes) {
    out = out.slice(1);
    truncated = true;
  }
  let content = out.join("\n");
  if (Buffer.byteLength(content, "utf8") > maxBytes) {
    content = Buffer.from(content, "utf8").subarray(-maxBytes).toString("utf8");
    truncated = true;
  }
  return { content, truncated };
}
