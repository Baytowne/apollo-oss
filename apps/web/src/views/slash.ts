// Slash commands for the composer. Names, hints and behavior follow OMP's slash commands
// (oh-my-pi packages/coding-agent/src/slash-commands, MIT, © 2025 Mario Zechner).
import type { CommandInfo_v1, Item, ModelInfo, SkillInfo, Thread, ThinkingLevel, ThreadMode } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { hasOlder, type Store } from "../client/store";
import { loadAllHistory } from "../client/history";
import type { SettingsSection } from "./Settings";
import type { CommandWhere } from "./desk/Commands";
import { agentEntry, agentLabel } from "./agentEntry";
import { modelLabel, tokenCount } from "./common";
import { retentionLockText } from "./retention";

/** A card above the composer; `text` is markdown, null while the answer is on its way. */
export interface SlashCard {
  title: string;
  text: string | null;
}

/** What a command can reach: the chat (null on an unsent new chat) and the composer that hosts the menu. */
export interface SlashEnv {
  call: Call;
  store: Store;
  thread: Thread | null;
  /** Without a thread: the new-session screen's computer and picked folder, so the menu lists that folder's commands. */
  where?: CommandWhere | null;
  /** The model the composer shows: the thread's, or the new chat's draft. */
  model: string;
  /** The mode the composer shows: the thread's, or the new chat's draft. */
  mode: ThreadMode;
  models: ModelInfo[];
  setModel(model: string, thinking?: ThinkingLevel): unknown;
  setThinking(level: ThinkingLevel): unknown;
  setMode(mode: ThreadMode): unknown;
  /** Sends `text` as an ordinary message (with the composer's files), optionally as a guided interview. */
  send(text: string, directive?: "guided-goal" | "guided-plan"): unknown;
  /** Runs one of the owner's commands (`thread/command/run`, with the composer's files); absent where none can run. */
  runCommand?(name: string, args: string): Promise<unknown>;
  openModelPicker(): void;
  openSettings(section?: SettingsSection): void;
  newChat?: () => void;
  resetChat?: () => Promise<unknown>;
  openPalette?: () => void;
  openThread?: (id: string) => void;
  show(card: SlashCard): void;
  /** Asks first; `run` happens only after the owner confirms. */
  confirm(question: string, action: string, run: () => Promise<unknown>): void;
}

export interface SlashCommand {
  name: string;
  /** Shown after the name: `<required>` or `[optional]`. */
  args?: string;
  description: string;
  /** Why it can't run right now, or null. */
  blocked?: (env: SlashEnv) => string | null;
  /** Where an owner's command comes from (Project, Personal, Claude Code), shown on its row. */
  source?: string;
  /** Picking it puts `/name ` in the box for its arguments instead of running it at once. */
  takesArgs?: boolean;
  /** A command another one shadows: picking it opens it (Settings → Commands) instead of running it. Never run by typing. */
  open?: (env: SlashEnv) => void;
  /** Tells rows of the same name apart (a shadowed command's source). */
  key?: string;
  run(env: SlashEnv, args: string): unknown;
}

const NEEDS_CHAT = "Send a first message to start this chat";
const busy = (t: Thread) => t.status === "running" || t.status === "waiting_approval";
const needsThread = (env: SlashEnv) => (env.thread ? null : NEEDS_CHAT);
const needsIdle = (env: SlashEnv) => (!env.thread ? NEEDS_CHAT : busy(env.thread) ? "Available when the run ends" : null);
const thread = (env: SlashEnv): Thread => {
  if (!env.thread) throw new Error(NEEDS_CHAT);
  return env.thread;
};
const unavailable = () => {
  throw new Error("Not available here");
};

const LEVELS: Record<string, ThinkingLevel> = { auto: "auto", off: "none", none: "none", low: "low", medium: "medium", med: "medium", high: "high", xhigh: "xhigh", max: "max", ultra: "ultra", persistent: "persistent" };
export const TITLE_PROMPT = "Reply with only a short 3-6 word title for this chat, no quotes.";

const squash = (s: string) => s.toLowerCase().replace(/[\s_.-]+/g, "");
function subsequence(q: string, s: string): boolean {
  let i = 0;
  for (const c of s) if (c === q[i]) i++;
  return i === q.length;
}

/** Best model for a fuzzy query over ids, bare names and labels: exact, then prefix, then substring, then in-order letters; shorter ids win ties. */
export function matchModel(models: ModelInfo[], query: string): ModelInfo | null {
  const q = squash(query);
  if (!q) return null;
  let best: ModelInfo | null = null;
  let bestScore = 0;
  for (const m of models) {
    const hay = [m.id, m.id.split("/").pop() ?? m.id, modelLabel(m.id)].map(squash);
    const score = hay.includes(q) ? 4 : hay.some((h) => h.startsWith(q)) ? 3 : hay.some((h) => h.includes(q)) ? 2 : hay.some((h) => subsequence(q, h)) ? 1 : 0;
    if (score > bestScore || (score === bestScore && score > 0 && best && m.id.length < best.id.length)) {
      best = m;
      bestScore = score;
    }
  }
  return best;
}

/** `/switch opus`, or OMP's `opus:high` with an effort level. */
function switchModel(env: SlashEnv, args: string) {
  const query = args.trim();
  if (!query) return env.openModelPicker();
  const colon = query.match(/^(.*):(\w+)$/);
  const level = colon ? LEVELS[colon[2]!.toLowerCase()] : undefined;
  const found = matchModel(env.models, level ? colon![1]! : query);
  if (!found) throw new Error(`No model matches “${query}”.`);
  if (level && level !== "auto" && !found.thinkingLevels?.some((l) => l === level)) throw new Error(`${modelLabel(found.id)} doesn't offer ${level} effort.`);
  return env.setModel(found.id, level);
}

function setEffort(env: SlashEnv, args: string) {
  const word = args.trim().toLowerCase();
  if (!word) return env.openModelPicker();
  const offered = env.models.find((m) => m.id === env.model)?.thinkingLevels ?? [];
  const level = LEVELS[word];
  if (!level) throw new Error(`Unknown effort “${word}”. Try ${["auto", ...offered].join(", ")}.`);
  if (level !== "auto" && !offered.includes(level))
    throw new Error(offered.length ? `${modelLabel(env.model)} offers ${["auto", ...offered].join(", ")}.` : `${modelLabel(env.model)} has no effort setting.`);
  return env.setThinking(level);
}

/** The chat as markdown: messages, tool calls by title, notices and plans. */
export function transcriptMarkdown(title: string, items: Item[]): string {
  const out = [`# ${title || "Untitled"}`];
  for (const it of items) {
    if (it.kind === "user_message") out.push(it.source === "chat_send" ? `## ${agentLabel(agentEntry(it))} (agent, not the owner)\n\n${it.text}` : `## User\n\n${it.text}`);
    else if (it.kind === "assistant_message") out.push(`## Assistant\n\n${it.text}`);
    else if (it.kind === "tool_call") out.push(`> tool \`${it.name}\`: ${it.title} (${it.status})`);
    else if (it.kind === "notice") out.push(it.advisor ? `> advisor (${it.advisor.severity ?? "nit"}): ${it.text}` : `> ${it.level}: ${it.text}`);
    else if (it.kind === "plan_proposal") out.push(`## Plan: ${it.title}\n\n${it.text}`);
    else if (it.kind === "question_request") out.push(`> question: ${it.question}${it.answer ? ` → ${it.answer}` : ""}`);
  }
  return `${out.join("\n\n")}\n`;
}

function usageCard(env: SlashEnv): SlashCard {
  const t = thread(env);
  const u = t.usage;
  if (!u) return { title: "Usage", text: "No usage reported for this chat yet." };
  const window = u.contextWindow ?? env.models.find((m) => m.id === (u.modelId ?? t.model))?.contextWindow ?? null;
  const rows = [
    `- Input: ${tokenCount(u.inputTokens)} tokens`,
    `- Output: ${tokenCount(u.outputTokens)} tokens`,
    `- Cache read: ${tokenCount(u.cacheReadTokens)} tokens`,
    window ? `- Context: ${Math.min(100, Math.round((u.inputTokens / window) * 100))}% of ${tokenCount(window)}` : "- Context: window not reported",
    ...(u.costUsd != null ? [`- Cost: $${u.costUsd.toFixed(2)}`] : []),
  ];
  return { title: `Usage · ${modelLabel(u.modelId ?? t.model)}`, text: `Last request:\n\n${rows.join("\n")}` };
}

function goal(env: SlashEnv, args: string) {
  const t = thread(env);
  const arg = args.trim();
  const op = arg === "pause" || arg === "resume" || arg === "drop" ? arg : arg ? "set" : null;
  if (!op) {
    const g = t.goal;
    return env.show({
      title: "Goal",
      text: g ? `**${g.status}** · ${tokenCount(g.tokensUsed)} tokens used${g.tokenBudget ? ` of ${tokenCount(g.tokenBudget)}` : ""}\n\n${g.objective}` : "No goal set. `/goal <objective>` sets one.",
    });
  }
  return env.call("thread/goal", { threadId: t.id, op, ...(op === "set" ? { objective: arg } : {}) });
}

/** OMP's `/vibe` toggle: the chat directs persistent fast/good worker threads with a read-only toolset; not in plan mode. */
function vibe(env: SlashEnv) {
  const t = thread(env);
  const on = t.vibe?.on === true;
  if (!on && env.mode === "plan") throw new Error("Exit plan mode first.");
  return env.call("thread/update", { threadId: t.id, vibe: !on });
}

/** OMP's `/advisor [on|off|status]`; `/advisor <model>` turns it on with that reviewing model. */
function advisor(env: SlashEnv, args: string) {
  const t = thread(env);
  const arg = args.trim();
  const word = arg.toLowerCase();
  const current = t.advisor;
  const model = current?.model;
  // Every toggle says what it did, so turning it on or off is never silent.
  const set = async (on: boolean, m = model) => {
    await env.call("thread/update", { threadId: t.id, advisor: m ? { on, model: m } : { on } });
    env.show({ title: "Advisor", text: on
      ? `**on** · reviews each round with ${m ? modelLabel(m) : "your advisor role (Settings → Model roles), or this chat's model while that role is unassigned"}. \`/advisor off\` turns it off.`
      : "**off** · `/advisor` turns it back on." });
  };
  if (word === "status") {
    return env.show({
      title: "Advisor",
      text: current?.on
        ? `**on** · reviews each round with ${model ? modelLabel(model) : "your advisor role (Settings → Model roles), or this chat's model while that role is unassigned"}`
        : "**off** · `/advisor` turns it on: a second model reviews each round and leaves notes.",
    });
  }
  if (!arg) return set(!current?.on);
  if (word === "on") return set(true);
  if (word === "off") return set(false);
  const found = matchModel(env.models, arg);
  if (!found) throw new Error(`No model matches “${arg}”. Try /advisor on, off, status or a model.`);
  return set(true, found.id);
}

/** OMP's `/autoresearch [idea]`, plus `resume` and `stop`; the core sets up the branch and starts the turn. */
async function autoresearch(env: SlashEnv, args: string) {
  const t = thread(env);
  const arg = args.trim();
  const op = arg === "resume" || arg === "stop" ? arg : "start";
  const r = await env.call("thread/autoresearch", { threadId: t.id, op, ...(op === "start" && arg ? { text: arg } : {}) });
  if (r?.notice) env.show({ title: "Autoresearch", text: r.notice });
}

function guided(directive: "guided-goal" | "guided-plan") {
  return (env: SlashEnv, args: string) => env.send(args.trim() || "(no idea yet)", directive);
}

async function rename(env: SlashEnv, args: string) {
  const t = thread(env);
  let title = args.trim();
  if (!title) {
    const { answer } = await env.call("thread/btw", { threadId: t.id, text: TITLE_PROMPT });
    title = answer.trim().split("\n")[0]!.replace(/[*_`#]/g, "").replace(/^["'“‘\s]+|["'”’.\s]+$/g, "").slice(0, 80);
    if (!title) throw new Error("No title came back.");
  }
  return env.call("thread/update", { threadId: t.id, title });
}

async function btw(env: SlashEnv, args: string) {
  const t = thread(env);
  const question = args.trim();
  if (!question) throw new Error("Ask a question after /btw.");
  env.show({ title: `btw: ${question}`, text: null });
  try {
    const { answer } = await env.call("thread/btw", { threadId: t.id, text: question });
    env.show({ title: `btw: ${question}`, text: answer });
  } catch (e) {
    env.show({ title: `btw: ${question}`, text: "" });
    throw e;
  }
}

const compactNow = (env: SlashEnv) => env.call("thread/compact", { threadId: thread(env).id });

/** A chat opened on its latest turns pages the rest in first; a failure is an error, never a partial copy. */
async function wholeChat(env: SlashEnv, t: Thread): Promise<Item[]> {
  await loadAllHistory(env.call, env.store, t.id);
  const view = env.store.getState().threads[t.id];
  if (hasOlder(view)) throw new Error(view?.olderError ? `Could not load the earlier messages: ${view.olderError}` : "Could not load the earlier messages.");
  return view?.items ?? [];
}

/** `/dump`: the whole chat as markdown on the clipboard; returns the message count. */
export async function copyTranscript(env: Pick<SlashEnv, "call" | "store">, t: Thread): Promise<number> {
  const items = await wholeChat(env as SlashEnv, t);
  await navigator.clipboard.writeText(transcriptMarkdown(t.title, items));
  return items.filter((i) => i.kind === "user_message" || i.kind === "assistant_message").length;
}

async function dump(env: SlashEnv) {
  const n = await copyTranscript(env, thread(env));
  env.show({ title: "Transcript copied", text: `Copied ${n} messages as markdown.` });
}

async function planReview(env: SlashEnv) {
  const t = thread(env);
  const latest = () => env.store.getState().threads[t.id]?.items.findLast((i) => i.kind === "plan_proposal");
  // The held turns run up to the newest, so a held plan is the latest; the core names it when it is further back.
  let plan = latest();
  if (!plan && env.store.getState().threads[t.id]?.history?.latestPlanId) {
    await wholeChat(env, t);
    plan = latest();
  }
  if (!plan) throw new Error("No plan to review yet.");
  window.dispatchEvent(new CustomEvent("apollo:reveal-item", { detail: plan.id }));
}

/**
 * OMP `/clear` and `/new` replace this chat's history in the same tab immediately. There is no confirm step.
 * With no chat yet, both open a fresh new-chat draft instead of calling reset.
 */
function resetChat(env: SlashEnv) {
  if (!env.thread) return (env.newChat ?? unavailable)();
  return (env.resetChat ?? unavailable)();
}

/** Built-ins in the owner's OMP usage order: switch, btw, new, mcp, plan, compact, resume, models, goal, vibe, rename, then the rest. */
export const COMMANDS: SlashCommand[] = [
  { name: "switch", args: "[model]", description: "Switch model for this chat; fuzzy ids, model:level", run: switchModel },
  { name: "btw", args: "<question>", description: "Ask a side question without adding it to the chat", blocked: needsThread, run: btw },
  { name: "new", description: "Clear this chat and start fresh in the same tab", run: resetChat },
  { name: "clear", description: "Clear this chat and start fresh in the same tab", run: resetChat },
  { name: "mcp", description: "Manage MCP servers and tools", run: (env) => env.openSettings("tools") },
  { name: "plan", description: "Toggle plan mode (agent plans before executing)", run: (env) => env.setMode(env.mode === "plan" ? "normal" : "plan") },
  { name: "compact", description: "Manually compact the chat context", blocked: needsIdle, run: compactNow },
  { name: "resume", description: "Resume a different chat", run: (env) => (env.openPalette ?? unavailable)() },
  { name: "models", args: "[model]", description: "Switch model for this chat", run: switchModel },
  { name: "goal", args: "[objective | pause | resume | drop]", description: "Set, pause, resume or drop the chat's goal", blocked: needsThread, run: goal },
  { name: "vibe", description: "Toggle vibe mode (direct persistent fast/good worker sessions; read-only toolset)", blocked: needsThread, run: vibe },
  { name: "advisor", args: "[on | off | status | model]", description: "Toggle the advisor (a second model that reviews each turn and injects notes)", blocked: needsThread, run: advisor },
  { name: "rename", args: "[title]", description: "Rename this chat (omit title to generate)", blocked: needsThread, run: rename },
  { name: "model", args: "[model]", description: "Switch model for this chat", run: switchModel },
  { name: "effort", args: "<level>", description: "Set thinking effort for this chat", run: setEffort },
  { name: "queue", args: "<message>", description: "Queue a message for after the agent yields", blocked: needsThread, run: (env, args) => {
    if (!args.trim()) throw new Error("Write the message after /queue.");
    return env.call("thread/queue/add", { threadId: thread(env).id, text: args.trim() });
  } },
  { name: "usage", description: "Show token use and cost of the last request", blocked: needsThread, run: (env) => env.show(usageCard(env)) },
  { name: "context", description: "Show how full the context window is", blocked: needsThread, run: (env) => env.show(usageCard(env)) },
  { name: "fork", description: "Fork this chat into a new one", blocked: needsIdle, run: async (env) => {
    const { thread: fork } = await env.call("thread/fork", { threadId: thread(env).id });
    env.openThread?.(fork.id);
  } },
  { name: "pin", description: "Pin this chat at the top of the list", blocked: needsThread, run: (env) => env.call("thread/update", { threadId: thread(env).id, pinned: true }) },
  { name: "unpin", description: "Unpin this chat", blocked: needsThread, run: (env) => env.call("thread/update", { threadId: thread(env).id, pinned: false }) },
  { name: "handoff", description: "Summarize the chat into a handoff and compact in place", blocked: needsIdle, run: (env) =>
    env.confirm("Summarize older context into a handoff? This uses model tokens. Your full chat stays visible.", "Hand off", () => compactNow(env)) },
  { name: "dump", description: "Copy the chat transcript to the clipboard", blocked: needsThread, run: dump },
  { name: "delete", description: "Delete this chat", blocked: needsThread, run: (env) => {
    const t = thread(env);
    // A contained chat's history is kept: say until when instead of offering a delete the core refuses.
    const lock = retentionLockText(t);
    if (lock) throw new Error(lock);
    env.confirm(`Delete “${t.title || "Untitled"}”? It leaves your chat list on every device, and there is no undo.`, "Delete", () => env.call("thread/delete", { threadId: t.id }));
  } },
  { name: "plan-review", description: "Jump to the latest plan for review", blocked: needsThread, run: planReview },
  { name: "normal", description: "Switch to normal mode", run: (env) => env.setMode("normal") },
  { name: "orchestrate", description: "Switch to orchestrate mode", run: (env) => env.setMode("orchestrate") },
  { name: "guided-goal", args: "[rough objective]", description: "Have the agent interview you, then set up goal mode", run: guided("guided-goal") },
  { name: "guided-plan", args: "[rough idea]", description: "Have the agent interview you, then write a plan", run: guided("guided-plan") },
  { name: "autoresearch", args: "[idea | resume | stop]", description: "Run an autonomous benchmark-and-keep experiment loop", blocked: needsThread, run: autoresearch },
  { name: "settings", description: "Open settings", run: (env) => env.openSettings() },
];

/** Enabled skills as `/<name>`, after the built-ins (and the owner's commands); a built-in or command name wins. */
export function skillCommands(skills: SkillInfo[], taken: readonly { name: string }[] = COMMANDS): SlashCommand[] {
  return skills
    .filter((s) => s.enabled && /^[\w.-]+$/.test(s.name) && !taken.some((c) => c.name === s.name))
    .map((s) => ({ name: s.name, args: "[message]", description: s.description || "Skill", run: (env, args) => env.send(`Use the ${s.name} skill. ${args.trim()}`.trim()) }));
}

const SOURCE: Record<CommandInfo_v1["source"], string> = { project: "Project", personal: "Personal", "claude-project": "Claude Code", "claude-personal": "Claude Code" };

/**
 * The owner's commands (`commands/list`) as slash rows after the built-ins, each with its source. A built-in of the same
 * name wins: that row stays, says so, and picking it opens the command to rename it. `open` shows a command in
 * Settings → Commands.
 */
export function ownerCommands(list: readonly CommandInfo_v1[], builtins: readonly SlashCommand[] = COMMANDS, open?: (c: CommandInfo_v1, env: SlashEnv) => void): SlashCommand[] {
  return list.map((c): SlashCommand => {
    const clash = builtins.some((b) => b.name === c.name);
    return {
      name: c.name,
      ...(c.argumentHint ? { args: c.argumentHint } : {}),
      description: c.description ?? "Command",
      source: SOURCE[c.source],
      takesArgs: !!c.argumentHint,
      ...(clash ? { blocked: () => `The built-in /${c.name} wins this name; open it to rename it` } : {}),
      ...(clash && open ? { open: (env: SlashEnv) => open(c, env) } : {}),
      run: (env, args) => {
        if (!env.runCommand) throw new Error("Commands run in a session");
        return env.runCommand(c.name, args.trim());
      },
    };
  });
}

/**
 * Commands that lose a name clash (`commands/list` `shadowed`), listed after the winners so the owner can still open
 * them (Claude Code's read only, with Copy to Apollo). Typing the name runs the winner; these rows only open.
 */
export function shadowedCommands(shadowed: readonly CommandInfo_v1[], winners: readonly CommandInfo_v1[], open: (c: CommandInfo_v1, env: SlashEnv) => void): SlashCommand[] {
  return shadowed.map((c): SlashCommand => {
    const win = winners.find((w) => w.name === c.name);
    return {
      name: c.name,
      key: `shadowed:${c.source}:${c.name}`,
      description: `Not used: ${win ? `the ${SOURCE[win.source].toLowerCase()} /${c.name} wins` : "another command wins"}. Open it to ${c.editable ? "edit or rename it" : "read or copy it"}`,
      source: SOURCE[c.source],
      open: (env) => open(c, env),
      run: (env) => open(c, env),
    };
  });
}

/** Commands for what follows "/": name prefix matches first, then names containing it, in registry order. */
export function filterCommands(commands: SlashCommand[], query: string): SlashCommand[] {
  const q = query.toLowerCase();
  return [...commands.filter((c) => c.name.startsWith(q)), ...commands.filter((c) => !c.name.startsWith(q) && c.name.includes(q))];
}

/** `/name rest` → the command and its arguments; null for anything else, so "/Users/x" is an ordinary message. */
export function parseSlash(commands: SlashCommand[], text: string): { command: SlashCommand; args: string } | null {
  const m = text.match(/^\/([\w.:-]+)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  // An owner's command matches its file name exactly; anything else also in lower case. Built-ins come first, so a
  // built-in wins a name it shares with a command (whose row only says so).
  const name = m[1]!;
  const command = commands.find((c) => c.name === name) ?? commands.find((c) => c.name === name.toLowerCase());
  return command ? { command, args: m[2] ?? "" } : null;
}
