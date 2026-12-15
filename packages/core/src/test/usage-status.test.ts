import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { PluginHandle, Provider, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { JsonRpcResponse, Thread, UsageReport, UsageStatus_v1 } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import { AttachmentStore } from "../attachments.js";
import { loadConfig } from "../config.js";
import { Connections } from "../connections.js";
import { PluginRegistry } from "../plugins.js";
import { startServer } from "../rpc.js";
import { Store } from "../store.js";
import { meteredProvider, parseLimitResetAt, parseQuotaLimit } from "../usage-meter.js";
import { readUsageStatus } from "../usage-status.js";

function makePlugin(
  id: string,
  providers: string[],
  callRpc: PluginHandle["callRpc"],
  provider: Provider | null = null,
): PluginHandle {
  return {
    manifest: { id, version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers, tools: [] } },
    state: "active",
    error: null,
    provider,
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "ok" }),
    callRpc,
    stop: async () => {},
  };
}

function makeReport(over: Partial<UsageReport> & { provider: string }): UsageReport {
  return {
    account: "hidden@example.com",
    plan: "Pro",
    windows: [{ id: "session", label: "5-hour", usedFraction: 0.4, status: "ok", resetsAt: 1_800_000_000_000 }],
    resets: [
      { id: "extra", label: "Extra credits", usable: 2, saved: 5 },
      { id: "empty", label: "Empty reset", usable: 0, saved: 3 },
    ],
    balance: { usd: 12.5, label: "$12.50" },
    fetchedAt: 1_799_999_000_000,
    error: null,
    status: "ok",
    ...over,
  };
}

test("parseLimitResetAt and parseQuotaLimit handle ISO, prose, and unknown messages", () => {
  const iso = parseQuotaLimit("You've hit your limit (resets 2026-11-16T09:00:00.000Z)");
  assert.deepEqual(iso, { limitKind: "quota", limitResetAt: "2026-11-16T09:00:00.000Z" });

  // 4:09 PM CST (22:09 UTC) on Nov 15 -> 3am CST is tomorrow (Nov 16 09:00 UTC)
  const after3am = Date.parse("2026-11-15T22:09:00.000Z");
  assert.deepEqual(
    parseQuotaLimit("You've hit your limit · resets 3am (America/Chicago)", { now: after3am }),
    { limitKind: "quota", limitResetAt: "2026-11-16T09:00:00.000Z" },
  );

  // 1:00 AM CST (07:00 UTC) on Nov 15 -> 3am CST is today (Nov 15 09:00 UTC)
  const before3am = Date.parse("2026-11-15T07:00:00.000Z");
  assert.deepEqual(
    parseQuotaLimit("You've hit your limit · resets 3am (America/Chicago)", { now: before3am }),
    { limitKind: "quota", limitResetAt: "2026-11-15T09:00:00.000Z" },
  );

  assert.deepEqual(parseQuotaLimit("You've hit your usage limit."), { limitKind: "quota", limitResetAt: null });
  assert.deepEqual(parseQuotaLimit("Custom refusal", { code: "usage_limit" }), { limitKind: "quota", limitResetAt: null });
  assert.deepEqual(parseQuotaLimit("HTTP 500 Internal Server Error"), { limitKind: null, limitResetAt: null });
  assert.deepEqual(parseQuotaLimit("401 Unauthorized"), { limitKind: null, limitResetAt: null });
  assert.equal(parseLimitResetAt("ECONNRESET"), null);
});

test("migration adds limit_reset_at and limit_kind to an existing usage_ledger_v1 database", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-limit-mig-"));
  const dbPath = join(dir, "apollo.db");
  try {
    const first = new Store(dbPath);
    first.recordUsage({
      id: "legacy-1",
      threadId: null,
      source: "compaction",
      model: "claude/opus",
      startedAt: "2026-11-15T10:00:00.000Z",
      endedAt: "2026-11-15T10:00:05.000Z",
      error: "provider error",
    });
    first.close();

    // Recreate usage_ledger_v1 without limit_reset_at / limit_kind to simulate a pre-migration DB.
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE old_ledger AS SELECT id, thread_id, source, model, provider, started_at, ended_at,
        input_tokens, output_tokens, cache_read_tokens, cost_usd, tool_calls, error, model_calls,
        cache_write_tokens, reasoning_tokens, upstream_models, api_estimate_usd, api_estimate_cards, api_estimate_gap
      FROM usage_ledger_v1;
      DROP TABLE usage_ledger_v1;
      ALTER TABLE old_ledger RENAME TO usage_ledger_v1;
    `);
    raw.close();

    const upgraded = new Store(dbPath);
    const cols = (upgraded.db.prepare("PRAGMA table_info(usage_ledger_v1)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("limit_reset_at"));
    assert.ok(cols.includes("limit_kind"));
    const row = upgraded.db.prepare("SELECT limit_reset_at, limit_kind FROM usage_ledger_v1 WHERE id = 'legacy-1'").get() as {
      limit_reset_at: string | null;
      limit_kind: string | null;
    };
    assert.deepEqual({ ...row }, { limit_reset_at: null, limit_kind: null });
    upgraded.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("side requests and chat turns store sanitised errors and structured quota resets, surfaced by usage/status", async () => {
  const store = new Store(":memory:");
  const at = new Date().toISOString();
  store.appendEvent({
    type: "thread/created",
    thread: {
      id: "t1",
      title: "Chat",
      projectRoot: null,
      projectLabel: null,
      connectionId: "local",
      model: "claude/opus",
      mode: "normal",
      autonomy: "low",
      status: "idle",
      createdAt: at,
      updatedAt: at,
      usage: null,
    },
  });

  // 1) Side request (image_description) with Bearer token and ISO reset
  const sideProvider: Provider = {
    listModels: async () => [],
    async *stream() {
      yield {
        type: "error",
        message: "HTTP 429: usage limit reached (resets 2026-11-16T09:00:00.000Z) Bearer super-secret-token",
        retryable: false,
        code: "usage_limit",
      };
    },
  };
  for await (const _ of meteredProvider(sideProvider, store, { threadId: "t1", source: "image_description" }).stream({
    model: "claude/opus",
    messages: [],
    tools: [],
  })) void _;

  // 2) Chat turn failing with prose reset
  const chatProvider: Provider = {
    listModels: async () => [{ id: "codex/gpt-5", name: "GPT-5", provider: "codex", contextWindow: 128_000 }],
    async *stream() {
      yield {
        type: "error",
        message: "You've hit your limit · resets 2026-11-16T12:00:00.000Z",
        retryable: false,
        code: "usage_limit",
      };
    },
  };
  const plugins = new PluginRegistry();
  plugins.add(makePlugin("codex-agent", ["codex"], async (m) => {
    if (m === "usage") throw new Error("unknown rpc: usage");
    return null;
  }, chatProvider));
  const runner = {
    home: async () => "/tmp",
    stat: async () => ({ kind: "dir" as const, size: 0 }),
    readFile: async () => ({ text: "", truncated: false }),
    listDir: async () => [],
  } as unknown as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  store.updateThread("t1", { model: "codex/gpt-5" });
  agent.prompt("t1", "hi");
  await agent.whenIdle("t1");

  const ledgerRows = store.db.prepare(
    "SELECT source, provider, error, limit_kind, limit_reset_at FROM usage_ledger_v1 ORDER BY source",
  ).all() as Array<{ source: string; provider: string; error: string; limit_kind: string | null; limit_reset_at: string | null }>;
  assert.equal(ledgerRows.length, 2);
  const chatRow = ledgerRows.find((r) => r.source === "chat")!;
  const sideRow = ledgerRows.find((r) => r.source === "image_description")!;
  assert.equal(chatRow.limit_kind, "quota");
  assert.equal(chatRow.limit_reset_at, "2026-11-16T12:00:00.000Z");
  assert.equal(sideRow.limit_kind, "quota");
  assert.equal(sideRow.limit_reset_at, "2026-11-16T09:00:00.000Z");
  assert.ok(!sideRow.error.includes("super-secret-token"), "Bearer secret stripped");

  const status = await readUsageStatus(plugins, store);
  const quotaLimits = status.limits.filter((l) => l.kind === "quota");
  assert.equal(quotaLimits.length, 2);
  assert.equal(quotaLimits.find((l) => l.provider === "codex")?.resetsAt, Date.parse("2026-11-16T12:00:00.000Z"));
  assert.equal(quotaLimits.find((l) => l.provider === "claude")?.resetsAt, Date.parse("2026-11-16T09:00:00.000Z"));

  await agent.shutdown();
  store.close();
});

test("readUsageStatus queries plugins in parallel, skips unsupported, caches 60s, dedupes concurrent calls, and respects refresh", async () => {
  const store = new Store(":memory:");
  const plugins = new PluginRegistry();
  let claudeCalls = 0;
  let openrouterCalls = 0;

  plugins.add(makePlugin("claude-agent", ["claude"], async (method) => {
    if (method === "usage/accounts") throw new Error("unknown rpc: usage/accounts");
    if (method === "usage") {
      claudeCalls++;
      await new Promise((r) => setTimeout(r, 15));
      return makeReport({ provider: "claude", plan: "Max" });
    }
    throw new Error(`unknown rpc: ${method}`);
  }));

  plugins.add(makePlugin("model-openrouter", ["openrouter", "opencode"], async (method, params) => {
    if (method === "usage/accounts") {
      return {
        accounts: [
          { id: "openrouter", name: "OpenRouter", params: { provider: "openrouter" }, plan: "pay-as-you-go", usage: "supported" },
          { id: "opencode", name: "OpenCode", params: { provider: "opencode" }, plan: "pay-as-you-go", usage: "unsupported" },
        ],
      };
    }
    if (method === "usage") {
      openrouterCalls++;
      const p = (params as { provider?: string })?.provider;
      return makeReport({
        provider: p ?? "openrouter",
        plan: "pay-as-you-go",
        windows: [],
        resets: [],
        balance: { usd: 42, label: "$42.00" },
        error: null,
      });
    }
    throw new Error(`unknown rpc: ${method}`);
  }));

  plugins.add(makePlugin("cursor-agent", ["cursor"], async (method) => {
    throw new Error(`unknown rpc: ${method}`);
  }));

  plugins.add(makePlugin("unsupported-plugin", ["legacy"], async () => ({
    provider: "legacy",
    account: null,
    plan: null,
    windows: [],
    resets: [],
    balance: null,
    fetchedAt: Date.now(),
    error: null,
    status: "unsupported",
  })));

  plugins.add(makePlugin("slow-plugin", ["slow"], async () => {
    await new Promise((r) => setTimeout(r, 200));
    return makeReport({ provider: "slow" });
  }));

  let fakeNow = 1_800_000_000_000;
  const now = () => fakeNow;

  // Concurrent calls share a single refresh
  const [first, second] = await Promise.all([
    readUsageStatus(plugins, store, { timeoutMs: 40, now }),
    readUsageStatus(plugins, store, { timeoutMs: 40, now }),
  ]);
  assert.equal(claudeCalls, 1, "concurrent callers share one fetch");
  assert.equal(openrouterCalls, 1);
  assert.equal(first.fetchedAt, fakeNow);
  assert.deepEqual(first.providers.map((p) => p.provider), ["claude", "openrouter", "slow"]);
  const claude = first.providers.find((p) => p.provider === "claude")!;
  assert.deepEqual(claude.resets, [{ id: "extra", label: "Extra credits", usable: 2 }], "only usable > 0 resets kept");
  assert.ok(!JSON.stringify(first).includes("hidden@example.com"), "account email is not exposed");
  const slow = first.providers.find((p) => p.provider === "slow")!;
  assert.match(slow.error ?? "", /timed out/);
  assert.deepEqual(slow.windows, []);
  assert.equal(second.fetchedAt, first.fetchedAt);

  // Add a fresh ledger row while provider cache is still warm
  store.recordUsage({
    id: "r-new",
    threadId: null,
    source: "title",
    model: "claude/haiku",
    startedAt: new Date(fakeNow - 1000).toISOString(),
    endedAt: new Date(fakeNow).toISOString(),
    inputTokens: 100,
    outputTokens: null, // unreported stays 0, never estimated
    costUsd: 0.02,
    error: "401 Unauthorized: Bearer my-secret-token",
  });
  store.recordUsage({
    id: "r-dup1",
    threadId: null,
    source: "btw",
    model: "openrouter/gpt",
    startedAt: new Date(fakeNow - 500).toISOString(),
    endedAt: new Date(fakeNow - 500).toISOString(),
    error: "HTTP 502 bad gateway",
  });
  store.recordUsage({
    id: "r-dup2",
    threadId: null,
    source: "btw",
    model: "openrouter/gpt",
    startedAt: new Date(fakeNow - 400).toISOString(),
    endedAt: new Date(fakeNow - 400).toISOString(),
    error: "HTTP 502 bad gateway",
  });
  store.recordUsage({
    id: "r-aborted",
    threadId: null,
    source: "chat",
    model: "claude/opus",
    startedAt: new Date(fakeNow - 300).toISOString(),
    endedAt: new Date(fakeNow - 300).toISOString(),
    error: "aborted",
  });
  store.recordUsage({
    id: "r-old-7d",
    threadId: null,
    source: "chat",
    model: "claude/opus",
    startedAt: new Date(fakeNow - 3 * 86_400_000).toISOString(),
    endedAt: new Date(fakeNow - 3 * 86_400_000).toISOString(),
    inputTokens: 500,
    outputTokens: 50,
    modelCalls: 3,
    costUsd: 0.5,
  });

  // Within 60s -> uses cached plugin reads, fresh ledger limits & spend
  fakeNow += 10_000;
  const cached = await readUsageStatus(plugins, store, { timeoutMs: 40, now });
  assert.equal(claudeCalls, 1, "cache served without new plugin call");
  assert.equal(cached.limits.length, 2, "deduped and excludes aborted and >24h");
  assert.equal(cached.limits[0]!.provider, "claude");
  assert.equal(cached.limits[0]!.kind, "auth");
  assert.ok(!cached.limits[0]!.message.includes("my-secret-token"));
  assert.equal(cached.limits[1]!.provider, "openrouter");
  assert.equal(cached.limits[1]!.kind, "error");
  const claude24h = cached.spend.find((s) => s.provider === "claude" && s.window === "24h")!;
  assert.deepEqual(claude24h, {
    provider: "claude",
    window: "24h",
    inputTokens: 100,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0.02,
    modelCalls: 0,
  });
  const claude7d = cached.spend.find((s) => s.provider === "claude" && s.window === "7d")!;
  assert.deepEqual(claude7d, {
    provider: "claude",
    window: "7d",
    inputTokens: 600,
    outputTokens: 50,
    cacheReadTokens: 0,
    costUsd: 0.52,
    modelCalls: 3,
  });

  // refresh: true bypasses the 60s cache
  const refreshed = await readUsageStatus(plugins, store, { refresh: true, timeoutMs: 40, now });
  assert.equal(claudeCalls, 2);
  assert.equal(refreshed.fetchedAt, fakeNow);

  store.close();
});

test("usage/status RPC is owner-only and usage_status tool works in chats and agent threads but not contained chats", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-usage-rpc-"));
  writeFileSync(join(home, "config.json"), JSON.stringify({ token: "owner-tok" }));
  const config = loadConfig(home);
  const store = new Store(":memory:");
  const attachments = new AttachmentStore(home, store.db);
  const plugins = new PluginRegistry();
  const connections = new Connections(store, plugins);
  const requests: ProviderRequest[] = [];
  let turn = 0;

  const provider: Provider = {
    listModels: async () => [{ id: "fake/one", name: "One", provider: "fake", contextWindow: 128_000 }],
    async *stream(req): AsyncIterable<ProviderEvent> {
      requests.push(req);
      const n = turn++;
      if (req.cacheKey === "main" && n === 0) {
        yield { type: "tool_call", id: "u1", name: "usage_status", arguments: "{}" };
        yield { type: "tool_call", id: "t1", name: "task", arguments: JSON.stringify({ role: "fast_scout", task: "Check usage_status" }) };
        yield { type: "done", finishReason: "tool_calls", usage: null };
        return;
      }
      if (req.cacheKey !== "main" && req.messages.every((m) => m.role !== "tool")) {
        yield { type: "tool_call", id: "u2", name: "usage_status", arguments: "{}" };
        yield { type: "done", finishReason: "tool_calls", usage: null };
        return;
      }
      yield { type: "text", text: "done" };
      yield { type: "done", finishReason: "stop", usage: null };
    },
  };
  plugins.add(makePlugin("fake", ["fake"], async (m) => {
    if (m === "usage") return makeReport({ provider: "fake" });
    throw new Error(`unknown rpc: ${m}`);
  }, provider));

  const runner = {
    home: async () => home,
    stat: async () => ({ kind: "dir" as const, size: 0 }),
    readFile: async () => ({ text: "", truncated: false }),
    listDir: async () => [],
  } as unknown as Runner;
  const agent = new Agent({
    store,
    plugins,
    runnerFor: () => runner,
    modelRoles: () => [{ name: "fast_scout", description: "scout", model: "fake/one", thinking: "auto" }],
  });
  const srv = await startServer({ store, plugins, connections, agent, config, serverVersion: "test", home, attachments }, "127.0.0.1", 0);

  const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/rpc`);
  await once(ws, "open");
  let nextId = 0;
  const pending = new Map<number, (r: JsonRpcResponse) => void>();
  ws.on("message", (d) => {
    const m = JSON.parse(String(d)) as JsonRpcResponse;
    if (typeof m.id === "number") pending.get(m.id)?.(m);
  });
  const raw = (method: string, params?: unknown) =>
    new Promise<JsonRpcResponse>((resolve) => {
      const id = ++nextId;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });

  try {
    const unauth = await raw("usage/status", {});
    assert.equal((unauth.error?.data as { code?: string } | undefined)?.code, "unauthorized", "requires owner hello first");

    const helloRes = await raw("hello", { protocolVersion: 1, token: "owner-tok" });
    assert.equal(helloRes.error, undefined);

    const badParam = await raw("usage/status", { refresh: "yes" });
    assert.equal((badParam.error?.data as { code?: string } | undefined)?.code, "invalid_params");

    const ok = await raw("usage/status", {});
    assert.equal(ok.error, undefined);
    const result = ok.result as UsageStatus_v1;
    assert.equal(result.providers[0]?.provider, "fake");

    // Ordinary chat + fast_scout subagent both offer and run usage_status
    const nowIso = new Date().toISOString();
    const mainThread: Thread = {
      id: "main",
      title: "Main",
      projectRoot: null,
      projectLabel: null,
      connectionId: "local",
      model: "fake/one",
      mode: "normal",
      autonomy: "high",
      status: "idle",
      createdAt: nowIso,
      updatedAt: nowIso,
      usage: null,
    };
    store.appendEvent({ type: "thread/created", thread: mainThread });
    agent.prompt("main", "check capacity");
    await agent.whenIdle("main");

    const mainTool = store.items("main").find((i) => i.kind === "tool_call" && i.name === "usage_status");
    assert.equal(mainTool?.kind === "tool_call" ? mainTool.status : null, "completed");
    const parsed = JSON.parse((mainTool as { output: string }).output) as UsageStatus_v1;
    assert.equal(parsed.providers[0]?.provider, "fake");

    const childReq = requests.find((r) => r.cacheKey !== "main");
    assert.ok(childReq?.tools.some((t) => t.name === "usage_status"), "agent thread receives usage_status");

    // Contained chat does not receive usage_status
    store.appendEvent({
      type: "thread/created",
      thread: { ...mainThread, id: "sec", contained_v1: { since: nowIso, on: true, approvals: "off" } },
    });
    agent.prompt("sec", "go");
    await agent.whenIdle("sec");
    const secReq = requests.find((r) => r.cacheKey === "sec")!;
    assert.ok(!secReq.tools.some((t) => t.name === "usage_status"), "contained chat hides usage_status");
  } finally {
    ws.close();
    await srv.close();
    await agent.shutdown();
    store.close();
    rmSync(home, { recursive: true, force: true });
  }
});
