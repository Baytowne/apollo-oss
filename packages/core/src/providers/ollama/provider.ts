// Ollama as an Apollo provider: models discovered from each host's /api/tags + /api/show, turns streamed from the
// native /api/chat (NDJSON), plus the `local/models` report (sizes, speed, loaded state, memory fit).
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ModelInfo } from "@apollo/protocol";
import type { Provider, ProviderEvent, ProviderMessage, ProviderRequest } from "@apollo/plugin-sdk";
import { withUserAgent } from "@apollo/plugin-sdk";
import { hostsFrom, modelId, parseModelId, PROVIDER, type OllamaHost } from "./hosts.js";
import { errorBody, OllamaClient, OllamaError, unreachable, type PsModel, type ShowInfo, type TagModel } from "./ollama.js";
import { fitOf, kvCacheBytes, largestApps, localBudget, localServerEnv, memoryAdvice, memoryNow, refusalText, TIGHT_KEEP_ALIVE, type AppMemory, type Budget, type BudgetSource, type FitResult, type MemoryNow, type ServerEnv } from "./fit.js";
import { Stats, type SpeedStats } from "./stats.js";

export const MAX_LINE_CHARS = 1024 * 1024;
const CACHE_MS = 30_000;

type Usage = NonNullable<Extract<ProviderEvent, { type: "done" }>["usage"]>;

export interface LoadedInfo { sizeBytes: number; vramBytes: number; contextLength: number | null; expiresAt: string | null }

export interface LocalModelReport {
  id: string;
  host: string;
  name: string;
  family: string | null;
  parameterSize: string | null;
  quantization: string | null;
  sizeBytes: number;
  /** The context Ollama loads this model with: Modelfile `num_ctx`, else the server default. */
  contextLength: number | null;
  /** The architecture's trained maximum. */
  maxContextLength: number | null;
  capabilities: string[];
  loaded: LoadedInfo | null;
  speed: SpeedStats | null;
  fit: FitResult | null;
}

export interface LocalHostReport {
  id: string;
  name: string;
  baseUrl: string;
  reachable: boolean;
  error: string | null;
  budgetBytes: number | null;
  budgetSource: BudgetSource | null;
  totalRamBytes: number | null;
  loadedBytes: number;
  kvCacheType: string;
  maxLoaded: number | null;
}

export interface LocalModelsResult {
  /** The first host (this computer); the same object as `hosts[0]`. */
  host: LocalHostReport;
  hosts: LocalHostReport[];
  models: LocalModelReport[];
}

export interface OllamaOptions {
  fetchImpl?: typeof fetch;
  /** Where measurements persist; null keeps them in memory. Default: `<settings.homeDir>/model-ollama/state.json`. */
  statePath?: string | null;
  budget?: () => Promise<Budget>;
  serverEnv?: () => Promise<ServerEnv>;
  memory?: () => Promise<MemoryNow | null>;
  /** The apps holding the most memory, named when a load is refused. */
  largestApps?: () => Promise<AppMemory[]>;
}

interface Discovered { tag: TagModel; show: ShowInfo }

const completes = (s: ShowInfo) => !s.capabilities || s.capabilities.includes("completion");
const has = (s: ShowInfo | undefined, cap: string) => !!s?.capabilities?.includes(cap);

function cached<T>(fn: () => Promise<T>, ms = CACHE_MS): () => Promise<T> {
  let at = 0;
  let value: Promise<T> | null = null;
  return () => {
    if (!value || Date.now() - at > ms) {
      at = Date.now();
      value = fn().catch((e) => { value = null; throw e; });
    }
    return value;
  };
}

/** Apollo's messages in Ollama's chat format. Tool results carry the tool's name, which Ollama matches on. */
/** Share of the model's context one tool result may fill, and the characters per token assumed for that cap (code is dense). */
const TOOL_SHARE = 0.35;
const TOOL_CHARS_PER_TOKEN = 3.5;

/**
 * At most `max` characters, the start and end kept around a note. Ollama cuts a prompt longer than its context from the
 * front, keeping only the system message; with the user's message gone, Qwen's template raises "No user query found in
 * messages" (HTTP 500), so one 65 KB read_file in a 24K-token chat failed every later request.
 */
export function capToolText(text: string, max: number): string {
  if (text.length <= max) return text;
  const keep = Math.max(0, max - 200), head = Math.ceil(keep * 0.7), tail = keep - head;
  return `${text.slice(0, head)}\n\n[... ${text.length - keep} characters of this tool result left out to fit the local model's context; read a narrower range if you need them ...]\n\n${tail ? text.slice(-tail) : ""}`;
}

/** Messages in Ollama's shape; with `contextTokens`, each tool result is capped to a share of that context. */
export function toOllamaMessages(messages: ProviderMessage[], contextTokens: number | null = null): Record<string, unknown>[] {
  const toolMax = contextTokens ? Math.max(2_000, Math.floor(contextTokens * TOOL_SHARE * TOOL_CHARS_PER_TOKEN)) : Infinity;
  const names = new Map<string, string>();
  return messages.map((m) => {
    if (m.role === "assistant" && m.toolCalls?.length) {
      for (const c of m.toolCalls) names.set(c.id, c.name);
      return {
        role: "assistant",
        content: m.content,
        tool_calls: m.toolCalls.map((c) => ({ function: { name: c.name, arguments: parseArgs(c.arguments) } })),
      };
    }
    if (m.role === "tool") {
      const name = m.toolCallId ? names.get(m.toolCallId) : undefined;
      return { role: "tool", content: capToolText(m.content, toolMax), ...(name ? { tool_name: name } : {}) };
    }
    if (m.role === "user" && m.images?.length) return { role: "user", content: m.content, images: m.images.map((i) => i.dataBase64) };
    return { role: m.role, content: m.content };
  });
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v };
  } catch {
    return {};
  }
}

/**
 * Reasoning this long with no answer is a spiral, not progress (about 3,000 tokens; Flint's normal reasoning is 200-500,
 * and it once wrote 7,000+ on a one-line question). The request is dropped and sent again with the answer forced.
 */
export const MAX_THINKING_CHARS = 12_000;

/** Most one request may write. At Flint's 50 tok/s that is about 5 minutes. */
export const MAX_OUTPUT_TOKENS = 16_384;
/** Most the forced answer after runaway reasoning may write: it has no guard of its own, and once wrote 74,770 tokens over 20 minutes. */
export const MAX_RETRY_TOKENS = 4_096;

/** Roughly what real prompts come to on these models; only for the status line. */
const CHARS_PER_TOKEN = 4.5;
/** Qwen's template error when no user message is left after Ollama truncated the prompt. */
const NO_USER_QUERY = /No user query found in messages/i;

export class Ollama {
  readonly hosts: OllamaHost[];
  readonly stats: Stats;
  private clients: Map<string, OllamaClient>;
  private tagCache = new Map<string, () => Promise<TagModel[]>>();
  private budget: () => Promise<Budget>;
  private serverEnv: () => Promise<ServerEnv>;
  private memory: () => Promise<MemoryNow | null>;
  private largestApps: () => Promise<AppMemory[]>;

  constructor(settings: Record<string, unknown>, opts: OllamaOptions = {}) {
    this.hosts = hostsFrom(settings);
    const fetchImpl = withUserAgent(opts.fetchImpl ?? globalThis.fetch);
    this.clients = new Map(this.hosts.map((h) => [h.id, new OllamaClient(h, fetchImpl)]));
    for (const h of this.hosts) this.tagCache.set(h.id, cached(() => this.client(h).tags(), 5_000));
    const home = typeof settings.homeDir === "string" && settings.homeDir ? settings.homeDir : null;
    this.stats = new Stats(opts.statePath !== undefined ? opts.statePath : home ? join(home, "model-ollama", "state.json") : null);
    this.budget = cached(opts.budget ?? (() => localBudget()), 60_000);
    this.serverEnv = cached(opts.serverEnv ?? (() => localServerEnv()), 60_000);
    this.memory = opts.memory ?? (() => memoryNow());
    this.largestApps = opts.largestApps ?? (() => largestApps());
    this.fetchImpl = fetchImpl;
  }

  private fetchImpl: typeof fetch;
  private client(h: OllamaHost): OllamaClient { return this.clients.get(h.id)!; }
  private envOf(h: OllamaHost): Promise<ServerEnv> {
    return h.local ? this.serverEnv() : Promise.resolve({ kvCacheType: "f16", maxLoaded: null, contextLength: null });
  }

  /** Completion-capable models on a host, with their /api/show facts. */
  private async discover(h: OllamaHost): Promise<Discovered[]> {
    const tags = await this.tagCache.get(h.id)!();
    const shown = await Promise.all(tags.map(async (tag) => ({ tag, show: await this.client(h).show(tag).catch(() => null) })));
    return shown.filter((d): d is Discovered => !!d.show && completes(d.show));
  }

  /**
   * The context Ollama loads a model with when Apollo sends no `num_ctx`: the Modelfile's, else the server's
   * OLLAMA_CONTEXT_LENGTH, else (unknown server setting) the model's trained maximum.
   */
  private contextOf(show: ShowInfo, env: ServerEnv): number | null {
    return show.numCtx ?? env.contextLength ?? show.maxContext;
  }

  /** Remembers resident sizes from /api/ps, keyed by the context each model was loaded with. */
  private observe(h: OllamaHost, ps: PsModel[]): void {
    for (const p of ps) {
      if (p.contextLength) this.stats.recordResident(h.id, p.name, p.digest, { sizeBytes: p.sizeBytes, vramBytes: p.vramBytes, contextLength: p.contextLength });
    }
  }

  async listModels(): Promise<ModelInfo[]> {
    const out: ModelInfo[] = [];
    const errors: string[] = [];
    await Promise.all(this.hosts.map(async (h) => {
      try {
        const [found, env] = await Promise.all([this.discover(h), this.envOf(h)]);
        for (const { tag, show } of found) {
          const thinking = has(show, "thinking");
          out.push({
            id: modelId(h, tag.name),
            provider: PROVIDER,
            displayName: `${tag.name.replace(/:latest$/, "")}${h.local ? "" : ` on ${h.name}`}`,
            contextWindow: this.contextOf(show, env),
            // Ollama reports capabilities, so text-only is known rather than assumed.
            ...(show.capabilities ? { inputModalities: has(show, "vision") ? ["text", "image"] : ["text"] } : {}),
            // Ollama's `think` is on/off for these models: Auto leaves it on, Off turns it off.
            ...(thinking ? { thinkingLevels: ["none"] as ModelInfo["thinkingLevels"] } : {}),
          });
        }
      } catch (e) {
        errors.push((e as Error).message);
      }
    }));
    // Every host failing is an error the owner sees; one of several failing just hides its models.
    if (!out.length && errors.length) throw new Error(errors[0]);
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  private async meta(h: OllamaHost, name: string): Promise<{ tag: TagModel | null; show: ShowInfo | null }> {
    try {
      const tag = (await this.tagCache.get(h.id)!()).find((t) => t.name === name) ?? null;
      return { tag, show: tag ? await this.client(h).show(tag) : null };
    } catch {
      return { tag: null, show: null };
    }
  }

  /** Takes a model out of memory now instead of at its keep-alive; a model that is not loaded is no error. */
  async unload(model: string): Promise<{ ok: true }> {
    const target = parseModelId(this.hosts, model);
    if (!target) throw new Error(`${model.slice(0, 120)} is not an Ollama model Apollo knows`);
    await this.fetchImpl(`${target.host.baseUrl}/api/generate`, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: target.name, keep_alive: 0 }) });
    return { ok: true };
  }

  async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    yield* this.chat(req, null);
  }

  /** One /api/chat request; `spent` is set on the retry after runaway reasoning, with the tokens the first try used. */
  private async *chat(req: ProviderRequest, spent: number | null): AsyncGenerator<ProviderEvent> {
    const answerNow = spent !== null;
    const signal = req.signal;
    const target = parseModelId(this.hosts, req.model);
    if (!target) {
      yield { type: "error", message: `Model ${req.model.slice(0, 120)} is not an Ollama model Apollo knows.`, retryable: false };
      return;
    }
    const { host, name } = target;
    const { tag, show } = await this.meta(host, name);
    const hasImages = req.messages.some((m) => m.role === "user" && m.images?.length);
    if (hasImages && show?.capabilities && !has(show, "vision")) {
      yield { type: "error", message: `${name} on Ollama does not accept images.`, retryable: false, code: "image_input_unsupported" };
      return;
    }
    const env = await this.envOf(host).catch(() => null);
    const ctx = show && env ? this.contextOf(show, env) : null;
    const messages = toOllamaMessages(req.messages, ctx);
    // `think: false` does not stop a model that writes its own <think> block; an empty one does (Flint: 0.3 s, tools still work).
    if (answerNow) messages.push(show?.thinkTags ? { role: "assistant", content: "<think>\n\n</think>\n\n" } : { role: "user", content: "Stop deliberating. Answer now, or make your next tool call." });
    const body: Record<string, unknown> = { model: name, messages, stream: true };
    // A model without the tools capability makes Ollama refuse the whole request; it chats without them instead.
    if (req.tools.length && (!show?.capabilities || has(show, "tools"))) {
      body.tools = req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } }));
    }
    if (show && has(show, "thinking")) body.think = !answerNow && req.reasoningEffort !== "none";
    const options: Record<string, unknown> = {};
    // Always bounded: Ollama has one slot shared with every other app on this machine, and an unbounded request holds it.
    options.num_predict = Math.min(req.maxTokens ?? MAX_OUTPUT_TOKENS, answerNow ? MAX_RETRY_TOKENS : MAX_OUTPUT_TOKENS);
    if (req.temperature !== undefined) options.temperature = req.temperature;
    body.options = options;

    // Only a chat's own request: a side request reads no status, and Ollama sends nothing until the prompt is read.
    const chatRequest = !!req.cacheKey && !answerNow;
    // Only this computer's memory can be read here, and a model on another computer does not squeeze it.
    const memory = host.local ? await this.memory().catch(() => null) : null;
    const loaded = chatRequest || memory ? await this.client(host).ps().then((ps) => ps.some((p) => p.name === name), () => true) : true;
    if (memory && tag) {
      const needBytes = (ctx ? this.stats.resident(host.id, name, tag.digest, ctx)?.sizeBytes : null) ?? tag.sizeBytes + (ctx && show && env ? kvCacheBytes(show.kv, ctx, env.kvCacheType) ?? 0 : 0);
      const advice = memoryAdvice(memory, needBytes, loaded, tag.runner);
      // Any request would load it, a side request too. Not retryable: the same request fails again until memory is
      // freed, so no fallback model takes over and nothing resends it on its own.
      if (advice.refuse) {
        const apps = await this.largestApps().catch(() => []);
        yield { type: "error", message: refusalText(name.replace(/:latest$/, ""), advice.realNeedBytes, memory, apps), retryable: false };
        return;
      }
      if (advice.unloadSoon) body.keep_alive = TIGHT_KEEP_ALIVE;
    }
    if (chatRequest) {
      const reading = `~${Math.max(1, Math.round(JSON.stringify(body).length / CHARS_PER_TOKEN / 1000))}K tokens`;
      yield { type: "status", text: loaded ? `Reading prompt (${reading})` : `Loading ${name.replace(/:latest$/, "")}, then reading ${reading}` };
    }

    let res: Response;
    try {
      res = await this.fetchImpl(`${host.baseUrl}/api/chat`, { method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
    } catch (err) {
      if (signal?.aborted) yield { type: "error", message: "aborted", retryable: false };
      else yield { type: "error", message: unreachable(host, err).message, retryable: true };
      return;
    }
    if (!res.ok) {
      const text = await errorBody(res);
      // The template's "No user query" means Ollama cut an over-long prompt and lost the user's message: an overflow, so
      // the agent compacts instead of failing the turn (agent.ts PROMPT_OVERFLOW matches this wording).
      const message = res.status === 404 ? `Ollama has no model ${name}${text ? ` (${text})` : ""}. Pull it with \`ollama pull ${name}\` or pick another model.` : NO_USER_QUERY.test(text) ? `Ollama: the prompt is longer than the context length${ctx ? ` (${ctx} tokens)` : ""}, so the chat template lost the user's message (HTTP ${res.status})` : `Ollama HTTP ${res.status}${text ? `: ${text}` : ""}`;
      yield { type: "error", message, retryable: res.status >= 500 };
      return;
    }
    if (!res.body) {
      yield { type: "error", message: "Ollama response has no body", retryable: true };
      return;
    }

    let calls = 0;
    let doneReason: string | null = null;
    let usage: Usage | null = null;
    let sawDone = false;
    let thinkingChars = 0;
    let thinkingChunks = 0;
    let answered = false;
    let runaway = false;
    let held = "";

    const handle = function* (this: Ollama, line: string): Generator<ProviderEvent, ProviderEvent | null> {
      let chunk: Record<string, any>;
      try {
        chunk = JSON.parse(line);
      } catch {
        return { type: "error", message: "Ollama sent a malformed stream line", retryable: false };
      }
      if (typeof chunk.error === "string") return { type: "error", message: `Ollama: ${chunk.error.slice(0, 1000)}`, retryable: false };
      const msg = chunk.message ?? {};
      if (typeof msg.thinking === "string" && msg.thinking) {
        yield { type: "reasoning", text: msg.thinking };
        thinkingChars += msg.thinking.length;
        thinkingChunks++;
      }
      if (typeof msg.content === "string" && msg.content) {
        answered = true;
        // The retry can leave template fragments before a tool call, so its text waits until there is no call.
        if (answerNow) held += msg.content;
        else yield { type: "text", text: msg.content };
      }
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        const fn = tc?.function ?? {};
        if (typeof fn.name !== "string" || !fn.name) continue;
        const args = typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        yield { type: "tool_call", id: typeof tc.id === "string" && tc.id ? tc.id : `call_${randomUUID()}`, name: fn.name, arguments: args };
        calls++;
        answered = true;
      }
      if (!answerNow && !answered && chunk.done !== true && thinkingChars > MAX_THINKING_CHARS) {
        runaway = true;
        return null;
      }
      if (chunk.done === true) {
        sawDone = true;
        doneReason = typeof chunk.done_reason === "string" ? chunk.done_reason : null;
        usage = {
          inputTokens: typeof chunk.prompt_eval_count === "number" ? chunk.prompt_eval_count : 0,
          outputTokens: (typeof chunk.eval_count === "number" ? chunk.eval_count : 0) + (spent ?? 0),
          cacheReadTokens: 0,
          ...(ctx ? { contextWindow: ctx } : {}),
        };
        if (typeof chunk.eval_count === "number" && typeof chunk.eval_duration === "number" && chunk.eval_count > 0 && chunk.eval_duration > 0) {
          this.stats.recordSpeed(host.id, name, chunk.eval_count / (chunk.eval_duration / 1e9));
        }
      }
      return null;
    }.bind(this);

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      read: for (;;) {
        signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const stop = yield* handle(line);
          if (stop) {
            yield stop;
            return;
          }
          if (runaway) break read;
        }
        if (buf.length > MAX_LINE_CHARS) {
          yield { type: "error", message: "Ollama stream line exceeds 1 MiB", retryable: false };
          return;
        }
      }
      if (buf.trim()) {
        const stop = yield* handle(buf.trim());
        if (stop) {
          yield stop;
          return;
        }
      }
    } catch (err) {
      if (signal?.aborted) yield { type: "error", message: "aborted", retryable: false };
      else yield { type: "error", message: `Ollama stream failed: ${(err as Error).message}`, retryable: true };
      return;
    } finally {
      await reader.cancel().catch(() => {});
    }
    if (runaway) {
      // Ollama drops the request when the connection closes, so the retry takes its one slot with the prompt still cached.
      yield { type: "status", text: "Thinking ran long, answering now" };
      yield* this.chat(req, thinkingChunks);
      return;
    }
    if (!sawDone) {
      yield { type: "error", message: "Ollama stream ended before it finished", retryable: true };
      return;
    }
    if (held && !calls) yield { type: "text", text: held.replace(/<\/?think>/g, "").trimStart() };
    if (answerNow && !calls && doneReason === "length") {
      if (usage) yield { type: "usage", usage };
      yield { type: "error", message: `${name} did not finish: its reasoning ran away and the forced answer hit the ${MAX_RETRY_TOKENS.toLocaleString("en-US")}-token limit.`, retryable: false };
      return;
    }
    // The model is resident now: remember what it really takes, for the next fit check.
    void this.client(host).ps().then((ps) => this.observe(host, ps), () => {});
    yield { type: "done", finishReason: doneReason === "length" ? "length" : calls ? "tool_calls" : "stop", usage };
  }

  /** The `local/models` RPC: every host's models with sizes, speed, loaded state and memory fit. */
  async localModels(): Promise<LocalModelsResult> {
    const reports = await Promise.all(this.hosts.map((h) => this.hostModels(h)));
    const hosts = reports.map((r) => r.host);
    return { host: hosts[0]!, hosts, models: reports.flatMap((r) => r.models) };
  }

  private async hostModels(h: OllamaHost): Promise<{ host: LocalHostReport; models: LocalModelReport[] }> {
    const env = await this.envOf(h);
    const budget: Budget | null = h.local ? await this.budget() : h.budgetBytes ? { budgetBytes: h.budgetBytes, budgetSource: "settings", totalRamBytes: null } : null;
    const host: LocalHostReport = {
      id: h.id, name: h.name, baseUrl: h.baseUrl, reachable: true, error: null,
      budgetBytes: budget?.budgetBytes ?? null, budgetSource: budget?.budgetSource ?? null, totalRamBytes: budget?.totalRamBytes ?? null,
      loadedBytes: 0, kvCacheType: env.kvCacheType, maxLoaded: env.maxLoaded,
    };
    let found: Discovered[];
    let ps: PsModel[];
    try {
      [found, ps] = await Promise.all([this.discover(h), this.client(h).ps()]);
    } catch (e) {
      return { host: { ...host, reachable: false, error: (e as Error).message }, models: [] };
    }
    this.observe(h, ps);
    host.loadedBytes = ps.reduce((s, p) => s + p.sizeBytes, 0);
    const loaded = ps.map((p) => ({ name: p.name, sizeBytes: p.sizeBytes, expiresAt: p.expiresAt }));
    const models = found.map(({ tag, show }): LocalModelReport => {
      const ctx = this.contextOf(show, env);
      const live = ps.find((p) => p.name === tag.name);
      // Loaded at another context (another client's num_ctx), Apollo's request reloads it at `ctx`: it fits as a new load.
      const ready = !!live && (!ctx || !live.contextLength || live.contextLength === ctx);
      let fit: FitResult | null = null;
      if (budget) {
        const remembered = ctx ? this.stats.resident(h.id, tag.name, tag.digest, ctx) : null;
        const measured = ready ? live!.sizeBytes : remembered?.sizeBytes ?? null;
        const need = measured ?? tag.sizeBytes + (ctx ? kvCacheBytes(show.kv, ctx, env.kvCacheType) ?? 0 : 0);
        const others = ready ? loaded : loaded.filter((m) => m.name !== tag.name);
        fit = fitOf({ name: tag.name, needBytes: need, measured: measured !== null, budgetBytes: budget.budgetBytes, loaded: others, maxLoaded: env.maxLoaded });
      }
      return {
        id: modelId(h, tag.name), host: h.id, name: tag.name, family: tag.family, parameterSize: tag.parameterSize, quantization: tag.quantization,
        sizeBytes: tag.sizeBytes, contextLength: ctx, maxContextLength: show.maxContext, capabilities: show.capabilities ?? [],
        loaded: live ? { sizeBytes: live.sizeBytes, vramBytes: live.vramBytes, contextLength: live.contextLength, expiresAt: live.expiresAt } : null,
        speed: this.stats.speed(h.id, tag.name), fit,
      };
    });
    return { host, models };
  }

  provider(): Provider {
    return { listModels: () => this.listModels(), stream: (req) => this.stream(req) };
  }
}

export { OllamaError };
