// Mobile history paging over the combined workflow tree: a windowed `thread/get` and the item-free catch-up replay keep
// what the integration added (a command_start script approval waiting on the owner, the job's durable outcome message
// keyed by its outbox key) where a paging client needs it, and paging back reassembles the exact full transcript.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandJobDriver, CommandJobRange, PluginHandle, ProviderEvent, ProviderRequest, ProviderToolResult, Runner } from "@apollo/plugin-sdk";
import type { Item, Thread, ThreadSnapshot, Turn, UserMessageItem } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { CommandJobs, outboxKey } from "../command-jobs.js";
import { PluginRegistry } from "../plugins.js";
import { snapshotWindow } from "../rpc.js";
import { Store } from "../store.js";

const done = (): ProviderEvent => ({ type: "done", finishReason: "stop", usage: null });
const live = (id: string, name: string, input: unknown): ProviderEvent => ({ type: "tool_request", id, name, arguments: JSON.stringify(input) });
const SCRIPT = { interpreter: "python", source: "print('render the long chat')\n", args: ["--frames", "3"] };

async function until(cond: () => boolean, what: string, step?: () => Promise<unknown>, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return;
    await step?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Every page, newest first, through `beforeTurnIndex_v1`, until `history_v1.complete`. */
function pageAll(store: Store, threadId: string, turnLimit: number): ThreadSnapshot[] {
  const pages = [store.snapshot(threadId, snapshotWindow({ threadId, turnLimit_v1: turnLimit }))];
  while (!pages.at(-1)!.history_v1!.complete) {
    const before = pages.at(-1)!.history_v1!.beforeTurnIndex!;
    pages.push(store.snapshot(threadId, snapshotWindow({ threadId, turnLimit_v1: turnLimit, beforeTurnIndex_v1: before })));
    assert.ok(pages.length < 50, "paging terminates");
  }
  return pages;
}

test("a long chat's latest page keeps a waiting command_start approval and the job's outcome; paging back is exact", { timeout: 20_000 }, async (t) => {
  // Fake connection: one job, alive until `finished`; no log bytes.
  let launched = 0;
  let finished = false;
  const driver: CommandJobDriver = {
    dialect: "posix",
    path: (dir, name) => `${dir}/${name}`,
    prepare: async (_r, id) => `/state/jobs/${id}`,
    launch: async () => { launched++; return { launcherPid: 7 }; },
    snapshot: async (_r, _dir, ranges: readonly CommandJobRange[] = []) => ({
      observation: { missing: false, pid: 8, alive: !finished, pidReused: false, identityChecked: true, exitCode: finished ? 0 : null, cancel: null, bytes: { stdout: 0, stderr: 0 } },
      chunks: ranges.map(() => Buffer.alloc(0)),
    }),
    cancel: async () => "terminated",
  };
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const results = new Map<string, (r: ProviderToolResult) => void>();
  const plugins = new PluginRegistry();
  const provider: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active", error: null, runnerProvider: null, memory: null,
    provider: {
      listModels: async () => [{ id: "fake/one", provider: "fake", contextWindow: null }],
      async *stream(req) {
        if (!req.cacheKey) { yield { type: "text", text: "side request" }; yield done(); return; }
        requests.push(req);
        const last = req.messages.at(-1);
        if (last?.role === "user" && last.content.includes("run the render")) {
          const got = new Promise<ProviderToolResult>((resolve) => results.set("s", resolve));
          yield live("s", "command_start", { script: SCRIPT });
          await got;
        }
        yield { type: "text", text: `answer ${requests.length}` };
        yield done();
      },
      toolResult: async (id, value) => { results.get(id)?.(value); return { delivered: true }; },
    },
    callTool: async () => { throw new Error("command tools must never reach a plugin"); },
    callRpc: async () => { throw new Error("no RPC"); },
    stop: async () => {},
  };
  plugins.add(provider);
  const runner = { home: async () => "/home/u", stat: async () => null, readFile: async () => ({ text: "", truncated: false }), listDir: async () => [], writeFile: async () => {} } as unknown as Runner;
  let agent!: Agent;
  const jobs = new CommandJobs({
    db: store.db, runnerFor: () => runner, driverFor: () => driver, pollMs: 0,
    onSettled: (job, text, key) => agent.deliverCommandOutcome(job, text, key),
    toolResultPersisted: (threadId, toolCallId) => agent.commandToolResultPersisted(threadId, toolCallId),
  });
  agent = new Agent({ store, plugins, runnerFor: () => runner, commandJobs: jobs, connectionIdentity: () => ({ id: "box", kind: "ssh", revision: "0123456789abcdef", shell: "sh" }) });
  agent.deliverReadyResults();
  t.after(async () => { jobs.close(); await agent.shutdown(); store.close(); });
  const at = new Date().toISOString();
  const thread: Thread = { id: "t", title: "long", projectRoot: null, projectLabel: null, connectionId: "box", model: "fake/one", mode: "normal", autonomy: "medium", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });

  for (const text of ["first", "second", "third"]) {
    agent.prompt("t", text);
    await agent.whenIdle("t");
  }
  // A python script cannot be screened, so at medium autonomy the turn waits on the owner's approval.
  agent.prompt("t", "run the render");
  await until(() => store.snapshot("t").pendingApprovals.length === 1, "the script approval");
  const full = store.snapshot("t");
  const running = full.turns.find((turn: Turn) => turn.status === "running")!;
  assert.ok(running, "the approval's turn is still running");
  assert.equal(full.turns.length, 4);

  const latest = store.snapshot("t", snapshotWindow({ threadId: "t", turnLimit_v1: 1 }));
  assert.deepEqual(latest.turns.map((turn) => turn.index), [running.index]);
  assert.deepEqual(latest.history_v1, { complete: false, beforeTurnIndex: running.index, olderTurns: 3, latestPlanId: null });
  const [approval] = latest.pendingApprovals;
  assert.equal(approval!.toolName, "command_start");
  assert.ok(latest.items.some((it) => it.kind === "approval_request" && it.requestId === approval!.requestId), "the waiting approval is an item of the latest page");
  assert.ok(latest.items.some((it) => it.kind === "tool_call" && it.toolCallId === "s"), "and so is its tool call");
  // The owner approves the exact script from the page alone: interpreter, arguments and source.
  const shown = JSON.stringify(approval!.content);
  assert.match(shown, /python <script> \\"--frames\\" \\"3\\"/);
  assert.ok(shown.includes("print('render the long chat')"), "the script source is on the approval card");
  assert.equal(launched, 0, "nothing runs before the owner decides");

  // Catch-up without item replay still carries the approval request and every turn boundary.
  const replay = store.replay(0, "t", 5000, true).events.map((env) => env.event);
  assert.ok(!replay.some((e) => e.type.startsWith("item/")), "no item/* events in an item-free catch-up");
  assert.ok(replay.some((e) => e.type === "approval/requested" && e.request.requestId === approval!.requestId));
  assert.equal(replay.filter((e) => e.type === "turn/started").length, 4);

  agent.resolveApproval("t", approval!.requestId, "allow_once");
  await agent.whenIdle("t");
  assert.equal(launched, 1);
  const jobId = jobs.list("t", 10)[0]!.id;
  const key = outboxKey(jobId);
  const outcome = () => store.items("t").filter((it): it is UserMessageItem => it.kind === "user_message" && it.id === key);
  finished = true;
  await until(() => outcome().length === 1, "the job's outcome message", () => jobs.sweep());
  await agent.whenIdle("t");
  await jobs.sweep();
  assert.equal(outcome().length, 1, "delivered exactly once");
  assert.deepEqual(jobs.pendingDeliveries(), []);
  assert.equal(requests.length, 5, "one turn for the outcome, none for the approval");

  // The outcome's turn is the latest page; the owner's approved script call sits one page back.
  const after = store.snapshot("t");
  const pages = pageAll(store, "t", 1);
  assert.equal(pages.length, 5);
  const [newest] = pages;
  assert.deepEqual(newest!.items.filter((it) => it.kind === "user_message").map((it) => [it.id, (it as UserMessageItem).source]), [[key, "chat_send"]]);
  assert.equal(newest!.history_v1!.olderTurns, 4);
  assert.deepEqual(newest!.pendingApprovals, []);
  assert.ok(pages[1]!.items.some((it) => it.kind === "tool_call" && it.toolCallId === "s" && it.status === "completed"));
  // Reassembled oldest first, the pages are the whole transcript, item for item and turn for turn.
  const reassembled: Item[] = pages.toReversed().flatMap((page) => page.items);
  assert.deepEqual(reassembled, after.items);
  assert.deepEqual(pages.toReversed().flatMap((page) => page.turns), after.turns);
  assert.equal(after.history_v1, undefined, "an unwindowed thread/get is unchanged");
});
