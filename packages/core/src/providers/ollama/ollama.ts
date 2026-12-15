// Ollama's native API: /api/tags, /api/show, /api/ps. Discovery caches /api/show per model digest.
import { withUserAgent } from "@apollo/plugin-sdk";
import type { OllamaHost } from "./hosts.js";

const MAX_ERROR_BODY_CHARS = 1000;

export interface TagModel {
  name: string;
  digest: string;
  sizeBytes: number;
  family: string | null;
  parameterSize: string | null;
  quantization: string | null;
  /** Ollama's runner for this model (`mlx`, `ggml`, `llamacpp`), from /api/tags `details.runner`; null when not reported. */
  runner?: string | null;
}

export interface ShowInfo {
  capabilities: string[] | null;
  /** The chat template writes `<think>` blocks, so an empty one skips reasoning. */
  thinkTags?: boolean;
  /** `num_ctx` from the Modelfile parameters, or null when unset. */
  numCtx: number | null;
  /** The architecture's trained context length. */
  maxContext: number | null;
  /** KV cache shape, when the architecture says enough to estimate it. */
  kv: KvShape | null;
}

/**
 * K+V elements cached per token, summed over layers: `full` for layers that keep the whole context, `swa` for
 * sliding-window layers that keep at most `window` tokens.
 */
export interface KvShape { full: number; swa: number; window: number | null }

export interface PsModel {
  name: string;
  digest: string;
  sizeBytes: number;
  vramBytes: number;
  contextLength: number | null;
  expiresAt: string | null;
}

/** Bits a parameter takes at the uncompressed levels Ollama can report. */
const WHOLE_BITS: Record<string, number> = { F32: 32, F16: 16, BF16: 16 };

/**
 * Ollama names one tensor's type, so a mixed-quant file reads as BF16 or F16 at a fraction of that size (Flint: 39.8B
 * parameters in 12 GB is 2.4 bits each). Such a file is labelled "Mixed"; every other level stays as reported.
 */
export function quantLabel(level: string | null, sizeBytes: number, parameterSize: string | null): string | null {
  const bits = level ? WHOLE_BITS[level.toUpperCase()] : undefined;
  const m = /^([\d.]+)\s*([KMBT])$/i.exec(parameterSize ?? "");
  if (!bits || !m || !sizeBytes) return level;
  const params = Number(m[1]) * { K: 1e3, M: 1e6, B: 1e9, T: 1e12 }[m[2]!.toUpperCase() as "K" | "M" | "B" | "T"];
  return params > 0 && (sizeBytes * 8) / params < bits * 0.75 ? "Mixed" : level;
}

export class OllamaError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly status: number | null = null) {
    super(message);
  }
}

/** A connection failure in words the owner can act on. */
export function unreachable(host: OllamaHost, err: unknown): OllamaError {
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  const why = e?.cause?.code ?? e?.cause?.message ?? e?.message ?? String(err);
  return new OllamaError(`Ollama is not reachable at ${host.baseUrl} (${why}). Start the Ollama app${host.local ? " on this computer" : ` on ${host.name}`} and try again.`, true);
}

export async function errorBody(res: Response): Promise<string> {
  let text = "";
  try {
    text = (await res.text()).slice(0, MAX_ERROR_BODY_CHARS);
  } catch {
    // The status alone is the message.
  }
  try {
    const parsed = JSON.parse(text) as { error?: unknown };
    if (typeof parsed.error === "string") return parsed.error;
  } catch {
    // Not JSON: keep the raw text.
  }
  return text.trim();
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

export class OllamaClient {
  private shows = new Map<string, ShowInfo>();

  constructor(readonly host: OllamaHost, private fetchImpl: typeof fetch = globalThis.fetch) {
    this.fetchImpl = withUserAgent(fetchImpl);
  }

  private async json(path: string, init?: RequestInit, timeoutMs = 15_000): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.host.baseUrl}${path}`, { ...init, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      throw unreachable(this.host, err);
    }
    if (!res.ok) {
      const body = await errorBody(res);
      throw new OllamaError(`Ollama ${path} HTTP ${res.status}${body ? `: ${body}` : ""}`, res.status >= 500, res.status);
    }
    return res.json();
  }

  async tags(): Promise<TagModel[]> {
    const body = (await this.json("/api/tags")) as { models?: unknown };
    const out: TagModel[] = [];
    for (const m of Array.isArray(body.models) ? (body.models as Record<string, unknown>[]) : []) {
      const name = str(m?.name) ?? str(m?.model);
      if (!name) continue;
      const d = m.details && typeof m.details === "object" ? (m.details as Record<string, unknown>) : {};
      out.push({ name, digest: str(m.digest) ?? name, sizeBytes: num(m.size) ?? 0, family: str(d.family), parameterSize: str(d.parameter_size), quantization: quantLabel(str(d.quantization_level), num(m.size) ?? 0, str(d.parameter_size)), runner: str(d.runner) });
    }
    return out;
  }

  /** /api/show, cached by digest (a re-pulled tag has a new digest). */
  async show(model: TagModel): Promise<ShowInfo> {
    const hit = this.shows.get(model.digest);
    if (hit) return hit;
    const info = parseShow(await this.json("/api/show", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: model.name }) }));
    this.shows.set(model.digest, info);
    return info;
  }

  async ps(): Promise<PsModel[]> {
    const body = (await this.json("/api/ps", undefined, 5_000)) as { models?: unknown };
    const out: PsModel[] = [];
    for (const m of Array.isArray(body.models) ? (body.models as Record<string, unknown>[]) : []) {
      const name = str(m?.name) ?? str(m?.model);
      if (!name) continue;
      const size = num(m.size) ?? 0;
      out.push({ name, digest: str(m.digest) ?? "", sizeBytes: size, vramBytes: num(m.size_vram) ?? size, contextLength: num(m.context_length), expiresAt: str(m.expires_at) });
    }
    return out;
  }
}

export function parseShow(raw: unknown): ShowInfo {
  const b = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const caps = Array.isArray(b.capabilities) ? b.capabilities.filter((c): c is string => typeof c === "string") : null;
  const params = typeof b.parameters === "string" ? b.parameters : "";
  const m = /^\s*num_ctx\s+(\d+)\s*$/m.exec(params);
  const mi = b.model_info && typeof b.model_info === "object" ? (b.model_info as Record<string, unknown>) : {};
  const arch = str(mi["general.architecture"]);
  const at = (k: string) => (arch ? mi[`${arch}.${k}`] : undefined);
  return { capabilities: caps, ...(typeof b.template === "string" && b.template.includes("</think>") ? { thinkTags: true } : {}), numCtx: m ? Number(m[1]) : null, maxContext: num(at("context_length")), kv: kvShape(at) };
}

/**
 * The KV cache's shape from GGUF metadata: block_count, head_count_kv (a number, or one entry per layer where 0 marks
 * a layer without attention cache), key/value lengths, the sliding-window pattern with its own lengths, and MLA's
 * compressed latent (one `key_length_mla` vector per layer). Without a per-layer pattern every layer counts as full,
 * so models with undeclared sliding layers get an upper bound; callers label every result an estimate.
 */
function kvShape(at: (k: string) => unknown): KvShape | null {
  const blocks = num(at("block_count"));
  const mla = num(at("attention.key_length_mla")) ?? num(at("attention.kv_lora_rank"));
  if (mla && blocks) return { full: blocks * mla, swa: 0, window: null };
  const kvRaw = at("attention.head_count_kv");
  const heads = num(at("attention.head_count"));
  const embed = num(at("embedding_length"));
  const keyLen = num(at("attention.key_length")) ?? (heads && embed ? embed / heads : null);
  const valueLen = num(at("attention.value_length")) ?? keyLen;
  if (!keyLen || !valueLen) return null;
  const perLayer = Array.isArray(kvRaw)
    ? kvRaw.map((v) => (typeof v === "number" ? v : 0))
    : num(kvRaw) !== null && blocks
      ? Array<number>(blocks).fill(num(kvRaw)!)
      : null;
  if (!perLayer) return null;
  const rawPattern = at("attention.sliding_window_pattern");
  const pattern = Array.isArray(rawPattern) ? rawPattern : null;
  const window = num(at("attention.sliding_window"));
  const keySwa = num(at("attention.key_length_swa")) ?? keyLen;
  const valueSwa = num(at("attention.value_length_swa")) ?? valueLen;
  let full = 0;
  let swa = 0;
  perLayer.forEach((h, i) => {
    if (window && pattern?.[i] === true) swa += h * (keySwa + valueSwa);
    else full += h * (keyLen + valueLen);
  });
  return full || swa ? { full, swa, window: swa ? window : null } : null;
}
