import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { ModelInfo, UsageAccount, UsageReport } from "@apollo/protocol";
import type { Provider, ProviderEvent, ProviderRequest } from "@apollo/plugin-sdk";
import { withUserAgent } from "@apollo/plugin-sdk";
import { createProvider } from "./provider.js";
import { customUsage, hostRecipe } from "./custom-hosts.js";
import { within } from "./deadline.js";

interface Saved { id: string; name: string; baseUrl: string; modelIds: string[]; apiKey: string }
const record = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
function url(v: unknown): string {
  if (typeof v !== "string" || !URL.canParse(v)) throw new Error("Enter an http(s) base URL.");
  const u = new URL(v);
  if (!["https:", "http:"].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw new Error("Base URL must use http(s) without credentials, query or fragment.");
  return u.href.replace(/\/+$/, "");
}
function key(v: unknown): string {
  if (typeof v !== "string" || v.length > 4096 || /[\r\n\x00-\x1f\x7f]/.test(v)) throw new Error("Invalid API key.");
  return v.trim();
}
function ids(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > 500 || v.some(x => typeof x !== "string" || !x.trim() || x.length > 512 || /[\x00-\x1f\x7f]/.test(x))) throw new Error("Enter a list of exact model IDs.");
  return [...new Set((v as string[]).map(x => x.trim()))];
}

export class Connections {
  private entries: Saved[] = [];
  private readonly file: string;
  constructor(settings: Record<string, unknown>, secrets: Record<string, string>, private readonly fetchImpl: typeof fetch = globalThis.fetch) {
    this.fetchImpl = withUserAgent(fetchImpl);
    const home = resolve(typeof settings.homeDir === "string" ? settings.homeDir : process.env.APOLLO_HOME || join(homedir(), ".apollo"));
    this.file = join(home, "secrets", "model-litellm", "connections.json");
    try {
      const data = JSON.parse(readFileSync(this.file, "utf8"));
      if (data.version !== 1 || !Array.isArray(data.connections)) throw new Error("Invalid connection store");
      this.entries = data.connections.map((raw: unknown) => {
        const e = record(raw);
        if (typeof e.id !== "string" || !(e.id === "openai-compatible" || /^custom-[0-9a-f-]{36}$/.test(e.id)) || typeof e.name !== "string" || !e.name.trim() || e.name.length > 80) throw new Error("Invalid connection store");
        return { id: e.id, name: e.name, baseUrl: url(e.baseUrl), modelIds: ids(e.modelIds), apiKey: key(e.apiKey) };
      });
      if (new Set(this.entries.map(e => e.id)).size !== this.entries.length) throw new Error("Duplicate connection IDs");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Custom API connection store could not be read.");
      if (typeof settings.compatBaseUrl === "string" && settings.compatBaseUrl) {
        let legacyKey = secrets.APOLLO_OPENAI_COMPATIBLE_API_KEY || "";
        try { legacyKey = readFileSync(join(home, "secrets", "model-openrouter", "openai-compatible.key"), "utf8").trim() || legacyKey; } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Legacy custom API key could not be read.");
        }
        this.entries.push({ id: "openai-compatible", name: typeof settings.compatName === "string" && settings.compatName.trim() ? settings.compatName.trim() : "OpenAI-compatible server", baseUrl: url(settings.compatBaseUrl), modelIds: [], apiKey: legacyKey });
      }
      this.persist();
    }
  }
  private persist() {
    const dir = join(this.file, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = this.file + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, connections: this.entries }), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  private find(p: unknown) {
    const e = this.entries.find(e => e.id === record(p).id);
    if (!e) throw new Error("Custom API connection does not exist.");
    return e;
  }
  private view(e: Saved) {
    return { id: e.id, name: e.name, baseUrl: e.baseUrl, modelIds: [...e.modelIds], hasKey: !!e.apiKey, format: "openai-chat-completions" as const, modelPrefix: e.id + "/" };
  }
  list() { return { connections: this.entries.map(e => this.view(e)) }; }
  save(input: unknown) {
    const p = record(input);
    const old = p.id === undefined ? undefined : this.find(p);
    if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 80) throw new Error("Enter a connection name (up to 80 characters).");
    const e: Saved = { id: old?.id ?? "custom-" + randomUUID(), name: p.name.trim(), baseUrl: url(p.baseUrl), modelIds: ids(p.modelIds), apiKey: p.apiKey === undefined ? old?.apiKey ?? "" : key(p.apiKey) };
    // A retained key must never silently move to another server.
    if (old && old.baseUrl !== e.baseUrl && old.apiKey && p.apiKey === undefined) throw new Error("Re-enter or clear the API key when changing the base URL.");
    const prev = this.entries;
    this.entries = old ? this.entries.map(x => x.id === e.id ? e : x) : [...this.entries, e];
    try { this.persist(); } catch (err) { this.entries = prev; throw err; }
    return this.view(e);
  }
  delete(input: unknown) {
    const e = this.find(input);
    const prev = this.entries;
    this.entries = this.entries.filter(x => x.id !== e.id);
    try { this.persist(); } catch (err) { this.entries = prev; throw err; }
    return { deleted: true };
  }
  authStatus() {
    const e = this.entries.find(e => e.id === "openai-compatible");
    return { phase: e ? e.apiKey ? "connected" : "signed_out" : "unavailable", account: null, flow: null, message: e ? null : "This custom API connection is no longer configured." };
  }
  async authKey(input: unknown) {
    const e = this.find({ id: "openai-compatible" });
    const candidate = key(record(input).key);
    if (!candidate) throw new Error("Enter an API key.");
    let res: Response;
    try {
      res = await this.fetchImpl(e.baseUrl + "/models", { headers: { authorization: "Bearer " + candidate }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch { throw new Error("Could not reach the model listing endpoint to check the key."); }
    await res.body?.cancel();
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? "Server refused this key." : "Model listing returned HTTP " + res.status + ".");
    this.save({ ...this.view(e), apiKey: candidate });
    return this.authStatus();
  }
  authLogout() {
    const e = this.entries.find(e => e.id === "openai-compatible");
    if (e) this.save({ ...this.view(e), apiKey: "" });
    return this.authStatus();
  }
  private provider(e: Saved): Provider {
    return createProvider({ baseUrl: e.baseUrl, exclude: "" }, { APOLLO_LITELLM_KEY: e.apiKey }, this.fetchImpl, { prefix: e.id });
  }
  private model(e: Saved, id: string): ModelInfo { return { id: e.id + "/" + id, provider: e.id, contextWindow: null, displayName: e.name + " · " + id, providerName: e.name }; }
  async discover(input: unknown) {
    const e = this.find(input);
    try {
      const models = await this.provider(e).listModels();
      return { models: models.map(m => ({ ...m, displayName: e.name + " · " + m.id.slice(e.id.length + 1), providerName: e.name })) };
    } catch { throw new Error("Could not discover models. Check the base URL and key, or enter model IDs manually."); }
  }
  async test(input: unknown) {
    const e = this.find(input);
    const base = { inferenceTested: false as const };
    try {
      const res = await this.fetchImpl(e.baseUrl + "/models", { headers: e.apiKey ? { authorization: "Bearer " + e.apiKey } : {}, redirect: "error", signal: AbortSignal.timeout(15_000) });
      const rejected = res.status === 401 || res.status === 403;
      if (!res.ok) { await res.body?.cancel(); return { ...base, ok: false, modelsReachable: false, authentication: rejected ? "rejected" : "unknown", message: rejected ? "Server rejected authentication." : "Model listing returned HTTP " + res.status + "." }; }
      const body = record(await res.json());
      const valid = Array.isArray(body.data);
      return { ...base, ok: valid, modelsReachable: valid, authentication: "unknown", message: valid ? "Model listing is reachable. This does not verify the key, inference, streaming or tool support." : "Response is not an OpenAI model list. Enter model IDs manually if discovery is unsupported." };
    } catch { return { ...base, ok: false, modelsReachable: false, authentication: "unknown", message: "Could not reach the model listing endpoint. Inference was not tested." }; }
  }
  /** Every saved connection, and whether `usage` can read its balance (only a host with a documented credits endpoint). Never a key. */
  usageAccounts(): { accounts: UsageAccount[] } {
    return { accounts: this.entries.map(e => ({ id: e.id, name: e.name, params: { provider: e.id }, plan: "pay-as-you-go" as const, usage: hostRecipe(e.baseUrl)?.creditsPath ? "supported" as const : "unsupported" as const })) };
  }
  /** `{ provider }`: that connection's balance as its own host reports it. */
  async usage(input: unknown): Promise<UsageReport> {
    const id = record(input).provider;
    const e = this.entries.find(e => e.id === id);
    if (!e) throw new Error("Custom API connection does not exist.");
    return customUsage(e, this.fetchImpl);
  }
  async listModels(): Promise<ModelInfo[]> {
    const lists = await Promise.all(this.entries.map(async e => {
      let discovered: ModelInfo[] = [];
      // A hung custom API keeps only its saved model ids this round; the others still list (deadline.ts).
      discovered = await within(this.discover({ id: e.id }).then((r) => r.models), []);
      const merged = new Map(discovered.map(m => [m.id, m]));
      for (const id of e.modelIds) if (!merged.has(e.id + "/" + id)) merged.set(e.id + "/" + id, this.model(e, id));
      return [...merged.values()];
    }));
    return lists.flat();
  }
  async *stream(req: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const e = this.entries.find(e => req.model.startsWith(e.id + "/"));
    if (!e) { yield { type: "error", message: "Custom API connection was removed or is unavailable.", retryable: false }; return; }
    for await (const event of this.provider(e).stream(req)) {
      if (event.type === "error") yield { ...event, message: e.apiKey ? event.message.replaceAll(e.apiKey, "[redacted]") : event.message };
      else yield event;
    }
  }
}
