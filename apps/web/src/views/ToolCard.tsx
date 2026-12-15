import { useEffect, useMemo, useState } from "react";
import type { ToolCallItem, ToolContent, ToolStatus } from "@apollo/protocol";
import { BoundedText, ContentView, CopyButton, Icon, lineDiff } from "./common";
import { ToolAttachments } from "./attachments";
import { ArtifactCard, artifactOf } from "./ArtifactCard";

function duration(item: ToolCallItem): string {
  if (!item.startedAt || !item.endedAt) return "";
  const ms = Date.parse(item.endedAt) - Date.parse(item.startedAt);
  if (ms < 500) return "";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

const STATUS_WORD: Record<ToolStatus, string> = { pending: "Waiting", in_progress: "Running", completed: "Done", failed: "Failed", denied: "Denied" };

function StatusMark({ status }: { status: ToolStatus }) {
  const icon = status === "completed" ? "check" : status === "failed" ? "alert" : status === "denied" ? "close" : null;
  return (
    <span className={`tool-status ${status}`} role="img" aria-label={STATUS_WORD[status]} title={STATUS_WORD[status]}>
      {icon && <Icon name={icon} />}
    </span>
  );
}

function recordOf(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function strOf(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

type ToolIconName = "terminal" | "edit" | "file" | "search" | "folder" | "changes" | "question";

function toolIcon(name: string): ToolIconName | null {
  const n = name.toLowerCase();
  if (n === "bash" || n === "command_start" || n === "eval" || n.includes("shell") || n.includes("terminal") || n.includes("exec")) return "terminal";
  if (n === "edit_file" || n === "edit" || n.includes("patch")) return "edit";
  if (n === "grep" || n === "glob" || n === "search" || n === "find") return "search";
  if (n === "list_dir") return "folder";
  if (n.startsWith("git_") || n.includes("git")) return "changes";
  if (n === "ask_user" || n === "ask") return "question";
  if (n === "read_file" || n === "read" || n === "write_file" || n === "write" || n === "view_image" || n === "view_video") return "file";
  return null;
}

export type ExtractedDiff = Extract<ToolContent, { type: "diff" }> & { added: number; removed: number };

/** Extracts typed diff blocks (or synthesizes one from edit_file/edit input) with exact line counts. */
export function extractToolDiffs(item: ToolCallItem): ExtractedDiff[] {
  const existing = item.content.filter((c): c is Extract<ToolContent, { type: "diff" }> => c.type === "diff");
  const blocks: Extract<ToolContent, { type: "diff" }>[] = [...existing];
  if (blocks.length === 0 && (item.name === "edit_file" || item.name === "edit")) {
    const input = recordOf(item.input);
    const oldText = typeof input.old_string === "string" ? input.old_string : typeof input.oldText === "string" ? input.oldText : null;
    const newText = typeof input.new_string === "string" ? input.new_string : typeof input.newText === "string" ? input.newText : null;
    const path = strOf(input.path) ?? item.locations[0] ?? null;
    if (oldText !== null && newText !== null && path) {
      blocks.push({ type: "diff", path, oldText, newText });
    }
  }
  return blocks.map((d) => {
    const lines = lineDiff(d.oldText, d.newText);
    return {
      ...d,
      added: lines.filter((l) => l.op === "+").length,
      removed: lines.filter((l) => l.op === "-").length,
    };
  });
}

function sumDiffCounts(diffs: readonly ExtractedDiff[]): { added: number; removed: number } | null {
  let added = 0, removed = 0;
  for (const d of diffs) { added += d.added; removed += d.removed; }
  return added || removed ? { added, removed } : null;
}

function shortPath(p: string): string {
  const norm = p.replace(/\\/g, "/");
  const parts = norm.split("/").filter(Boolean);
  return parts.length > 3 ? parts.slice(-3).join("/") : norm;
}

/** Compact one-line summary for scalar arguments on tools without a dedicated native renderer. */
function scalarChips(input: Record<string, unknown>): { key: string; value: string }[] {
  const out: { key: string; value: string }[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (v === null || v === undefined || v === "") continue;
    if (typeof v === "string") out.push({ key: k, value: v.length > 80 ? `${v.slice(0, 77)}…` : v });
    else if (typeof v === "number" || typeof v === "boolean") out.push({ key: k, value: String(v) });
    if (out.length >= 4) break;
  }
  return out;
}

/**
 * `expanded` is the density default; clicking the summary line overrides it for this card. `follow` opens a running
 * call on its own; the thinking view turns it off so only the reply grows on screen.
 */
export function ToolCard(props: { item: ToolCallItem; expanded?: boolean; follow?: boolean }) {
  // Claude Code's Artifact calls get their own card: the claude.ai link, title and label are the result.
  return artifactOf(props.item) ? <ArtifactCard item={props.item} expanded={props.expanded} /> : <PlainToolCard {...props} />;
}

function PlainToolCard({ item, expanded = false, follow = true }: { item: ToolCallItem; expanded?: boolean; follow?: boolean }) {
  const active = item.status === "in_progress" || item.status === "pending";
  const [manual, setManual] = useState<boolean | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const open = manual ?? ((follow && active) || expanded);
  useEffect(() => setManual(null), [active]);

  const input = useMemo(() => recordOf(item.input), [item.input]);
  const rawInputText = useMemo(() => (showRaw ? (JSON.stringify(item.input, null, 2) ?? "") : ""), [showRaw, item.input]);
  const hasInput = item.input !== null && item.input !== undefined && (typeof item.input !== "object" || Object.keys(input).length > 0);
  const diffs = useMemo(() => extractToolDiffs(item), [item]);
  const counts = useMemo(() => sumDiffCounts(diffs), [diffs]);
  const terminalBlock = useMemo(() => item.content.find((c): c is Extract<ToolContent, { type: "terminal" }> => c.type === "terminal") ?? null, [item.content]);
  const shellCmd = terminalBlock?.command ?? ((item.name === "bash" || item.name === "command_start") ? strOf(input.command) : null);
  const cmdOutput = terminalBlock?.output ?? item.output;
  const cmdExit = terminalBlock?.exitCode ?? (item.status === "completed" ? 0 : item.status === "failed" ? 1 : null);
  const searchPattern = (item.name === "grep" || item.name === "glob" || item.name === "search" || item.name === "find")
    ? strOf(input.pattern) ?? strOf(input.query)
    : null;
  const isRead = item.name === "read_file" || item.name === "read";
  const isWrite = item.name === "write_file" || item.name === "write";
  const hasNativeHeader = Boolean(searchPattern || isRead || isWrite || item.name === "list_dir");
  // Every hook runs before the early returns below: a running call can turn from a plain row into a command or diff card
  // as its input streams in, and a hook skipped on one render is React error #300 (the chat view stopped drawing).
  const chips = useMemo(() => (hasNativeHeader ? [] : scalarChips(input)), [hasNativeHeader, input]);

  // 1. Codex Inline Diff Embed Card for file edits
  if (diffs.length > 0) {
    const primaryPath = diffs[0]!.path;
    const label = diffs.length === 1 ? shortPath(primaryPath) : `${diffs.length} files edited`;
    return (
      <div className={`tool-card embed-card embed-diff status-${item.status}`}>
        <button className="embed-head" aria-expanded={open} title={primaryPath} onClick={() => setManual(!open)}>
          <span className="embed-head-left">
            <StatusMark status={item.status} />
            <Icon name="file" />
            <span className="embed-path mono">{label}</span>
          </span>
          <span className="embed-head-right">
            {counts && (
              <span className="tool-diff-stat" aria-label={`${counts.added} additions, ${counts.removed} deletions`}>
                {counts.added > 0 && <span className="add">+{counts.added}</span>}
                {counts.removed > 0 && <span className="del">−{counts.removed}</span>}
              </span>
            )}
            {active && <span className="tool-live">LIVE</span>}
            <Icon name="chevron" />
          </span>
        </button>
        {!open && item.error && <div className="tool-error">{item.error}</div>}
        {!!item.attachments?.length && <ToolAttachments list={item.attachments} />}
        {open && (
          <div className="embed-body">
            {diffs.map((d, i) => (
              <ContentView key={i} content={d} hideHeader={diffs.length === 1} />
            ))}
            {hasInput && (
              <div className="tool-body-bar tool-body-bar-quiet">
                <span className="tool-body-label">{item.name}</span>
                <span className="tool-body-actions">
                  <button type="button" className="tool-raw-toggle" aria-expanded={showRaw} onClick={() => setShowRaw((v) => !v)}>
                    {showRaw ? "Hide raw" : "Raw"}
                  </button>
                </span>
              </div>
            )}
            {showRaw && (
              <div className="tool-raw-block">
                <div className="label">Input · {item.name}</div>
                <BoundedText text={rawInputText} />
              </div>
            )}
            {item.error && <div className="tool-error">{item.error}</div>}
          </div>
        )}
      </div>
    );
  }

  // 2. Codex Inline Command Embed Card for shell/terminal runs
  if (shellCmd) {
    const singleLineCmd = shellCmd.replace(/\s+/g, " ").trim();
    return (
      <div className={`tool-card embed-card embed-cmd status-${item.status}`}>
        <div className="embed-head-wrap">
          <button className="embed-head" aria-expanded={open} title={shellCmd} onClick={() => setManual(!open)}>
            <span className="embed-head-left">
              <StatusMark status={item.status} />
              <Icon name="terminal" />
              <span className="embed-cmd-text mono">$ {singleLineCmd}</span>
            </span>
            <span className="embed-head-right">
              {active ? (
                <span className="tool-live">LIVE</span>
              ) : cmdExit !== null ? (
                <span className={`exit-pill ${cmdExit === 0 ? "ok" : "bad"}`}>exit {cmdExit}</span>
              ) : null}
              <Icon name="chevron" />
            </span>
          </button>
          {cmdOutput && <CopyButton text={cmdOutput} label="Copy output" />}
        </div>
        {!open && item.error && <div className="tool-error">{item.error}</div>}
        {!!item.attachments?.length && <ToolAttachments list={item.attachments} />}
        {open && (
          <div className="embed-body">
            {cmdOutput ? <BoundedText text={cmdOutput} /> : <div className="embed-empty mono">No output</div>}
            {hasInput && (
              <div className="tool-body-bar tool-body-bar-quiet">
                <span className="tool-body-label">{item.name}</span>
                <span className="tool-body-actions">
                  <button type="button" className="tool-raw-toggle" aria-expanded={showRaw} onClick={() => setShowRaw((v) => !v)}>
                    {showRaw ? "Hide raw" : "Raw"}
                  </button>
                </span>
              </div>
            )}
            {showRaw && (
              <div className="tool-raw-block">
                <div className="label">Input · {item.name}</div>
                <BoundedText text={rawInputText} />
              </div>
            )}
            {item.error && <div className="tool-error">{item.error}</div>}
          </div>
        )}
      </div>
    );
  }

  // 3. Quiet Codex step row for reads, searches, listings, and other tools
  const searchPath = searchPattern ? strOf(input.path) : null;
  const writePreview = isWrite && item.output === null ? strOf(input.content) : null;
  const kindIcon = item.status === "completed" ? toolIcon(item.name) : null;

  // Concise Codex verb + target for quiet exploration rows
  const quietTarget = isRead ? strOf(input.path)
    : item.name === "list_dir" ? (strOf(input.path) ?? ".")
    : searchPattern ? (searchPath ? `${searchPattern} in ${shortPath(searchPath)}` : searchPattern)
    : null;
  const quietVerb = isRead ? "Read"
    : item.name === "list_dir" ? "Listed"
    : searchPattern ? "Searched"
    : null;

  return (
    <div className={`tool-card status-${item.status}`}>
      <button className="tool-line" aria-expanded={open} title={item.name} onClick={() => setManual(!open)}>
        <StatusMark status={item.status} />
        {kindIcon && <span className="tool-kind-icon" aria-hidden="true"><Icon name={kindIcon} /></span>}
        {quietVerb && quietTarget ? (
          <span className="tool-title">
            <span className="step-verb">{quietVerb}</span>{" "}
            <span className="step-target mono">{isRead || item.name === "list_dir" ? shortPath(quietTarget) : quietTarget}</span>
          </span>
        ) : (
          <span className="tool-title">{item.title || item.name}</span>
        )}
        {active && <span className="tool-live">LIVE</span>}
        {duration(item) && <span className="tool-time">{duration(item)}</span>}
        <Icon name="chevron" />
      </button>
      {!open && item.error && <div className="tool-error">{item.error}</div>}
      {!!item.attachments?.length && <ToolAttachments list={item.attachments} />}
      {open && (
        <div className="tool-body">
          {searchPattern && (
            <div className="tool-query-bar">
              <code>{searchPattern}</code>
              {searchPath && <span className="tool-query-path">in {searchPath}</span>}
              {strOf(input.glob) && <span className="tool-query-glob">{strOf(input.glob)}</span>}
            </div>
          )}
          {chips.length > 0 && (
            <div className="tool-param-chips">
              {chips.map((c) => (
                <span key={c.key} className="tool-param-chip">
                  <span className="tool-param-k">{c.key}</span>
                  <span className="tool-param-v">{c.value}</span>
                </span>
              ))}
            </div>
          )}
          {item.content.map((c, i) => (
            <ContentView key={i} content={c} />
          ))}
          {writePreview && <BoundedText text={writePreview} />}
          {item.output !== null && (
            <>
              <div className="tool-body-bar">
                <span className="tool-body-label">{isRead ? (strOf(input.path) ?? "File") : "Output"}</span>
                <span className="tool-body-actions">
                  <CopyButton text={item.output} label="Copy output" />
                  {hasInput && (
                    <button type="button" className="tool-raw-toggle" aria-expanded={showRaw} onClick={() => setShowRaw((v) => !v)}>
                      {showRaw ? "Hide raw" : "Raw"}
                    </button>
                  )}
                </span>
              </div>
              <BoundedText text={item.output} numbered={isRead} />
            </>
          )}
          {item.output === null && hasInput && (
            <div className="tool-body-bar tool-body-bar-quiet">
              <span className="tool-body-label">{item.name}</span>
              <span className="tool-body-actions">
                <button type="button" className="tool-raw-toggle" aria-expanded={showRaw} onClick={() => setShowRaw((v) => !v)}>
                  {showRaw ? "Hide raw" : "Raw"}
                </button>
              </span>
            </div>
          )}
          {showRaw && (
            <div className="tool-raw-block">
              <div className="label">Input · {item.name}</div>
              <BoundedText text={rawInputText} />
            </div>
          )}
          {item.error && <div className="tool-error">{item.error}</div>}
        </div>
      )}
    </div>
  );
}

/** Codex-style compact per-turn file-changes embed card surfaced above a turn's final answer. */
export function TurnDiffsCard({ diffs }: { diffs: readonly ExtractedDiff[] }) {
  const [openIdx, setOpenIdx] = useState<number | null>(null);
  const grouped = useMemo(() => {
    const byPath = new Map<string, { path: string; added: number; removed: number; blocks: ExtractedDiff[] }>();
    for (const d of diffs) {
      const cur = byPath.get(d.path);
      if (cur) {
        cur.added += d.added;
        cur.removed += d.removed;
        cur.blocks.push(d);
      } else {
        byPath.set(d.path, { path: d.path, added: d.added, removed: d.removed, blocks: [d] });
      }
    }
    return [...byPath.values()];
  }, [diffs]);
  if (grouped.length === 0) return null;
  const totalAdd = grouped.reduce((s, g) => s + g.added, 0);
  const totalDel = grouped.reduce((s, g) => s + g.removed, 0);

  return (
    <div className="embed-card turn-diffs-card" aria-label={`Edited ${grouped.length} ${grouped.length === 1 ? "file" : "files"}`}>
      <div className="turn-diffs-head">
        <span className="embed-head-left">
          <Icon name="edit" />
          <span>Edited {grouped.length} {grouped.length === 1 ? "file" : "files"}</span>
        </span>
        {(totalAdd > 0 || totalDel > 0) && (
          <span className="tool-diff-stat">
            {totalAdd > 0 && <span className="add">+{totalAdd}</span>}
            {totalDel > 0 && <span className="del">−{totalDel}</span>}
          </span>
        )}
      </div>
      <div className="turn-diffs-list">
        {grouped.map((file, idx) => {
          const open = openIdx === idx;
          return (
            <div key={file.path} className={`turn-diff-item${open ? " open" : ""}`}>
              <button type="button" className="turn-diff-row" aria-expanded={open} title={file.path} onClick={() => setOpenIdx(open ? null : idx)}>
                <span className="embed-head-left">
                  <Icon name="file" />
                  <span className="embed-path mono">{shortPath(file.path)}</span>
                </span>
                <span className="embed-head-right">
                  <span className="tool-diff-stat">
                    {file.added > 0 && <span className="add">+{file.added}</span>}
                    {file.removed > 0 && <span className="del">−{file.removed}</span>}
                  </span>
                  <Icon name="chevron" />
                </span>
              </button>
              {open && (
                <div className="embed-body">
                  {file.blocks.map((b, bi) => <ContentView key={bi} content={b} hideHeader />)}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Summaries come from recorded paths/input and typed diff content, never guessed telemetry. */
export function toolDetails(item: ToolCallItem): string {
  const input = item.input && typeof item.input === "object" ? item.input as Record<string, unknown> : {};
  const paths = [...new Set([...item.locations, ...item.content.flatMap(c => c.type === "diff" ? [c.path] : []), ...(typeof input.path === "string" ? [input.path] : [])])];
  const range = item.name === "read_file" && typeof input.offset === "number" ? ` · from line ${input.offset}${typeof input.limit === "number" ? ` · up to ${input.limit} lines` : ""}` : "";
  const diffs = item.content.filter(c => c.type === "diff");
  let added = 0, removed = 0;
  for (const d of diffs) {
    const lines = lineDiff(d.oldText, d.newText);
    added += lines.filter(l => l.op === "+").length;
    removed += lines.filter(l => l.op === "-").length;
  }
  return `${paths.join(" · ")}${range}${diffs.length ? ` · +${added} / −${removed}` : ""}`;
}

const KINDS: Record<string, [verb: string, one: string, many: string]> = {
  view_image: ["Viewed", "image", "images"],
  view_video: ["Viewed", "video", "videos"],
  read_file: ["Read", "file", "files"],
  list_dir: ["Listed", "folder", "folders"],
  glob: ["Searched", "pattern", "patterns"],
  grep: ["Searched", "pattern", "patterns"],
  write_file: ["Wrote", "file", "files"],
  edit_file: ["Edited", "file", "files"],
  bash: ["Ran", "command", "commands"],
  command_start: ["Ran", "command", "commands"],
  ask_user: ["Asked", "question", "questions"],
  Artifact: ["Used", "Claude artifacts", "Claude artifacts"],
  task: ["Delegated", "task", "tasks"],
  // Names in chats imported from other harnesses.
  read: ["Read", "file", "files"],
  write: ["Wrote", "file", "files"],
  edit: ["Edited", "file", "files"],
  eval: ["Ran", "code cell", "code cells"],
  find: ["Searched", "pattern", "patterns"],
  search: ["Searched", "pattern", "patterns"],
  ask: ["Asked", "question", "questions"],
};

/** "Read 2 files, ran 1 command": consecutive tool calls in words, in first-use order. */
export function toolSummary(items: ToolCallItem[]): string {
  const counts = new Map<string, { kind: [string, string, string]; n: number }>();
  for (const t of items) {
    const kind = KINDS[t.name] ?? ["Used", t.name, t.name];
    const key = kind.join(" ");
    counts.set(key, { kind, n: (counts.get(key)?.n ?? 0) + 1 });
  }
  return [...counts.values()]
    .map(({ kind: [verb, one, many], n }, i) => {
      const phrase = verb === "Used" ? `Used ${one}${n > 1 ? ` ×${n}` : ""}` : `${verb} ${n} ${n === 1 ? one : many}`;
      return i === 0 ? phrase : phrase.charAt(0).toLowerCase() + phrase.slice(1);
    })
    .join(", ");
}

/** Two or more consecutive tool calls fold into one line that names what is running now; expanding lists each call. */
export function ToolGroup({ items, expanded = false, follow = true }: { items: ToolCallItem[]; expanded?: boolean; follow?: boolean }) {
  const [manual, setManual] = useState<boolean | null>(null);
  const active = items.findLast((t) => t.status === "in_progress" || t.status === "pending");
  const isActive = !!active;
  const open = manual ?? ((follow && isActive) || expanded);
  useEffect(() => setManual(null), [isActive]);
  const failed = items.filter((t) => t.status === "failed").length;
  const denied = items.filter((t) => t.status === "denied").length;
  // Blob ids are content hashes: the same image viewed twice shows once.
  const attachments = [...new Map(items.flatMap((t) => t.attachments ?? []).map((a) => [a.id, a])).values()];
  const groupDiff = useMemo(() => {
    let added = 0, removed = 0;
    for (const t of items) {
      for (const d of extractToolDiffs(t)) { added += d.added; removed += d.removed; }
    }
    return added || removed ? { added, removed } : null;
  }, [items]);
  return (
    <div className="tool-group">
      <button className="tool-line group-line" aria-expanded={open} onClick={() => setManual(!open)}>
        <StatusMark status={active ? active.status : failed ? "failed" : denied ? "denied" : "completed"} />
        <span className="tool-title">{toolSummary(items)}</span>
        {groupDiff && (
          <span className="tool-diff-stat" aria-label={`${groupDiff.added} additions, ${groupDiff.removed} deletions`}>
            {groupDiff.added > 0 && <span className="add">+{groupDiff.added}</span>}
            {groupDiff.removed > 0 && <span className="del">−{groupDiff.removed}</span>}
          </span>
        )}
        {active && <span className="tool-live">LIVE</span>}
        {active && <span className="group-now">{active.title || active.name}</span>}
        {failed > 0 && <span className="group-flag bad">{failed} failed</span>}
        {denied > 0 && <span className="group-flag warn">{denied} denied</span>}
        <Icon name="chevron" />
      </button>
      {!open && attachments.length > 0 && <ToolAttachments list={attachments} />}
      {open && (
        <div className="group-body">
          {items.map((t) => (
            <ToolCard key={t.id} item={t} expanded={expanded} follow={follow} />
          ))}
        </div>
      )}
    </div>
  );
}
