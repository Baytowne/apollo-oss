#!/usr/bin/env node
import { existsSync, readFileSync, watch } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import type { Item } from "@apollo/protocol";
import { Agent } from "./agent.js";
import { AttachmentStore } from "./attachments.js";
import { ArtifactStore } from "./artifacts.js";
import { loadConfig, loadEnvFile, orphanedPluginSettings, pinImageProvider, prepareHome, readPluginSecrets, resolveHome } from "./config.js";
import { BUILTIN_PLUGINS } from "./builtins.js";
import { usageReaderTargets } from "./usage-routing.js";
import { Connections } from "./connections.js";
import { afterUpdateRestart, CoreUpdates, installLayout, launchdLauncher, readRestartMarker, restartBlockers, UPDATE_RESTART_ERROR } from "./core-update.js";
import { createDesktopUpdates, releaseId } from "./desktop-update.js";
import { isRecord } from "./guards.js";
import { PluginThreads } from "./plugin-threads.js";
import { contributedSettings, declaredSignIn, discoverManifests, offByDefaultIds, PluginRegistry, readManifests } from "./plugins.js";
import { applySettingsPatch, createThread, startServer, webAuthFromConfig, type CoreContext } from "./rpc.js";
import { migrateLegacyAssistant } from "./legacy-assistant.js";
import { recoverForks } from "./sessions.js";
import { startPushDelivery } from "./push.js";
import { TurnAlerts } from "./alerts.js";
import { CREDENTIAL_ENV, homeGuard } from "./runner-local.js";
import { CommandJobs, commandRecoveryNote } from "./command-jobs.js";
import { Store } from "./store.js";
import { StoreReader } from "./store-reader.js";
import { startBloatPruner, startDeltaPruner } from "./delta-prune.js";
import { importMemoryUsage } from "./usage-import.js";
import { refreshHostPrices, type HostPriceSources } from "./host-prices.js";
import { importOmpFiles } from "./omp-usage.js";
import { LocalMemory } from "./memory-local.js";
import { reconcileInterruptedTools } from "./tool-recovery.js";
import { vibeModels } from "./vibe.js";
import { ensureChatScratch, isChatThread, threadRunnerRoot } from "./chat-surface.js";
import { ClientRegistry, DeviceContext } from "./devices.js";
import { connectionIdentity } from "./connection-identity.js";
import { startFreezeMonitor } from "./freeze-monitor.js";

const { values } = parseArgs({ options: { home: { type: "string" }, port: { type: "string" }, host: { type: "string" } } });

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const pkg: unknown = JSON.parse(readFileSync(join(here, "../package.json"), "utf8"));
const serverVersion = isRecord(pkg) && typeof pkg.version === "string" ? pkg.version : "0.0.0";

const home = resolveHome(values.home);
const hiddenEnv = loadEnvFile(home);
const builtinManifests = BUILTIN_PLUGINS.map((b) => b.manifest);
const builtinIds = new Set(builtinManifests.map((m) => m.id));
// First start: config.json with a random token and the bundled and built-in offByDefault plugins off (the token is never logged).
const prepared = prepareHome(home, () => offByDefaultIds(readManifests(discoverManifests(repoRoot, [])), builtinManifests));
if (prepared) console.error(`[apollo:core] ${prepared === "created" ? "created" : "added a token to"} ${join(home, "config.json")}`);
const config = loadConfig(home);
const port = values.port !== undefined ? Number(values.port) : config.port;
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port ${values.port}`);
const host = values.host ?? config.host;
const manifestPaths = discoverManifests(repoRoot, config.plugins.paths);
// A folder whose id is built in now is ignored (the registry logs it); the built-in's own manifest stands in for it.
const manifests = [...readManifests(manifestPaths).filter((m) => !builtinIds.has(m.id)), ...builtinManifests];
// image_generate has no default route any more: a home that never chose one keeps ChatGPT when codex-agent is here.
if (pinImageProvider(home, config, manifests.some((m) => m.id === "codex-agent"))) console.error(`[apollo:core] image-generate: kept the ChatGPT image route this home used by default (provider "chatgpt" in ${join(home, "config.json")})`);
// Plugins installed in-app never contribute settings or a sign-in to the core or other plugins. A built-in never is one.
const installedInApp = Object.keys(config.plugins.granted).filter((id) => !builtinIds.has(id));
// Before plugins start: a misconfigured web sign-in is fatal rather than failing open. The key never reaches plugin or runner env.
const webAuth = webAuthFromConfig(config.webAuth, process.env.APOLLO_WEB_SESSION_KEY, fetch, declaredSignIn(manifests, config.plugins.disabled, installedInApp));
delete process.env.APOLLO_WEB_SESSION_KEY;
// Set when the desktop runs this core on its own Electron binary; plugin forks re-add it, shell children must not inherit it.
delete process.env.ELECTRON_RUN_AS_NODE;

const stopFreezeMonitor = startFreezeMonitor({ dir: join(home, "logs", "freezes"), log: (message) => console.error(`[apollo:core] ${message}`) });
const store = new Store(join(home, "apollo.db"));
// Clients' big reads (chat snapshots, event pages) on a worker with its own read-only connection.
const reader = new StoreReader(join(home, "apollo.db"), store, (message) => console.error(`[apollo:core] ${message}`));
const plugins = new PluginRegistry();
plugins.toolPolicy = config.toolPolicy;
plugins.askBefore = config.askBefore;
plugins.memoryEnabled = config.memoryEnabled;
// Memory with zero setup: the core's own store serves it whenever no memory plugin is enabled (a running one wins).
plugins.localMemory = new LocalMemory(store);
for (const b of BUILTIN_PLUGINS) plugins.addBuiltin(b.def, b.manifest);
await plugins.start(manifestPaths, {
  // workspace-knowledge also gets the home and the skill/rule toggles (updated live via its `configure` rpc);
  // agent-tools gets the home whose credentials its searches leave out; code-navigation gets it for the same guard
  // (it reads project files and refuses home credential paths).
  settings: (id) => ({
    // What other installed plugins contribute for this one (contributes.settingsFor), under the owner's own settings.
    ...contributedSettings(manifests, id, config.plugins.disabled, installedInApp),
    ...config.plugins.settings[id],
    ...(id === "model-litellm" && { compatBaseUrl: config.plugins.settings["model-openrouter"]?.compatBaseUrl, compatName: config.plugins.settings["model-openrouter"]?.compatName }),
    ...(id === "model-openrouter" && (!config.plugins.disabled.includes("model-litellm") || existsSync(join(home, "secrets", "model-litellm", "connections.json"))) && { compatManagedExternally: true }),
    ...(id === "workspace-knowledge" && { homeDir: home, disabledSkills: config.disabledSkills, disabledRules: config.disabledRules }),
    ...(["agent-tools", "code-navigation", "codex-agent", "cursor-agent", "grok-agent", "model-antigravity", "model-openrouter", "model-litellm", "model-ollama", "image-fal", "mcp-bridge"].includes(id) && { homeDir: home }),
    // A usage add-on reads the keys its target plugins keep under <home>/secrets/<target>/.
    ...(usageReaderTargets(manifests, id, installedInApp).length > 0 && { homeDir: home }),
  }),
  disabled: config.plugins.disabled,
  bundledDir: join(repoRoot, "plugins"),
  granted: (id) => config.plugins.granted[id],
  secrets: (id) => ({
    // A usage add-on gets its targets' app-saved secrets; spawnPlugin passes only the names its own secretRefs list.
    ...Object.assign({}, ...usageReaderTargets(manifests, id, installedInApp).map((t) => readPluginSecrets(home, t))),
    ...(id === "model-litellm" ? readPluginSecrets(home, "model-openrouter") : {}),
    ...readPluginSecrets(home, id),
  }),
  env: process.env,
});
// Settings for a plugin that is no longer installed (e.g. the removed assistant plugin) stay in config.json untouched.
{
  const orphaned = orphanedPluginSettings(config, plugins.summaries().map((p) => p.id));
  if (orphaned.length) console.error(`[apollo:core] settings kept for plugins that are not installed: ${orphaned.join(", ")}`);
}
const connections = new Connections(store, plugins, { get hiddenEnv() { return [...hiddenEnv, ...plugins.summaries().flatMap((p) => p.secretRefs ?? [])]; }, guard: homeGuard(home) });
connections.ensureDefault();
const attachments = new AttachmentStore(home, store.db);
const artifacts = new ArtifactStore(home, store);
const clients = new ClientRegistry();
const devices = new DeviceContext({
  clients,
  connection: (id) => store.listConnections().find((c) => c.id === id) ?? null,
  connections: () => store.listConnections(),
  runner: (c) => connections.runner(c, null),
  getThread: (id) => store.getThread(id) ?? null,
  guard: homeGuard(home),
});
// Background command jobs. The jobs manager and the agent refer to each other (hooks -> agent, agent deps -> jobs), so
// both are annotated. No temporal-dead-zone access at runtime: the hooks run only from `sweep()`, which the constructor
// schedules (setImmediate, then setInterval) and never calls itself; `new Agent` only stores its deps. Everything from
// here to the first top-level `await` (startServer) runs in one synchronous stretch, so `agent` is initialised and the
// restart recovery below has run before any sweep. Should a hook ever run early anyway, the ReferenceError becomes a
// failed delivery attempt and the outbox row stays pending. Survivors are reconciled, never relaunched.
const commandJobs: CommandJobs = new CommandJobs({
  db: store.db,
  // Throws for a connection that is gone; never substitutes another one.
  runnerFor: (connectionId, projectRoot) => connections.runner(connections.require(connectionId), projectRoot),
  // Apollo credentials and every key of the private env file, plus the plugins' secret refs, may not be set by a job.
  get reservedEnv() { return [...CREDENTIAL_ENV, ...hiddenEnv, ...plugins.summaries().flatMap((p) => p.secretRefs ?? [])]; },
  onSettled: (job, text, key): Promise<void> => agent.deliverCommandOutcome(job, text, key),
  toolResultPersisted: (threadId, toolCallId): boolean => agent.commandToolResultPersisted(threadId, toolCallId),
  // Live-only, like update/changed: clients show running jobs above the composer and in the sidebar, and read
  // `command_jobs/list` on (re)connect. Includes what the first sweep after a restart settles.
  onChange: (job) => void store.broadcast({ type: "command_job/updated", job }),
  // A Chat thread's job on its own (local) connection starts in that chat's scratch folder, like its other tools.
  defaultRoot: (owner) => {
    const t = store.getThread(owner.threadId);
    if (!t || !isChatThread(t) || t.connectionId !== owner.connectionId || connections.require(owner.connectionId).kind !== "local") return null;
    return ensureChatScratch(home, t, (id) => store.getThread(id));
  },
});
const alerts = new TurnAlerts(store);
clients.onInteraction = (threadId, app) => alerts.arm(threadId, app);
const agent: Agent = new Agent({
  store,
  plugins,
  commandJobs,
  alerts,
  attachments,
  artifacts,
  // A Chat thread's tools start in its scratch folder (<home>/chat-files/<root id>); its projectRoot stays null.
  runnerFor: (t) => {
    const conn = connections.require(t.connectionId);
    return connections.runner(conn, threadRunnerRoot(home, t, (id) => store.getThread(id), conn.kind === "local"));
  },
  connectionIdentity: (t) => connectionIdentity(connections.require(t.connectionId)),
  devices,
  // Read at each spawn, so a settings change applies without a restart.
  vibeModels: () => vibeModels(config.plugins.settings.vibe),
  modelRoles: () => config.modelRoles,
  defaultAgentRole: () => config.defaultAgentRole,
  // Read at every check, so the owner's compaction settings apply without a restart.
  compactionSettings: () => config.compaction,
  localOnly: () => config.localOnly,
  // The owner's own settings path (validated patch, plugin gate, knowledge toggles), reached from a chat's update_settings
  // tool after the owner approves. `core` is built below; the closure runs at call time, long after it exists.
  applySettings: (patch) => applySettingsPatch(core, patch),
  memoryHome: home,
});

recoverForks(store);
const current = releaseId(repoRoot);
const layout = installLayout(repoRoot, home, current);
// Written just before an update cutover; present and fresh only when this start is that update's restart. It stays on
// disk until the resume below claims it (the candidate only once the deploy confirms it).
const restart = readRestartMarker(home);
// Crash recovery: nothing is running in a fresh process. Unfinished tool calls close first, inside their turns, as not
// run or as interrupted with an unknown outcome and their partial output; none is re-executed.
reconcileInterruptedTools(store, restart ? "Apollo restarted to install an update" : "the Apollo core restarted", (item, started) =>
  commandRecoveryNote(commandJobs, { threadId: item.threadId, toolCallId: item.toolCallId, name: item.name, started, input: item.input }));
// Task agents this update restart cuts off mid-turn resume on their own below (not owner-paused or budget-parked ones).
const cutAgents: string[] = [];
for (const turn of store.runningTurns()) {
  const t = store.getThread(turn.threadId);
  if (restart && t && t.lineageKind === "subagent" && t.task_v1 && !t.vibeWorker && !t.agentPaused && !t.task_v1.budgetPaused) cutAgents.push(t.id);
  if (t)
    store.appendEvent({ type: "turn/ended", turn: { ...turn, status: "aborted", endedAt: new Date().toISOString(), error: restart ? UPDATE_RESTART_ERROR : "core restarted" } });
}
// A provider request the old process never finished ends now, so it is counted (with no usage) and never looks live.
for (const row of store.db.prepare("SELECT json FROM items WHERE json_extract(json, '$.kind') = 'model_request' AND json_extract(json, '$.endedAt') IS NULL").all() as { json: string }[]) {
  const item = JSON.parse(row.json) as Extract<Item, { kind: "model_request" }>;
  if (store.getThread(item.threadId)) store.appendEvent({ type: "item/completed", item: { ...item, endedAt: new Date().toISOString(), error: restart ? UPDATE_RESTART_ERROR : "core restarted" } });
}
// Agent pauses live in the process that made them, so none survive a restart either.
for (const t of store.listThreads())
  if (t.status !== "idle" || t.agentPaused) store.updateThread(t.id, { status: "idle", ...(t.agentPaused ? { agentPaused: false } : {}) });
// The removed assistant plugin's chats become ordinary Chat chats, before plugin threads recover any background job.
{
  const local = new Set(store.listConnections().filter((c) => c.kind === "local").map((c) => c.id));
  const m = migrateLegacyAssistant(store, (id) => local.has(id));
  if (m.released.length || m.jobsCancelled)
    console.error(`[apollo:core] removed assistant plugin: released ${m.released.length} chat(s), ${m.toChat.length} moved to Chat, ${m.jobsCancelled} unfinished job(s) cancelled`);
}

// The event-sink plugin (phone notifications), when one is installed and running.
const push = plugins.withCapability("event-sink");
const stopPush = push?.state === "active" ? startPushDelivery(store, push, (message) => console.error(`[apollo:core] ${message}`)) : null;

const desktopUpdates = createDesktopUpdates(repoRoot, { version: current });
const busy = (t: Parameters<Agent["assertIdle"]>[0]) => {
  // An agent parked at its request budget already handed its parent a checkpoint, and resume_subagent continues it
  // after a restart (task_v1.budgetPaused survives one), so it does not hold an update back.
  if (agent.budgetParked(t.id)) return false;
  // A parent chat waiting on running or ready detached subagents is actively working: hold auto-updates and record
  // it in update-restart.json if the owner forces a restart.
  if (agent.ownerJobs.pending(t.id)) return true;
  try {
    agent.assertIdle(t);
    return false;
  } catch {
    return true;
  }
};
const coreUpdates = new CoreUpdates({
  home,
  current,
  ...layout,
  threads: () => store.listThreads(),
  busy,
  // Restart-guard plugins (a live phone line, a shared-model reply in flight) list what an install would cut off; none
  // installed, nothing to wait for.
  guards: async () => (await Promise.all(plugins.allWithCapability("restart-guard").map((guard) => restartBlockers(() => guard.callRpc("activity", null))))).flat(),
  launcher: launchdLauncher(),
  // Live-only: it changes on every turn start and end while something is staged, so it never grows the event log.
  emit: (status) => store.broadcast({ type: "update/changed", status }),
  log: (message) => console.error(`[apollo:core] update: ${message}`),
});
store.onEvent(({ event }) => {
  if (event.type === "turn/started" || event.type === "turn/ended" || event.type === "thread/updated" || event.type.startsWith("approval/") || event.type.startsWith("question/")) coreUpdates.poke();
});
const core: CoreContext = { store, reader, plugins, connections, agent, attachments, artifacts, commandJobs, config, serverVersion, home, desktopUpdates, coreUpdates, clients };
// ctx.threads: plugin-owned chats live on the local connection with no project, like a plain new chat.
plugins.serveThreads(
  new PluginThreads({
    store,
    agent,
    attachments,
    clients,
    create: (title, pinned) => {
      const all = store.listConnections();
      const conn = all.find((c) => c.kind === "local") ?? all[0];
      return createThread(core, { connectionId: conn.id, projectRoot: null, title, pinned });
    },
  }),
);
const server = await startServer(core, host, port, {
  auth: webAuth,
  root: join(repoRoot, "apps/web/dist"),
});
console.error(`[apollo:core] listening ws://${host}:${server.port}/rpc`);
void coreUpdates.start((dir, onChange) => watch(dir, { persistent: false }, onChange));
// After an update restart: each chat that was replying continues once, as a hidden turn. On the candidate that waits
// for the deploy's exit file to read 0; on a rolled-back core it marks the release failed and resumes at once.
if (restart) {
  const host = {
    getThread: (id: string) => store.getThread(id),
    startHidden: (id: string, prompt: string, notice: string) => agent.startHidden(id, prompt, notice),
    agentsResumed: (ids: string[]) => void agent.ownerJobs.markResumed(ids),
    runningJobs: (id: string) => commandJobs?.activeSummaries(id).map((j) => `${j.id} (${j.label})`) ?? [],
    log: (message: string) => console.error(`[apollo:core] update: ${message}`),
    setError: (message: string) => coreUpdates.setError(message),
    markFailed: (release: string) => coreUpdates.markFailed(release),
  };
  void afterUpdateRestart(home, restart, current ?? "development", host, { agents: cutAgents }).then(
    (resumed) => console.error(`[apollo:core] update restart (${restart.from || "?"} -> ${restart.release}, running ${current}): resumed ${resumed?.length ?? 0} of ${restart.threads.length} chat(s) and ${cutAgents.length} cut-off agent(s)`),
    (e: Error) => console.error(`[apollo:core] update restart resume failed: ${e.message}`),
  ).finally(() => agent.deliverReadyResults());
} else setTimeout(() => agent.deliverReadyResults(), 5_000);
// OMP-style idle compaction: sweep every five minutes; a chat untouched for ten minutes is compacted if it is over the
// owner's threshold. Nothing happens to chats under it, so a quiet core does no work.
agent.startIdleCompaction({ everyMs: 5 * 60_000, idleMs: 10 * 60_000 });
const stopDeltaPruner = startDeltaPruner(store, (message) => console.error(`[apollo:core] ${message}`), { reader });
const stopBloatPruner = startBloatPruner(store, (message) => console.error(`[apollo:core] ${message}`));
// The memory backend's own model requests (Hindsight keeps its trace for a day): read into the usage ledger at start
// and every ten minutes, so analytics holds them with everything Apollo sent.
let importingUsage = false;
const importUsage = () => {
  if (importingUsage || stopping) return;
  importingUsage = true;
  void importMemoryUsage(store, plugins.memory())
    .catch((e: Error) => console.error(`[apollo:core] memory usage import failed: ${e.message}`))
    .finally(() => { importingUsage = false; });
};
setTimeout(importUsage, 30_000).unref();
setInterval(importUsage, 10 * 60_000).unref();
// Analytics prices what it can: the rates custom APIs publish are re-read, and every ledger row a card now covers
// (earlier requests included) is priced. At start (once the plugins answer) and every half hour.
let pricing = false;
const hostPriceSources: HostPriceSources = {
  async connections() {
    const litellm = plugins.get("model-litellm");
    if (!litellm) return [];
    const res = (await litellm.callRpc("connections/list", {})) as { connections?: { id?: unknown; name?: unknown; baseUrl?: unknown }[] } | null;
    return (res?.connections ?? []).flatMap((c) => (typeof c.id === "string" && typeof c.name === "string" && typeof c.baseUrl === "string" ? [{ id: c.id, name: c.name, baseUrl: c.baseUrl }] : []));
  },
  models: () => plugins.modelCatalog.listModels(),
};
// Usage recovered from an earlier harness (OMP) waits in ~/.apollo/usage-imports until the core adds it itself.
const importEarlierUsage = () => {
  try {
    const r = importOmpFiles(store, join(home, "usage-imports"));
    if (r.files) console.error(`[apollo:core] imported ${r.added} earlier request(s) from ${r.files} OMP usage file(s)`);
  } catch (e) {
    console.error(`[apollo:core] OMP usage import failed: ${(e as Error).message}`);
  }
};
// fal's own record of what the key spent, by day, for Analytics' pay-per-use total.
const readFal = async () => {
  const fal = plugins.get("image-fal");
  if (!fal) return;
  try {
    const r = (await fal.callRpc("spend", {})) as { days?: Record<string, number>; connected?: boolean } | null;
    if (r?.connected && r.days) store.setExternalSpend("fal", r.days);
  } catch (e) {
    console.error(`[apollo:core] fal spend read failed: ${(e as Error).message}`);
  }
};
const refreshPrices = () => {
  if (pricing || stopping) return;
  pricing = true;
  importEarlierUsage();
  void readFal();
  void refreshHostPrices(store, hostPriceSources)
    .catch((e: Error) => {
      console.error(`[apollo:core] host price read failed: ${e.message}`);
      return refreshHostPrices(store, null);
    })
    .then((n) => { if (n) console.error(`[apollo:core] priced ${n} earlier usage record(s)`); })
    .catch((e: Error) => console.error(`[apollo:core] usage re-pricing failed: ${e.message}`))
    .finally(() => { pricing = false; });
};
setTimeout(refreshPrices, 45_000).unref();
setInterval(refreshPrices, 30 * 60_000).unref();

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  console.error("[apollo:core] shutting down");
  stopFreezeMonitor();
  stopDeltaPruner();
  stopBloatPruner();
  stopPush?.();
  // An update cutover is stopping us: turns end as cut off by the update and every replying chat is in the marker.
  const reason = coreUpdates.onShutdown();
  coreUpdates.stop();
  await server.close();
  await agent.shutdown(reason ? { reason } : {});
  await plugins.stopAll();
  await reader.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
