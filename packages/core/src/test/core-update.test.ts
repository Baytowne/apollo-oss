import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PluginHandle, ProviderRequest, Runner } from "@apollo/plugin-sdk";
import type { CoreUpdateStatus, Thread } from "@apollo/protocol";
import { WebSocket } from "ws";
import { Agent } from "../agent.js";
import {
  afterUpdateRestart,
  backupExists,
  claimMarker,
  CoreUpdates,
  CUTOVER_WRAPPER,
  failedReleases,
  JOB_PREFIX,
  launchdJob,
  MARKER_FILE,
  parseLaunchctlList,
  restartBlockers,
  readExitCode,
  readRestartMarker,
  RESUME_PROMPT,
  resumeAfterUpdate,
  resumePrompt,
  AGENT_RESUME_PROMPT,
  scanStaged,
  STATE_FILE,
  STUCK_MS,
  UPDATE_RESTART_ERROR,
  WATCHDOG_MS,
  writeMarker,
  type CutoverSpec,
  type UpdateJob,
} from "../core-update.js";
import { PluginRegistry } from "../plugins.js";
import { RpcError, Store } from "../store.js";

const CURRENT = "20261016T221839-consumer";
const FILES = ["packages/core/dist/bin.js", "infra/apollo/run.sh", "apps/web/dist/index.html", "plugins/guard/apollo.plugin.json", "plugins/guard/dist/server.js", "infra/apollo/deploy/apollo-deploy-consumer.sh"];

function layout() {
  const root = mkdtempSync(join(tmpdir(), "apollo-core-update-"));
  const releasesDir = join(root, "releases");
  const stagingDir = join(root, "staging");
  const home = join(root, "home");
  for (const d of [releasesDir, stagingDir, home]) mkdirSync(d, { recursive: true });
  // `unbuilt`: the release ships a plugin manifest whose server entry is missing.
  const release = (id: string, opts: { complete?: boolean; unbuilt?: boolean; marker?: string | null } = {}) => {
    for (const f of opts.complete === false ? FILES.slice(0, 2) : FILES.filter((f) => !(opts.unbuilt && f.endsWith("server.js")))) {
      mkdirSync(dirname(join(releasesDir, id, f)), { recursive: true });
      writeFileSync(join(releasesDir, id, f), f.endsWith("apollo.plugin.json") ? JSON.stringify({ id: "guard", server: "dist/server.js" }) : "x");
    }
    const marker = opts.marker === undefined ? `CONSUMER_CANDIDATE_CANARY_OK:${id} sha256:abc\n` : opts.marker;
    if (marker !== null) writeFileSync(join(stagingDir, `${id}.canary-ok`), marker);
  };
  return { root, releasesDir, stagingDir, home, release, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function thread(id: string, over: Partial<Thread> = {}): Thread {
  const at = new Date().toISOString();
  return { id, title: id, projectRoot: null, projectLabel: null, connectionId: "c1", model: "fake/test", mode: "normal", autonomy: "low", status: "idle", createdAt: at, updatedAt: at, usage: null, ...over } as Thread;
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

test("scan: newest newer release with a canary marker and a complete directory", () => {
  const l = layout();
  try {
    assert.equal(scanStaged(l.releasesDir, l.stagingDir, CURRENT), null, "nothing staged");
    l.release("20261015T000000-consumer"); // older than the running release
    l.release(CURRENT);
    assert.equal(scanStaged(l.releasesDir, l.stagingDir, CURRENT), null, "older and current never count");
    l.release("20261017T010000-consumer", { marker: null }); // canary has not passed
    l.release("20261017T020000-consumer", { complete: false }); // half-extracted
    l.release("20261017T025000-consumer", { unbuilt: true }); // a plugin in it was never built
    l.release("20261017T030000-consumer", { marker: "CONSUMER_CANDIDATE_CANARY_OK:20261017T999999-consumer sha256:abc" }); // marker for another id
    assert.equal(scanStaged(l.releasesDir, l.stagingDir, CURRENT), null);
    l.release("20261017T005000-consumer");
    assert.equal(scanStaged(l.releasesDir, l.stagingDir, CURRENT), "20261017T005000-consumer");
    l.release("20261017T031245-consumer");
    assert.equal(scanStaged(l.releasesDir, l.stagingDir, CURRENT), "20261017T031245-consumer", "the newest valid one wins");
    mkdirSync(join(l.releasesDir, "not-a-release"));
    assert.equal(scanStaged(l.releasesDir, l.stagingDir, CURRENT), "20261017T031245-consumer");
    assert.equal(scanStaged(join(l.root, "missing"), l.stagingDir, CURRENT), null);
  } finally {
    l.cleanup();
  }
});

function manager(l: ReturnType<typeof layout>, over: { threads?: Thread[]; busy?: Set<string>; phone?: () => Promise<string[]>; enabled?: boolean; current?: string; jobs?: UpdateJob[] } = {}) {
  const launches: CutoverSpec[] = [];
  const emitted: CoreUpdateStatus[] = [];
  const removed: string[] = [];
  const state = { threads: over.threads ?? [], busy: over.busy ?? new Set<string>(), phone: over.phone ?? (async () => []), fail: null as Error | null, loaded: true, now: Date.parse("2026-10-17T03:00:00Z"), jobs: over.jobs ?? [] };
  const updates = new CoreUpdates({
    home: l.home,
    current: over.current ?? CURRENT,
    enabled: over.enabled ?? true,
    releasesDir: l.releasesDir,
    stagingDir: l.stagingDir,
    threads: () => state.threads,
    busy: (t) => state.busy.has(t.id),
    guards: () => state.phone(),
    launcher: {
      launch: async (spec) => {
        if (state.fail) throw state.fail;
        launches.push(spec);
        return { label: `${JOB_PREFIX}${spec.candidate}.${launches.length}` };
      },
      loaded: async () => state.loaded,
      jobs: async () => state.jobs,
      remove: async (label) => void removed.push(label),
    },
    emit: (s) => emitted.push(s),
    quietMs: 15_000,
    scanMs: 30_000,
    now: () => state.now,
    node: process.execPath,
  });
  return { updates, launches, emitted, state, removed };
}

test("blockers: busy and waiting chats (a busy parent covers its subagents) and the phone line", async () => {
  const l = layout();
  try {
    l.release("20261017T031245-consumer");
    const threads = [
      thread("a", { title: "Harness Edits" }),
      thread("b", { title: "Plan", status: "waiting_approval" }),
      thread("a-child", { title: "child", parentThreadId: "a", lineageKind: "subagent" }),
      thread("idle", { title: "Idle" }),
    ];
    const { updates, emitted } = manager(l, { threads, busy: new Set(["a", "a-child"]), phone: async () => ["a phone call is in progress"] });
    await updates.refresh();
    assert.deepEqual(updates.status(), {
      current: CURRENT,
      staged: "20261017T031245-consumer",
      applying: false,
      blockedBy: ['"Harness Edits" is working', '"Plan" is waiting for you', "a phone call is in progress"],
      error: null,
    });
    assert.equal(emitted.length, 1);
    await updates.refresh();
    assert.equal(emitted.length, 1, "no event without a change");
  } finally {
    l.cleanup();
  }
});

test("a restart guard that does not answer blocks; its activity lists the reasons", async () => {
  assert.deepEqual(await restartBlockers(null), [], "no restart-guard plugin, nothing to cut off");
  assert.deepEqual(await restartBlockers(async () => ({ blockers: [] })), []);
  assert.deepEqual(await restartBlockers(async () => ({ blockers: ["a phone call is in progress", " ", 7, "a text is waiting for your reply"] })), ["a phone call is in progress", "a text is waiting for your reply"]);
  await assert.rejects(restartBlockers(async () => ({ call: "call", text: true })), /no activity report/, "the old shape without blockers is not trusted as idle");
  const l = layout();
  try {
    l.release("20261017T031245-consumer");
    const { updates } = manager(l, { phone: async () => { throw new Error("method not found"); } });
    await updates.refresh();
    assert.deepEqual(updates.status().blockedBy, ["a plugin that can hold an update back did not say whether it is busy"]);
  } finally {
    l.cleanup();
  }
});

test("auto-apply waits out the quiet period, restarts it when a chat starts, and launches exactly one cutover", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const l = layout();
  try {
    l.release("20261017T031245-consumer");
    const { updates, launches, state } = manager(l, { threads: [thread("a", { title: "A" }), thread("child", { lineageKind: "subagent", parentThreadId: "a" })] });
    updates.start();
    await flush();
    assert.deepEqual(updates.status().blockedBy, []);
    mock.timers.tick(14_000);
    await flush();
    assert.equal(launches.length, 0, "still inside the quiet period");

    state.busy.add("a"); // a reply starts
    await updates.refresh();
    assert.deepEqual(updates.status().blockedBy, ['"A" is working']);
    mock.timers.tick(5_000);
    await flush();
    assert.equal(launches.length, 0, "a blocker cancels the pending apply");

    state.busy.delete("a");
    await updates.refresh();
    mock.timers.tick(14_999);
    await flush();
    assert.equal(launches.length, 0, "the quiet period starts over");
    mock.timers.tick(1);
    await flush();
    assert.equal(launches.length, 1);
    assert.deepEqual({ ...launches[0], log: undefined, exitFile: undefined }, {
      candidate: "20261017T031245-consumer",
      live: CURRENT,
      script: join(l.releasesDir, "20261017T031245-consumer", "infra/apollo/deploy/apollo-deploy-consumer.sh"),
      cwd: l.stagingDir,
      log: undefined,
      exitFile: undefined,
      stateFile: join(l.home, STATE_FILE),
      node: process.execPath,
      allowLive: false,
    });
    assert.match(launches[0].log, new RegExp(`^${join(l.home, "logs")}/core-update-20261017T031245-consumer-\\d+T\\d+Z\\.log$`));
    assert.equal(updates.status().applying, true);
    const marker = JSON.parse(readFileSync(join(l.home, MARKER_FILE), "utf8"));
    assert.deepEqual(marker.threads, [], "nothing was replying");
    assert.equal(marker.release, "20261017T031245-consumer");
    assert.equal(marker.exitFile, launches[0].exitFile, "the candidate waits for this file before resuming");

    mock.timers.tick(120_000);
    await flush();
    assert.equal(launches.length, 1, "applying stays true: no second cutover");
    await assert.rejects(updates.apply("owner"), (e: RpcError) => e.code === "session_busy");
    updates.stop();
  } finally {
    mock.timers.reset();
    l.cleanup();
  }
});

test("update/apply refuses when nothing is staged; the owner's click interrupts and records replying chats", async () => {
  const l = layout();
  try {
    const off = manager(l, { enabled: false });
    await assert.rejects(off.updates.apply("owner"), (e: RpcError) => e.code === "invalid_params" && /nothing is staged/.test(e.message));
    const { updates, launches, state } = manager(l, {
      threads: [thread("top", { title: "Top" }), thread("kid", { lineageKind: "subagent", parentThreadId: "top" }), thread("worker", { vibeWorker: { parentId: "top" } as never })],
      busy: new Set(["top", "kid", "worker"]),
      phone: async () => ["a phone call is in progress"],
    });
    await assert.rejects(updates.apply("owner"), (e: RpcError) => e.code === "invalid_params");
    assert.equal(launches.length, 0);

    l.release("20261017T031245-consumer");
    state.fail = new Error("launchctl: bootstrap failed");
    await assert.rejects(updates.apply("owner"), /bootstrap failed/);
    assert.equal(updates.status().applying, false);
    assert.match(updates.status().error ?? "", /Could not start installing 20261017T031245-consumer: launchctl: bootstrap failed/);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)), "no marker after a launch that never happened");

    state.fail = null;
    const result = await updates.apply("owner");
    assert.deepEqual(result, { ok: true, interrupted: ['"Top" is working', '"worker" is working', "a phone call is in progress"] });
    assert.equal(launches.length, 1);
    assert.equal(launches[0].allowLive, true, "the deploy preflight may cut off active chats");
    assert.deepEqual(JSON.parse(readFileSync(join(l.home, MARKER_FILE), "utf8")).threads, ["top"], "only top-level chats resume");
    assert.equal(updates.status().error, null);

    // A reply that starts after the cutover began is added at shutdown.
    state.threads.push(thread("late"));
    state.busy.add("late");
    assert.equal(updates.onShutdown(), UPDATE_RESTART_ERROR);
    assert.deepEqual(JSON.parse(readFileSync(join(l.home, MARKER_FILE), "utf8")).threads, ["top", "late"]);
  } finally {
    l.cleanup();
  }
});

test("a cutover that gives up before restarting clears applying, reports the log and is not auto-retried", async () => {
  const l = layout();
  try {
    l.release("20261017T031245-consumer");
    const { updates, launches } = manager(l);
    await updates.apply("owner");
    assert.equal(updates.onShutdown() !== null, true);
    writeFileSync(launches[0].exitFile, "1\n");
    await updates.refresh();
    const s = updates.status();
    assert.equal(s.applying, false);
    assert.match(s.error ?? "", /Installing 20261017T031245-consumer stopped before restarting \(exit 1\)\. See .*core-update-20261017T031245-consumer-.*\.log/);
    assert.deepEqual(s.blockedBy, ["installing 20261017T031245-consumer failed earlier; use Restart to try again"]);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
    assert.equal(updates.onShutdown(), null, "an ordinary stop after that is not an update restart");
    await updates.apply("owner"); // the owner may retry
    assert.equal(launches.length, 2);
  } finally {
    l.cleanup();
  }
});

test("restart marker: a fresh one stays until claimed once; stale or corrupt ones are deleted", () => {
  const l = layout();
  try {
    assert.equal(readRestartMarker(l.home), null);
    const now = Date.parse("2026-10-17T03:20:00Z");
    writeMarker(l.home, { release: "r", from: "p", at: new Date(now - 60_000).toISOString(), threads: ["a"], exitFile: "/x.exit" });
    assert.deepEqual(readRestartMarker(l.home, now), { release: "r", from: "p", at: new Date(now - 60_000).toISOString(), threads: ["a"], exitFile: "/x.exit" });
    assert.ok(existsSync(join(l.home, MARKER_FILE)), "reading does not consume it");
    assert.equal(claimMarker(l.home), true);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
    assert.equal(claimMarker(l.home), false, "never twice");
    assert.equal(readRestartMarker(l.home, now), null);
    writeMarker(l.home, { release: "r", from: "p", at: new Date(now - 16 * 60_000).toISOString(), threads: ["a"] });
    assert.equal(readRestartMarker(l.home, now), null, "stale");
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
    writeFileSync(join(l.home, MARKER_FILE), "{not json");
    assert.equal(readRestartMarker(l.home, now), null);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
  } finally {
    l.cleanup();
  }
});

function agentRig() {
  const store = new Store(":memory:");
  const requests: ProviderRequest[] = [];
  let hold = Promise.resolve();
  const handle: PluginHandle = {
    manifest: { id: "fake", version: "0.1.0", protocolVersion: 1, server: "server.js", permissions: [], contributes: { providers: ["fake"], tools: [] } },
    state: "active",
    error: null,
    provider: {
      listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
      async *stream(req) {
        requests.push(structuredClone({ ...req, signal: undefined }));
        await hold;
        yield { type: "text", text: "continuing" };
        yield { type: "done", finishReason: "stop", usage: null };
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
  const runner = { exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }), readFile: async () => ({ text: "", truncated: false }), writeFile: async () => {}, stat: async () => null, listDir: async () => [], home: async () => "/h" } as Runner;
  const agent = new Agent({ store, plugins, runnerFor: () => runner });
  for (const t of [thread("top"), thread("kid", { lineageKind: "subagent", parentThreadId: "top" }), thread("other")]) store.appendEvent({ type: "thread/created", thread: t });
  return { store, agent, requests, setHold: (p: Promise<void>) => (hold = p) };
}

test("resume after an update restart: one hidden turn per top-level chat, with the notice; subagents skipped", async () => {
  const { store, agent, requests } = agentRig();
  const host = { getThread: (id: string) => store.getThread(id), startHidden: (id: string, p: string, n: string) => agent.startHidden(id, p, n) };
  const resumed = resumeAfterUpdate(host, { release: "20261017T031245-consumer", from: CURRENT, at: new Date().toISOString(), threads: ["top", "top", "kid", "gone"] }, "20261017T031245-consumer");
  assert.deepEqual(resumed, ["top"]);
  await agent.whenIdle("top");
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0].messages), new RegExp(RESUME_PROMPT.slice(0, 60)));
  const items = store.snapshot("top").items;
  const notices = items.filter((i) => i.kind === "notice");
  assert.deepEqual(notices.map((n) => n.kind === "notice" && n.text), ["Apollo updated to 20261017T031245-consumer and resumed this reply."]);
  assert.equal(items.some((i) => i.kind === "user_message"), false, "the prompt is hidden from the owner");
  assert.equal(store.snapshot("kid").turns.length, 0, "the subagent's parent decides");
  assert.equal(store.snapshot("other").turns.length, 0, "chats not in the marker stay put");

  const rolledBack = resumeAfterUpdate(host, { release: "20261017T031245-consumer", from: CURRENT, at: new Date().toISOString(), threads: ["other"] }, CURRENT);
  assert.deepEqual(rolledBack, ["other"]);
  await agent.whenIdle("other");
  assert.match(JSON.stringify(store.snapshot("other").items), /Apollo could not install 20261017T031245-consumer, restarted on 20261016T221839-consumer and resumed this reply\./);
  store.close();
});

test("resume after an update restart: cut-off agents resume on their own first, and every prompt names its running command jobs", async () => {
  const { store, agent, requests } = agentRig();
  const told: string[][] = [];
  const host = {
    getThread: (id: string) => store.getThread(id),
    startHidden: (id: string, p: string, n: string) => agent.startHidden(id, p, n),
    runningJobs: (id: string) => (id === "kid" ? ["job-1 (python scar_detector.py --batch)"] : []),
    agentsResumed: (ids: string[]) => told.push(ids),
  };
  const resumed = resumeAfterUpdate(host, { release: "20261017T031245-consumer", from: CURRENT, at: new Date().toISOString(), threads: ["top"] }, "20261017T031245-consumer", ["kid", "kid", "top", "gone"]);
  assert.deepEqual(resumed, ["kid", "top"], "the agent once, then its parent; a top-level id in the agent list is not an agent");
  assert.deepEqual(told, [["kid"]]);
  await agent.whenIdle("kid");
  await agent.whenIdle("top");
  const sent = (id: string) => JSON.stringify(requests.find((r) => JSON.stringify(r.messages).includes(id === "kid" ? "continue your task" : "continue the owner's request"))?.messages);
  assert.match(sent("kid"), /continue your task from where you stopped/);
  assert.match(sent("kid"), /still running and will report here when they end; do not start them again: job-1 \(python scar_detector\.py --batch\)/);
  assert.match(sent("kid"), /nohup/);
  assert.match(sent("top"), /Your agents that the restart cut off were resumed automatically/);
  assert.doesNotMatch(sent("top"), /job-1/);
  assert.equal(resumePrompt(RESUME_PROMPT, [], false).includes("resumed automatically"), false);
  store.close();
});

test("a shutdown for an update ends running turns with the update error", async () => {
  const { store, agent, setHold } = agentRig();
  const gate = Promise.withResolvers<void>();
  setHold(gate.promise);
  agent.prompt("top", "work");
  await flush();
  const ended = new Promise<string | null>((r) => store.onEvent(({ event }) => event.type === "turn/ended" && r(event.turn.error)));
  await agent.shutdown({ reason: UPDATE_RESTART_ERROR });
  assert.equal(await ended, UPDATE_RESTART_ERROR);
  assert.equal(store.snapshot("top").turns[0].status, "aborted");
  assert.equal(agent.startHidden("other", "x", "y"), false, "nothing starts while closing");
  gate.resolve();
  store.close();
});

test("launch command: a separate one-shot launchd job running the candidate's deploy script", () => {
  const spec: CutoverSpec = {
    candidate: "20261017T031245-consumer",
    live: CURRENT,
    script: "/Users/me/Library/Application Support/Apollo/releases/20261017T031245-consumer/infra/apollo/deploy/apollo-deploy-consumer.sh",
    cwd: "/Users/me/.apollo-staging",
    log: "/Users/me/.apollo/logs/core-update-x.log",
    exitFile: "/Users/me/.apollo/logs/core-update-x.exit",
    stateFile: "/Users/me/.apollo/update-state.json",
    node: "/Users/me/.local/node/bin/node",
    allowLive: false,
  };
  const job = launchdJob(spec, { uid: 501, jobDir: "/tmp/apollo-update-abc", label: "com.example.apollo.update.20261017T031245-consumer.1" });
  assert.deepEqual(job.args, ["bootstrap", "gui/501", "/tmp/apollo-update-abc/com.example.apollo.update.20261017T031245-consumer.1.plist"]);
  assert.equal(job.wrapperPath, "/tmp/apollo-update-abc/cutover.sh");
  assert.match(job.plist, /<key>Label<\/key><string>com\.example\.apollo\.update\.20261017T031245-consumer\.1<\/string>/);
  assert.match(job.plist, /<key>KeepAlive<\/key><false\/>/);
  assert.match(job.plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(job.plist, /<key>APOLLO_UPDATE_SCRIPT<\/key><string>\/Users\/me\/Library\/Application Support\/Apollo\/releases\/20261017T031245-consumer\/infra\/apollo\/deploy\/apollo-deploy-consumer\.sh<\/string>/);
  assert.doesNotMatch(job.plist, /APOLLO_ALLOW_LIVE_CUTOVER/, "auto-apply keeps the deploy's busy-chat preflight");
  assert.doesNotMatch(job.plist, /com\.example\.apollo<\/string>/, "never the core's own label");
  const live = launchdJob({ ...spec, allowLive: true, cwd: "/a&b<c>" }, { uid: 501, jobDir: "/tmp/j", label: "l" });
  assert.match(live.plist, /<key>APOLLO_ALLOW_LIVE_CUTOVER<\/key><string>1<\/string>/);
  assert.match(live.plist, /\/a&amp;b&lt;c&gt;/);
  assert.match(CUTOVER_WRAPPER, /\/bin\/bash "\$APOLLO_UPDATE_SCRIPT" deploy "\$APOLLO_UPDATE_CANDIDATE" "\$APOLLO_UPDATE_LIVE" --ack-restart-includes-phone-bridge/);
  if (process.platform === "darwin" && existsSync("/usr/bin/plutil")) {
    const dir = mkdtempSync(join(tmpdir(), "apollo-plist-"));
    try {
      writeFileSync(join(dir, "j.plist"), live.plist);
      const lint = spawnSync("/usr/bin/plutil", ["-lint", join(dir, "j.plist")], { encoding: "utf8" });
      assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function runWrapper(dir: string, code: number) {
  const jobDir = join(dir, `job-${code}`);
  mkdirSync(jobDir);
  writeFileSync(join(jobDir, "cutover.sh"), CUTOVER_WRAPPER);
  writeFileSync(join(dir, "deploy.sh"), `echo "deploy args: $*"; echo "cwd: $PWD"; exit ${code}\n`);
  const r = spawnSync("/bin/bash", [join(jobDir, "cutover.sh")], {
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      APOLLO_UPDATE_CANDIDATE: "20261017T031245-consumer",
      APOLLO_UPDATE_LIVE: CURRENT,
      APOLLO_UPDATE_SCRIPT: join(dir, "deploy.sh"),
      APOLLO_UPDATE_CWD: dir,
      APOLLO_UPDATE_LOG: join(dir, "u.log"),
      APOLLO_UPDATE_EXIT: join(dir, `u${code}.exit`),
      APOLLO_UPDATE_STATE: join(dir, STATE_FILE),
      APOLLO_UPDATE_NODE: process.execPath,
      APOLLO_UPDATE_JOBDIR: jobDir,
      APOLLO_UPDATE_LABEL: "test-label",
      APOLLO_UPDATE_LAUNCHCTL: "/usr/bin/true",
    },
  });
  return { status: r.status, jobDir, exitFile: join(dir, `u${code}.exit`) };
}

test("the cutover wrapper logs the deploy, records its exit code atomically, records a real failure and removes its job directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-wrapper-"));
  try {
    writeFileSync(join(dir, STATE_FILE), JSON.stringify({ failed: ["20261001T000000-consumer"], installed: [CURRENT], other: 1 }));
    const blocked = runWrapper(dir, 2);
    assert.equal(blocked.status, 2);
    assert.equal(readFileSync(blocked.exitFile, "utf8"), "2\n");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")).failed, ["20261001T000000-consumer"], "a blocked deploy is not a failure");

    const r = runWrapper(dir, 3);
    assert.equal(r.status, 3);
    const log = readFileSync(join(dir, "u.log"), "utf8");
    assert.match(log, /deploy args: deploy 20261017T031245-consumer 20261016T221839-consumer --ack-restart-includes-phone-bridge/);
    assert.match(log, new RegExp(`cwd: ${dir.replace(/^\/private/, "(/private)?")}`));
    assert.match(log, /deploy exited 3/);
    assert.equal(readFileSync(r.exitFile, "utf8"), "3\n");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")), { failed: ["20261001T000000-consumer", "20261017T031245-consumer"], installed: [CURRENT], other: 1 });
    assert.deepEqual(readdirSync(dir).filter((n) => n.includes(".tmp")), [], "no temp files left behind");
    assert.ok(!existsSync(r.jobDir));
    // Missing state file: the wrapper creates it.
    rmSync(join(dir, STATE_FILE));
    runWrapper(dir, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")).failed, ["20261017T031245-consumer"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit files: only a whole integer counts as finished", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-exit-"));
  try {
    const f = join(dir, "x.exit");
    assert.equal(readExitCode(f), null, "missing");
    for (const [text, code] of [["", null], ["\n", null], ["1x", null], ["abc", null], ["1\n", 1], ["0", 0], [" 2 \n", 2]] as const) {
      writeFileSync(f, text);
      assert.equal(readExitCode(f), code, JSON.stringify(text));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchctl list parsing keeps only update jobs", () => {
  assert.deepEqual(parseLaunchctlList(`PID\tStatus\tLabel\n123\t0\tcom.example.apollo\n456\t0\t${JOB_PREFIX}r.1\n-\t0\t${JOB_PREFIX}r.2\n`), [
    { label: `${JOB_PREFIX}r.1`, pid: 456 },
    { label: `${JOB_PREFIX}r.2`, pid: null },
  ]);
});

// ---------- Review fixes: the rollback loop, blocked deploys, the watchdog ----------

const CAND = "20261017T031245-consumer";

test("a release counts as failed from its exit files (not 0, not blocked) and update-state.json", () => {
  const l = layout();
  try {
    const logs = join(l.home, "logs");
    mkdirSync(logs);
    writeFileSync(join(logs, `core-update-${CAND}-20261017T031245123Z.exit`), "0\n");
    writeFileSync(join(logs, "core-update-20261017T040000-consumer-20261017T040000000Z.exit"), "2\n");
    writeFileSync(join(logs, "core-update-20261017T050000-consumer-20261017T050000000Z.exit"), ""); // still running
    assert.deepEqual([...failedReleases(l.home)], []);
    writeFileSync(join(logs, `core-update-${CAND}-20261017T041500000Z.exit`), "1\n");
    writeFileSync(join(l.home, STATE_FILE), JSON.stringify({ failed: ["20261017T060000-consumer"] }));
    assert.deepEqual([...failedReleases(l.home)].sort(), [CAND, "20261017T060000-consumer"]);
  } finally {
    l.cleanup();
  }
});

test("rollback loop: the old core that comes back after a failed deploy never auto-installs the candidate again", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const l = layout();
  try {
    l.release(CAND);
    // The old core restarted by the rollback: it never saw the attempt (no marker, nothing in update-state.json).
    const mkBackup = (files: string[]) => {
      const b = join(l.root, "backups", `20261017T031300Z-${CAND}`);
      mkdirSync(b, { recursive: true });
      for (const f of files) writeFileSync(join(b, f), "x");
    };
    // (c) The deploy's backup of apollo.db is there, but the wrapper has not written .exit yet.
    mkBackup(["core-baseline.json"]);
    assert.equal(backupExists(l.root, CAND), false, "a preflight-only backup (exit 2) does not count");
    mkBackup(["core-baseline.json", "apollo.db"]);
    assert.equal(backupExists(l.root, CAND), true);
    const { updates, launches } = manager(l);
    await updates.start();
    await flush();
    assert.deepEqual(updates.status().blockedBy, [`${CAND} was installed before and Apollo is back on ${CURRENT}; use Restart to install it again`]);
    mock.timers.tick(5 * 60_000);
    await flush();
    assert.equal(launches.length, 0, "no automatic reinstall");
    updates.stop();

    // (a) Without the backup, the wrapper's exit file alone blocks it.
    rmSync(join(l.root, "backups"), { recursive: true });
    const second = manager(l);
    await second.updates.refresh();
    assert.deepEqual(second.updates.status().blockedBy, [], "nothing recorded yet");
    mkdirSync(join(l.home, "logs"), { recursive: true });
    writeFileSync(join(l.home, "logs", `core-update-${CAND}-20261017T031245123Z.exit`), "1\n");
    await second.updates.refresh();
    assert.deepEqual(second.updates.status().blockedBy, [`installing ${CAND} failed earlier; use Restart to try again`]);
    // A held deploy.lock also holds auto-apply.
    rmSync(join(l.home, "logs"), { recursive: true });
    mkdirSync(join(l.root, "deploy.lock"));
    await second.updates.refresh();
    assert.deepEqual(second.updates.status().blockedBy, ["another install is in progress (deploy.lock is held)"]);
    second.updates.stop();
  } finally {
    mock.timers.reset();
    l.cleanup();
  }
});

test("manual rollback: a release this home ran before is not reinstalled automatically, even without a backup", async () => {
  const l = layout();
  try {
    l.release(CAND);
    // The newer release ran as the installed core (start() records it) ...
    const newer = manager(l, { current: CAND });
    await newer.updates.start();
    newer.updates.stop();
    assert.deepEqual(JSON.parse(readFileSync(join(l.home, STATE_FILE), "utf8")).installed, [CAND]);
    // ... then the owner pointed `current` back at the older one by hand.
    const older = manager(l);
    await older.updates.start();
    older.updates.stop();
    assert.deepEqual(older.updates.status().blockedBy, [`${CAND} was installed before and Apollo is back on ${CURRENT}; use Restart to install it again`]);
    const r = await older.updates.apply("owner");
    assert.deepEqual(r.interrupted, [], "history is not an interruption");
    assert.equal(older.launches.length, 1, "the owner may still reinstall it");
  } finally {
    l.cleanup();
  }
});

test("a blocked deploy (exit 2) is not a failure: applying clears, the error shows and the next quiet period tries again", async () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const l = layout();
  try {
    l.release(CAND);
    const { updates, launches } = manager(l);
    await updates.start();
    mock.timers.tick(15_000);
    await flush();
    assert.equal(launches.length, 1);
    writeFileSync(launches[0].exitFile, "2\n");
    await updates.refresh();
    const s = updates.status();
    assert.equal(s.applying, false);
    assert.match(s.error ?? "", /waited: the deploy preflight found a busy chat/);
    assert.deepEqual(s.blockedBy, []);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
    assert.deepEqual(updates.failed(), []);
    mock.timers.tick(15_000);
    await flush();
    assert.equal(launches.length, 2, "tried again after the quiet period");
    updates.stop();
  } finally {
    mock.timers.reset();
    l.cleanup();
  }
});

test("watchdog: a vanished update job resets applying; one still loaded is reported after 30 min and kept", async () => {
  const l = layout();
  try {
    l.release(CAND);
    const { updates, launches, state } = manager(l);
    await updates.apply("owner");
    const t0 = state.now;
    state.now = t0 + WATCHDOG_MS - 1;
    await updates.refresh();
    assert.equal(updates.status().applying, true);
    state.now = t0 + WATCHDOG_MS + 1;
    await updates.refresh();
    assert.deepEqual([updates.status().applying, updates.status().error], [true, null], "loaded and under 30 min: just wait");
    state.now = t0 + STUCK_MS + 1;
    await updates.refresh();
    assert.equal(updates.status().applying, true, "still waiting");
    assert.match(updates.status().error ?? "", new RegExp(`Installing ${CAND} is still running after 30 min \\(${JOB_PREFIX.replace(/\./g, "\\.")}`));
    assert.ok(existsSync(join(l.home, MARKER_FILE)));
    state.loaded = false;
    await updates.refresh();
    const s = updates.status();
    assert.equal(s.applying, false);
    assert.match(s.error ?? "", /ended without recording an exit code/);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)), "marker dropped");
    assert.equal(launches.length, 1);
    await updates.apply("owner"); // the owner can try again
    assert.equal(launches.length, 2);
  } finally {
    l.cleanup();
  }
});

test("startup sweep boots out leftover update jobs except a running one whose deploy holds the lock", async () => {
  const l = layout();
  try {
    const jobs = [
      { label: `${JOB_PREFIX}a.1`, pid: 4242 },
      { label: `${JOB_PREFIX}b.2`, pid: null },
    ];
    mkdirSync(join(l.root, "deploy.lock"));
    const locked = manager(l, { jobs });
    await locked.updates.start();
    locked.updates.stop();
    assert.deepEqual(locked.removed, [`${JOB_PREFIX}b.2`], "the running deploy that is restarting us survives");
    rmSync(join(l.root, "deploy.lock"), { recursive: true });
    const unlocked = manager(l, { jobs });
    await unlocked.updates.start();
    unlocked.updates.stop();
    assert.deepEqual(unlocked.removed, [`${JOB_PREFIX}a.1`, `${JOB_PREFIX}b.2`]);
    const off = manager(l, { jobs, enabled: false });
    await off.updates.start();
    assert.deepEqual(off.removed, [], "a dev or canary core never touches update jobs");
  } finally {
    l.cleanup();
  }
});

test("after an update restart the candidate resumes only once the deploy's exit file reads 0, and only once", async () => {
  const { store, agent } = agentRig();
  const l = layout();
  try {
    const errors: string[] = [];
    const failed: string[] = [];
    const started: string[] = [];
    const host = {
      getThread: (id: string) => store.getThread(id),
      startHidden: (id: string, p: string, n: string) => (started.push(n), agent.startHidden(id, p, n)),
      log: () => {},
      setError: (m: string) => void errors.push(m),
      markFailed: (r: string) => void failed.push(r),
    };
    const exitFile = join(l.home, "deploy.exit");
    const marker = { release: CAND, from: CURRENT, at: new Date().toISOString(), threads: ["top"], exitFile };
    writeMarker(l.home, marker);
    const pending = afterUpdateRestart(l.home, marker, CAND, host, { pollMs: 10, timeoutMs: 5000 });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(started.length, 0, "not before the deploy confirms");
    assert.ok(existsSync(join(l.home, MARKER_FILE)), "the marker stays meanwhile");
    writeFileSync(exitFile, "0\n");
    assert.deepEqual(await pending, ["top"]);
    assert.deepEqual(started, [`Apollo updated to ${CAND} and resumed this reply.`]);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
    await agent.whenIdle("top");
    assert.equal(await afterUpdateRestart(l.home, marker, CAND, host, { pollMs: 10, timeoutMs: 100 }), null, "never twice for one marker");
    assert.equal(started.length, 1);

    // The deploy failed after starting us: leave the marker for the core it rolls back to.
    writeMarker(l.home, marker);
    writeFileSync(exitFile, "1\n");
    assert.equal(await afterUpdateRestart(l.home, marker, CAND, host, { pollMs: 10 }), null);
    assert.ok(existsSync(join(l.home, MARKER_FILE)));
    // That old core: marker names a release that is not its own.
    assert.deepEqual(await afterUpdateRestart(l.home, marker, CURRENT, host), ["top"]);
    assert.deepEqual(failed, [CAND]);
    assert.match(errors.at(-1) ?? "", new RegExp(`Installing ${CAND} failed and Apollo rolled back to ${CURRENT}`));
    assert.equal(started.at(-1), `Apollo could not install ${CAND}, restarted on ${CURRENT} and resumed this reply.`);
    assert.ok(!existsSync(join(l.home, MARKER_FILE)));
    await agent.whenIdle("top");

    // No exit code in time: report it and resume nothing.
    rmSync(exitFile);
    writeMarker(l.home, marker);
    assert.equal(await afterUpdateRestart(l.home, marker, CAND, host, { pollMs: 10, timeoutMs: 50 }), null);
    assert.match(errors.at(-1) ?? "", /could not confirm that installing .* finished/);
    assert.equal(started.length, 2);
  } finally {
    store.close();
    l.cleanup();
  }
});

test("store.broadcast reaches listeners without growing the event log", () => {
  const store = new Store(":memory:");
  try {
    store.appendEvent({ type: "thread/created", thread: thread("t") });
    const head = store.seq();
    const seen: number[] = [];
    store.onEvent((env) => seen.push(env.seq));
    const status: CoreUpdateStatus = { current: CURRENT, staged: CAND, applying: false, blockedBy: [], error: null };
    const env = store.broadcast({ type: "update/changed", status });
    assert.deepEqual(seen, [head]);
    assert.equal(env.threadId, null);
    assert.equal(store.seq(), head, "nothing stored");
    assert.equal(store.replay(0, undefined, 100).events.some((e) => e.event.type === "update/changed"), false);
  } finally {
    store.close();
  }
});

// ---------- bin.ts end to end: startup recovery, resume and the RPCs ----------

const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const { port } = srv.address() as { port: number };
  await new Promise((r) => srv.close(r));
  return port;
}

async function bootCore(home: string, env: Record<string, string> = {}) {
  const repoRoot = resolve(coreDir, "../..");
  const pluginIds = readdirSync(join(repoRoot, "plugins"))
    .map((d) => join(repoRoot, "plugins", d, "apollo.plugin.json"))
    .filter((p) => existsSync(p))
    .map((p) => JSON.parse(readFileSync(p, "utf8")).id as string);
  writeFileSync(join(home, "config.json"), JSON.stringify({ plugins: { paths: [], disabled: pluginIds } }));
  const port = await freePort();
  const proc = spawn(process.execPath, [join(coreDir, "dist/bin.js"), "--home", home, "--port", String(port)], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...env } });
  let log = "";
  await new Promise<void>((ok, fail) => {
    const on = (c: Buffer) => {
      log += c.toString();
      if (/\[apollo:core\] listening/.test(log)) ok();
    };
    proc.stdout.on("data", on);
    proc.stderr.on("data", on);
    proc.on("exit", (code) => fail(new Error(`core exited ${code}: ${log}`)));
  });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc`);
  await new Promise((r, j) => { ws.once("open", r); ws.once("error", j); });
  let id = 0;
  const call = (method: string, params: unknown = {}) =>
    new Promise<{ result?: unknown; error?: { data?: { code?: string }; message: string } }>((r) => {
      const my = ++id;
      const on = (d: Buffer) => {
        const m = JSON.parse(String(d));
        if (m.id !== my) return;
        ws.off("message", on);
        r(m);
      };
      ws.on("message", on);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id: my, method, params }));
    });
  // A config without a token key gets one on first start (prepareHome); it is required on hello and never logged.
  const token = JSON.parse(readFileSync(join(home, "config.json"), "utf8")).token as string;
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await call("hello", { protocolVersion: 1 })).error?.data?.code, "unauthorized", "the written token is required");
  assert.equal((await call("hello", { protocolVersion: 1, token })).error, undefined);
  assert.ok(!log.includes(token), "token not logged");
  return {
    call,
    log: () => log,
    async stop() {
      ws.close();
      proc.removeAllListeners("exit");
      const exited = new Promise((r) => proc.once("exit", r));
      proc.kill("SIGTERM");
      await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    },
  };
}

function seed(home: string) {
  const store = new Store(join(home, "apollo.db"));
  const task_v1 = { roleSource: "model" as const, tools: "all" as const, requestLimit: 200, requestsUsed: 3 };
  for (const t of [thread("top", { status: "running" }), thread("kid", { status: "running", lineageKind: "subagent", parentThreadId: "top" }), thread("lane", { status: "running", lineageKind: "subagent", parentThreadId: "top", task_v1 })]) {
    store.appendEvent({ type: "thread/created", thread: t });
    store.appendEvent({ type: "turn/started", turn: { id: `${t.id}-t1`, threadId: t.id, index: 0, status: "running", startedAt: new Date().toISOString(), endedAt: null, error: null } });
  }
  store.close();
}

test("startup after an update restart labels cut-off turns, resumes top-level chats once and serves update/status", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-update-home-"));
  try {
    seed(home);
    writeMarker(home, { release: "20261017T031245-consumer", from: CURRENT, at: new Date().toISOString(), threads: ["top", "kid"] });
    const core = await bootCore(home, { APOLLO_RELEASE_ID: "20261017T031245-consumer" });
    try {
      assert.ok(!existsSync(join(home, MARKER_FILE)), "marker consumed");
      const top = (await core.call("thread/get", { threadId: "top" })).result as { turns: { error: string | null }[]; items: { kind: string; text?: string }[] };
      assert.equal(top.turns[0].error, UPDATE_RESTART_ERROR);
      // The resumed turn, then (from the resumed lane) its relayed result may start one more.
      assert.ok(top.turns.length >= 2, "resumed");
      assert.equal(top.items.filter((i) => i.kind === "notice" && i.text === "Apollo updated to 20261017T031245-consumer and resumed this reply.").length, 1, "resumed exactly once");
      const kid = (await core.call("thread/get", { threadId: "kid" })).result as { turns: { error: string | null }[] };
      assert.equal(kid.turns[0].error, UPDATE_RESTART_ERROR);
      assert.equal(kid.turns.length, 1, "an agent the task tool did not start is not resumed");
      const lane = (await core.call("thread/get", { threadId: "lane" })).result as { turns: { error: string | null }[] };
      assert.equal(lane.turns[0].error, UPDATE_RESTART_ERROR);
      assert.equal(lane.turns.length, 2, "a cut-off task agent resumes on its own");
      const status = await core.call("update/status");
      assert.deepEqual(status.result, { current: "20261017T031245-consumer", staged: null, applying: false, blockedBy: [], error: null }, "a temp home is never the installed core");
      const apply = await core.call("update/apply");
      assert.equal(apply.error?.data?.code, "invalid_params");
      assert.match(core.log(), /update restart .*resumed 2 of 2 chat\(s\) and 1 cut-off agent\(s\)/);
    } finally {
      await core.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startup after an ordinary crash (no marker) keeps \"core restarted\" and resumes nothing", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-update-home-"));
  try {
    seed(home);
    const core = await bootCore(home);
    try {
      const top = (await core.call("thread/get", { threadId: "top" })).result as { turns: { error: string | null }[] };
      assert.equal(top.turns[0].error, "core restarted");
      assert.equal(top.turns.length, 1);
    } finally {
      await core.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("startup on the candidate keeps the marker and resumes only after the deploy's exit file reads 0", async () => {
  const home = mkdtempSync(join(tmpdir(), "apollo-update-home-"));
  try {
    seed(home);
    const exitFile = join(home, "logs", "core-update-x.exit");
    mkdirSync(join(home, "logs"));
    writeMarker(home, { release: CAND, from: CURRENT, at: new Date().toISOString(), threads: ["top"], exitFile });
    const core = await bootCore(home, { APOLLO_RELEASE_ID: CAND });
    try {
      const turns = async () => ((await core.call("thread/get", { threadId: "top" })).result as { turns: { error: string | null }[] }).turns;
      const first = await turns();
      assert.equal(first[0].error, UPDATE_RESTART_ERROR, "cut-off turns are labelled at once");
      assert.equal(first.length, 1, "no resume before the deploy confirms");
      assert.ok(existsSync(join(home, MARKER_FILE)), "the marker waits for confirmation");
      writeFileSync(exitFile, "0\n");
      const deadline = Date.now() + 10_000;
      while ((await turns()).length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
      // The seeded lane resumes too, and its relayed result may start one more turn on top; the resume itself is once.
      const resumes = ((await core.call("thread/get", { threadId: "top" })).result as { items: { kind: string; text?: string }[] }).items.filter((i) => i.kind === "notice" && /resumed this reply/.test(i.text ?? ""));
      assert.ok((await turns()).length >= 2, "resumed once confirmed");
      assert.equal(resumes.length, 1, "exactly one resume");
      assert.ok(!existsSync(join(home, MARKER_FILE)));
    } finally {
      await core.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
