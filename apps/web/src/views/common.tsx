import { createContext, isValidElement, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import Markdown, { type Components } from "react-markdown";
import { isReadableDocument, localDocumentPath, localImagePath, localMediaPath, markdownUrlTransform, mediaKind, spaceSafeLinks } from "./file-links";
import { downloadLocalFile } from "./download";
import { openArtifact, parseArtifactLink } from "./artifactLinks";
import { ChartBlock, MermaidBlock, WidgetBlock, normalizeMath, useMathPlugins } from "./rich";
import { LocalImage, fmtSize } from "./attachments";
import remarkGfm from "remark-gfm";
import { common, createLowlight } from "lowlight";
import type { AttachmentInfo, ToolContent } from "@apollo/protocol";
import { useApp } from "../context";
import "./prose-presentation.css";

const ICONS = {
  /** The Apollo capsule logo, as a line glyph. */
  apollo: (
    <>
      <path d="M10.6 5.2Q12 4.7 13.4 5.2L17.2 15.6Q12 16.8 6.8 15.6Z" />
      <path d="M6.6 18.2Q12 19.5 17.4 18.2" />
      <circle cx="12" cy="11.2" r="1.7" />
    </>
  ),
  new: (
    <>
      <path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6" />
      <path d="M18.4 3.6a2 2 0 0 1 2.9 2.9L13 14.8 9 16l1.2-4z" />
    </>
  ),
  folder: <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5H9l2 2h7.5A2.5 2.5 0 0 1 21 9.5v7a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 16.5z" />,
  connections: (
    <>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M8.5 6h7M7.2 8.2l3.6 7.6M16.8 8.2l-3.6 7.6" />
    </>
  ),
  settings: (
    <>
      <path d="M20 7h-9M13 17H4" />
      <circle cx="7" cy="7" r="3" />
      <circle cx="17" cy="17" r="3" />
    </>
  ),
  changes: <path d="M12 4v9M7.5 8.5h9M7.5 19h9" />,
  sidebar: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M9.5 4.5v15" />
    </>
  ),
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  minus: <path d="M5 12h14" />,
  "arrow-up": <path d="M12 19V5M6 11l6-6 6 6" />,
  "arrow-down": <path d="M12 5v14M6 13l6 6 6-6" />,
  stop: <rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor" stroke="none" />,
  copy: (
    <>
      <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
      <path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
    </>
  ),
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  edit: <path d="M4.5 19.5h4l10.3-10.3a2.8 2.8 0 0 0-4-4L4.5 15.5zM13.5 6.5l4 4" />,
  retry: (
    <>
      <path d="M19.5 12a7.5 7.5 0 1 1-2.4-5.5" />
      <path d="M19.5 4.5v4.5H15" />
    </>
  ),
  chevron: <path d="m9.5 6 6 6-6 6" />,
  "chevron-down": <path d="m6 9.5 6 6 6-6" />,
  more: (
    <>
      <circle cx="5.5" cy="12" r="1.2" fill="currentColor" />
      <circle cx="12" cy="12" r="1.2" fill="currentColor" />
      <circle cx="18.5" cy="12" r="1.2" fill="currentColor" />
    </>
  ),
  pin: <path d="M9.5 4.5h5l-.8 5 3.3 3v1.8H7v-1.8l3.3-3zM12 14.3V20" />,
  trash: <path d="M5 7h14M10 7V5h4v2M7 7l1 12.5h8L17 7" />,
  close: <path d="M6.5 6.5l11 11M17.5 6.5l-11 11" />,
  alert: (
    <>
      <path d="M12 4.2 3 19.5h18z" />
      <path d="M12 10v4.2M12 16.9v.1" />
    </>
  ),
  question: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M9.6 9.6a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.4v.5M12 16.6v.1" />
    </>
  ),
  shield: <path d="M12 3.8 5.5 6.2v5.2c0 4 2.8 7.4 6.5 8.8 3.7-1.4 6.5-4.8 6.5-8.8V6.2z" />,
  terminal: (
    <>
      <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
      <path d="m7.5 10 2.5 2-2.5 2M12.5 14.5h4" />
    </>
  ),
  file: (
    <>
      <path d="M7 3.5h7l4 4v13H7z" />
      <path d="M14 3.5v4h4" />
    </>
  ),
  expand: (
    <>
      <path d="M14.5 4.5H19.5V9.5M9.5 19.5H4.5V14.5" />
      <path d="M19.5 4.5L13.5 10.5M4.5 19.5L10.5 13.5" />
    </>
  ),
  dock: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M14.5 4.5v15" />
    </>
  ),
  info: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 11v5M12 8.2v.1" />
    </>
  ),
  comment: (
    <>
      <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7a2.5 2.5 0 0 1-2.5 2.5H11l-4 3.5V16H7.5A2.5 2.5 0 0 1 5 13.5z" />
    </>
  ),
  rewind: <path d="M11.5 7.5 6 12l5.5 4.5zM18.5 7.5 13 12l5.5 4.5z" />,
  revert: (
    <>
      <path d="M9 14 4 9l5-5" />
      <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
    </>
  ),
  branch: (
    <>
      <circle cx="7" cy="6" r="2.2" />
      <circle cx="7" cy="18" r="2.2" />
      <circle cx="17" cy="9" r="2.2" />
      <path d="M7 8.2v7.6M17 11.2c0 2.8-2.2 4.6-6.2 4.6H9.2" />
    </>
  ),
  "arrow-left": <path d="M19 12H5M11 6l-6 6 6 6" />,
  "arrow-right": <path d="M5 12h14M13 6l6 6-6 6" />,
  clock: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.5V12l3 2" />
    </>
  ),
  usage: <path d="M5 19V10M10 19V5M15 19v-7M20 19v-4" />,
  laptop: (
    <>
      <rect x="4.5" y="5.5" width="15" height="10" rx="1.5" />
      <path d="M2.5 18.5h19" />
    </>
  ),
  // Desk shell: the activity panel toggle, footer rows, send-on-return and the folded-list markers.
  panel: (
    <>
      <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" />
      <path d="M14.5 4.5v15" />
    </>
  ),
  stack: <path d="m12 4 8.5 4.5L12 13 3.5 8.5zM3.5 12.5 12 17l8.5-4.5M3.5 16.5 12 21l8.5-4.5" />,
  pulse: <path d="M3 12h4l2.5-6 5 12 2.5-6h4" />,
  grid: (
    <>
      <rect x="4" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" />
      <rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" />
      <rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5" />
    </>
  ),
  return: <path d="M19 5.5v6a3 3 0 0 1-3 3H5.5M9.5 10.5l-4 4 4 4" />,
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICONS;

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[name]}
    </svg>
  );
}

/**
 * A computer's name as people say it: a chosen name ("Mac mini") stays; a host name loses its domain
 * ("build-box.lan" → "build-box") and macOS's "<Owner>s-Mac-Mini" default becomes "Mac mini". An IP address stays whole.
 */
export function shortHostName(name: string): string {
  const n = name.trim();
  if (/\s/.test(n) || /^[\d.:]+$/.test(n)) return n;
  const host = n.split(".")[0] || n;
  const mac = /^[A-Za-z0-9]+?s?-((?:Mac|MacBook|iMac)(?:-.*)?)$/i.exec(host);
  if (!mac) return host;
  return mac[1]!.replace(/-/g, " ").replace(/^Mac Mini\b/i, "Mac mini");
}

export function StatusDot({ status, title }: { status: string; title?: string }) {
  return <span role="img" className={`dot dot-${status}`} title={title ?? status} aria-label={title ?? status} />;
}
/** Thread status as people read it: waiting_approval covers approvals and questions alike. */
export function statusLabel(status: string): string {
  return status === "waiting_approval" ? "needs input" : status.replaceAll("_", " ");
}
/** A chat's project as people read it: the memory label, else the folder name (the core leaves temp roots unlabelled). */
export function projectName(t: { projectLabel: string | null; projectRoot: string | null }): string | null {
  return t.projectLabel ?? t.projectRoot?.split(/[\\/]/).filter(Boolean).pop() ?? null;
}
const BRANDS: Record<string, string> = { gpt: "GPT", deepseek: "DeepSeek", mimo: "MiMo" };
/** Cursor's bracketed route parameters (`[context=272k,reasoning=medium,fast=false]`); `[1m]` names a Claude context tier and stays. */
const PARAMS = /\[(?!1m\])([^\]]*)\]$/i;
/** OpenRouter routing suffixes (`:free`, `:nitro`); an Ollama size tag (`qwen3:8b`) is part of the name. */
const ROUTING = /:(free|nitro|floor|online|extended|thinking|exacto|beta|batch)$/i;
const SNAPSHOT = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;
/** Trailing words that pick an effort, speed or billing lane of the same model (`gpt-x-high`, `-fast`, `-batch`). */
const LANES: Record<string, true> = { minimal: true, low: true, medium: true, high: true, xhigh: true, fast: true, thinking: true, batch: true, flex: true, priority: true };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * One catalog id as a model plus the route variant on top. Ids sharing `key` are one model offered several ways:
 * bracketed parameters, routing suffixes, snapshot dates and trailing lane words. `notes` reads the parameters,
 * routing and date out for the variant's row; lane words already show in `modelLabel`.
 */
export function modelVariant(id: string): { key: string; notes: string[] } {
  const cut = id.lastIndexOf("/") + 1;
  let name = id.slice(cut);
  const notes: string[] = [];
  const params = PARAMS.exec(name);
  if (params) {
    name = name.slice(0, params.index);
    for (const p of params[1]!.split(",")) {
      const [k = "", v] = p.split("=").map((s) => s.trim());
      if (k) notes.push(v === undefined || v === "true" ? cap(k) : v === "false" ? `${cap(k)} off` : k === "context" ? `${v.toUpperCase()} context` : `${cap(k)} ${v}`);
    }
  }
  const routing = ROUTING.exec(name);
  if (routing) {
    name = name.slice(0, routing.index);
    notes.push(cap(routing[1]!.toLowerCase()));
  }
  const date = SNAPSHOT.exec(name);
  if (date) {
    name = name.slice(0, date.index);
    notes.push(`${date[1]!.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3")} snapshot`);
  }
  const words = name.toLowerCase().split("-");
  while (words.length > 1 && Object.hasOwn(LANES, words.at(-1)!)) words.pop();
  return { key: id.slice(0, cut) + words.join("-"), notes };
}

/**
 * `litellm/gpt-sol` → `GPT Sol`; `anthropic/claude-sonnet-4-5-20250929` → `Claude Sonnet 4.5 (API)`; `claude/opus` →
 * `Claude Opus`, `claude/claude-fable-5-1[1m]` → `Claude Fable 5.1 (1M)`, `claude/default` → `Claude (plan default)`.
 * Route parameters, routing suffixes and snapshot dates drop (`modelVariant` reads them) and split version digits join;
 * the direct Claude API always says so beside the subscription (`claude/`). An `or-*` route says it runs via OpenRouter
 * so it never passes for the direct one.
 */
export function modelLabel(id: string): string {
  const raw = id.split("/").at(-1)!.replace(PARAMS, "").replace(ROUTING, "").replace(SNAPSHOT, "");
  const wide = /\[1m\]$/i.test(raw);
  const name = raw.replace(/\[1m\]$/i, "");
  const route = name.replace(/^or-/, "");
  const words: string[] = [];
  for (const w of route.split("-")) {
    if (/^\d{1,2}$/.test(w) && /^\d+(\.\d+)*$/.test(words.at(-1) ?? "")) words[words.length - 1] += `.${w}`;
    else words.push(Object.hasOwn(BRANDS, w) ? BRANDS[w]! : cap(w));
  }
  let label = words.join(" ");
  if (id.startsWith("claude/")) label = name === "default" ? "Claude (plan default)" : label.startsWith("Claude") ? label : `Claude ${label}`;
  if (wide) label += " (1M)";
  if (id.startsWith("openrouter/") || route !== name) return `${label} via OpenRouter`;
  if (id.startsWith("openai-compatible/")) return `${label} on Your Server`;
  if (id.startsWith("cursor/")) return `${label} via Cursor`;
  if (id.startsWith("antigravity/")) return `${label} via Antigravity`;
  return id.startsWith("anthropic/") ? `${label} (API)` : label;
}
/** 200000 → "200K", 1048576 → "1M", 4127500000 → "4.13B": past a billion, billions with up to two decimals. */
export function tokenCount(n: number): string {
  if (n >= 1e9) return `${+(n / 1e9).toFixed(n >= 1e11 ? 0 : n >= 1e10 ? 1 : 2)}B`;
  // 999.96M would round to "1000M"; it reads as the billion it nearly is.
  if (n >= 1e6) return +(n / 1e6).toFixed(1) >= 1000 ? "1B" : `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return Math.round(n / 1e3) >= 1000 ? "1M" : `${Math.round(n / 1e3)}K`;
  return String(n);
}

/** A context size as it is set: 65536 → "64K", 131072 → "128K"; anything else as the plain token count. */
export const ctxLabel = (n: number) => (n >= 1024 && n < 1e6 && n % 1024 === 0 ? `${n / 1024}K` : tokenCount(n));

/** Copies `text` and confirms for a moment; a refused clipboard says so instead of pretending. */
export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  const copy = () => {
    const done = (next: "done" | "failed") => {
      setState(next);
      setTimeout(() => setState("idle"), 1600);
    };
    if (!navigator.clipboard) return done("failed");
    navigator.clipboard.writeText(text).then(() => done("done"), () => done("failed"));
  };
  const said = state === "done" ? "Copied" : state === "failed" ? "Clipboard unavailable" : label;
  return (
    <button type="button" className={`icon-button copy-button ${state}`} aria-label={said} title={said} onClick={copy}>
      <Icon name={state === "done" ? "check" : "copy"} />
    </button>
  );
}

/** True inside prose whose code blocks start folded: a working step in the thinking view, not the final reply. */
const FoldCode = createContext(false);

const codeHighlighter = createLowlight(common);
type HighlightNode = ReturnType<typeof codeHighlighter.highlight>["children"][number];

/** Lowlight produces a syntax tree. Only its text and span classes become React nodes; never raw HTML. */
function highlightNodes(nodes: readonly HighlightNode[], prefix = "code"): ReactNode {
  return nodes.map((node, index) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const key = `${prefix}:${index}`;
    const className = Array.isArray(node.properties.className) ? node.properties.className.join(" ") : undefined;
    return <span key={key} className={className}>{highlightNodes(node.children, key)}</span>;
  });
}

/** Highlight only a fence's declared registered language. Unknown and large fences stay exact plain text. */
function highlightedCode(text: string, language?: string): ReactNode {
  const declared = language?.toLowerCase();
  if (!declared || text.length > 100_000 || !codeHighlighter.registered(declared)) return text;
  try {
    return highlightNodes(codeHighlighter.highlight(declared, text).children);
  } catch {
    // An incomplete streaming fence must remain readable even if a grammar cannot parse it yet.
    return text;
  }
}

function CodeBlock({ children }: { children?: ReactNode }) {
  const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : null;
  const lang = /language-([\w+#.-]+)/.exec(code?.props.className ?? "")?.[1];
  const text = String(code?.props.children ?? children ?? "").replace(/\n$/, "");
  const fold = useContext(FoldCode);
  const [manual, setManual] = useState<boolean | null>(null);
  const open = manual ?? !fold;
  const lines = text.split("\n").length;
  const highlighted = useMemo(() => highlightedCode(text, lang), [text, lang]);
  const source = (
    <div className={`code-block${open ? "" : " folded"}`}>
      <div className="code-head">
        <button type="button" className="code-toggle" aria-expanded={open} onClick={() => setManual(!open)}><Icon name="chevron" />{lang ?? "text"} · <span className="code-line-count">{lines} {lines === 1 ? "line" : "lines"}</span></button>
        <CopyButton text={text} label="Copy code" />
      </div>
      {open && (
        <pre tabIndex={0} aria-label={`${lang ?? "Plain text"} code`}>
          <code className={lang ? `language-${lang}` : undefined}>{highlighted}</code>
        </pre>
      )}
    </div>
  );
  // Diagrams and charts draw in the final reply; a folded working step keeps them as code.
  if (!fold && lang?.toLowerCase() === "mermaid") return <MermaidBlock text={text} source={source} />;
  if (!fold && lang?.toLowerCase() === "chart") return <ChartBlock text={text} source={source} />;
  if (!fold && lang?.toLowerCase() === "widget") return <WidgetBlock text={text} source={source} />;
  return source;
}

/** The chat's project, so a download's Save dialog can open in the folder the owner set for it (desktop only). */
export const DownloadProject = createContext<string | null>(null);

/** A link title `save to <folder>` suggests where its download's Save dialog opens, ahead of the project's folder. */
export function saveToFolder(title: unknown): string | null {
  const m = typeof title === "string" ? /^\s*save to\s+(.+?)\s*$/i.exec(title) : null;
  return m ? m[1]! : null;
}

/** Saves a file on the Apollo core's computer to this device; progress and failures stay beside the link. */
function useLocalDownload(path: string, folder?: string | null) {
  const { call } = useApp();
  const project = useContext(DownloadProject);
  const [state, setState] = useState<{ busy: boolean; progress: number; message: string | null; error: string | null }>({ busy: false, progress: 0, message: null, error: null });
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const start = async () => {
    if (state.busy) return;
    setState({ busy: true, progress: 0, message: null, error: null });
    try {
      const saved = await downloadLocalFile(call, path, (progress) => { if (mounted.current) setState((s) => ({ ...s, progress })); }, { folder, project });
      if (mounted.current) setState({ busy: false, progress: 1, message: `Downloaded ${saved.name} (${fmtSize(saved.size)}) from ${saved.host}`, error: null });
    } catch (cause) {
      if (mounted.current) setState({ busy: false, progress: 0, message: null, error: errorText(cause) });
    }
  };
  const status = <>
    {state.busy && <span role="status"> Downloading… {Math.round(state.progress * 100)}%</span>}
    {state.message && <span role="status"> {state.message}</span>}
    {state.error && <span role="alert"> {state.error}</span>}
  </>;
  return { start, status, busy: state.busy };
}

/** A link to a local file that is not a readable document, video or audio: clicking saves it to this device. */
function LocalFileLink({ href, path, folder, children }: { href: string; path: string; folder?: string | null; children: ReactNode }) {
  const download = useLocalDownload(path, folder);
  const name = path.split(/[\\/]/).pop() ?? path;
  return <span className="local-file-link">
    <a href={href} title={`Download ${name} from the Apollo computer (${path})`} aria-busy={download.busy} onClick={(e) => { e.preventDefault(); void download.start(); }}>{children}</a>
    {download.status}
  </span>;
}

function DownloadButton({ path, folder }: { path: string; folder?: string | null }) {
  const download = useLocalDownload(path, folder);
  const name = path.split(/[\\/]/).pop() ?? path;
  return <>
    {" "}<button type="button" className="link-button" disabled={download.busy} aria-label={`Download ${name}`} onClick={() => void download.start()}>Download</button>
    {download.status}
  </>;
}

/** Above this a reply's embedded video or audio waits for a click instead of loading as it scrolls into view. */
const AUTO_LOAD_BYTES = 32 * 1024 * 1024;

/** Bytes per `attachment/chunk-read` when a video attachment loads into the player. */
const ATTACHMENT_CHUNK_BYTES = 1024 * 1024;

/**
 * A local video or audio file read through the owner-only media RPCs into an object URL, released on unmount. With
 * `attachment`, the same player reads a stored video attachment by range (`attachment/chunk-read`) instead.
 */
function useLocalMedia(path: string, attachment?: AttachmentInfo) {
  const { call } = useApp();
  const [url, setUrl] = useState<string | null>(null);
  const [size, setSize] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = useRef<string | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; if (current.current) URL.revokeObjectURL(current.current); current.current = null; };
  }, []);
  /** Loads the file, or with `maxBytes` only learns its size when it is larger than that. */
  const load = useCallback(async (maxBytes = Infinity) => {
    if (busy.current || current.current) return;
    busy.current = true;
    setLoading(true);
    setError(null);
    try {
      const info = attachment ? { size: attachment.size, mimeType: attachment.mimeType, modifiedAt: 0 } : await call("media/info", { path });
      if (mounted.current) setSize(info.size);
      if (info.size > maxBytes) return;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      const step = attachment ? ATTACHMENT_CHUNK_BYTES : 256 * 1024;
      for (let offset = 0; offset < info.size; offset += step) {
        const { dataBase64 } = attachment
          ? await call("attachment/chunk-read", { id: attachment.id, offset, length: step })
          : await call("media/chunk", { path, offset, modifiedAt: info.modifiedAt });
        const raw = atob(dataBase64);
        const chunk = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) chunk[i] = raw.charCodeAt(i);
        chunks.push(chunk);
      }
      const blob = new Blob(chunks, { type: info.mimeType });
      if (blob.size !== info.size) throw new Error("File changed while loading");
      const next = URL.createObjectURL(blob);
      if (!mounted.current) URL.revokeObjectURL(next);
      else { current.current = next; setUrl(next); }
    } catch (cause) {
      if (mounted.current) setError(errorText(cause));
    } finally {
      busy.current = false;
      if (mounted.current) setLoading(false);
    }
  }, [call, path, attachment]);
  return { url, size, loading, error, load };
}

function MediaPlayer({ url, kind }: { url: string; kind: "video" | "audio" }) {
  return kind === "audio"
    ? <audio src={url} controls preload="metadata" aria-label="Audio preview" />
    : <video src={url} controls playsInline preload="metadata" aria-label="Video preview" />;
}

/** A link to a local video or audio file: clicking plays it under the link; a second click hides the player. */
function LocalMediaLink({ href, folder, children }: { href: string; folder?: string | null; children: ReactNode }) {
  const kind = mediaKind(href) ?? "video";
  const media = useLocalMedia(href);
  const [shown, setShown] = useState(false);
  return <span className="local-media-link">
    <a href={href} aria-expanded={shown && !!media.url} onClick={(e: MouseEvent<HTMLAnchorElement>) => { e.preventDefault(); setShown(!shown); if (!shown) void media.load(); }}>{children}</a>
    <DownloadButton path={href} folder={folder} />
    {shown && media.loading && <span role="status"> Loading {kind}…</span>}
    {shown && media.error && <span role="alert"> {media.error}</span>}
    {shown && media.url && <MediaPlayer url={media.url} kind={kind} />}
  </span>;
}

/** `![clip](/abs/clip.mp4)` or `.mp3` in a reply: a player in place, as `![shot](/abs/shot.png)` shows the picture. */
function LocalMediaEmbed({ path, alt }: { path: string; alt: string }) {
  const kind = mediaKind(path) ?? "video";
  const name = path.split(/[\\/]/).pop() ?? path;
  const media = useLocalMedia(path);
  const box = useRef<HTMLSpanElement>(null);
  const { load } = media;
  // Load once the player is near the screen, so a long chat's old clips cost nothing until scrolled to.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") { void load(AUTO_LOAD_BYTES); return; }
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      void load(AUTO_LOAD_BYTES);
    }, { rootMargin: "400px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, [load]);
  const held = !media.url && !media.loading && !media.error && media.size !== null && media.size > AUTO_LOAD_BYTES;
  return <span ref={box} className={`local-media is-${kind}`} title={path}>
    {media.url ? <MediaPlayer url={media.url} kind={kind} /> : (
      <span className="local-media-slot">
        {media.error ? <><span role="alert">{media.error}</span> <button type="button" className="link-button" onClick={() => void media.load()}>Try again</button></>
          : held ? <button type="button" className="link-button" onClick={() => void media.load()}>Load {kind} ({fmtSize(media.size!)})</button>
          : <span role="status">Loading {kind}…</span>}
      </span>
    )}
    <span className="local-media-caption">{alt.trim() || name}<DownloadButton path={path} /></span>
  </span>;
}

/**
 * A video attachment in a sent message: the same chunked player as a reply's embedded clip, read from the attachment
 * store by range. It loads as it nears the screen up to 32 MB; a larger one waits for a click.
 */
export function AttachmentVideo({ info }: { info: AttachmentInfo }) {
  const media = useLocalMedia(`attachment:${info.id}`, info);
  const box = useRef<HTMLSpanElement>(null);
  const { load } = media;
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") { void load(AUTO_LOAD_BYTES); return; }
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      void load(AUTO_LOAD_BYTES);
    }, { rootMargin: "400px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, [load]);
  const held = !media.url && !media.loading && !media.error && media.size !== null && media.size > AUTO_LOAD_BYTES;
  return <span ref={box} className="local-media is-video attachment-video" title={info.name}>
    {media.url ? <MediaPlayer url={media.url} kind="video" /> : (
      <span className="local-media-slot">
        {media.error ? <><span role="alert">{media.error}</span> <button type="button" className="link-button" onClick={() => void media.load()}>Try again</button></>
          : held ? <button type="button" className="link-button" onClick={() => void media.load()}>Load video ({fmtSize(info.size)})</button>
          : <span role="status">Loading video…</span>}
      </span>
    )}
    <span className="local-media-caption">
      <span className="attachment-name">{info.name}</span> · {fmtSize(info.size)}
      {media.url && <> <a href={media.url} download={info.name}>Download</a></>}
    </span>
  </span>;
}

const ProseRoutes = createContext<{ basePath?: string; openDocument: (path: string) => void }>({ openDocument: () => {} });

function ProseImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  const { basePath } = useContext(ProseRoutes);
  const media = typeof src === "string" ? localMediaPath(src, basePath) : null;
  if (media) return <LocalMediaEmbed path={media} alt={alt ?? ""} />;
  const path = typeof src === "string" ? localImagePath(src, basePath) : null;
  if (path) return <LocalImage path={path} alt={alt ?? ""} />;
  // Markdown only yields string sources; a Blob has no URL to show, so it renders like a missing source (alt text only).
  return <img src={typeof src === "string" ? src : undefined} alt={alt} loading="lazy" />;
}

/** The line (or range) a file link points at: `:973`, `:973:5`, `#L973` or `#L10-L20`; null without one. */
export function lineHint(href: string): string | null {
  let v: string;
  try { v = decodeURIComponent(href); } catch { return null; }
  const m = /(?::(\d+)(?::\d+)?|#L(\d+)(?:-L?(\d+))?)$/.exec(v);
  if (!m) return null;
  const start = m[1] ?? m[2]!;
  return m[3] ? `L${start}–${m[3]}` : `L${start}`;
}

/** Text of a link's children, to tell a file-name link from a prose one. */
function plainText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(plainText).join("");
  return isValidElement<{ children?: ReactNode }>(node) ? plainText(node.props.children) : "";
}

/**
 * A reference to a source file (`[Row.tsx](/src/Row.tsx:973)`, or any link with a line) shows as a chip: file icon,
 * name and line, like Codex. Prose links to documents ("[the review](review.md)") stay ordinary links.
 */
function FileChip({ href, path, children, onOpen }: { href: string; path: string; children: ReactNode; onOpen: () => void }) {
  const line = lineHint(href);
  const text = plainText(children).trim();
  const name = path.split(/[\\/]/).pop() ?? path;
  const label = !text || text === href || text === path || /[\\/]/.test(text) ? name : text;
  return <a className="file-chip" href={href} title={`${path}${line ? ` · ${line}` : ""}`} onClick={(e) => { e.preventDefault(); onOpen(); }}>
    <Icon name="file" /><span className="file-chip-name">{label}</span>{line && <span className="file-chip-line">{line}</span>}
  </a>;
}

const ProseLink: NonNullable<Components["a"]> = ({ node: _node, href, children, ...props }) => {
  const { basePath, openDocument } = useContext(ProseRoutes);
  if (!href) return <a {...props}>{children}</a>;
  const artifact = parseArtifactLink(href);
  if (artifact) return <a {...props} href={href} className="artifact-link" title="Open in the Artifacts pane" onClick={(e) => { e.preventDefault(); openArtifact(artifact); }}>{children}</a>;
  const path = localDocumentPath(href, basePath);
  const folder = saveToFolder(props.title);
  if (path && mediaKind(path)) return <LocalMediaLink href={path} folder={folder}>{children}</LocalMediaLink>;
  if (path && !isReadableDocument(path)) return <LocalFileLink href={href} path={path} folder={folder}>{children}</LocalFileLink>;
  if (path) {
    const text = plainText(children).trim();
    if (lineHint(href) || (text && !/\s/.test(text) && /\.[a-z0-9]{1,8}$/i.test(text)))
      return <FileChip href={href} path={path} onOpen={() => openDocument(path)}>{children}</FileChip>;
    return <a {...props} href={href} onClick={(e) => { e.preventDefault(); openDocument(path); }}>{children}</a>;
  }
  return <a {...props} href={href} target="_blank" rel="noreferrer noopener">{children}</a>;
};

/** Only a bold run, whitespace aside: "**Dictation keys**" on its own line. */
const leadOnly = (kids: readonly { type: string; value?: string; tagName?: string }[] | undefined) => {
  const real = kids?.filter((c) => !(c.type === "text" && !c.value?.trim())) ?? [];
  return real.length === 1 && real[0]!.type === "element" && real[0]!.tagName === "strong";
};

const MARKDOWN: Components = {
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
  table: ({ node: _node, ...props }) => (
    <div className="table-scroll" role="region" aria-label="Table" tabIndex={0}>
      <table {...props} />
    </div>
  ),
  // A picture's figure must never sit inside a paragraph.
  // A paragraph that is only bold words reads as a heading, so it gets a heading's space above it (md-lead).
  p: ({ node, children, ...props }) => node?.children.some((c) => c.type === "element" && c.tagName === "img") ? <div className="md-p">{children}</div>
    : <p {...props} className={leadOnly(node?.children) ? "md-lead" : undefined}>{children}</p>,
  img: ({ src, alt }) => <ProseImage src={src} alt={alt} />,
  a: ProseLink,
};
const MARKDOWN_PLUGINS = [remarkGfm];

/** One reader per prose surface; links inside a document replace its contents instead of nesting dialogs. */
function DocumentContents({ path, onNavigate }: { path: string; onNavigate: (path: string) => void }) {
  const { call } = useApp();
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ path: string; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let active = true;
    setResult(null);
    setError(null);
    void call("documents/read", { path }).then(
      (document) => { if (active) setResult(document); },
      (cause) => { if (active) setError(errorText(cause)); },
    );
    return () => { active = false; };
  }, [call, path, attempt]);
  useEffect(() => {
    if (result || error) {
      content.current?.focus();
      if (content.current) content.current.scrollTop = 0;
    }
  }, [result, error]);
  return (
      <div className="document-reader">
        <p className="document-path">{result?.path ?? path}<DownloadButton path={path} /></p>
        <div ref={content} className="document-content" tabIndex={0} aria-label="Document contents" aria-busy={!result && !error}>
          {!result && !error && <p role="status">Loading document…</p>}
          {error && <div className="document-error"><p role="alert">{error}</p><button onClick={() => setAttempt((n) => n + 1)}>Try again</button></div>}
          {result && (result.text === "" ? <p>This document is empty.</p> : /\.(md|markdown)$/i.test(result.path)
            ? <Prose text={result.text} basePath={result.path} onOpenDocument={onNavigate} />
            : <CodeBlock><code>{result.text}</code></CodeBlock>)}
        </div>
      </div>
  );
}

function DocumentReader({ path, onNavigate, onClose }: { path: string; onNavigate: (path: string) => void; onClose: () => void }) {
  // Keep the native dialog mounted while navigating so closing still restores focus to the original chat link.
  return createPortal(
    <Modal title="Document" onClose={onClose}>
      <DocumentContents key={path} path={path} onNavigate={onNavigate} />
    </Modal>,
    document.body,
  );
}

/** GFM prose with safe external links and click-only, authenticated local previews. */
export const Prose = memo(function Prose({ text, basePath, onOpenDocument, foldCode = false }: { text: string; basePath?: string; onOpenDocument?: (path: string) => void; foldCode?: boolean }) {
  const [documentPath, setDocumentPath] = useState<string | null>(null);
  const openDocument = onOpenDocument ?? setDocumentPath;
  const routes = useMemo(() => ({ basePath, openDocument }), [basePath, openDocument]);
  const math = useMathPlugins(text);
  const remarkPlugins = useMemo(() => (math ? [...MARKDOWN_PLUGINS, ...math.remark] : MARKDOWN_PLUGINS), [math]);
  const source = useMemo(() => (math ? normalizeMath(spaceSafeLinks(text)) : spaceSafeLinks(text)), [text, math]);
  return (
    <>
      <div className="prose">
        <ProseRoutes value={routes}>
          <FoldCode value={foldCode}>
            <Markdown remarkPlugins={remarkPlugins} rehypePlugins={math?.rehype} components={MARKDOWN} urlTransform={markdownUrlTransform}>
              {source}
            </Markdown>
          </FoldCode>
        </ProseRoutes>
      </div>
      {documentPath && <DocumentReader path={documentPath} onNavigate={setDocumentPath} onClose={() => setDocumentPath(null)} />}
    </>
  );
});

const HTTP_REASON: Record<number, string> = {
  400: "Bad request", 401: "Unauthorized", 403: "Forbidden", 404: "Not found", 408: "Request timeout", 413: "Request too large",
  429: "Too many requests", 500: "Internal server error", 502: "Bad gateway", 503: "Service unavailable", 504: "Gateway timeout", 529: "Overloaded",
};

/**
 * A failure as one short, true heading plus the untouched original. Only the HTTP status the provider returned is
 * named; nothing is guessed about quotas, plans or credits.
 */
export function failureSummary(text: string): { title: string; detail: string | null } {
  const raw = text.replace(/^Provider error:\s*/, "");
  if (raw !== text) {
    const status = Number(/\bHTTP (\d{3})\b/.exec(raw)?.[1]) || null;
    const reason = status && HTTP_REASON[status] ? ` ${HTTP_REASON[status]}` : "";
    // A plain sentence Apollo wrote itself (a shared model's relay, a missing sign-in) is the heading: nothing to unfold.
    if (!status && raw.length <= 160 && /^[A-Z][^\n{}<>]*[.!]$/.test(raw)) return { title: raw, detail: null };
    return { title: `Model request failed${status ? ` · HTTP ${status}${reason}` : ""}`, detail: raw };
  }
  return raw.length > 160 || raw.includes("\n") ? { title: "The run stopped with an error", detail: raw } : { title: raw, detail: null };
}

export interface DiffLine {
  op: " " | "-" | "+";
  text: string;
}

/** Line diff via LCS. */
export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const x = oldText === "" ? [] : oldText.split("\n");
  const y = newText === "" ? [] : newText.split("\n");
  const n = x.length;
  const m = y.length;
  // ponytail: O(n·m) table; past ~4M cells show a plain remove/add, use Myers if big diffs matter.
  if (n * m > 4_000_000) {
    return [...x.map((text) => ({ op: "-" as const, text })), ...y.map((text) => ({ op: "+" as const, text }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = x[i] === y[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ op: " ", text: x[i]! });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) out.push({ op: "-", text: x[i++]! });
    else out.push({ op: "+", text: y[j++]! });
  }
  while (i < n) out.push({ op: "-", text: x[i++]! });
  while (j < m) out.push({ op: "+", text: y[j++]! });
  return out;
}

function opClass(op: string): string {
  return op === "+" ? "add" : op === "-" ? "del" : op === "@" ? "hunk" : "";
}

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

export interface DiffCommentTarget {
  line: number | null;
  code: string;
  note: string;
}

/** Renders a unified diff string (git output) with per-line coloring and optional click-a-line review notes. */
export function UnifiedDiff({ diff, onCommentLine }: { diff: string; onCommentLine?: (target: DiffCommentTarget) => void }) {
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const parsed = useMemo(() => {
    let oldLine = 0;
    let newLine = 0;
    return diff.split("\n").map((line) => {
      const m = HUNK_RE.exec(line);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
        return { line, cls: "hunk", num: null as number | null, commentable: false };
      }
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
        return { line, cls: "meta", num: null as number | null, commentable: false };
      }
      const ch = line[0] ?? "";
      if (ch === "+") {
        const num = newLine > 0 ? newLine++ : null;
        return { line, cls: "add", num, commentable: true };
      }
      if (ch === "-") {
        const num = oldLine > 0 ? oldLine++ : null;
        return { line, cls: "del", num, commentable: true };
      }
      const num = newLine > 0 ? newLine++ : null;
      if (oldLine > 0) oldLine++;
      return { line, cls: opClass(ch), num, commentable: line.length > 0 && newLine > 0 };
    });
  }, [diff]);

  const submit = (idx: number) => {
    const trimmed = note.trim();
    const row = parsed[idx];
    if (!trimmed || !row || !onCommentLine) return;
    onCommentLine({ line: row.num, code: row.line.slice(1).trim(), note: trimmed });
    setNote("");
    setActiveIdx(null);
  };

  return (
    <pre className={`code diff${onCommentLine ? " diff-interactive" : ""}`}>
      {parsed.map((row, i) => (
        <div key={i} className={`diff-row ${row.cls}${activeIdx === i ? " is-commenting" : ""}`}>
          <div className="diff-row-line">
            {onCommentLine && row.commentable && (
              <button
                type="button"
                className="diff-line-comment-btn"
                aria-label={`Comment on line ${row.num ?? i + 1}`}
                title={row.num ? `Comment on line ${row.num}` : "Comment on this line"}
                onClick={() => { setActiveIdx((cur) => (cur === i ? null : i)); setNote(""); }}
              >
                +
              </button>
            )}
            <span className="diff-row-text">{row.line || " "}</span>
          </div>
          {onCommentLine && activeIdx === i && (
            <div className="diff-inline-comment" onClick={(e) => e.stopPropagation()}>
              <input
                type="text"
                autoFocus
                placeholder={row.num ? `Note on line ${row.num}…` : "Note on this line…"}
                aria-label={row.num ? `Review note for line ${row.num}` : "Review note"}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); submit(i); }
                  else if (e.key === "Escape") { e.preventDefault(); setActiveIdx(null); }
                }}
              />
              <button type="button" className="primary" disabled={!note.trim()} onClick={() => submit(i)}>Add to chat</button>
              <button type="button" onClick={() => setActiveIdx(null)}>Cancel</button>
            </div>
          )}
        </div>
      ))}
    </pre>
  );
}

/** Bounded DOM and an explicit expansion for long tool output. File output already carries real line numbers. */
export function BoundedText({ text, numbered = false, prose = false }: { text: string; numbered?: boolean; prose?: boolean }) {
  const [full, setFull] = useState(false);
  const lines = text.split("\n");
  const long = lines.length > 24 || text.length > 4000;
  const preview = full || !long ? text : lines.slice(0, 24).join("\n").slice(0, 4000);
  return <div className="bounded-content">
    {prose ? <div>{preview}</div> : <pre className={`code${numbered ? " numbered-file" : ""}`}>{preview}</pre>}
    {long && <button type="button" className="text-button" aria-expanded={full} onClick={() => setFull(!full)}>{full ? "Show less" : `Show full output (${lines.length.toLocaleString()} lines)`}</button>}
  </div>;
}

function DiffPreview({ lines }: { lines: DiffLine[] }) {
  const [full, setFull] = useState(false);
  const start = full ? 0 : Math.max(0, lines.findIndex(l => l.op !== " ") - 3);
  let oldLine = lines.slice(0, start).filter(l => l.op !== "+").length;
  let newLine = lines.slice(0, start).filter(l => l.op !== "-").length;
  return <>
    <pre className="code diff numbered-diff">{(full ? lines : lines.slice(start, start + 32)).map((l, i) => {
      if (l.op !== "+") oldLine++;
      if (l.op !== "-") newLine++;
      return <div key={i} className={opClass(l.op)}><span className="line-number">{l.op === "+" ? "" : oldLine}</span><span className="line-number">{l.op === "-" ? "" : newLine}</span><span className="gutter">{l.op}</span>{l.text || " "}</div>;
    })}</pre>
    {lines.length > 32 && <button type="button" className="text-button diff-expand-btn" aria-expanded={full} onClick={() => setFull(!full)}>{full ? "Show less" : `Show all ${lines.length.toLocaleString()} diff lines`}</button>}
  </>;
}

export function ContentView({ content, hideHeader = false }: { content: ToolContent; hideHeader?: boolean }) {
  switch (content.type) {
    case "text":
      return <BoundedText text={content.text} />;
    case "diff": {
      const lines = lineDiff(content.oldText, content.newText);
      const added = lines.filter((l) => l.op === "+").length;
      const removed = lines.filter((l) => l.op === "-").length;
      return (
        <div className="diff-block">
          {!hideHeader && (
            <div className="diff-path">
              <Icon name="file" />
              <span className="diff-file-name">{content.path}</span>
              <span className="diff-counts">
                {added > 0 && <span className="add">+{added}</span>}
                {removed > 0 && <span className="del">−{removed}</span>}
              </span>
            </div>
          )}
          <DiffPreview lines={lines} />
        </div>
      );
    }
    case "terminal":
      return (
        <div className="terminal">
          {!hideHeader && (
            <div className="terminal-cmd">
              <span aria-hidden="true">$</span>
              <code className="terminal-cmd-text">{content.command}</code>
              {content.exitCode !== null && <span className={`exit-pill ${content.exitCode === 0 ? "ok" : "bad"}`}>exit {content.exitCode}</span>}
              {content.output && <CopyButton text={content.output} label="Copy output" />}
            </div>
          )}
          {content.output && <BoundedText text={content.output} />}
        </div>
      );
  }
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * A native modal dialog: the page behind it is inert, Escape or a press on the dimmed overlay closes it, and closing
 * hands focus back to whatever had it before. The <dialog> is the overlay; `.modal` is the panel on it.
 */
export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  // Opens before any child's useEffect, so a child can take focus there (autoFocus at mount is too early: the dialog
  // is still closed); until one does, the dialog itself has focus.
  // close() has to run before React removes the element: removal alone leaves focus on <body>, not on the opener.
  useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    d.focus();
    return () => d.close();
  }, []);
  // Escape reaches the dialog as `cancel`, unless a control inside cancelled that keydown (an open Picker does). The
  // owner's onClose unmounts the dialog; the browser is not left to close it behind React. The role is implicit but
  // stays explicit for [role="dialog"] lookups.
  return (
    <dialog ref={dialog} tabIndex={-1} role="dialog" className="overlay" aria-label={title} onCancel={(e) => { e.preventDefault(); onClose(); }} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        <header>
          <h2>{title}</h2>
          <button className="icon-button" onClick={onClose} aria-label="Close">
            <Icon name="close" />
          </button>
        </header>
        {children}
      </div>
    </dialog>
  );
}
