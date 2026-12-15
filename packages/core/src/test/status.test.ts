import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecOptions, ExecResult, PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { PluginRegistry } from "../plugins.js";
import { Store } from "../store.js";
import { applyTodo, renderTodos } from "../todo.js";
import { parsePorcelain, readWorkspace } from "../workspace.js";

const result = (exitCode: number | null, stdout = "", timedOut = false): ExecResult => ({ exitCode, stdout, stderr: "", truncated: false, timedOut });

function fakeRunner(exec: (command: string, opts?: ExecOptions) => Promise<ExecResult>): Runner {
  return {
    exec,
    readFile: async () => ({ text: "", truncated: false }),
    writeFile: async () => {},
    stat: async () => null,
    listDir: async () => [],
    home: async () => "/home/u",
  };
}

test("porcelain parser reads the branch and staged, unstaged and untracked counts", () => {
  const text = ["## main...origin/main [ahead 2, behind 1]", "M  staged.ts", " M unstaged.ts", "MM both.ts", "A  new.ts", "R  old.ts -> renamed.ts", "?? a.txt", "?? dir/", "!! ignored", "UU conflict.ts", ""].join("\n");
  assert.deepEqual(parsePorcelain(text), { branch: "main", staged: 4, unstaged: 3, untracked: 2 });
  assert.deepEqual(parsePorcelain("## feature/x\n"), { branch: "feature/x", staged: 0, unstaged: 0, untracked: 0 });
  assert.equal(parsePorcelain("## No commits yet on trunk\n?? README.md\n").branch, "trunk");
  assert.equal(parsePorcelain("## HEAD (no branch)\n").branch, "HEAD");
  assert.deepEqual(parsePorcelain(""), { branch: null, staged: 0, unstaged: 0, untracked: 0 });
});

test("thread/workspace returns nulls for a plain chat, a non-repo or a failing runner, and reads git plus the PR otherwise", async () => {
  const empty = { branch: null, staged: 0, unstaged: 0, untracked: 0, pr: null };
  assert.deepEqual(await readWorkspace(() => assert.fail("a plain chat creates no runner"), null), empty);
  assert.deepEqual(await readWorkspace(() => fakeRunner(async () => result(128)), "/tmp/plain"), empty, "not a repo");
  assert.deepEqual(await readWorkspace(() => fakeRunner(async () => result(null, "", true)), "/p"), empty, "timed out");
  assert.deepEqual(await readWorkspace(() => fakeRunner(async () => Promise.reject(new Error("ssh down"))), "/p"), empty);
  assert.deepEqual(
    await readWorkspace(() => {
      throw new Error("no ssh plugin");
    }, "/p"),
    empty,
  );

  const calls: { command: string; opts?: ExecOptions }[] = [];
  const repo = fakeRunner(async (command, opts) => {
    calls.push({ command, opts });
    return command.includes("gh pr view") ? result(0, "https://github.com/o/r/pull/7\n") : result(0, "## dev...origin/dev\n M a.ts\n?? b.ts\n");
  });
  assert.deepEqual(await readWorkspace(() => repo, "/srv/proj"), { branch: "dev", staged: 0, unstaged: 1, untracked: 1, pr: "https://github.com/o/r/pull/7" });
  assert.ok(calls.every((c) => c.opts?.cwd === "/srv/proj" && typeof c.opts.timeoutMs === "number" && c.opts.timeoutMs <= 5_000), "bounded, in the project root");

  const noGh = fakeRunner(async (command) => (command.includes("gh pr view") ? result(1) : result(0, "## dev\n")));
  assert.equal((await readWorkspace(() => noGh, "/srv/proj")).pr, null);
});

test("todo set replaces the list, update changes one status, and bad input is rejected", () => {
  const set = applyTodo([], { op: "set", items: [{ text: " read code " }, { text: "fix", status: "in_progress" }, { text: "test", status: "done" }] });
  assert.deepEqual(set, [
    { id: "1", text: "read code", status: "pending" },
    { id: "2", text: "fix", status: "in_progress" },
    { id: "3", text: "test", status: "done" },
  ]);
  assert.ok(Array.isArray(set));
  const updated = applyTodo(set, { op: "update", id: "1", status: "done" });
  assert.deepEqual(Array.isArray(updated) && updated.map((t) => t.status), ["done", "in_progress", "done"]);
  assert.equal(renderTodos(Array.isArray(updated) ? updated : []), "Todos (2/3 done):\n1. [x] read code\n2. [~] fix\n3. [x] test");
  assert.equal(renderTodos([]), "Todo list is empty.");

  for (const bad of [
    null,
    { op: "clear" },
    { op: "set" },
    { op: "set", items: [{ text: "" }] },
    { op: "set", items: [{ text: "x", status: "blocked" }] },
    { op: "set", items: [{ text: "x".repeat(301) }] },
    { op: "set", items: Array.from({ length: 51 }, () => ({ text: "x" })) },
    { op: "update", id: "9", status: "done" },
    { op: "update", id: "1", status: "finished" },
  ])
    assert.equal(typeof applyTodo(set, bad), "string", JSON.stringify(bad)?.slice(0, 80));
});

test("the todo tool writes Thread.todos, works in plan mode, and returns the list", async () => {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const steps: ProviderEvent[][] = [
    [{ type: "tool_call", id: "c1", name: "todo", arguments: JSON.stringify({ op: "set", items: [{ text: "a" }, { text: "b" }] }) }, { type: "done", finishReason: "tool_calls", usage: null }],
    [{ type: "tool_call", id: "c2", name: "todo", arguments: JSON.stringify({ op: "update", id: "2", status: "done" }) }, { type: "done", finishReason: "tool_calls", usage: null }],
    [{ type: "tool_call", id: "c3", name: "todo", arguments: JSON.stringify({ op: "update", id: "7", status: "done" }) }, { type: "done", finishReason: "tool_calls", usage: null }],
    [{ type: "text", text: "ok" }, { type: "done", finishReason: "stop", usage: null }],
  ];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield* steps[requests.length - 1];
      },
    },
    runnerProvider: null,
    memory: null,
    callTool: async () => ({ output: "ok" }),
    callRpc: async () => null,
    stop: async () => {},
  };
  const plugins = new PluginRegistry();
  plugins.add(handle);
  const agent = new Agent({ store, plugins, runnerFor: () => fakeRunner(async () => result(1)) });
  const at = new Date().toISOString();
  const thread: Thread = { id: "th1", title: "t", projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "plan", autonomy: "off", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  agent.prompt("th1", "do steps");
  await agent.whenIdle("th1");

  assert.ok(requests[0].tools.some((t) => t.name === "todo" && t.tier === "read"), "offered in plan mode");
  assert.deepEqual(store.requireThread("th1").todos, [
    { id: "1", text: "a", status: "pending" },
    { id: "2", text: "b", status: "done" },
  ]);
  const tools = store.snapshot("th1").items.flatMap((i) => (i.kind === "tool_call" ? [[i.status, i.output]] : []));
  assert.deepEqual(tools[0], ["completed", "Todos (0/2 done):\n1. [ ] a\n2. [ ] b"]);
  assert.equal(tools[1][0], "completed");
  assert.equal(tools[2][0], "failed");
  assert.match(String(tools[2][1]), /no todo with id "7"/);
  assert.ok(!store.replay(0, "th1").events.some((e) => e.event.type === "approval/requested"), "read tier needs no approval");
  store.close();
});
