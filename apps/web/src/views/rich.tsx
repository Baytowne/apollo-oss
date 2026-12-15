import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { Options } from "react-markdown";
type PluggableList = NonNullable<Options["remarkPlugins"]>;

// Rich replies: math, Mermaid diagrams and charts. Display only: nothing an agent writes runs as code. KaTeX and
// Mermaid load on first use, so chats without them never download either.

// ---------- Math ----------

/** Reply text that may hold math: `$$…$$`, `\(…\)` or `\[…\]`. Single `$` stays text ("$5 and $10" is money). */
export function hasMath(text: string): boolean {
  return text.includes("$$") || text.includes("\\(") || text.includes("\\[");
}

/**
 * `\(x\)` and `\[x\]` (how most models write LaTeX) become remark-math's `$$x$$` and a `$$` block. Code spans and
 * fences stay exactly as written.
 */
export function normalizeMath(text: string): string {
  if (!text.includes("\\(") && !text.includes("\\[")) return text;
  let fence: string | null = null;
  const out: string[] = [];
  let block: string[] | null = null;
  for (const line of text.split("\n")) {
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) { if (opener && opener[0] === fence[0] && opener.length >= fence.length) fence = null; out.push(line); continue; }
    if (opener && !block) { fence = opener; out.push(line); continue; }
    if (block) {
      const end = line.indexOf("\\]");
      if (end === -1) { block.push(line); continue; }
      if (line.slice(0, end).trim()) block.push(line.slice(0, end));
      out.push("$$", ...block, "$$");
      block = null;
      if (line.slice(end + 2).trim()) out.push(line.slice(end + 2));
      continue;
    }
    if (/^\s*\\\[\s*$/.test(line)) { block = []; continue; }
    out.push(line.split(/(`+[^`]*`+)/).map((part, i) => i % 2 ? part : part
      .replace(/\\\[([^\n]+?)\\\]/g, (_, m: string) => `$$${m}$$`)
      .replace(/\\\(([^\n]+?)\\\)/g, (_, m: string) => `$$${m}$$`)).join(""));
  }
  if (block) out.push("\\[", ...block);
  return out.join("\n");
}

type MathPlugins = { remark: PluggableList; rehype: PluggableList };
let mathLoad: Promise<MathPlugins> | null = null;
let mathReady: MathPlugins | null = null;

function loadMath(): Promise<MathPlugins> {
  mathLoad ??= Promise.all([import("remark-math"), import("rehype-katex"), import("katex/dist/katex.min.css")]).then(([rm, rk]) => {
    mathReady = {
      remark: [[rm.default, { singleDollarTextMath: false }]],
      // trust stays off (no \href, \includegraphics or HTML), errors render as red source text, and huge input is capped.
      rehype: [[rk.default, { throwOnError: false, strict: "ignore", trust: false, maxSize: 20, maxExpand: 500, output: "htmlAndMathml" }]],
    };
    return mathReady;
  });
  return mathLoad;
}

/** Math plugins once loaded, for text that has math; null otherwise (the text renders plain meanwhile). */
export function useMathPlugins(text: string): MathPlugins | null {
  const wanted = hasMath(text);
  const [plugins, setPlugins] = useState<MathPlugins | null>(wanted ? mathReady : null);
  useEffect(() => {
    if (!wanted || plugins) return;
    let live = true;
    void loadMath().then((p) => { if (live) setPlugins(p); }, () => {});
    return () => { live = false; };
  }, [wanted, plugins]);
  return wanted ? plugins : null;
}

// ---------- Mermaid ----------

type MermaidApi = typeof import("mermaid").default;
let mermaidLoad: Promise<{ mermaid: MermaidApi; purify: (svg: string) => string }> | null = null;

function loadMermaid() {
  mermaidLoad ??= Promise.all([import("mermaid"), import("dompurify")]).then(([m, p]) => {
    const mermaid = m.default;
    // strict: labels are encoded, click handlers and scripts are refused. Plain SVG text labels, no HTML.
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "dark", htmlLabels: false, flowchart: { htmlLabels: false }, maxTextSize: 50_000 });
    const purify = (svg: string) => p.default.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
    return { mermaid, purify };
  });
  return mermaidLoad;
}

/** Settles after `text` stops changing, so a fence still streaming in is not re-rendered on every token. */
function useSettled(text: string, ms = 350): string | null {
  const [settled, setSettled] = useState<string | null>(null);
  useEffect(() => { const t = setTimeout(() => setSettled(text), ms); return () => clearTimeout(t); }, [text, ms]);
  return settled;
}

/**
 * The diagram as an image (an SVG data: URL). Its own <style> applies inside the image, which Apollo's page policy
 * (style-src 'self') would block inline, and an image never runs script. Width is the diagram's natural width.
 */
export function svgImage(svg: string): { src: string; width: number | null } {
  const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = doc.documentElement;
  const max = /max-width:\s*([\d.]+)px/.exec(root.getAttribute("style") ?? "")?.[1];
  const box = root.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  const width = max ? Number(max) : box && box.length === 4 && Number.isFinite(box[2]) ? box[2]! : null;
  if (width) { root.setAttribute("width", String(width)); root.removeAttribute("style"); }
  if (box && box.length === 4 && Number.isFinite(box[3])) root.setAttribute("height", String(box[3]));
  if (!root.getAttribute("xmlns")) root.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  const text = new XMLSerializer().serializeToString(root);
  return { src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}`, width: width ? Math.ceil(width) : null };
}

export function MermaidBlock({ text, source }: { text: string; source: ReactNode }) {
  const id = `mmd-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const settled = useSettled(text);
  const [svg, setSvg] = useState<{ src: string; width: number | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  useEffect(() => {
    if (settled === null) return;
    let live = true;
    void loadMermaid().then(async ({ mermaid, purify }) => {
      try {
        const { svg } = await mermaid.render(id, settled);
        if (live) { setSvg(svgImage(purify(svg))); setError(null); }
      } catch (e) {
        if (live) { setSvg(null); setError(e instanceof Error ? e.message.split("\n")[0]! : String(e)); }
      } finally {
        document.getElementById(`d${id}`)?.remove(); // mermaid's scratch node after a failed render
      }
    }, (e: Error) => { if (live) setError(`Could not load the diagram renderer: ${e.message}`); });
    return () => { live = false; };
  }, [settled, id]);
  if (error || showSource) return <figure className="rich-block rich-diagram">
    {error && <figcaption className="rich-error" role="note">Diagram didn't render: {error}</figcaption>}
    {source}
    {!error && <button type="button" className="link-button" onClick={() => setShowSource(false)}>Show diagram</button>}
  </figure>;
  // Until it draws (still streaming, or the renderer loading) the source stays readable.
  if (!svg) return <>{source}</>;
  return <figure className="rich-block rich-diagram" aria-label="Diagram">
    <div className="rich-diagram-svg"><img src={svg.src} width={svg.width ?? undefined} alt="Diagram" /></div>
    <button type="button" className="link-button rich-source-toggle" onClick={() => setShowSource(true)}>Source</button>
  </figure>;
}

// ---------- Charts ----------

export interface ChartSpec {
  type: "bar" | "line" | "pie";
  title?: string;
  labels: string[];
  series: { name: string; values: number[] }[];
  unit?: string;
}

const MAX_POINTS = 200;
const MAX_SERIES = 8;

/** A ```chart block's JSON, checked; a string says what is wrong. */
export function parseChart(text: string): ChartSpec | string {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return "the block is not valid JSON"; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "expected an object";
  const r = raw as Record<string, unknown>;
  const type = r.type ?? "bar";
  if (type !== "bar" && type !== "line" && type !== "pie") return `type must be bar, line or pie`;
  if (!Array.isArray(r.labels) || !r.labels.length || r.labels.length > MAX_POINTS) return `labels must be 1–${MAX_POINTS} items`;
  const labels = r.labels.map((l) => String(l).slice(0, 60));
  const rawSeries = Array.isArray(r.series) ? r.series : Array.isArray(r.values) ? [{ name: "", values: r.values }] : null;
  if (!rawSeries || !rawSeries.length || rawSeries.length > MAX_SERIES) return `series must be 1–${MAX_SERIES} items`;
  const series: ChartSpec["series"] = [];
  for (const s of rawSeries) {
    const v = (s as Record<string, unknown> | null)?.values;
    if (!Array.isArray(v) || v.length !== labels.length || !v.every((n) => typeof n === "number" && Number.isFinite(n))) return "each series needs one finite number per label";
    series.push({ name: String((s as Record<string, unknown>).name ?? "").slice(0, 60), values: v as number[] });
  }
  if (type === "pie" && (series.length !== 1 || series[0]!.values.some((n) => n < 0))) return "a pie takes one series of non-negative numbers";
  return { type, labels, series, ...(typeof r.title === "string" ? { title: r.title.slice(0, 120) } : {}), ...(typeof r.unit === "string" ? { unit: r.unit.slice(0, 12) } : {}) };
}

const COLORS = ["#6ea8fe", "#f2a65a", "#63c08a", "#e57373", "#b39ddb", "#4dd0e1", "#f0d264", "#a1887f"];
const fmt = (n: number, unit = "") => `${Math.abs(n) >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : Number(n.toFixed(2)).toString()}${unit}`;

/** Round axis ticks covering [min, max]. */
function ticks(min: number, max: number, count = 5): number[] {
  if (min === max) { max = min + 1; }
  const step0 = (max - min) / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0)!;
  const out: number[] = [];
  const top = Math.ceil(max / step - 1e-9) * step;
  for (let v = Math.floor(min / step + 1e-9) * step; v <= top + step * 1e-9; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

function Legend({ spec }: { spec: ChartSpec }) {
  const names = spec.type === "pie" ? spec.labels : spec.series.map((s) => s.name);
  if (spec.type !== "pie" && (spec.series.length < 2 || names.every((n) => !n))) return null;
  return <ul className="rich-legend">{names.map((n, i) => <li key={i}><span style={{ background: COLORS[i % COLORS.length] }} />{n || `Series ${i + 1}`}</li>)}</ul>;
}

function Pie({ spec }: { spec: ChartSpec }) {
  const values = spec.series[0]!.values;
  const total = values.reduce((a, b) => a + b, 0) || 1;
  let angle = -Math.PI / 2;
  return <svg viewBox="0 0 200 200" className="rich-chart-svg rich-pie" role="img" aria-label={spec.title ?? "Pie chart"}>
    {values.map((v, i) => {
      const a = (v / total) * Math.PI * 2;
      const [x1, y1] = [100 + 90 * Math.cos(angle), 100 + 90 * Math.sin(angle)];
      angle += a;
      const [x2, y2] = [100 + 90 * Math.cos(angle), 100 + 90 * Math.sin(angle)];
      const d = a >= Math.PI * 2 - 1e-9 ? "M10,100a90,90 0 1,0 180,0a90,90 0 1,0 -180,0" : `M100,100L${x1},${y1}A90,90 0 ${a > Math.PI ? 1 : 0},1 ${x2},${y2}Z`;
      return <path key={i} d={d} fill={COLORS[i % COLORS.length]} stroke="var(--bg, #111)" strokeWidth="1"><title>{`${spec.labels[i]}: ${fmt(v, spec.unit)} (${((v / total) * 100).toFixed(1)}%)`}</title></path>;
    })}
  </svg>;
}

function Axes({ spec }: { spec: ChartSpec }) {
  const W = 640, H = 300, L = 52, R = 12, T = 12, B = 44;
  const all = spec.series.flatMap((s) => s.values);
  const tk = ticks(Math.min(0, ...all), Math.max(0, ...all));
  const lo = tk[0]!, hi = tk[tk.length - 1]!;
  const y = (v: number) => T + (H - T - B) * (1 - (v - lo) / (hi - lo || 1));
  const n = spec.labels.length, band = (W - L - R) / n;
  const x = (i: number) => L + band * (i + 0.5);
  const every = Math.max(1, Math.ceil(n / 12));
  return <svg viewBox={`0 0 ${W} ${H}`} className="rich-chart-svg" role="img" aria-label={spec.title ?? `${spec.type} chart`}>
    {tk.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} className="rich-grid" /><text x={L - 6} y={y(t) + 4} textAnchor="end" className="rich-tick">{fmt(t, spec.unit)}</text></g>)}
    {spec.labels.map((l, i) => i % every === 0 && <text key={i} x={x(i)} y={H - B + 16} textAnchor="middle" className="rich-tick">{l.length > 14 ? `${l.slice(0, 13)}…` : l}</text>)}
    {spec.type === "bar" && spec.series.map((s, si) => {
      const w = (band * 0.75) / spec.series.length;
      return s.values.map((v, i) => <rect key={`${si}-${i}`} x={L + band * i + band * 0.125 + w * si} width={Math.max(1, w - 1)} y={Math.min(y(v), y(0))} height={Math.abs(y(v) - y(0))} fill={COLORS[si % COLORS.length]} rx="2"><title>{`${s.name ? `${s.name} · ` : ""}${spec.labels[i]}: ${fmt(v, spec.unit)}`}</title></rect>);
    })}
    {spec.type === "line" && spec.series.map((s, si) => <g key={si}>
      <polyline fill="none" stroke={COLORS[si % COLORS.length]} strokeWidth="2" points={s.values.map((v, i) => `${x(i)},${y(v)}`).join(" ")} />
      {n <= 60 && s.values.map((v, i) => <circle key={i} cx={x(i)} cy={y(v)} r="3" fill={COLORS[si % COLORS.length]}><title>{`${s.name ? `${s.name} · ` : ""}${spec.labels[i]}: ${fmt(v, spec.unit)}`}</title></circle>)}
    </g>)}
    <line x1={L} x2={W - R} y1={y(0)} y2={y(0)} className="rich-axis" />
  </svg>;
}

export function ChartBlock({ text, source }: { text: string; source: ReactNode }) {
  const settled = useSettled(text, 250);
  const [showSource, setShowSource] = useState(false);
  if (settled === null) return <>{source}</>;
  const spec = parseChart(settled);
  if (typeof spec === "string" || showSource) return <figure className="rich-block rich-chart">
    {typeof spec === "string" && <figcaption className="rich-error" role="note">Chart didn't render: {spec}</figcaption>}
    {source}
    {typeof spec !== "string" && <button type="button" className="link-button" onClick={() => setShowSource(false)}>Show chart</button>}
  </figure>;
  return <figure className="rich-block rich-chart">
    {spec.title && <figcaption className="rich-title">{spec.title}</figcaption>}
    {spec.type === "pie" ? <Pie spec={spec} /> : <Axes spec={spec} />}
    <Legend spec={spec} />
    <button type="button" className="link-button rich-source-toggle" onClick={() => setShowSource(true)}>Source</button>
  </figure>;
}

// ---------- Widgets ----------

/** Largest ```widget block Apollo will run. */
export const MAX_WIDGET_CHARS = 200_000;

/** Apollo's colours and font for the widget's page, so it looks native without reaching Apollo's own styles. */
function widgetTheme(): string {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
  return `:root{color-scheme:dark;--fg:${v("--fg", "#f2ede7")};--fg-2:${v("--fg-2", "#dbd4cc")};--faint:${v("--faint", "#978d84")};`
    + `--well:${v("--well", "#151312")};--line:${v("--line-2", "#37322e")};--ok:${v("--ok", "#5cb98a")};--warn:${v("--warn", "#e0a341")}}`
    + "html,body{margin:0;background:transparent;color:var(--fg);font:14px/1.45 system-ui,-apple-system,'Segoe UI',sans-serif}"
    + "button,input,select{font:inherit;color:inherit}";
}

/**
 * A ```widget block: the agent's HTML and JavaScript, run only when the owner presses Run, inside
 * `<iframe sandbox="allow-scripts">` loading widget-frame.html. That frame has an opaque origin (no access to Apollo's
 * page, storage or sign-in) and a policy that allows its own inline code and nothing else: no network, outside
 * resources, frames, pop-ups or navigation. It may only tell Apollo its height, or that it hit an error.
 */
export function WidgetBlock({ text, source }: { text: string; source: ReactNode }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [running, setRunning] = useState(false);
  const [height, setHeight] = useState(120);
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const tooBig = text.length > MAX_WIDGET_CHARS;
  useEffect(() => {
    if (!running) return;
    const onMessage = (e: MessageEvent) => {
      const win = frame.current?.contentWindow;
      if (!win || e.source !== win || !e.data || typeof e.data !== "object") return;
      const d = e.data as Record<string, unknown>;
      if (d.widgetReady === true) win.postMessage({ widget: text, theme: widgetTheme() }, "*");
      else if (typeof d.widgetHeight === "number" && Number.isFinite(d.widgetHeight)) setHeight(Math.max(40, Math.min(1600, Math.ceil(d.widgetHeight))));
      else if (typeof d.widgetError === "string") setError(d.widgetError.slice(0, 300));
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [running, text]);
  if (showSource || tooBig) return <figure className="rich-block rich-widget">
    {tooBig && <figcaption className="rich-error" role="note">Widget not run: it is over {MAX_WIDGET_CHARS.toLocaleString()} characters</figcaption>}
    {source}
    {!tooBig && <button type="button" className="link-button" onClick={() => setShowSource(false)}>Show widget</button>}
  </figure>;
  return <figure className="rich-block rich-widget" aria-label="Interactive widget">
    <div className="rich-widget-head">
      <span className="rich-widget-label">Interactive widget · sandboxed, no network</span>
      <span className="rich-widget-actions">
        {running
          ? <button type="button" className="link-button" onClick={() => { setRunning(false); setError(null); }}>Stop</button>
          : <button type="button" className="rich-run" onClick={() => { setError(null); setHeight(120); setRunning(true); }}>Run</button>}
        <button type="button" className="link-button" onClick={() => { setRunning(false); setShowSource(true); }}>Source</button>
      </span>
    </div>
    {running && <iframe ref={frame} className="rich-widget-frame" title="Interactive widget" sandbox="allow-scripts" referrerPolicy="no-referrer"
      src={`${import.meta.env.BASE_URL}widget-frame.html`} style={{ height }} />}
    {error && <div className="rich-error" role="note">Widget error: {error}</div>}
  </figure>;
}
