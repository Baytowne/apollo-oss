// ctx.threads.onApproval / resolveApproval: approvals in plugin-owned threads reach the owning plugin, and only it can answer them.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner, ThreadApproval, ThreadApprovalResolved } from "@apollo/plugin-sdk";
import type { ApprovalRequestItem, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { exactAction, PluginThreads } from "../plugin-threads.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";

type Seen = ThreadApproval | ThreadApprovalResolved;

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "threads-plugin.js");
const tmp = mkdtempSync(join(tmpdir(), "apollo-threads-approvals-"));
const registries: PluginRegistry[] = [];
after(async () => {
  await Promise.all(registries.map((r) => r.stopAll()));
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function manifest(id: string, permissions: string[]): string {
  const file = join(tmp, `${id}-${n++}.json`);
  writeFileSync(file, JSON.stringify({ id, version: "0.1.0", protocolVersion: 1, server: fixture, permissions, contributes: {} }));
  return file;
}

const runner: Runner = {
  exec: async () => ({ exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false }),
  readFile: async () => ({ text: "", truncated: false }),
  writeFile: async () => {},
  stat: async () => null,
  listDir: async () => [],
  home: async () => "/home/u",
};

/** Every turn asks to run one exec-tier command (autonomy low: needs approval), then answers with what happened. */
function* pushScript(req: ProviderRequest): Iterable<ProviderEvent> {
  const last = req.messages.at(-1);
  if (last?.role === "tool") {
    yield { type: "text", text: `result: ${last.content}` };
    yield { type: "done", finishReason: "stop", usage: null };
    return;
  }
  yield { type: "tool_call", id: `c${req.messages.length}`, name: "bash", arguments: JSON.stringify({ command: "git push origin fix/trade-dupe" }) };
  yield { type: "done", finishReason: "tool_calls", usage: null };
}

async function setup(plugins: { id: string; permissions: string[] }[]) {
  const store = new Store(":memory:");
  const ran: string[] = [];
  const fake: PluginHandle = {
    manifest: {
      id: "fake",
      version: "0.1.0",
      protocolVersion: 1,
      server: "server.js",
      permissions: [],
      contributes: { providers: ["fake"], tools: [{ name: "bash", description: "run", tier: "exec", inputSchema: { type: "object" } }] },
    },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        yield* pushScript(req);
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async (_name, input) => (ran.push(JSON.stringify(input)), { output: "pushed" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const registry = new PluginRegistry();
  registries.push(registry);
  registry.add(fake);
  const agent = new Agent({ store, plugins: registry, runnerFor: () => runner });
  const newThread = (id: string, title: string, pinned = false): Thread => {
    const at = new Date().toISOString();
    const thread: Thread = {
      id,
      title,
      projectRoot: null,
      projectLabel: null,
      connectionId: "c1",
      model: "fake/test",
      mode: "normal",
      autonomy: "low",
      status: "idle",
      pinned,
      createdAt: at,
      updatedAt: at,
      usage: null,
    };
    store.appendEvent({ type: "thread/created", thread });
    return thread;
  };
  let made = 0;
  const threads = new PluginThreads({ store, agent, create: async (title, pinned) => newThread(`pt${++made}`, title, pinned) });
  await registry.start(
    plugins.map((p) => manifest(p.id, p.permissions)),
    { settings: () => ({}), disabled: [], env: process.env },
  );
  registry.serveThreads(threads);
  const plugin = (id: string) => registry.get(id) ?? assert.fail(`plugin ${id} not active: ${JSON.stringify(registry.summaries())}`);
  /** The next `approval/requested` event on `threadId`. */
  const nextRequest = (threadId: string) =>
    new Promise<ApprovalRequestItem>((resolve) => {
      const off = store.onEvent(({ event }) => {
        if (event.type === "approval/requested" && event.request.threadId === threadId) {
          off();
          resolve(event.request);
        }
      });
    });
  return { store, agent, threads, plugin, newThread, nextRequest, ran };
}

/** What the fixture plugin has seen on `threadId`, once it has seen at least `count` events. */
async function seen(p: PluginHandle, threadId: string, count: number): Promise<Seen[]> {
  for (let i = 0; i < 200; i++) {
    const got = (await p.callRpc("approvals", { threadId })) as Seen[];
    if (got.length >= count) return got;
    await new Promise((r) => setTimeout(r, 10));
  }
  return assert.fail(`plugin saw fewer than ${count} approval events on ${threadId}`);
}

const ensureHome = async (p: PluginHandle) => ((await p.callRpc("ensure", { key: "home", title: "Inbox", pinned: true })) as { threadId: string }).threadId;
const promptHome = (p: PluginHandle, threadId: string) => p.callRpc("prompt", { threadId, text: "push the fix", source: "imessage" }) as Promise<{ text: string }>;

test("exactAction: the command, the change as -/+ lines, or the input", () => {
  assert.equal(exactAction([{ type: "terminal", command: "git push", output: "", exitCode: null }]), "git push");
  assert.equal(exactAction([{ type: "diff", path: "a.ts", oldText: "x\ny", newText: "z" }]), "edit a.ts\n-x\n-y\n+z");
  assert.equal(exactAction([{ type: "diff", path: "new.md", oldText: "", newText: "hi" }]), "write new.md\n+hi");
  assert.equal(exactAction([{ type: "text", text: '{\n  "to": "x"\n}' }]), '{\n  "to": "x"\n}');
});

test("onApproval fires only for approvals in threads the plugin owns, with the exact action; others are refused", async () => {
  const { plugin, agent, newThread, nextRequest, store } = await setup([
    { id: "assistant", permissions: ["agent"] },
    { id: "other", permissions: ["agent"] },
    { id: "plain", permissions: ["network"] },
  ]);
  const a = plugin("assistant");
  const o = plugin("other");
  const home = await ensureHome(a);
  const otherHome = await ensureHome(o);
  await a.callRpc("watchApprovals", { threadId: home });
  await o.callRpc("watchApprovals", { threadId: otherHome });
  await assert.rejects(o.callRpc("watchApprovals", { threadId: home }), /plugin other does not own thread/);
  await assert.rejects(plugin("plain").callRpc("watchApprovals", { threadId: home }), /needs the "agent" permission/);

  // An app thread's approval and the other plugin's thread's reach nobody but their owner.
  const app = newThread("app-thread", "app");
  const appReq = nextRequest(app.id);
  agent.prompt(app.id, "push it");
  agent.resolveApproval(app.id, (await appReq).requestId, "deny");
  await agent.whenIdle(app.id);
  const otherReq = nextRequest(otherHome);
  const otherTurn = promptHome(o, otherHome);
  agent.resolveApproval(otherHome, (await otherReq).requestId, "deny");
  await otherTurn;

  // The assistant's own thread, in a turn its prompt started.
  const req = nextRequest(home);
  const turn = promptHome(a, home);
  const r = await req;
  const [ask] = await seen(a, home, 1);
  assert.deepEqual(ask, {
    requestId: r.requestId,
    turnId: r.turnId,
    title: "$ git push origin fix/trade-dupe",
    tool: "bash",
    exactAction: "git push origin fix/trade-dupe",
    expiresAt: r.expiresAt,
    origin: "plugin",
  });
  assert.equal(store.snapshot(home).pendingApprovals.length, 1, "the app still shows it");
  agent.resolveApproval(home, r.requestId, "deny");
  await turn;
  const events = await seen(a, home, 2);
  assert.deepEqual(events[1], { requestId: r.requestId, decision: "deny" }, "an answer from the app is reported too");
  assert.equal(events.length, 2, "nothing from the app thread or the other plugin's thread");
  assert.equal((await seen(o, otherHome, 2)).length, 2, "the other plugin saw only its own");

  // A turn started in the app on the home thread has origin "app"; after unwatch nothing more arrives.
  const appTurnReq = nextRequest(home);
  agent.prompt(home, "typed in the app");
  const r2 = await appTurnReq;
  assert.equal(((await seen(a, home, 3))[2] as ThreadApproval).origin, "app");
  agent.resolveApproval(home, r2.requestId, "deny");
  await agent.whenIdle(home);
  await seen(a, home, 4);
  await a.callRpc("unwatchApprovals", { threadId: home });
  const r3 = nextRequest(home);
  agent.prompt(home, "again");
  agent.resolveApproval(home, (await r3).requestId, "deny");
  await agent.whenIdle(home);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(((await a.callRpc("approvals", { threadId: home })) as Seen[]).length, 4, "nothing after unsubscribe");
});

test("resolveApproval: only the owning plugin, only a pending request of that thread, only allow_once or deny", async () => {
  const { plugin, threads, nextRequest, store, ran } = await setup([
    { id: "assistant", permissions: ["agent"] },
    { id: "other", permissions: ["agent"] },
    { id: "plain", permissions: ["network"] },
  ]);
  const a = plugin("assistant");
  const home = await ensureHome(a);
  const otherHome = await ensureHome(plugin("other"));
  const req = nextRequest(home);
  const turn = promptHome(a, home);
  const { requestId } = await req;

  await assert.rejects(plugin("other").callRpc("resolveApproval", { threadId: home, requestId, decision: "allow_once" }), /plugin other does not own thread/);
  await assert.rejects(plugin("plain").callRpc("resolveApproval", { threadId: home, requestId, decision: "allow_once" }), /needs the "agent" permission/);
  // Its own thread id does not reach another thread's request.
  await assert.rejects(plugin("other").callRpc("resolveApproval", { threadId: otherHome, requestId, decision: "allow_once" }), /approval request not found/);
  await assert.rejects(threads.resolveApproval("assistant", home, requestId, "allow_session" as "allow_once"), (e: RpcError) => e.code === "invalid_params");
  await assert.rejects(threads.resolveApproval("assistant", home, "", "allow_once"), (e: RpcError) => e.code === "invalid_params");
  assert.equal(store.snapshot(home).pendingApprovals.length, 1, "refused answers leave it pending");
  assert.deepEqual(ran, []);

  await a.callRpc("resolveApproval", { threadId: home, requestId, decision: "allow_once" });
  assert.equal((await turn).text, "result: pushed");
  assert.deepEqual(ran, [JSON.stringify({ command: "git push origin fix/trade-dupe" })]);
  await assert.rejects(a.callRpc("resolveApproval", { threadId: home, requestId, decision: "deny" }), /already resolved or expired/);
  assert.equal(store.threadEvents(home).filter((e) => e.event.type === "approval/resolved").length, 1);
});

test("app and text race: whichever answer comes first wins, the other is refused", async () => {
  const { plugin, agent, threads, nextRequest, ran } = await setup([{ id: "assistant", permissions: ["agent"] }]);
  const a = plugin("assistant");
  const home = await ensureHome(a);
  await a.callRpc("watchApprovals", { threadId: home });

  // App first: the plugin's later yes is refused and nothing runs.
  let req = nextRequest(home);
  let turn = promptHome(a, home);
  let { requestId } = await req;
  agent.resolveApproval(home, requestId, "deny", "no from the app");
  await assert.rejects(a.callRpc("resolveApproval", { threadId: home, requestId, decision: "allow_once" }), /already resolved or expired/);
  assert.match((await turn).text, /Denied by user/);
  assert.deepEqual(ran, []);

  // Text first: the app's later answer is refused, the plugin's allow stands.
  req = nextRequest(home);
  turn = promptHome(a, home);
  ({ requestId } = await req);
  await a.callRpc("resolveApproval", { threadId: home, requestId, decision: "allow_once" });
  assert.throws(() => agent.resolveApproval(home, requestId, "deny"), (e: RpcError) => e.code === "request_expired");
  assert.equal((await turn).text, "result: pushed");
  assert.equal(ran.length, 1);

  // Same tick, before the turn moves on: the plugin's deny lands first and the app's allow in the same tick loses.
  req = nextRequest(home);
  turn = promptHome(a, home);
  ({ requestId } = await req);
  const viaPlugin = threads.resolveApproval("assistant", home, requestId, "deny");
  assert.throws(() => agent.resolveApproval(home, requestId, "allow_once"), (e: RpcError) => e.code === "request_expired");
  await viaPlugin;
  assert.match((await turn).text, /Denied by user/);
  assert.equal(ran.length, 1, "the losing allow ran nothing");
  const decisions = (await seen(a, home, 6)).filter((e): e is ThreadApprovalResolved => "decision" in e).map((e) => e.decision);
  assert.deepEqual(decisions, ["deny", "allow_once", "deny"], "one resolution per request, the winner's");
});
