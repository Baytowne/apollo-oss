import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { definePlugin, type Runner, type ToolContext, type ToolHandler, type ToolResult } from "@apollo/plugin-sdk";
import type { Reply, Request } from "./helper.js";

// The helper runs on the chat's (or the named) connection, where the owner's browser is. It is one self-contained file;
// its name carries its content hash, so an update lands as a new file and the old helper is asked to leave.
const SOURCE = readFileSync(new URL("./helper.js", import.meta.url), "utf8");
/** The Apollo Browser extension, written beside the helper so the owner loads it from that folder once. */
const EXTENSION = ["manifest.json", "background.js"].map((name) => ({ name, text: readFileSync(new URL(`../extension/${name}`, import.meta.url), "utf8") }));
export const HELPER_VERSION = createHash("sha256").update(SOURCE).update(EXTENSION.map((f) => f.text).join("\0")).digest("hex").slice(0, 12);

let settings: Record<string, unknown> = {};
/** Connection id → helper path already written there this run. */
const installed = new Map<string, string>();

export async function helperPath(runner: Runner, key: string): Promise<string> {
  const known = installed.get(key);
  if (known) return known;
  const home = (await runner.home()).replace(/[\\/]+$/, "");
  const path = `${home}/.apollo/live-browser/helper-${HELPER_VERSION}.mjs`;
  const st = await runner.stat(path).catch(() => null);
  if (!st || st.size !== Buffer.byteLength(SOURCE)) await runner.writeFile(path, SOURCE);
  // Kept current, so a loaded extension picks up an update when the owner presses its reload arrow (or Brave restarts).
  for (const f of EXTENSION) {
    const target = `${home}/.apollo/live-browser/extension/${f.name}`;
    const cur = await runner.readFile(target, { maxBytes: 200_000 }).catch(() => null);
    if (cur?.text !== f.text) await runner.writeFile(target, f.text);
  }
  installed.set(key, path);
  return path;
}

const err = (output: string): ToolResult => ({ output, isError: true });

export async function callHelper(req: Request, ctx: ToolContext): Promise<ToolResult> {
  const key = ctx.connection?.id ?? "local";
  let path: string;
  try {
    path = await helperPath(ctx.runner, key);
  } catch (e) {
    return err(`Could not put the live-browser helper on this computer: ${e instanceof Error ? e.message : e}`);
  }
  const body: Request = {
    ...req,
    thread: ctx.threadId,
    browser: typeof settings.browser === "string" ? settings.browser : "auto",
    idleMinutes: typeof settings.idleMinutes === "number" ? settings.idleMinutes : 60,
  };
  const b64 = Buffer.from(JSON.stringify(body), "utf8").toString("base64");
  const r = await ctx.runner.exec("node", { args: [path, "call", b64], timeoutMs: 180_000, maxOutputBytes: 2_000_000, signal: ctx.signal });
  if (r.interrupted) return err("Stopped.");
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  let reply: Reply;
  try {
    reply = JSON.parse(line) as Reply;
  } catch {
    installed.delete(key);
    const why = (r.stderr || r.stdout).trim().slice(0, 600);
    if (/not recognized|not found|No such file/i.test(why) && /node/i.test(why)) return err("The live browser needs Node.js 22 or newer on this computer, and node was not found on its PATH.");
    return err(`The live-browser helper failed${r.timedOut ? " (timed out)" : ""}: ${why || `exit ${r.exitCode}`}`);
  }
  if (!reply.ok) return err([reply.text, reply.error].filter(Boolean).join("\n"));
  if (reply.image) {
    const img = await ctx.runner.readFile(reply.image, { encoding: "base64", maxBytes: 8_000_000 }).catch(() => null);
    if (!img || img.truncated) return err(`${reply.text}\nThe screenshot could not be read back (${reply.image}).`);
    return { output: reply.text, images: [{ name: "live-browser.jpg", mimeType: "image/jpeg", dataBase64: img.text }] };
  }
  return { output: reply.text };
}

const obj = (input: unknown): Record<string, unknown> => (typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {});
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

const tabs: ToolHandler = (_input, ctx) => callHelper({ op: "tabs" }, ctx);

const snapshot: ToolHandler = (input, ctx) => {
  const i = obj(input);
  return callHelper({ op: "snapshot", tab: str(i.tab), mode: i.mode === "text" ? "text" : "interactive", selector: str(i.selector), maxChars: num(i.maxChars) }, ctx);
};

function actOf(input: unknown, allowRisky: boolean): Request | string {
  const i = obj(input);
  if (!Array.isArray(i.steps) || !i.steps.length) return "steps must be a non-empty array of step objects.";
  if (i.steps.length > 40) return "At most 40 steps per call.";
  if (!i.steps.every((s) => typeof s === "object" && s !== null && !Array.isArray(s))) return "Each step must be an object such as {\"click\": \"e12\"}.";
  const snap = i.snapshot === "text" || i.snapshot === "none" ? i.snapshot : "interactive";
  return { op: "act", tab: str(i.tab), steps: i.steps as Record<string, unknown>[], snapshot: snap, maxChars: num(i.maxChars), allowRisky, background: i.background === true, profile: str(i.profile) };
}

const act: ToolHandler = (input, ctx) => {
  const req = actOf(input, false);
  return typeof req === "string" ? Promise.resolve(err(req)) : callHelper(req, ctx);
};

const submit: ToolHandler = (input, ctx) => {
  if (!str(obj(input).summary)) return Promise.resolve(err("summary is required: one plain line saying what this submits, buys, sends, posts or deletes."));
  const req = actOf(input, true);
  return typeof req === "string" ? Promise.resolve(err(req)) : callHelper(req, ctx);
};

const screenshot: ToolHandler = (input, ctx) => {
  const i = obj(input);
  return callHelper({ op: "screenshot", tab: str(i.tab), full: i.fullPage === true, background: i.background === true }, ctx);
};

const secrets: ToolHandler = (input, ctx) => {
  const i = obj(input);
  if (!str(i.purpose)) return Promise.resolve(err("purpose is required: one plain line telling the owner what the cookies are for."));
  if (!str(i.site)) return Promise.resolve(err("site is required: the one site whose cookies are needed, such as roblox.com."));
  const names = Array.isArray(i.names) ? i.names.filter((n): n is string => typeof n === "string" && n.length > 0) : undefined;
  return callHelper({ op: "secrets", site: str(i.site), names, profile: str(i.profile), ttlMinutes: num(i.ttlMinutes), background: true }, ctx);
};

definePlugin({
  activate(ctx) { settings = ctx.settings; },
  tools: { live_browser_tabs: tabs, live_browser_snapshot: snapshot, live_browser_act: act, live_browser_submit: submit, live_browser_screenshot: screenshot, live_browser_secrets: secrets },
});
