/** @jsxImportSource @oh-my-pi/pi-tui */
// Apollo tool calls on omp's tool presenters (ui/tools/*) and looks (`omp.tool.*`): each call is mapped to the omp
// tool it corresponds to (Apollo's `bash`/`command_start` to omp's `bash`, `read_file` to `read`, `edit_file` to
// `edit` with a real diff, …), presented by omp's presenter and wrapped in a `tool` node with the props omp's
// transcript tool block gives it (adapted from ui/transcript/tool-block.tsx `toolNodeProps`). Calls without an omp
// counterpart use omp's generic card.
//
// Densities (Ctrl+Shift+O): detailed (cards, collapsed to a preview; Ctrl+O opens them), concise (one recent-activity
// row per call, as omp's `display.toolActivity: concise`), hidden (settled calls vanish; a running one stays as a
// concise row).
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { type Accessor, computed, type JSXNode, type Signal } from "@oh-my-pi/pi-tui";
import { compactDiffText } from "@oh-my-pi/pi-tui/text/diff";
import type { TspCardStatus, TspDiffHunk, TspTone } from "@oh-my-pi/pi-wire";
import "./omp/ui/styles/tools/block";
import "./omp/ui/styles/tools/ask";
import "./omp/ui/styles/tools/bash";
import "./omp/ui/styles/tools/default";
import "./omp/ui/styles/tools/edit";
import "./omp/ui/styles/tools/find";
import "./omp/ui/styles/tools/glob";
import "./omp/ui/styles/tools/grep";
import "./omp/ui/styles/tools/mcp";
import "./omp/ui/styles/tools/read";
import "./omp/ui/styles/tools/think";
import "./omp/ui/styles/tools/todo";
import "./omp/ui/styles/tools/web-search";
import "./omp/ui/styles/tools/write";
import "./omp/ui/tools/bash";
import "./omp/ui/tools/edit";
import "./omp/ui/tools/find";
import "./omp/ui/tools/glob";
import "./omp/ui/tools/grep";
import "./omp/ui/tools/read";
import "./omp/ui/tools/think";
import "./omp/ui/tools/todo";
import "./omp/ui/tools/web-search";
import "./omp/ui/tools/write";
import type { ToolPresenter, ToolResult, ToolView, ToolViewState } from "./omp/ui/tools/contract";
import { defaultPresenter } from "./omp/ui/tools/default";
import { toolPresenter } from "./omp/ui/tools/registry";
import type { HubRecentLine } from "./omp/ui/styles/pickers/agent-hub";
import { ImageNode } from "./omp/ui/transcript/messages/image";
import type { AttachmentInfo, ToolCallItem } from "../protocol.ts";
import type { Session } from "../session.ts";
import { now } from "./clock.ts";

/** Collapsed body rows of a card (omp's default preview). */
const PREVIEW_LINES = 6;

type Mapped = { presenter: string; args: unknown; result?: ToolResult; label: string };

const rec = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const SHELL = new Set(["bash", "command_start", "shell", "powershell", "run_command", "terminal", "exec"]);
const READ = new Set(["read_file", "read", "view_file", "readfile", "open_file"]);
const EDIT = new Set(["edit_file", "edit", "multiedit", "str_replace", "apply_patch", "replace_in_file"]);
const WRITE = new Set(["write_file", "write", "create_file"]);
const GREP = new Set(["grep", "search", "search_files", "rg"]);
const GLOB = new Set(["glob", "list_dir", "ls", "list_files", "find_files"]);
const TODO = new Set(["todo", "todowrite", "todo_write"]);
const WEB = new Set(["web_search", "websearch"]);

/** omp's todo phases from Apollo's todo items (`pending`, `in_progress`, `done`). */
export function todoPhases(items: ReadonlyArray<{ text: string; status: string }>): Array<{ name: string; tasks: Array<{ content: string; status: "pending" | "in_progress" | "completed" | "abandoned" }> }> {
  return [{ name: "Steps", tasks: items.map((i) => ({ content: i.text, status: i.status === "done" ? "completed" : i.status === "in_progress" ? "in_progress" : "pending" })) }];
}

/** A line diff of `before` → `after` as hunks (common head and tail trimmed, the middle by LCS when small). */
export function diffHunks(before: string, after: string, startLine = 1, context = 3): TspDiffHunk[] {
  const a = before === "" ? [] : before.split("\n");
  const b = after === "" ? [] : after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);
  const ops: Array<[" " | "-" | "+", string]> = [];
  if (midA.length * midB.length <= 250_000) {
    // Longest common subsequence over the changed middle.
    const n = midA.length;
    const m = midB.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i]![j] = midA[i] === midB[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) { ops.push([" ", midA[i]!]); i++; j++; }
      else if (j < m && (i === n || dp[i]![j + 1]! > dp[i + 1]![j]!)) { ops.push(["+", midB[j]!]); j++; }
      else { ops.push(["-", midA[i]!]); i++; }
    }
  } else {
    for (const l of midA) ops.push(["-", l]);
    for (const l of midB) ops.push(["+", l]);
  }
  const lead = a.slice(Math.max(0, head - context), head).map((l): [" ", string] => [" ", l]);
  const trail = a.slice(a.length - tail, Math.min(a.length, a.length - tail + context)).map((l): [" ", string] => [" ", l]);
  if (ops.every(([k]) => k === " ")) return [];
  const first = startLine + Math.max(0, head - context);
  return [{ oldStart: first, newStart: first, lines: [...lead, ...ops, ...trail].map(([k, l]) => `${k}${l}`) }];
}

/** Where `snippet` starts in the file at `path` (1-based), when the file is on this machine and holds it. */
function lineOf(path: string, snippet: string, cwd: string): number | undefined {
  if (!snippet) return undefined;
  try {
    const full = isAbsolute(path) ? path : join(cwd, path);
    if (!existsSync(full) || statSync(full).size > 2_000_000) return undefined;
    const text = readFileSync(full, "utf8");
    const at = text.indexOf(snippet);
    return at < 0 ? undefined : text.slice(0, at).split("\n").length;
  } catch {
    return undefined;
  }
}

function textResult(item: ToolCallItem, text: string | null | undefined, details?: unknown): ToolResult | undefined {
  if (item.status === "pending" || item.status === "in_progress") {
    if (!text) return undefined;
    return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
  }
  const body = text ?? item.error ?? "";
  return { content: [{ type: "text", text: body }], ...(details ? { details } : {}), isError: item.status === "failed" || item.status === "denied" };
}

/** The omp tool an Apollo call corresponds to, with omp's args and result shapes. */
export function mapTool(item: ToolCallItem, s: Session): Mapped {
  const name = item.name.toLowerCase().replace(/^mcp__[^_]+__/, "");
  const input = rec(item.input);
  const term = item.content.findLast((c) => c.type === "terminal");
  const label = item.title || item.name;
  const elapsed = item.startedAt ? (item.endedAt ? Date.parse(item.endedAt) : Date.now()) - Date.parse(item.startedAt) : undefined;
  if (SHELL.has(name) || (term && term.type === "terminal" && !EDIT.has(name))) {
    const command = str(input.command) ?? str(input.cmd) ?? (term?.type === "terminal" ? term.command : undefined);
    const exitCode = term?.type === "terminal" && term.exitCode !== null ? term.exitCode : undefined;
    const output = term?.type === "terminal" ? term.output : item.output;
    const details = { ...(exitCode !== undefined ? { exitCode } : {}), ...(item.endedAt && elapsed !== undefined ? { wallTimeMs: elapsed } : {}), ...(str(input.cwd) ? { cwd: str(input.cwd) } : {}) };
    const result = textResult(item, output, details);
    return { presenter: "bash", args: { command, ...(typeof input.timeout === "number" ? { timeout: input.timeout } : {}) }, label: "Bash", ...(result ? { result: exitCode !== undefined && exitCode !== 0 ? { ...result, isError: true } : result } : {}) };
  }
  if (EDIT.has(name)) {
    const diff = item.content.find((c) => c.type === "diff");
    const path = str(input.path) ?? str(input.file_path) ?? (diff?.type === "diff" ? diff.path : undefined) ?? item.locations[0];
    let details: Record<string, unknown> | undefined;
    if (diff?.type === "diff") {
      const start = (!s.opts.remote && path ? lineOf(path, diff.newText, s.thread()?.projectRoot ?? s.opts.cwd) : undefined) ?? 1;
      details = { diff: compactDiffText(diffHunks(diff.oldText, diff.newText, start)), ...(path ? { path } : {}) };
    }
    const result = item.status === "pending" || item.status === "in_progress" ? undefined : { content: [{ type: "text", text: item.error ?? item.output ?? "" }], ...(details ? { details } : {}), isError: item.status === "failed" || item.status === "denied" };
    return { presenter: "edit", args: { path, ...(str(input.old_string) ? { oldText: input.old_string } : {}), ...(str(input.new_string) ? { new_string: input.new_string } : {}) }, label: "Edit", ...(result ? { result } : {}) };
  }
  if (WRITE.has(name)) {
    const path = str(input.path) ?? str(input.file_path) ?? item.locations[0];
    const content = str(input.content) ?? (item.content.find((c) => c.type === "diff") as { newText?: string } | undefined)?.newText;
    const result = textResult(item, item.output);
    return { presenter: "write", args: { path, content }, label: "Write", ...(result ? { result } : {}) };
  }
  if (READ.has(name)) {
    const result = textResult(item, item.output ?? (item.content.find((c) => c.type === "text") as { text?: string } | undefined)?.text);
    return { presenter: "read", args: { path: str(input.path) ?? str(input.file_path) ?? item.locations[0], ...(typeof input.offset === "number" ? { offset: input.offset } : {}), ...(typeof input.limit === "number" ? { limit: input.limit } : {}) }, label: "Read", ...(result ? { result } : {}) };
  }
  if (GREP.has(name)) {
    const result = textResult(item, item.output);
    return { presenter: "grep", args: { pattern: str(input.pattern) ?? str(input.query), path: str(input.path), glob: str(input.glob) }, label: "Grep", ...(result ? { result } : {}) };
  }
  if (GLOB.has(name)) {
    const result = textResult(item, item.output);
    return { presenter: "glob", args: { pattern: str(input.pattern) ?? (name === "list_dir" ? "*" : undefined), path: str(input.path) }, label: name === "list_dir" ? "List" : "Glob", ...(result ? { result } : {}) };
  }
  if (TODO.has(name)) {
    const items = (Array.isArray(input.items) ? input.items : []) as Array<{ text?: string; status?: string }>;
    const live = s.thread()?.todos ?? [];
    const result = item.status === "completed" ? { content: [{ type: "text", text: item.output ?? "" }], details: { phases: todoPhases(live.length ? live : items.map((i) => ({ text: i.text ?? "", status: i.status ?? "pending" }))) } } : textResult(item, item.status === "failed" ? item.error : undefined);
    return { presenter: "todo", args: { op: str(input.op) ?? "update", ...(str(input.id) ? { task: input.id } : {}) }, label: "Todo", ...(result ? { result } : {}) };
  }
  if (WEB.has(name)) {
    const result = textResult(item, item.output);
    return { presenter: "web_search", args: { query: str(input.query) }, label: "Web Search", ...(result ? { result } : {}) };
  }
  if (name === "think") return { presenter: "think", args: { thoughts: input.thoughts ?? input.thought }, label: "Think" };
  const result = textResult(item, item.output ?? (item.content.find((c) => c.type === "text") as { text?: string } | undefined)?.text);
  return { presenter: "default", args: item.input, label, ...(result ? { result } : {}) };
}

export function cardStatus(item: ToolCallItem): TspCardStatus {
  switch (item.status) {
    case "pending":
      return "pending";
    case "in_progress":
      return "running";
    case "completed":
      return "done";
    case "failed":
      return "error";
    case "denied":
      return "cancelled";
  }
}

function presenterFor(name: string): ToolPresenter {
  return name === "default" ? defaultPresenter : (toolPresenter(name) ?? defaultPresenter);
}

/** omp's call-then-result combination: the result's head facts win; bodies stack. */
function combine(call: ToolView | undefined, result: ToolView | undefined): ToolView | undefined {
  if (!call) return result;
  if (!result) return call;
  return {
    ...call,
    ...result,
    head: call.head || result.head ? { ...call.head, ...result.head } : undefined,
    body: [call.body, result.body],
    term: call.term || result.term ? { ...call.term, ...result.term } : undefined,
  };
}

/** The presenter's view of `item` now. */
export function toolView(item: ToolCallItem, s: Session, expanded: boolean): { view: ToolView | undefined; mapped: Mapped } {
  const mapped = mapTool(item, s);
  const presenter = presenterFor(mapped.presenter);
  const settled = item.status !== "pending" && item.status !== "in_progress";
  const elapsedMs = item.startedAt ? (item.endedAt ? Date.parse(item.endedAt) : now()) - Date.parse(item.startedAt) : undefined;
  const state: ToolViewState = {
    expanded,
    isPartial: !settled,
    argsComplete: item.status !== "pending" || item.input !== undefined,
    executionStarted: item.startedAt !== null,
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    cancelled: item.status === "denied",
    renderContext: { label: mapped.label, cwd: s.thread()?.projectRoot ?? s.opts.cwd },
  };
  let view: ToolView | undefined;
  try {
    const call = presenter.call?.(mapped.args as never, state);
    const result = mapped.result ? presenter.result?.(mapped.result as never, state, mapped.args as never) : undefined;
    view = presenter.merge && result ? result : combine(call, result);
  } catch {
    view = defaultPresenter.result?.(mapped.result ?? { content: [{ type: "text", text: item.output ?? item.error ?? "" }] }, state, item.input);
  }
  return { view, mapped };
}

/** The concise row of a call (omp's recent-activity line: clock, status glyph, tool, what it did). */
export function conciseLine(item: ToolCallItem, label: string): HubRecentLine {
  const at = new Date(item.startedAt ?? item.createdAt);
  const clock = `${String(at.getHours()).padStart(2, "0")}:${String(at.getMinutes()).padStart(2, "0")}:${String(at.getSeconds()).padStart(2, "0")}`;
  const glyph =
    item.status === "failed"
      ? { symbol: "status.error", color: "error" }
      : item.status === "denied"
        ? { symbol: "status.aborted", color: "dim" }
        : item.status === "completed"
          ? { symbol: "status.success", color: "success" }
          : { symbol: "status.running", color: "accent" };
  const summary = (item.title || "").replace(/\s+/g, " ").trim() || label;
  return { clock, glyph, title: label, summary };
}

export interface ToolBlockProps {
  readonly item: Accessor<ToolCallItem>;
  readonly session: Session;
  /** The owner toggled this card open (Ctrl+O applies to every card; a click to one). */
  readonly expanded: Signal<boolean>;
}

/** One Apollo tool call as omp's tool block. */
export function ToolBlock(props: ToolBlockProps): JSXNode {
  const s = props.session;
  const presented = computed(() => toolView(props.item(), s, props.expanded() || s.toolsExpanded()));
  const images = computed((): readonly AttachmentInfo[] => (props.item().attachments ?? []).filter((a) => a.mimeType.startsWith("image/")));
  const nodeProps = computed(() => {
    const item = props.item();
    const { view, mapped } = presented();
    const status = cardStatus(item);
    const mode = s.toolMode();
    const live = status === "pending" || status === "running";
    const concise = mode === "concise" || (mode === "hidden" && live);
    const hidden = mode === "hidden" && !live;
    const hasBody = !concise && view?.body !== undefined && view.body !== null;
    const expanded = props.expanded() || s.toolsExpanded();
    const collapsible = hasBody || concise;
    const collapsed = collapsible ? (view?.open === true && !concise ? false : view?.folded === true ? true : !expanded) : undefined;
    const tone: TspTone | undefined = view?.tone;
    const inline = concise || view?.inline === true;
    const elapsedMs = item.startedAt ? (item.endedAt ? Date.parse(item.endedAt) : now()) - Date.parse(item.startedAt) : undefined;
    const head = view?.head;
    const activityLine = concise ? conciseLine(item, mapped.label) : undefined;
    const preview: "none" | "children" | { lines: number } | { tail: number } | undefined = concise ? "none" : hasBody ? (view?.preview === undefined || view.preview === "auto" ? (view?.inline ? "none" : { lines: PREVIEW_LINES }) : view.preview) : undefined;
    return {
      name: mapped.presenter,
      title: head?.title ?? view?.label ?? mapped.label,
      status,
      frame: inline ? ("inline" as const) : ("card" as const),
      collapsible,
      propKey: item.id,
      role: `omp.tool.${mapped.presenter}`,
      ...(activityLine ? { target: activityLine.summary, targetKind: "text" as const } : { target: head?.target, targetKind: head?.targetKind }),
      ...(activityLine ? {} : { lang: head?.lang, command: head?.command, href: head?.href, meta: head?.meta, badges: head?.badges }),
      age: status === "running" ? (elapsedMs ?? 0) : undefined,
      took: !live && elapsedMs !== undefined ? elapsedMs : undefined,
      exit: head?.exit,
      note: head?.note,
      collapsed,
      preview,
      tone,
      hidden: hidden ? true : undefined,
      tools: view?.tools,
      access: view?.access,
      term: {
        args: mapped.args,
        ...view?.term,
        label: mapped.label,
        expanded,
        ...(item.startedAt ? { startedAt: Date.parse(item.startedAt) } : {}),
        ...(concise ? { compact: "concise" } : {}),
        ...(activityLine ? { activityLine } : {}),
        ...(live ? { running: true } : {}),
        ...(view?.inline ? { inline: true } : {}),
      },
    };
  });
  const prop =
    <K extends keyof ReturnType<typeof nodeProps>>(name: K) =>
    () =>
      nodeProps()[name];
  return (
    <tool
      name={prop("name")}
      title={prop("title") as Accessor<string>}
      status={prop("status")}
      frame={prop("frame")}
      collapsible={prop("collapsible")}
      propKey={prop("propKey")}
      role={prop("role")}
      target={prop("target") as Accessor<string | undefined>}
      targetKind={prop("targetKind")}
      lang={prop("lang")}
      command={prop("command")}
      href={prop("href")}
      meta={prop("meta")}
      badges={prop("badges")}
      age={prop("age")}
      took={prop("took")}
      exit={prop("exit")}
      note={prop("note")}
      collapsed={prop("collapsed")}
      preview={prop("preview")}
      tone={prop("tone")}
      hidden={prop("hidden")}
      tools={prop("tools")}
      access={prop("access")}
      term={prop("term")}
      onToggle={(collapsed: boolean) => props.expanded.set(!collapsed)}
    >
      {() => (s.toolMode() === "detailed" ? presented().view?.body : undefined)}
      {() => images().map((a, i) => <ResultImage key={`img${i}`} attachment={a} session={s} />)}
    </tool>
  );
}

/** A result picture: its bytes come from the core (`attachment/get`), never from a guessed path. */
function ResultImage(props: { readonly attachment: AttachmentInfo; readonly session: Session; readonly key?: string }): JSXNode {
  const bytes = props.session.attachmentData(props.attachment.id);
  return () => {
    const data = bytes();
    if (data === undefined) return <text spans={[{ t: `[${props.attachment.name} · loading]`, s: "dim" }]} wrap="none" />;
    if (data === null) return <text spans={[{ t: `[${props.attachment.name}]`, s: "muted" }]} wrap="none" />;
    return <ImageNode image={{ data: data.dataBase64, mimeType: data.mimeType }} alt={props.attachment.name} term={{ role: "omp.tool.image" }} />;
  };
}
