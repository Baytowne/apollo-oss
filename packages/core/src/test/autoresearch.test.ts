import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { PluginHandle, ProviderEvent, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { Autoresearch, Thread } from "@apollo/protocol";
import { Agent } from "../agent.js";
import { autoresearchStep, MAX_AUTORESEARCH_CONTINUATIONS, newAutoresearch, runAutoresearchTool, type AutoresearchToolContext } from "../autoresearch/index.js";
import { parseAsiLines, parseMetricLines } from "../autoresearch/helpers.js";
import { appendIdea, AUTORESEARCH_TOOLS, HARNESS_COMMAND } from "../autoresearch/tools.js";
import { PluginRegistry } from "../plugins.js";
import { createLocalRunner } from "../runner-local.js";
import { RpcError, Store } from "../store.js";
import { vibePatch } from "../vibe.js";

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const HARNESS = `#!/bin/bash\nn=$(cat value.txt)\necho "working"\necho "METRIC ms=$n"\necho "METRIC mem_mb=12"\necho "ASI hypothesis=baseline"\n`;

/** A committed git repo with a value file the harness reports as `ms`; the harness itself is left for the test. */
function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "apollo-ar-"));
  dirs.push(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "Test");
  git("config", "core.autocrlf", "false");
  writeFileSync(join(dir, "value.txt"), "100\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  return dir;
}
const gitOut = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();

function toolCtx(root: string, initial: Autoresearch | null): AutoresearchToolContext & { state(): Autoresearch | null } {
  let state = initial;
  return {
    root,
    runner: createLocalRunner(root),
    get: () => state,
    update: (fn) => (state ? (state = fn(state)) : null),
    state: () => state,
  };
}

test("METRIC and ASI lines parse, unsafe keys and non-finite values are skipped", () => {
  const out = "x\nMETRIC ms=12.5\nMETRIC __proto__=1\nMETRIC bad=NaN\nASI hypothesis=inline cache\nASI ok=true\nASI n=3\nASI j={\"a\":1}";
  assert.deepEqual(Object.fromEntries(parseMetricLines(out)), { ms: 12.5 });
  assert.deepEqual(parseAsiLines(out), { hypothesis: "inline cache", ok: true, n: 3, j: { a: 1 } });
  assert.equal(appendIdea("", "try x"), "## Ideas\n- try x\n");
  assert.equal(appendIdea("## Ideas\n- a\n\n## Done\n- b", "c"), "## Ideas\n- a\n\n- c\n## Done\n- b\n");
});

test("init, run, log and update_notes validate input and persist state with git keep/revert", async () => {
  const dir = repo();
  gitOut(dir, "checkout", "-q", "-b", "autoresearch/speed-20260101");
  const ctx = toolCtx(dir, newAutoresearch("make it faster", "autoresearch/speed-20260101"));
  const call = (name: string, input: unknown) => runAutoresearchTool(name, input, ctx);

  assert.match((await call("run_experiment", {})).output, /no active autoresearch session/);
  assert.match((await call("init_experiment", { primary_metric: "ms" })).output, /name must be a non-empty string/);
  assert.match((await call("init_experiment", { name: "speed", primary_metric: "ms", direction: "sideways" })).output, /direction must be/);
  assert.match((await call("init_experiment", { name: "speed", primary_metric: "ms", scope_paths: "value.txt" })).output, /scope_paths must be an array/);
  const missing = await call("init_experiment", { name: "speed", primary_metric: "ms" });
  assert.equal(missing.isError, true);
  assert.match(missing.output, /autoresearch\.sh does not exist/);
  assert.equal(ctx.state()!.session, null, "nothing persisted on a failed init");

  writeFileSync(join(dir, "autoresearch.sh"), HARNESS);
  const init = await call("init_experiment", { name: "speed", primary_metric: "ms", metric_unit: "ms", scope_paths: ["./value.txt"], max_iterations: 3 });
  assert.equal(init.isError, undefined, init.output);
  assert.match(init.output, /Committed harness setup/);
  const session = ctx.state()!.session!;
  assert.equal(session.primaryMetric, "ms");
  assert.deepEqual(session.scopePaths, ["value.txt"]);
  assert.equal(session.maxIterations, 3);
  assert.equal(session.baselineCommit, gitOut(dir, "rev-parse", "HEAD"));
  assert.equal(gitOut(dir, "status", "--porcelain"), "", "harness committed");

  assert.match((await call("log_experiment", { metric: 1, status: "keep", description: "x" })).output, /no pending run/);
  assert.match((await call("run_experiment", { timeout_seconds: -1 })).output, /timeout_seconds must be a positive number/);

  // Baseline.
  const run1 = await call("run_experiment", {});
  assert.match(run1.output, /PASSED/);
  assert.match(run1.output, /Parsed ms: 100/);
  assert.equal(ctx.state()!.runs.at(-1)!.status, null);
  assert.equal(ctx.state()!.runs.at(-1)!.parsedPrimary, 100);
  assert.match((await call("log_experiment", { metric: 100, status: "nope", description: "x" })).output, /status must be one of/);
  assert.match((await call("log_experiment", { metric: "100", status: "keep", description: "x" })).output, /metric must be a finite number/);
  const log1 = await call("log_experiment", { metric: 100, status: "keep", description: "baseline" });
  assert.match(log1.output, /Logged run #1: keep - baseline/);
  assert.match(log1.output, /Progress: 1\/3/);

  // An improvement is kept and committed with only the run's files.
  writeFileSync(join(dir, "value.txt"), "80\n");
  await call("run_experiment", {});
  const log2 = await call("log_experiment", { metric: 80, status: "keep", description: "faster path", asi: { hypothesis: "cache" } });
  assert.match(log2.output, /committed [0-9a-f]{12}/);
  assert.match(log2.output, /-20\.0%/);
  assert.match(gitOut(dir, "log", "-1", "--format=%B"), /^faster path\n\nResult: \{"status":"keep","ms":80,"mem_mb":12\}/);
  const kept = ctx.state()!.runs.find((r) => r.id === 2)!;
  assert.deepEqual(kept.modifiedPaths, ["value.txt"]);
  assert.deepEqual(kept.asi, { hypothesis: "cache" });
  assert.deepEqual(kept.metrics, { mem_mb: 12 });

  // A regression out of scope is discarded: the worktree resets to the kept commit.
  writeFileSync(join(dir, "value.txt"), "120\n");
  writeFileSync(join(dir, "stray.txt"), "x");
  await call("run_experiment", {});
  const log3 = await call("log_experiment", { metric: 120, status: "discard", description: "worse", flag_runs: [{ run_id: 1, reason: "noisy" }] });
  assert.match(log3.output, /worktree reset to HEAD/);
  assert.match(log3.output, /Flagged: #1 \(noisy\)/);
  assert.equal(readFileSync(join(dir, "value.txt"), "utf8"), "80\n");
  assert.equal(gitOut(dir, "status", "--porcelain"), "");
  const a = ctx.state()!;
  assert.deepEqual(a.runs.map((r) => [r.id, r.status, r.flagged]), [[1, "keep", true], [2, "keep", false], [3, "discard", false]]);
  assert.deepEqual(a.runs[2]!.scopeDeviations, ["stray.txt"]);
  assert.equal(a.status, "off", "max_iterations reached turns the loop off");
  assert.match(a.stopReason!, /Maximum experiments reached \(3\)/);
  assert.match(log3.output, /Autoresearch mode is now off/);

  // Notes need an active loop; with it on again they persist on the session.
  assert.match((await call("update_notes", { body: "x" })).output, /autoresearch is not active/);
  ctx.update((s) => ({ ...s, status: "active" }));
  assert.match((await call("update_notes", {})).output, /pass body/);
  await call("update_notes", { body: "## Plan\n- profile" });
  await call("update_notes", { append_idea: "inline the loop" });
  assert.equal(ctx.state()!.session!.notes, "## Plan\n- profile\n\n## Ideas\n- inline the loop\n");
});

test("off an autoresearch branch, discard reverts only the run's own changes", async () => {
  const dir = repo();
  writeFileSync(join(dir, "autoresearch.sh"), HARNESS);
  writeFileSync(join(dir, "mine.txt"), "owner's work");
  const ctx = toolCtx(dir, newAutoresearch(null, "main"));
  const init = await runAutoresearchTool("init_experiment", { name: "s", primary_metric: "ms" }, ctx);
  assert.match(init.output, /not on a dedicated `autoresearch\/\*` branch/);
  await runAutoresearchTool("run_experiment", {}, ctx);
  writeFileSync(join(dir, "value.txt"), "1\n");
  writeFileSync(join(dir, "new.txt"), "x");
  const log = await runAutoresearchTool("log_experiment", { metric: 1, status: "crash", description: "broke" }, ctx);
  assert.match(log.output, /reverted 2 files/);
  assert.equal(readFileSync(join(dir, "value.txt"), "utf8"), "100\n");
  assert.equal(readFileSync(join(dir, "mine.txt"), "utf8"), "owner's work", "pre-run dirt survives");
});

test("the loop step: off, stopped or failed turns, no progress, queue, cap", () => {
  const at = new Date().toISOString();
  const base: Thread = { id: "t", title: "", projectRoot: "/p", projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };
  const loop = (armed: boolean, continuations = 0) => ({ armed, continuations, resumedPendingRun: null });
  const a = newAutoresearch("g", null);
  assert.equal(autoresearchStep(base, "completed", loop(true)), null, "never started");
  assert.equal(autoresearchStep({ ...base, autoresearch: { ...a, status: "off" } }, "completed", loop(true)), null);
  const t = { ...base, autoresearch: a };
  assert.equal(autoresearchStep(t, "completed", loop(false)), null, "no experiment progress waits for the owner");
  assert.equal(autoresearchStep({ ...t, queue: [{ id: "q", text: "hi", createdAt: at }] }, "completed", loop(true)), null);
  assert.equal(autoresearchStep(t, "aborted", loop(true))!.kind, "stop");
  assert.equal(autoresearchStep(t, "error", loop(true))!.kind, "stop");
  assert.equal(autoresearchStep(t, "completed", loop(true))!.kind, "continue");
  assert.equal(autoresearchStep(t, "completed", loop(true, MAX_AUTORESEARCH_CONTINUATIONS))!.kind, "stop");
});

// ---------- Agent integration ----------

type Script = (req: ProviderRequest, call: number) => ProviderEvent[];
const USAGE = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 };
const done = (finishReason: "stop" | "tool_calls" = "stop"): ProviderEvent => ({ type: "done", finishReason, usage: USAGE });
const toolCall = (id: string, name: string, input: unknown): ProviderEvent[] => [{ type: "tool_call", id, name, arguments: JSON.stringify(input) }, done("tool_calls")];
const text = (t: string): ProviderEvent[] => [{ type: "text", text: t }, done()];

function setup(script: Script, projectRoot: string | null, wrap: (r: Runner) => Runner = (r) => r) {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        yield* script(req, requests.length - 1);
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
  const runner: Runner = wrap(createLocalRunner(projectRoot));
  // Experiment tools are exec tier; high autonomy runs them without asking.
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  const at = new Date().toISOString();
  const thread: Thread = { id: "th1", title: "t", projectRoot, projectLabel: null, connectionId: "local", model: "fake/test", mode: "plan", autonomy: "high", status: "idle", createdAt: at, updatedAt: at, usage: null };
  store.appendEvent({ type: "thread/created", thread });
  const settle = async () => {
    for (let i = 0; i < 200 && store.requireThread("th1").status !== "idle"; i++) await agent.whenIdle("th1");
  };
  const notices = () => store.items("th1").flatMap((i) => (i.kind === "notice" ? [i.text] : []));
  const users = () => store.items("th1").flatMap((i) => (i.kind === "user_message" ? [i.text] : []));
  return { store, agent, requests, settle, notices, users };
}

const lastUser = (req: ProviderRequest) => req.messages.findLast((m) => m.role === "user")!.content;
const code = async (p: Promise<unknown>) => p.then(() => null, (e) => (e instanceof RpcError ? e.code : String(e)));

test("/autoresearch needs a project and refuses a dirty worktree", async () => {
  const plain = setup(() => text("hi"), null);
  assert.equal(await code(plain.agent.autoresearch("th1", "start", "faster")), "invalid_params");
  const dir = repo();
  writeFileSync(join(dir, "value.txt"), "dirty\n");
  const dirty = setup(() => text("hi"), dir);
  assert.equal(await code(dirty.agent.autoresearch("th1", "start", "faster")), "invalid_params");
  assert.equal(dirty.store.requireThread("th1").autoresearch, undefined);
  assert.equal(await code(dirty.agent.autoresearch("th1", "resume")), "invalid_params", "nothing to resume");
});

test("start creates the branch, the loop continues after each completed turn with progress and stops at the cap", async () => {
  const dir = repo();
  writeFileSync(join(dir, "autoresearch.sh"), HARNESS);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "harness"], { cwd: dir });
  // Each turn makes one experiment step, then answers; the cap of 2 runs ends the loop.
  const steps: ProviderEvent[][] = [
    toolCall("a", "init_experiment", { name: "speed", primary_metric: "ms", max_iterations: 2 }),
    text("set up"),
    toolCall("b", "run_experiment", {}),
    text("ran"),
    toolCall("c", "log_experiment", { metric: 100, status: "keep", description: "baseline" }),
    text("logged"),
    toolCall("d", "run_experiment", {}),
    text("ran again"),
    toolCall("e", "log_experiment", { metric: 100, status: "discard", description: "flat" }),
    text("logged again"),
  ];
  const { store, agent, requests, settle, notices, users } = setup((_req, call) => steps[call] ?? text("extra"), dir);
  const { notice } = await agent.autoresearch("th1", "start", "make it faster");
  assert.match(notice!, /On new branch autoresearch\/make-it-faster-\d{8}\./);
  assert.match(gitOut(dir, "rev-parse", "--abbrev-ref", "HEAD"), /^autoresearch\/make-it-faster-\d{8}$/);
  const started = store.requireThread("th1");
  assert.equal(started.mode, "normal", "plan mode leaves so the experiment tools are offered");
  await settle();

  assert.equal(requests.length, 10, "no turn after the cap");
  assert.deepEqual(users(), ["make it faster"], "the idea is the owner's only visible message");
  assert.ok(requests[0]!.tools.some((t) => t.name === "init_experiment"));
  assert.match(requests[0]!.messages[0]!.content, /Autoresearch Mode — Phase 1: Harness Setup/);
  assert.match(requests[2]!.messages[0]!.content, /## Autoresearch Mode\n\nAutoresearch mode is active\./);
  assert.match(lastUser(requests[2]!), /^Continue the autoresearch loop now\./);
  assert.match(lastUser(requests[4]!), /A previous benchmark run completed but was never logged/);
  assert.match(requests[6]!.messages[0]!.content, /best kept `ms`: `100`/);
  assert.deepEqual(notices().filter((n) => n.startsWith("Continuing")), [1, 2, 3, 4].map((n) => `Continuing autoresearch (${n} of ${MAX_AUTORESEARCH_CONTINUATIONS}).`));
  const a = store.requireThread("th1").autoresearch!;
  assert.equal(a.status, "off");
  assert.deepEqual(a.runs.map((r) => r.status), ["keep", "discard"]);
  assert.equal(a.running, null);

  // Resume turns it back on in a hidden turn; a reply without experiment progress waits for the owner.
  const before = requests.length;
  await agent.autoresearch("th1", "resume");
  assert.equal(store.requireThread("th1").autoresearch!.status, "active");
  await settle();
  assert.equal(requests.length, before + 1);
  assert.match(lastUser(requests[before]!), /^Resume autoresearch on the active session\.\n\nUsing dedicated git branch `autoresearch\//);
  assert.ok(requests[before]!.tools.some((t) => t.name === "log_experiment"));
  assert.equal(store.requireThread("th1").autoresearch!.status, "active");

  // A fresh /autoresearch on the same branch resumes the recorded session with the idea as context.
  const again = requests.length;
  await agent.autoresearch("th1", "start", "try simd");
  await settle();
  assert.match(lastUser(requests[again]!), /Using dedicated git branch[\s\S]*Additional context from the user:\n\ntry simd/);
  assert.equal(store.requireThread("th1").autoresearch!.runs.length, 2, "same session");
  assert.equal(store.requireThread("th1").autoresearch!.goal, "try simd");
});

test("stop, abort and queued messages end or pre-empt the continuation", async () => {
  const dir = repo();
  writeFileSync(join(dir, "autoresearch.sh"), HARNESS);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "harness"], { cwd: dir });
  let agentRef: Agent | null = null;
  let mode: "stop" | "queue" | "abort" = "stop";
  const script: Script = (req, call) => {
    if (req.messages.at(-1)!.role === "tool") {
      if (mode === "stop") void agentRef!.autoresearch("th1", "stop");
      if (mode === "queue") {
        agentRef!.queue.add("th1", "owner note");
        mode = "stop";
      }
      if (mode === "abort") agentRef!.abort("th1");
      return text("done");
    }
    return lastUser(req) === "owner note" ? text("noted") : call === 0 ? toolCall("i", "init_experiment", { name: "s", primary_metric: "ms" }) : toolCall(`r${call}`, "run_experiment", {});
  };
  const { store, agent, requests, settle, notices, users } = setup(script, dir);
  agentRef = agent;
  await agent.autoresearch("th1", "start", "speed");
  await settle();
  assert.equal(requests.length, 2, "stopped mid-turn: no continuation");
  assert.equal(store.requireThread("th1").autoresearch!.status, "off");
  assert.equal(store.requireThread("th1").autoresearch!.stopReason, "Stopped by the owner.");
  assert.ok(!notices().some((n) => n.startsWith("Continuing")));

  mode = "queue";
  const from = requests.length;
  await agent.autoresearch("th1", "resume");
  await settle();
  // The resume turn runs the benchmark while the owner queues a note: the note's turn comes first, then the
  // loop continues once for the unlogged run (whose turn the owner stops).
  assert.deepEqual(
    requests.slice(from).map((r) => (r.messages.at(-1)!.role === "tool" ? "tool" : lastUser(r).split("\n")[0])),
    ["Resume autoresearch on the active session.", "tool", "owner note", "Continue the autoresearch loop now.", "tool"],
  );
  assert.deepEqual(users(), ["speed", "owner note"]);
  assert.equal(notices().filter((n) => n.startsWith("Continuing")).length, 1);
  assert.equal(store.requireThread("th1").autoresearch!.status, "off");

  mode = "abort";
  await agent.autoresearch("th1", "resume");
  await settle();
  assert.equal(store.requireThread("th1").autoresearch!.status, "off");
  assert.match(notices().at(-1)!, /Autoresearch paused: the run was stopped/);
});

test("update_notes is write tier: it changes the session", () => {
  assert.equal(AUTORESEARCH_TOOLS.find((t) => t.name === "update_notes")!.tier, "write");
});

test("a stopped tool call never starts the benchmark, commits or reverts", async () => {
  const dir = repo();
  gitOut(dir, "checkout", "-q", "-b", "autoresearch/speed-20260101");
  writeFileSync(join(dir, "autoresearch.sh"), HARNESS);
  const ctx = toolCtx(dir, newAutoresearch("faster", "autoresearch/speed-20260101"));
  const ctrl = new AbortController();
  const stopped = { ...ctx, signal: ctrl.signal };
  await runAutoresearchTool("init_experiment", { name: "speed", primary_metric: "ms" }, ctx);
  ctrl.abort();
  assert.match((await runAutoresearchTool("run_experiment", {}, stopped)).output, /stopped before starting the benchmark/);
  assert.deepEqual(ctx.state()!.runs, [], "no run recorded");
  assert.equal(ctx.state()!.running, null);

  await runAutoresearchTool("run_experiment", {}, ctx);
  writeFileSync(join(dir, "value.txt"), "90\n");
  const head = gitOut(dir, "rev-parse", "HEAD");
  assert.match((await runAutoresearchTool("log_experiment", { metric: 90, status: "keep", description: "x" }, stopped)).output, /stopped before committing/);
  assert.match((await runAutoresearchTool("log_experiment", { metric: 90, status: "discard", description: "x" }, stopped)).output, /stopped before reverting/);
  assert.equal(gitOut(dir, "rev-parse", "HEAD"), head, "nothing committed");
  assert.equal(readFileSync(join(dir, "value.txt"), "utf8"), "90\n", "nothing reverted");
  assert.equal(ctx.state()!.runs[0]!.status, null, "the run stays pending");
});

test("the turn's stop reaches the experiment tool: a stop before the benchmark runs nothing", async () => {
  const dir = repo();
  writeFileSync(join(dir, "autoresearch.sh"), HARNESS);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "harness"], { cwd: dir });
  let agentRef: Agent | null = null;
  let stopOnStatus = false;
  let harnessRuns = 0;
  const wrap = (r: Runner): Runner => ({
    ...r,
    exec: (command, opts) => {
      if (command === "bash" && opts?.args?.[0] === "autoresearch.sh") harnessRuns++;
      // run_experiment reads the dirty paths right before it starts the benchmark: stop the turn there.
      if (stopOnStatus && command === "git" && opts?.args?.includes("status")) {
        stopOnStatus = false;
        agentRef!.abort("th1");
      }
      return r.exec(command, opts);
    },
  });
  const script: Script = (req, call) => {
    if (req.messages.at(-1)!.role === "tool") return text("done");
    if (call === 0) return toolCall("i", "init_experiment", { name: "s", primary_metric: "ms" });
    stopOnStatus = true;
    return toolCall("r", "run_experiment", {});
  };
  const { store, agent, settle } = setup(script, dir, wrap);
  agentRef = agent;
  await agent.autoresearch("th1", "start", "speed");
  await settle();
  // The tool keeps running after the turn ends; give it time to reach the benchmark if it would.
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(harnessRuns, 0);
  const a = store.requireThread("th1").autoresearch!;
  assert.deepEqual(a.runs, []);
  assert.equal(a.running, null);
});

test("vibe and autoresearch exclude each other", async () => {
  const at = new Date().toISOString();
  const base: Thread = { id: "x", title: "t", projectRoot: "/p", projectLabel: null, connectionId: "c", model: "m", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null };
  assert.throws(() => vibePatch({ ...base, autoresearch: newAutoresearch("g", null) }, true, undefined), (e: unknown) => e instanceof RpcError && e.code === "invalid_params" && e.message === "Turn off /autoresearch first.");
  assert.deepEqual(vibePatch({ ...base, autoresearch: { ...newAutoresearch("g", null), status: "off" } }, true, undefined), { vibe: { on: true } });

  const dir = repo();
  const { store, agent, requests } = setup(() => text("hi"), dir);
  store.updateThread("th1", { mode: "normal", vibe: { on: true } });
  for (const op of ["start", "resume"] as const)
    await assert.rejects(agent.autoresearch("th1", op, "faster"), (e: unknown) => e instanceof RpcError && e.code === "invalid_params" && e.message === "Turn off /vibe first.");
  assert.equal(store.requireThread("th1").autoresearch, undefined);
  assert.equal(gitOut(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main", "no branch made");
  assert.equal(requests.length, 0);
});
