// Slash commands: omp's command set where Apollo's core backs it, with omp's names and argument syntax, plus Apollo's
// own (/connect, /update, /theme, /work, /chat). Each runs against the session; screens open through the app.
// Commands the core cannot back are not offered (see the README's list of what is left out and why).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { errorText, fuzzy, modelLabel, type Session } from "./session.ts";
import { importOmpKeybindings, keyLabel, OMP_KEYBINDINGS } from "./keys.ts";
import type { Item, ThinkingLevel, Thread } from "./protocol.ts";
import type { App } from "./ui/app.tsx";
import * as Overlays from "./ui/overlays.tsx";
import { setTheme, themeNames } from "./ui/theme.ts";
import { VERSION } from "./version.ts";

export interface CommandContext {
  readonly s: Session;
  readonly app: App | null;
  readonly args: string;
  readonly home: string;
}

export interface Command {
  name: string;
  aliases?: string[];
  args?: string;
  description: string;
  /** Runs before a core is reachable (/exit, /connect, /help, /theme…). */
  offline?: boolean;
  run: (ctx: CommandContext & { s: Session | null }) => Promise<void> | void;
}

const say = (ctx: { s: Session | null; app: App | null }, text: string, level: "info" | "warning" | "error" | "muted" = "muted", markdown = false) => {
  if (ctx.s) ctx.s.local(text, level, markdown);
  else ctx.app?.toast(text, level === "error" ? "error" : level === "warning" ? "warning" : "muted");
};

function needThread(ctx: CommandContext): Thread | null {
  const t = ctx.s.thread();
  if (!t) say(ctx, "No chat yet: send a message first.");
  return t;
}

/** The last assistant reply, code block, shell command or link of the open chat. */
function lastOf(s: Session, what: "reply" | "code" | "cmd" | "link"): string | null {
  const items = s.view()?.items ?? [];
  if (what === "cmd") {
    for (const i of [...items].reverse()) {
      if (i.kind !== "tool_call") continue;
      const term = i.content.findLast((c) => c.type === "terminal");
      if (term && term.type === "terminal") return term.command;
      const input = i.input as { command?: unknown } | null;
      if (input && typeof input.command === "string") return input.command;
    }
    return null;
  }
  const replies = items.filter((i): i is Extract<Item, { kind: "assistant_message" }> => i.kind === "assistant_message" && !!i.text.trim());
  if (what === "reply") return replies.at(-1)?.text ?? null;
  for (const r of [...replies].reverse()) {
    if (what === "code") {
      const blocks = [...r.text.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
      if (blocks.length) return blocks.at(-1)![1]!.replace(/\n$/, "");
    } else {
      const links = [...r.text.matchAll(/https?:\/\/[^\s)>\]"']+/g)];
      if (links.length) return links.at(-1)![0];
    }
  }
  return null;
}

export async function copy(text: string): Promise<void> {
  const clip = await import("@oh-my-pi/pi-natives/clipboard");
  clip.copyToClipboard(text);
}

/** The chat as Markdown: prompts, replies and what each tool did. */
export function transcriptMarkdown(t: Thread, items: readonly Item[]): string {
  const out = [`# ${t.title || "Untitled"}`, "", `- id: \`${t.id}\``, `- model: ${t.model || "—"}`, `- project: ${t.projectRoot ?? "none"}`, `- updated: ${t.updatedAt}`, ""];
  for (const i of items) {
    if (i.kind === "user_message") out.push("## You", "", i.text, "");
    else if (i.kind === "assistant_message" && i.text.trim()) out.push("## Apollo", "", i.text, "");
    else if (i.kind === "tool_call") out.push(`> ${i.status === "failed" ? "✗" : "·"} ${i.title || i.name}`, "");
    else if (i.kind === "notice" && i.level !== "info") out.push(`> **${i.level}**: ${i.text}`, "");
    else if (i.kind === "plan_proposal") out.push(`## Plan: ${i.title}`, "", i.text, "");
  }
  return out.join("\n");
}

function htmlOf(markdown: string, title: string): string {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;background:#141311;color:#ecebe6}pre{white-space:pre-wrap;background:#1c1a16;padding:1rem;border-radius:8px}</style><pre>${esc(markdown)}</pre>`;
}

/** `opus:high`, `@fast_scout`, `provider/id`, a fuzzy name: what omp's /switch takes. */
async function switchModel(ctx: CommandContext, selector: string): Promise<void> {
  const { s } = ctx;
  let spec = selector.trim();
  let level: string | undefined;
  const colon = /:(auto|none|off|low|medium|high|xhigh|max)$/i.exec(spec);
  if (colon) {
    level = colon[1]!.toLowerCase() === "off" ? "none" : colon[1]!.toLowerCase();
    spec = spec.slice(0, colon.index);
  }
  if (spec.startsWith("@")) {
    const role = s.settings()?.modelRoles_v1?.find((r) => r.name.toLowerCase() === spec.slice(1).toLowerCase());
    if (!role?.model) return say(ctx, `No role ${spec} with a model yet.`, "warning");
    await s.setModel(role.model);
    const effort = level ?? role.thinking;
    if (effort) await s.setEffort(effort);
    return say(ctx, `Model: ${modelLabel(role.model, s.models().find((m) => m.id === role.model))} (${role.name})${effort ? ` · ${effort}` : ""}`);
  }
  const m = spec ? s.matchModel(spec) : s.modelInfo();
  if (!m) return say(ctx, `No model matches "${spec}".`, "warning");
  if (spec) await s.setModel(m.id);
  if (level) await s.setEffort(level);
  say(ctx, `Model: ${modelLabel(m.id, m)}${level ? ` · ${level}` : ""} (this chat)`);
}

function openTarget(target: string): void {
  const args = process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler", target] : process.platform === "darwin" ? ["open", target] : ["xdg-open", target];
  Bun.spawn(args, { stdout: "ignore", stderr: "ignore", stdin: "ignore", windowsHide: true });
}

export const COMMANDS: Command[] = [
  // ---- chats ----
  { name: "new", description: "Start a new chat in this folder", run: (c) => c.s?.newChat() },
  {
    name: "clear",
    description: "Clear this chat's history and context in place (asks first)",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = s.thread();
      if (!t) return s.newChat("Cleared");
      const ok = ctx.app ? await Overlays.confirm(ctx.app, `Clear "${t.title || "this chat"}"? Its transcript and context are removed; the chat stays.`) : false;
      if (!ok) return say(ctx, "Not cleared.");
      await s.rpc.call("thread/reset", { threadId: t.id });
      await s.openThread(t.id, { note: "Cleared · this chat starts fresh" });
    },
  },
  {
    name: "resume",
    args: "[id-prefix]",
    description: "Pick a chat to continue: one from this terminal or from the Apollo app",
    run: async (ctx) => {
      const s = ctx.s!;
      if (ctx.args) {
        const t = s.findThread(ctx.args);
        if (!t) return say(ctx, `No single chat starts with ${ctx.args}.`, "warning");
        await s.openThread(t.id);
        return;
      }
      if (ctx.app) Overlays.openSessions(ctx.app, "resume");
    },
  },
  {
    name: "switch",
    args: "[model|@role][:level]",
    description: "Switch this chat's model (same as Alt+P): fuzzy ids, provider/id, @role, :level",
    run: async (ctx) => {
      if (!ctx.args) return ctx.app ? Overlays.openModelHub(ctx.app, true) : undefined;
      await switchModel(ctx as CommandContext, ctx.args);
    },
  },
  {
    name: "fork",
    description: "Copy this chat into a new one and switch to it",
    run: async (ctx) => {
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const r = await ctx.s!.rpc.call("thread/fork", { threadId: t.id });
      await ctx.s!.openThread(r.thread.id);
      say(ctx, `Forked into ${r.thread.title || r.thread.id}.`);
    },
  },
  {
    name: "branch",
    description: "Start a new chat from an earlier message, keeping this one unchanged",
    run: (ctx) => {
      const t = needThread(ctx as CommandContext);
      if (!t || !ctx.app) return;
      Overlays.pickTurn(ctx.app, async (turnId) => {
        const r = await ctx.s!.rpc.call("thread/fork", { threadId: t.id, throughTurnId: turnId });
        await ctx.s!.openThread(r.thread.id);
        say(ctx, `Branched into ${r.thread.title || r.thread.id}.`);
      });
    },
  },
  {
    name: "tree",
    description: "This chat's forks and branches; pick one to open it",
    run: (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t || !ctx.app) return;
      const all = s.threadList();
      let root: Thread = t;
      while (root.parentThreadId && root.lineageKind === "fork") root = all.find((x) => x.id === root.parentThreadId) ?? root;
      const family = all.filter((x) => x.id === root.id || (x.lineageKind === "fork" && isDescendant(x, root.id, all)));
      if (family.length <= 1) return say(ctx, "This chat has no forks or branches.");
      Overlays.pickList(ctx.app, {
        title: "Chat tree",
        noun: "chats",
        items: family.map((x) => ({ id: x.id, label: `${"  ".repeat(depthIn(x, root.id, all))}${x.title || "Untitled"}`, detail: x.updatedAt.slice(0, 16).replace("T", " ") })),
        current: [t.id],
        selected: t.id,
        activate: async (id) => {
          await s.openThread(id);
        },
      });
    },
  },
  {
    name: "rename",
    args: "<title>",
    description: "Rename this chat",
    run: async (ctx) => {
      if (!ctx.args) return say(ctx, "Usage: /rename <title>");
      await ctx.s!.rename(ctx.args);
      say(ctx, `Renamed to ${ctx.args}.`);
    },
  },
  {
    name: "delete",
    description: "Delete this chat and start a new one (asks first)",
    run: async (ctx) => {
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const ok = ctx.app ? await Overlays.confirm(ctx.app, `Delete "${t.title || "this chat"}"? This cannot be undone.`) : false;
      if (!ok) return say(ctx, "Not deleted.");
      await ctx.s!.deleteThread(t.id);
    },
  },
  {
    name: "pin",
    args: "[id-prefix]",
    description: "Pin this chat (or another) at the top of /resume",
    run: async (ctx) => {
      const t = ctx.args ? ctx.s!.findThread(ctx.args) : ctx.s!.thread();
      if (!t) return say(ctx, ctx.args ? `No single chat starts with ${ctx.args}.` : "No chat yet.", "warning");
      await ctx.s!.setPinned(t.id, true);
      say(ctx, `Pinned ${t.title || t.id}.`);
    },
  },
  {
    name: "unpin",
    args: "[id-prefix]",
    description: "Unpin this chat (or another)",
    run: async (ctx) => {
      const t = ctx.args ? ctx.s!.findThread(ctx.args) : ctx.s!.thread();
      if (!t) return say(ctx, ctx.args ? `No single chat starts with ${ctx.args}.` : "No chat yet.", "warning");
      await ctx.s!.setPinned(t.id, false);
      say(ctx, `Unpinned ${t.title || t.id}.`);
    },
  },
  {
    name: "session",
    description: "This chat's details: id, model, connection, project, usage",
    run: (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const conn = s.connections().find((c) => c.id === t.connectionId);
      const u = t.usage;
      const md = [
        `**${t.title || "Untitled"}**`,
        "",
        `- id: \`${t.id}\``,
        `- model: ${modelLabel(t.model, s.modelInfo())} · effort ${t.thinking ?? "auto"} · mode ${t.mode}`,
        `- connection: ${conn ? `${conn.name} (${conn.kind})` : t.connectionId}`,
        `- project: ${t.projectRoot ?? "none"}`,
        `- access: ${t.autonomy}`,
        `- created ${t.createdAt.slice(0, 16).replace("T", " ")} · updated ${t.updatedAt.slice(0, 16).replace("T", " ")}`,
        u ? `- last request: ${u.inputTokens.toLocaleString()} in · ${u.outputTokens.toLocaleString()} out · ${u.cacheReadTokens.toLocaleString()} cached` : "",
        `- core: ${s.opts.coreLabel}${s.info()?.serverVersion ? ` (${s.info()!.serverVersion})` : ""}`,
      ].filter(Boolean);
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "Session", md.join("\n"));
      else say(ctx, md.join("\n"), "info", true);
    },
  },
  // ---- output ----
  {
    name: "copy",
    args: "[code|cmd|link]",
    description: "Copy the last reply (or its last code block, shell command, link)",
    run: async (ctx) => {
      const what = (["code", "cmd", "link"].includes(ctx.args) ? ctx.args : "reply") as "reply" | "code" | "cmd" | "link";
      const text = lastOf(ctx.s!, what);
      if (!text) return say(ctx, `Nothing to copy: no ${what === "reply" ? "reply" : what === "cmd" ? "shell command" : what === "code" ? "code block" : "link"} yet.`);
      await copy(text);
      ctx.app?.toast(`Copied the last ${what === "reply" ? "reply" : what} (${text.length} characters).`, "accent");
    },
  },
  {
    name: "open",
    args: "[url|path]",
    description: "Open the last link of the chat (or a URL/file) with the system's handler",
    run: (ctx) => {
      const target = ctx.args || lastOf(ctx.s!, "link");
      if (!target) return say(ctx, "No link in this chat yet: /open <url or path>.");
      const full = /^[a-z]+:\/\//i.test(target) ? target : isAbsolute(target) ? target : resolve(ctx.s!.opts.cwd, target);
      openTarget(full);
      ctx.app?.toast(`Opening ${full}`);
    },
  },
  {
    name: "export",
    args: "[path]",
    description: "Write this chat to a Markdown (or .html) file",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const snap = await s.rpc.call("thread/get", { threadId: t.id });
      const md = transcriptMarkdown(t, snap.items);
      const name = (t.title || "chat").replace(/[^\w.-]+/g, "-").slice(0, 60);
      const path = ctx.args ? resolve(s.opts.cwd, ctx.args) : resolve(s.opts.cwd, `apollo-${name}.md`);
      writeFileSync(path, path.toLowerCase().endsWith(".html") ? htmlOf(md, t.title) : md);
      say(ctx, `Exported to ${path}`, "info");
    },
  },
  {
    name: "dump",
    description: "Copy this chat's transcript to the clipboard and write its full snapshot (JSON) to a temp file",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const snap = await s.rpc.call("thread/get", { threadId: t.id });
      const dir = join(tmpdir(), "apollo-dumps");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `${t.id}-${Date.now()}.json`);
      writeFileSync(path, JSON.stringify(snap, null, 2));
      await copy(transcriptMarkdown(t, snap.items)).catch(() => {});
      say(ctx, `Transcript copied; snapshot written to ${path}`, "info");
    },
  },
  // ---- context ----
  {
    name: "compact",
    description: "Summarize this chat's older history now",
    run: async (ctx) => {
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      ctx.app?.toast("Compacting…");
      const r = await ctx.s!.rpc.call("thread/compact", { threadId: t.id });
      say(ctx, r.summary ? `Compacted. Summary:\n\n${r.summary}` : "Compacted.", "muted", !!r.summary);
    },
  },
  {
    name: "handoff",
    description: "Compact with a summary to carry on from (Apollo's compaction summary)",
    run: async (ctx) => COMMANDS.find((c) => c.name === "compact")!.run(ctx),
  },
  { name: "context", description: "Context window use of this chat", run: (ctx) => (ctx.app ? Overlays.openContext(ctx.app) : undefined) },
  { name: "usage", description: "Provider usage and limits", run: (ctx) => (ctx.app ? Overlays.openUsage(ctx.app) : undefined) },
  {
    name: "stats",
    description: "Tokens and reported spend by model over the last 7 days",
    run: async (ctx) => {
      let data: Awaited<ReturnType<Session["rpc"]["call"]>> & { models?: unknown[] };
      try {
        data = (await ctx.s!.rpc.call("usage/analytics", { range: "7d" })) as typeof data;
      } catch (e) {
        return say(ctx, `This core does not report analytics: ${errorText(e)}`, "warning");
      }
      const rows = (data.models ?? []) as Array<Record<string, unknown>>;
      const md = rows.length
        ? ["| Model | Requests | Input | Output | Cached |", "|---|---:|---:|---:|---:|", ...rows.map((r) => `| ${String(r.model ?? r.id ?? "?")} | ${String(r.requests ?? r.count ?? "")} | ${Number(r.inputTokens ?? 0).toLocaleString()} | ${Number(r.outputTokens ?? 0).toLocaleString()} | ${Number(r.cacheReadTokens ?? 0).toLocaleString()} |`)].join("\n")
        : "No usage recorded in the last 7 days.";
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "Stats · 7 days", md);
    },
  },
  // ---- model and modes ----
  {
    name: "model",
    args: "[name]",
    description: "Set this chat's model, or open the model hub",
    run: async (ctx) => {
      if (!ctx.args) return ctx.app ? Overlays.openModelHub(ctx.app, false) : undefined;
      await switchModel(ctx as CommandContext, ctx.args);
    },
  },
  {
    name: "modelpreset",
    args: "[list|switch <role>]",
    description: "Your Apollo roles as presets: list them, or switch this chat to a role's model and effort",
    run: async (ctx) => {
      const roles = ctx.s!.settings()?.modelRoles_v1 ?? [];
      const [op, ...rest] = ctx.args.split(/\s+/).filter(Boolean);
      if (!op || op === "list") {
        if (!roles.length) return say(ctx, "No roles yet. Add them in Apollo's Settings.");
        return say(ctx, ["**Roles**", ...roles.map((r) => `- \`${r.name}\`: ${r.model ? modelLabel(r.model, ctx.s!.models().find((m) => m.id === r.model)) : "no model"}${r.thinking ? ` · ${r.thinking}` : ""}`), "", "`/modelpreset switch <role>` or `/switch @<role>`"].join("\n"), "info", true);
      }
      if (op === "switch" && rest[0]) return switchModel(ctx as CommandContext, `@${rest[0]}`);
      if (op === "save" || op === "delete") return say(ctx, "Roles are edited in Apollo's Settings (Providers & Models → roles).", "warning");
      say(ctx, "Usage: /modelpreset [list|switch <role>]");
    },
  },
  {
    name: "effort",
    args: "[auto|none|low|medium|high|xhigh|max]",
    description: "Set the reasoning effort, or cycle it (Shift+Tab)",
    run: async (ctx) => (ctx.args ? ctx.s!.setEffort(ctx.args.toLowerCase() === "off" ? "none" : ctx.args.toLowerCase()) : ctx.s!.cycleEffort()),
  },
  {
    name: "plan",
    args: "[prompt]",
    description: "Toggle plan mode (Apollo proposes a plan before changing anything); with a prompt, plan it",
    run: async (ctx) => {
      const s = ctx.s!;
      if (ctx.args) {
        if (s.currentMode() !== "plan") await s.togglePlan();
        await s.send(ctx.args);
        return;
      }
      await s.togglePlan();
    },
  },
  {
    name: "plan-review",
    description: "Show the latest plan again (approve, refine or keep planning)",
    run: (ctx) => {
      const v = ctx.s!.view();
      const plan = v?.items.findLast((i) => i.kind === "plan_proposal");
      if (!plan || plan.kind !== "plan_proposal") return say(ctx, "No plan in this chat yet.");
      const approve = ctx.app ? keyLabel(ctx.app.opts.keymap.keysFor("app.approval.approve")[0] ?? "ctrl+enter") : "Ctrl+Enter";
      const md = `## ${plan.title}\n\n${plan.text}\n\n---\n${plan.decision ? `Decided: ${plan.decision.replace("_", " ")}` : `${approve} approves and runs it · type changes and Enter to refine · Esc keeps planning`}`;
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "Plan", md);
    },
  },
  {
    name: "goal",
    args: "[objective|pause|resume|drop]",
    description: "Set, show or manage this chat's goal",
    run: async (ctx) => {
      const s = ctx.s!;
      const op = ["pause", "resume", "drop"].includes(ctx.args) ? (ctx.args as "pause" | "resume" | "drop") : ctx.args ? "set" : null;
      const t = op === "set" ? await s.ensureThread(ctx.args) : s.thread();
      if (!t) return say(ctx, "No chat yet: /goal <objective> starts one.");
      if (!op) {
        const g = t.goal;
        return say(ctx, g ? `**Goal** (${g.status}${g.tokenBudget ? `, ${g.tokensUsed.toLocaleString()}/${g.tokenBudget.toLocaleString()} tokens` : ""})\n\n${g.objective}` : "No goal set. /goal <objective> sets one; /guided-goal interviews you first.", g ? "info" : "muted", !!g);
      }
      await s.rpc.call("thread/goal", { threadId: t.id, op, ...(op === "set" ? { objective: ctx.args } : {}) });
      say(ctx, op === "set" ? "Goal set." : `Goal ${op === "drop" ? "dropped" : op === "pause" ? "paused" : "resumed"}.`);
    },
  },
  {
    name: "guided-goal",
    args: "[rough objective]",
    description: "Have Apollo interview you, then set the goal",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = await s.ensureThread(ctx.args || "Guided goal");
      await s.rpc.call("thread/prompt", { threadId: t.id, text: ctx.args || "Help me set a goal for this chat.", directive: "guided-goal" });
    },
  },
  {
    name: "btw",
    args: "<question>",
    description: "Ask a side question without adding it to the chat",
    run: async (ctx) => {
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      if (!ctx.args) return say(ctx, "Usage: /btw <question>");
      say(ctx, `btw: ${ctx.args}`);
      const r = await ctx.s!.rpc.call("thread/btw", { threadId: t.id, text: ctx.args });
      say(ctx, r.answer, "info", true);
    },
  },
  {
    name: "vibe",
    args: "[on|off|prompt]",
    description: "Toggle vibe mode (fast persistent workers); with a prompt, start with it",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = await s.ensureThread(ctx.args && !["on", "off"].includes(ctx.args) ? ctx.args : "Vibe");
      const on = ctx.args === "on" ? true : ctx.args === "off" ? false : !t.vibe?.on;
      await s.rpc.call("thread/update", { threadId: t.id, vibe: on });
      say(ctx, on ? "Vibe mode on." : "Vibe mode off.");
      if (ctx.args && !["on", "off"].includes(ctx.args)) await s.send(ctx.args);
    },
  },
  {
    name: "advisor",
    args: "[on|off|<model>]",
    description: "Toggle the advisor (a second model that reviews each turn)",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const off = ctx.args === "off" || (!ctx.args && !!t.advisor);
      if (off) {
        await s.rpc.call("thread/update", { threadId: t.id, advisor: null });
        return say(ctx, "Advisor off.");
      }
      const m = ctx.args && ctx.args !== "on" ? s.matchModel(ctx.args) : undefined;
      if (ctx.args && ctx.args !== "on" && !m) return say(ctx, `No model matches "${ctx.args}".`, "warning");
      await s.rpc.call("thread/update", { threadId: t.id, advisor: { on: true, ...(m ? { model: m.id } : {}) } });
      say(ctx, `Advisor on: ${modelLabel(m?.id ?? t.model, m ?? s.modelInfo())} reviews each turn.`);
    },
  },
  {
    name: "queue",
    args: "[message]",
    description: "Queue a message for after the reply (no message: list the queue)",
    run: async (ctx) => {
      const s = ctx.s!;
      if (ctx.args) return s.followUp(ctx.args);
      const q = s.thread()?.queue ?? [];
      say(ctx, q.length ? ["**Queued**", ...q.map((m, i) => `${i + 1}. ${m.text.replace(/\s+/g, " ").slice(0, 160)}`)].join("\n") : "Nothing queued.", "info", q.length > 0);
    },
  },
  { name: "retry", description: "Re-send the last prompt after a failed turn", run: (ctx) => ctx.s!.retry() },
  {
    name: "todo",
    description: "This chat's todo list",
    run: (ctx) => {
      const todos = ctx.s!.thread()?.todos ?? [];
      say(ctx, todos.length ? todos.map((i) => `- ${i.status === "done" ? "☑" : i.status === "in_progress" ? "▶" : "☐"} ${i.text}`).join("\n") : "No todos in this chat.", "info", todos.length > 0);
    },
  },
  { name: "agents", description: "This chat's agents: state, model, requests; open one", run: (ctx) => (ctx.app ? Overlays.openAgents(ctx.app) : undefined) },
  { name: "hub", description: "The agent hub (same as /agents, Alt+A)", run: (ctx) => (ctx.app ? Overlays.openAgents(ctx.app) : undefined) },
  { name: "jobs", description: "Background command jobs; Delete stops one", run: (ctx) => (ctx.app ? Overlays.openJobs(ctx.app) : undefined) },
  // ---- the core's capabilities ----
  {
    name: "tools",
    description: "Tools the agent can use",
    run: async (ctx) => {
      const r = await ctx.s!.rpc.call("settings/get", {});
      const md = r.tools.length ? r.tools.map((t) => `- \`${t.name}\`${t.description ? ` ${t.description.split("\n")[0]!.slice(0, 120)}` : ""}`).join("\n") : "No tools reported.";
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, `Tools · ${r.tools.length}`, md);
    },
  },
  {
    name: "mcp",
    description: "MCP servers (add or remove them in Apollo's Settings)",
    run: async (ctx) => {
      const r = await ctx.s!.rpc.call("settings/get", {});
      const md = r.mcpServers.length ? r.mcpServers.map((m) => `- **${m.name}** · ${m.transport} · ${m.state}${m.error ? ` · ${m.error}` : ""}${m.auth ? ` · sign-in ${m.auth.phase}` : ""}`).join("\n") : "No MCP servers configured.";
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "MCP servers", md);
    },
  },
  {
    name: "skills",
    description: "Skills this Apollo has",
    run: async (ctx) => {
      const r = await ctx.s!.rpc.call("settings/get", {});
      const md = r.skills.length ? r.skills.map((k) => `- **${k.name}** ${(k.description ?? "").split("\n")[0]!.slice(0, 140)}`).join("\n") : "No skills.";
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, `Skills · ${r.skills.length}`, md);
    },
  },
  {
    name: "plugins",
    description: "Plugins and whether each is on",
    run: async (ctx) => {
      const r = await ctx.s!.rpc.call("settings/get", {});
      const md = r.plugins.length ? r.plugins.map((p) => `- **${(p as { displayName?: string }).displayName ?? p.id}** ${p.version} · ${p.state}${p.error ? ` · ${p.error}` : ""}`).join("\n") : "No plugins.";
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "Plugins", md);
    },
  },
  {
    name: "memory",
    args: "[query]",
    description: "Recall what Apollo's memory holds for this chat",
    run: async (ctx) => {
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      const r = await ctx.s!.rpc.call("memory/recall", { threadId: t.id, query: ctx.args || t.title || "preferences" });
      const md = r.memories.length ? r.memories.map((n) => `- ${n.text.replace(/\s+/g, " ").slice(0, 300)}${n.date ? ` _(${n.date.slice(0, 10)})_` : ""}`).join("\n") : "Nothing recalled.";
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "Memory", md);
    },
  },
  {
    name: "computer",
    aliases: ["ssh"],
    args: "[connection]",
    description: "The core's computers: list them, or move this chat to one",
    run: async (ctx) => {
      const s = ctx.s!;
      const conns = s.connections();
      const t = s.thread();
      if (!ctx.args) {
        return say(ctx, ["**Computers**", ...conns.map((c) => `- ${c.id === t?.connectionId ? "**" : ""}${c.name}${c.id === t?.connectionId ? "**" : ""} · ${c.kind}${c.health !== "ok" ? ` · ${c.health}` : ""}`), "", "`/computer <name>` moves this chat (idle only); `/move <folder>` changes its project."].join("\n"), "info", true);
      }
      const q = ctx.args.toLowerCase();
      const c = conns.find((x) => x.name.toLowerCase() === q || x.id === ctx.args) ?? conns.find((x) => fuzzy(q, x.name.toLowerCase()));
      if (!c) return say(ctx, `No computer named "${ctx.args}".`, "warning");
      if (!t) return say(ctx, "No chat yet: send a message first.");
      const r = await s.rpc.call("thread/update", { threadId: t.id, connectionId: c.id, projectRoot: t.projectRoot });
      s.thread.set(r.thread);
      say(ctx, `This chat now runs on ${c.name}.`);
    },
  },
  {
    name: "move",
    args: "<folder>",
    description: "Move this chat's project to another folder (on its computer)",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      if (!ctx.args) return say(ctx, "Usage: /move <folder>");
      const root = s.opts.remote ? ctx.args : resolve(s.opts.cwd, ctx.args);
      const r = await s.rpc.call("thread/update", { threadId: t.id, projectRoot: root, ...(t.surface_v1 === "chat" ? { surface_v1: "work" as const, connectionId: t.connectionId } : {}) });
      s.thread.set(r.thread);
      s.refreshWorkspace();
      say(ctx, `Project: ${root}`);
    },
  },
  {
    name: "dirs",
    description: "This chat's project folder and computer",
    run: (ctx) => {
      const s = ctx.s!;
      const t = s.thread();
      const conn = s.connections().find((c) => c.id === (t?.connectionId ?? s.workspaceFor()?.connectionId));
      say(ctx, `${t?.projectRoot ?? (t ? "no project" : s.opts.cwd)}${conn ? ` · on ${conn.name}` : ""}`);
    },
  },
  {
    name: "work",
    args: "[folder]",
    description: "Move this chat from Chat to Work (a project folder on its computer)",
    run: async (ctx) => {
      const s = ctx.s!;
      const t = needThread(ctx as CommandContext);
      if (!t) return;
      if (t.surface_v1 !== "chat") return say(ctx, "This chat is already a Work chat.");
      const ws = s.workspaceFor();
      const root = ctx.args ? resolve(s.opts.cwd, ctx.args) : ws?.projectRoot;
      if (!ws || !root) return say(ctx, "Apollo has no connection that reaches this folder: /work <folder> on the chat's computer.", "warning");
      const r = await s.rpc.call("thread/update", { threadId: t.id, surface_v1: "work", connectionId: ws.connectionId, projectRoot: root });
      s.thread.set(r.thread);
      s.refreshWorkspace();
      say(ctx, `Moved to Work: ${root}`);
    },
  },
  {
    name: "chat",
    description: "Start a Chat chat (no project, on the computer Apollo runs on)",
    run: (ctx) => {
      ctx.s!.newChat("New Chat chat");
      ctx.s!.draftSurface.set("chat");
      say(ctx, "Your next message starts a Chat chat.");
    },
  },
  // ---- the screen ----
  { name: "settings", offline: true, description: "Terminal settings: theme, composer, tool activity, thinking, motion", run: (ctx) => (ctx.app ? Overlays.openSettings(ctx.app) : undefined) },
  {
    name: "theme",
    offline: true,
    args: "[name|auto]",
    description: "Pick a theme (Apollo's, omp's, or your own from cli/themes)",
    run: async (ctx) => {
      if (!ctx.args) return ctx.app ? Overlays.openThemes(ctx.app) : undefined;
      const names = await themeNames();
      if (ctx.args !== "auto" && !names.includes(ctx.args)) return say(ctx, `No theme ${ctx.args}. Themes: ${names.join(", ")}`, "warning");
      const r = await setTheme(ctx.args);
      if (!r.success) return say(ctx, `Theme ${ctx.args} did not load: ${r.error}`, "error");
      ctx.app?.saveSettings({ theme: ctx.args === "auto" ? undefined : ctx.args });
      ctx.app?.toast(`Theme: ${ctx.args}`);
    },
  },
  {
    name: "hotkeys",
    offline: true,
    args: "[import]",
    description: "Every key binding (import: copy omp's keybindings.yml)",
    run: (ctx) => {
      if (ctx.args === "import") {
        if (!existsSync(OMP_KEYBINDINGS)) return say(ctx, `No omp keybindings at ${OMP_KEYBINDINGS}.`);
        const n = importOmpKeybindings(ctx.home);
        return say(ctx, `Imported ${n} bindings from omp. Restart apollo to use them.`, "info");
      }
      if (ctx.app) Overlays.openHotkeys(ctx.app);
    },
  },
  { name: "help", offline: true, description: "Commands and keys", run: (ctx) => (ctx.app ? Overlays.openHelp(ctx.app, helpText()) : say(ctx, helpText(), "info", true)) },
  {
    name: "debug",
    aliases: ["trace"],
    offline: true,
    description: "Diagnostics: versions, core, connection, terminal (written to a file too)",
    run: (ctx) => {
      const s = ctx.s;
      const host = ctx.app?.shell.host;
      const caps = host?.driver.capabilities as unknown as Record<string, unknown> | undefined;
      const lines = [
        `apollo ${VERSION} · bun ${Bun.version} · ${process.platform}-${process.arch}`,
        `core: ${s ? `${s.opts.coreLabel} · ${s.opts.url} · ${s.conn()} · server ${s.info()?.serverVersion ?? "?"}` : "not connected"}`,
        s ? `chat: ${s.thread()?.id ?? "none"} · ${s.models().length} models · ${s.threadList().length} chats · events seq ${s.store.lastSeq}` : "",
        `terminal: ${host?.driver.columns ?? "?"}×${host?.driver.rows ?? "?"}${caps ? ` · ${Object.entries(caps).filter(([, v]) => typeof v !== "object").map(([k, v]) => `${k}=${String(v)}`).join(" ")}` : ""}`,
        `env: TERM=${process.env.TERM ?? ""} WT_SESSION=${process.env.WT_SESSION ? "set" : "unset"} NO_COLOR=${process.env.NO_COLOR ? "set" : "unset"}`,
      ].filter(Boolean);
      const dir = join(tmpdir(), "apollo-dumps");
      mkdirSync(dir, { recursive: true });
      const path = join(dir, `debug-${Date.now()}.txt`);
      writeFileSync(path, `${lines.join("\n")}\n`);
      if (ctx.app) Overlays.openMarkdownSheet(ctx.app, "Debug", [...lines.map((l) => `- ${l}`), "", `Written to \`${path}\``].join("\n"));
    },
  },
  // ---- account and core ----
  { name: "login", description: "Sign in with Bay ID in the browser", run: (ctx) => ctx.s!.login() },
  { name: "logout", description: "Sign out: revoke and forget the Bay ID sign-in", run: (ctx) => ctx.s!.logout() },
  {
    name: "send",
    description: "Send this chat to the Apollo app (chats started here stay out of its list until then)",
    run: async (ctx) => {
      const s = ctx.s!;
      if (!s.thread()) return say(ctx, "Nothing to send yet: a chat starts with its first message.");
      if (!s.terminalOnly()) return say(ctx, "This chat is already in the Apollo app.");
      await s.sendToApp();
      say(ctx, "Sent: this chat is in the Apollo app's chat list now.");
    },
  },
  {
    name: "connect",
    offline: true,
    args: "<url>",
    description: "Use the Apollo on another computer (its address)",
    run: async (ctx) => {
      if (!ctx.args) return say(ctx, "Usage: /connect <address>, such as /connect my-mac.example.net:8443");
      const connect = ctx.s?.ui.connect ?? ctx.app?.connectHook;
      if (!connect) return say(ctx, "/connect needs the interactive screen; use --core <url>.", "warning");
      await connect(ctx.args);
    },
  },
  {
    name: "restart",
    description: "Reconnect to Apollo and reload this chat",
    run: async (ctx) => {
      const s = ctx.s!;
      s.rpc.reauth();
      await s.rpc.whenReady();
      await s.refreshModels();
      const t = s.thread();
      if (t) await s.openThread(t.id, { quiet: true });
      ctx.app?.toast("Reconnected.", "accent");
    },
  },
  {
    name: "update",
    offline: true,
    description: "Check for an apollo update now (installs it for the next start)",
    run: async (ctx) => {
      const run = ctx.app?.updateHook;
      if (!run) return say(ctx, "Run apollo update from your shell.");
      await run();
    },
  },
  { name: "exit", offline: true, description: "Quit apollo", run: (ctx) => (ctx.s?.ui.exit ?? ctx.app?.opts.onExit)?.() },
  { name: "quit", offline: true, description: "Quit apollo", run: (ctx) => (ctx.s?.ui.exit ?? ctx.app?.opts.onExit)?.() },
];

function isDescendant(t: Thread, rootId: string, all: readonly Thread[]): boolean {
  let at: Thread | undefined = t;
  for (let i = 0; at && i < 50; i++) {
    if (at.parentThreadId === rootId) return true;
    at = all.find((x) => x.id === at!.parentThreadId);
  }
  return false;
}

function depthIn(t: Thread, rootId: string, all: readonly Thread[]): number {
  let d = 0;
  let at: Thread | undefined = t;
  while (at && at.id !== rootId && d < 20) {
    at = all.find((x) => x.id === at!.parentThreadId);
    d++;
  }
  return d;
}

export function helpText(): string {
  const rows = COMMANDS.map((c) => `- \`/${c.name}${c.args ? ` ${c.args}` : ""}\` ${c.description}${c.aliases ? ` (also /${c.aliases.join(", /")})` : ""}`);
  return [
    "**Commands**",
    ...rows,
    "",
    "**Keys** Enter send · Shift+Enter newline · Esc stop · Shift+Tab effort · Alt+M models · Alt+P this chat's model · Ctrl+P next role model · Ctrl+R history · Alt+V paste an image · Ctrl+O expand tools · Ctrl+Shift+O tool activity · Ctrl+T thinking · Alt+A agents · Alt+L redraw · /hotkeys for all",
  ].join("\n");
}

/** Commands for the typed `/name` (prefix matches first, then fuzzy). */
export function completions(draft: string): Command[] {
  if (!draft.startsWith("/") || /\s/.test(draft)) return [];
  const q = draft.slice(1).toLowerCase();
  const names = (c: Command) => [c.name, ...(c.aliases ?? [])];
  const prefix = COMMANDS.filter((c) => names(c).some((n) => n.startsWith(q)));
  const loose = q ? COMMANDS.filter((c) => !prefix.includes(c) && names(c).some((n) => fuzzy(q, n))) : [];
  return [...prefix, ...loose];
}

/** The command `/name` names (or an alias), if any. */
export function findCommand(name: string): Command | undefined {
  const n = name.toLowerCase();
  return COMMANDS.find((c) => c.name === n || c.aliases?.includes(n));
}

/** Run `/name args`; false when the text is not a command line. */
export async function runCommand(s: Session | null, text: string, home: string, app: App | null = null): Promise<boolean> {
  const m = /^\/(\S+)\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return false;
  const cmd = findCommand(m[1]!);
  const ctx = { s, app, args: m[2]!.trim(), home };
  if (!cmd) {
    say(ctx, `Unknown command /${m[1]}. /help lists them.`, "warning");
    return true;
  }
  if (!s && !cmd.offline) {
    say(ctx, `/${cmd.name} needs Apollo, which is not connected yet.`, "warning");
    return true;
  }
  try {
    await cmd.run(ctx as CommandContext);
  } catch (e) {
    say(ctx, `/${cmd.name} failed: ${errorText(e)}`, "error");
  }
  return true;
}

export type { ThinkingLevel };
