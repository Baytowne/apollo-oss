import { MEMORY_SCOPE_VERSION, type MemoryBackend, type MemoryInvalidateResult, type MemoryReadScope, type MemoryRecord, type MemoryWriteScope } from "@apollo/plugin-sdk";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const DEFAULT_API_URL = "http://127.0.0.1:8890";
const DEFAULT_BANK_ID = "apollo";
const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const ERROR_SNIPPET_CHARS = 200;
const PREFS_ID = "user-preferences";
export const MENTAL_MODELS_CAP = 16_000;
export const TRUNCATION_MARKER = "\n…[truncated]";
/** Tag every new global memory carries. Legacy untagged memories also read as global. */
export const GLOBAL_TAG = "scope:global";
/**
 * Memories of the removed assistant plugin carry this tag. No read may return them and nothing writes it any
 * more: every read excludes it, so they stay hidden until the owner deletes them from Hindsight.
 */
export const LEGACY_ASSISTANT_TAG = "assistant";
/** Hindsight rejects recall queries over 500 tokens (HTTP 400); stay well under by a conservative estimate. */
export const MAX_QUERY_TOKENS = 400;

type Json = Record<string, unknown>;

export class HindsightHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);
export const strArray = (v: unknown): string[] => (Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : []);

/** Array payload from a bare array or the first array-valued key present. */
export function itemsOf(data: unknown, keys: string[]): Json[] {
  let arr: unknown[] = [];
  if (Array.isArray(data)) arr = data;
  else if (isObject(data)) arr = (keys.map((k) => data[k]).find(Array.isArray) as unknown[] | undefined) ?? [];
  return arr.filter(isObject);
}

function toRecord(item: Json): MemoryRecord[] {
  const text = str(item.text) ?? str(item.content);
  if (!text) return [];
  const meta = isObject(item.metadata) ? item.metadata : {};
  const source = [str(item.context) ?? str(meta.channel), str(item.document_id) ?? str(meta.source)].filter(Boolean).join(", ");
  return [{
    id: item.id === undefined || item.id === null ? "" : String(item.id),
    text,
    type: str(item.type) ?? str(item.fact_type) ?? str(item.memory_type) ?? "unknown",
    tags: strArray(item.tags),
    date: str(item.timestamp) ?? str(item.mentioned_at) ?? str(item.occurred_start) ?? str(item.date) ?? null,
    ...(source ? { source } : {}),
  }];
}

/**
 * Rough upper bound of a text's token count: ASCII letters, digits and spaces at a third of a token each, other ASCII
 * at most one, anything else (CJK, emoji halves) more than one. Over-counts ordinary prose on purpose.
 */
export function estimateTokens(text: string): number {
  let n = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    n += c < 128 ? (/[A-Za-z0-9 ]/.test(text[i]) ? 0.34 : 1) : 1.5;
  }
  return Math.ceil(n);
}

/** The query's head, cut to `maxTokens` by `estimateTokens`, on a whitespace boundary when one is near. */
export function clipQuery(query: string, maxTokens = MAX_QUERY_TOKENS): string {
  const q = query.trim();
  if (estimateTokens(q) <= maxTokens) return q;
  let lo = 0;
  let hi = q.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (estimateTokens(q.slice(0, mid)) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  const head = q.slice(0, lo);
  const space = head.search(/\s\S*$/);
  return (space > lo * 0.8 ? head.slice(0, space) : head).trim();
}

/** Hindsight metadata is a flat string map: null/undefined dropped (they were rejected with HTTP 422), others stringified. */
export function cleanMetadata(meta: Record<string, unknown> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(meta ?? {})) {
    if (v === null || v === undefined) continue;
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

const PROJECT_TAG = /^project:.+/;

/**
 * Hindsight `tag_groups` for a read scope. Groups are AND-ed: (untagged OR any of the allowed tags) AND NOT the legacy
 * assistant tag. A memory tagged only with another project, or with the legacy assistant tag, never matches any read.
 */
export function scopeFilter(scope: MemoryReadScope): Json[] {
  if (scope.projectTag !== null && !PROJECT_TAG.test(scope.projectTag)) throw new Error(`invalid project tag: ${scope.projectTag}`);
  if (scope.only === "project" && scope.projectTag === null) throw new Error("no current project to read");
  const legacyGlobal = { tags: [], match: "exact" };
  const global = { tags: [GLOBAL_TAG], match: "any_strict" };
  let allowed: Json;
  if (scope.only === "global") allowed = { or: [legacyGlobal, global] };
  else if (scope.only === "project") allowed = { tags: [scope.projectTag], match: "any_strict" };
  else allowed = { or: [legacyGlobal, { tags: [GLOBAL_TAG, ...(scope.projectTag ? [scope.projectTag] : [])], match: "any_strict" }] };
  return [allowed, { not: { tags: [LEGACY_ASSISTANT_TAG], match: "any_strict" } }];
}

/** Tags of one write: exactly one scope. */
export function scopeTags(scope: MemoryWriteScope): string[] {
  if (scope.kind === "global") return [GLOBAL_TAG];
  if (scope.kind === "project" && PROJECT_TAG.test(scope.projectTag)) return [scope.projectTag];
  throw new Error("invalid memory write scope");
}

async function readBounded(res: Response): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new Error(`response exceeds ${MAX_RESPONSE_BYTES} bytes`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function renderMentalModels(models: { name: string; content: string }[]): string | null {
  if (models.length === 0) return null;
  const close = "</mental_models>";
  let out = "<mental_models>\n";
  for (const m of models) {
    const section = `# ${m.name}\n${m.content.trim()}\n`;
    const room = MENTAL_MODELS_CAP - close.length - out.length;
    if (section.length <= room) {
      out += section;
      continue;
    }
    const keep = room - TRUNCATION_MARKER.length - 1;
    if (keep > 0) out += `${section.slice(0, keep)}${TRUNCATION_MARKER}\n`;
    break;
  }
  return out + close;
}

export interface HindsightClient {
  /** Bank URL every path is relative to, e.g. `http://127.0.0.1:8890/v1/default/banks/apollo`. */
  readonly base: string;
  /** JSON request against the bank. GET without a body, POST with one, unless `method` says otherwise. */
  request(op: string, path: string, body?: unknown, method?: "GET" | "POST" | "PATCH" | "DELETE"): Promise<unknown>;
}

/** Bearer-authenticated, bounded, redacting HTTP client for one Hindsight bank (settings `apiUrl`, `bankId`). */
export function createHindsightClient(settings: Record<string, unknown>, secrets: Record<string, string>, fetchImpl: FetchLike): HindsightClient {
  const token = (secrets.HINDSIGHT_API_TOKEN ?? "").trim();
  let configError: string | null = token ? null : "memory backend not configured";
  let base = "";
  if (!configError) {
    try {
      const url = new URL(str(settings.apiUrl) ?? DEFAULT_API_URL);
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("bad protocol");
      const bank = encodeURIComponent(str(settings.bankId) ?? DEFAULT_BANK_ID);
      base = `${url.origin}${url.pathname.replace(/\/+$/, "")}/v1/default/banks/${bank}`;
    } catch {
      configError = "memory backend not configured: invalid apiUrl";
    }
  }

  const redact = (s: string) => s.split(token).join("[redacted]");

  async function request(op: string, path: string, body?: unknown, method?: "GET" | "POST" | "PATCH" | "DELETE"): Promise<unknown> {
    if (configError) throw new Error(configError);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(base + path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      text = await readBounded(res);
    } catch (e) {
      throw new Error(`hindsight ${op} failed: ${redact(e instanceof Error ? e.message : String(e))}`);
    }
    if (!res.ok) {
      const snippet = redact(text).trim().slice(0, ERROR_SNIPPET_CHARS);
      throw new HindsightHttpError(`hindsight ${op} failed: HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`, res.status);
    }
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`hindsight ${op} failed: HTTP ${res.status} with invalid JSON`);
    }
  }

  return { base, request };
}

export function createHindsightMemory(
  settings: Record<string, unknown>,
  secrets: Record<string, string>,
  fetchImpl: FetchLike,
): MemoryBackend {
  const { request } = createHindsightClient(settings, secrets, fetchImpl);

  /**
   * One mental model, content only. Without `detail=content` the server returns the record it stored the reflection
   * with, which for user-preferences is 4.6 MB of raw reflection payload against 4 KB of content: that exceeded the
   * response cap and failed the whole read, so every chat lost its mental models.
   */
  async function getModel(id: string): Promise<Json | null> {
    try {
      const data = await request("mental model", `/mental-models/${encodeURIComponent(id)}?detail=content`);
      return isObject(data) ? data : null;
    } catch (e) {
      if (e instanceof HindsightHttpError && e.status === 404) return null;
      throw e;
    }
  }

  return {
    // This backend enforces every read scope with Hindsight tag filters and every write with exactly one scope tag.
    scopeVersion: MEMORY_SCOPE_VERSION,
    async recall(req) {
      const query = clipQuery(req.query);
      // Hindsight rejects punctuation-only queries (e.g. "?") with HTTP 422.
      if (!str(query) || !/[\p{L}\p{N}]/u.test(query)) return [];
      const body: Json = {
        query,
        types: req.types ?? ["world", "experience"],
        budget: "mid",
        max_tokens: req.maxTokens,
        tag_groups: scopeFilter(req.scope),
      };
      let data: unknown;
      try {
        data = await request("recall", "/memories/recall", body);
      } catch (e) {
        // A server with a stricter tokenizer than our estimate: retry once with a quarter of the query.
        if (!(e instanceof HindsightHttpError && e.status === 400 && /too long|token/i.test(e.message))) throw e;
        data = await request("recall", "/memories/recall", { ...body, query: clipQuery(req.query, MAX_QUERY_TOKENS / 4) });
      }
      return itemsOf(data, ["results", "memories"]).flatMap(toRecord);
    },

    async retain(req) {
      if (!str(req.documentId) || !str(req.content?.trim())) throw new Error("retain needs a document id and content");
      const item: Json = {
        content: req.content,
        document_id: req.documentId,
        context: req.context,
        metadata: cleanMetadata(req.metadata),
        timestamp: new Date().toISOString(),
        tags: scopeTags(req.scope),
      };
      await request("retain", "/memories", { items: [item], async: true });
    },

    async invalidate(ids, reason) {
      const out: MemoryInvalidateResult[] = [];
      for (const id of ids) {
        try {
          await request("forget", `/memories/${encodeURIComponent(id)}`, { state: "invalidated", reason: reason.slice(0, 500) }, "PATCH");
          out.push({ id, ok: true });
        } catch (e) {
          out.push({ id, ok: false, error: (e as Error).message });
        }
      }
      return out;
    },

    async mentalModels(projectTag) {
      // Metadata only. Asking for every model's content in one response made a large bank exceed the response cap, so
      // the whole read failed and the chat lost its mental models; content is fetched per selected model below.
      const query = projectTag !== null ? `?tags=${encodeURIComponent(projectTag)}` : "";
      let data: unknown;
      try {
        data = await request("mental models", `/mental-models${query}`);
      } catch (e) {
        // Servers that reject the filter params get a plain listing, filtered here.
        if (!(e instanceof HindsightHttpError && (e.status === 400 || e.status === 422)) || !query) throw e;
        data = await request("mental models", "/mental-models");
      }
      const models = itemsOf(data, ["items", "mental_models", "models", "results"]);
      const isPrefs = (m: Json) => (m.id === PREFS_ID || m.name === PREFS_ID) && strArray(m.tags).length === 0;
      // A tag-filtered listing omits the untagged preferences model; fetch it directly.
      if (!models.some(isPrefs)) {
        const prefs = await getModel(PREFS_ID);
        if (prefs && strArray(prefs.tags).length === 0) models.push({ ...prefs, id: PREFS_ID });
      }
      const selected = [
        ...models.filter(isPrefs),
        ...models.filter((m) => !isPrefs(m) && projectTag !== null && strArray(m.tags).includes(projectTag)),
      ];
      const seen = new Set<string>();
      const rendered: { name: string; content: string }[] = [];
      // Everything past the render budget is truncated away, so stop fetching once it is full.
      let used = 0;
      for (const m of selected) {
        if (used >= MENTAL_MODELS_CAP) break;
        const id = m.id === undefined || m.id === null ? undefined : String(m.id);
        if (id !== undefined) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        let content = str(m.content);
        if (content === undefined && id !== undefined) {
          try {
            content = str((await getModel(id))?.content);
          } catch (e) {
            // One oversized or unreadable model must not cost the chat every other model.
            if (!(e instanceof Error) || !/response exceeds/.test(e.message)) throw e;
            content = undefined;
          }
        }
        if (!content?.trim()) continue;
        const name = str(m.name) ?? id ?? "mental model";
        rendered.push({ name, content });
        used += content.length + name.length + 4;
      }
      return renderMentalModels(rendered);
    },
  };
}
