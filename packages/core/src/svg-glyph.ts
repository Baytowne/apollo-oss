/**
 * Third-party SVG marks (models.dev logos, a site's favicon.svg, an owner's upload) reduced to `ProviderGlyph`: plain
 * shapes as absolute M/L/C/Z path data with every transform applied, filled with solid colours or currentColor.
 *
 * Nothing of the source survives but numbers and colours: elements and attributes are read from an allowlist, so
 * scripts, event handlers, styles, links, images, `use`, `foreignObject` and external references never reach a client.
 * Anything it cannot reduce (no viewBox, nothing drawable, too large) is refused with null and the caller falls back.
 *
 * Self-contained on purpose (type-only imports): scripts/models-dev/generate.ts loads this file directly under Node's
 * type stripping to build the vendored snapshot.
 */
import type { ProviderGlyph } from "@apollo/protocol";

export const MAX_SVG_BYTES = 256 * 1024;
const MAX_PATH_CHARS = 48 * 1024;
const MAX_PATHS = 400;

type Matrix = [number, number, number, number, number, number];
const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const mul = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

interface Style { fill: string; stroke: string; strokeWidth: number; evenOdd: boolean; opacity: number; fillOpacity: number; strokeOpacity: number; matrix: Matrix }

/** Elements drawn; their children are walked. Every other element is skipped with its whole subtree. */
const CONTAINERS = new Set(["svg", "g", "a"]);
const SHAPES = new Set(["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"]);
/** Drawn content a glyph cannot carry: the mark would come out incomplete or wrong, so the whole SVG is refused. */
const INCOMPLETE = new Set(["text", "image", "use", "foreignobject", "video", "iframe", "canvas"]);

const NAMED: Record<string, string> = {
  black: "#000000", white: "#ffffff", red: "#ff0000", green: "#008000", blue: "#0000ff", yellow: "#ffff00", orange: "#ffa500",
  purple: "#800080", gray: "#808080", grey: "#808080", silver: "#c0c0c0", navy: "#000080", teal: "#008080", maroon: "#800000",
};

const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");

/** A paint value as `#rrggbb`, "currentColor" or "none"; null keeps the inherited one. Gradients and other references read as currentColor. */
function paint(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  const v = raw.trim().toLowerCase();
  if (!v || v === "inherit") return null;
  if (v === "none" || v === "transparent") return "none";
  if (v === "currentcolor") return "currentColor";
  let m = /^#([0-9a-f]{3,4})$/.exec(v);
  if (m) return "#" + [...m[1]!.slice(0, 3)].map((c) => c + c).join("");
  m = /^#([0-9a-f]{6})(?:[0-9a-f]{2})?$/.exec(v);
  if (m) return "#" + m[1];
  m = /^rgba?\(\s*([\d.]+)%?\s*[,\s]\s*([\d.]+)%?\s*[,\s]\s*([\d.]+)%?/.exec(v);
  if (m) return "#" + hex2(+m[1]!) + hex2(+m[2]!) + hex2(+m[3]!);
  if (Object.hasOwn(NAMED, v)) return NAMED[v]!;
  return "currentColor";
}

function num(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number.parseFloat(raw);
  return Number.isFinite(n) ? n : fallback;
}

const unit = (raw: string | undefined, fallback: number) => Math.max(0, Math.min(1, num(raw, fallback)));

function transform(raw: string | undefined): Matrix | null {
  if (!raw) return IDENTITY;
  let m = IDENTITY;
  const re = /(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^)]*)\)/g;
  const rest = raw.replace(re, "").replace(/[\s,]/g, "");
  if (rest) return null; // something we do not understand: refuse the element rather than draw it wrongly
  for (const [, name, argText] of raw.matchAll(re)) {
    const a = (argText!.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []).map(Number);
    let t: Matrix;
    if (name === "matrix" && a.length === 6) t = a as Matrix;
    else if (name === "translate" && a.length >= 1) t = [1, 0, 0, 1, a[0]!, a[1] ?? 0];
    else if (name === "scale" && a.length >= 1) t = [a[0]!, 0, 0, a[1] ?? a[0]!, 0, 0];
    else if (name === "rotate" && a.length >= 1) {
      const r = (a[0]! * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
      const rot: Matrix = [c, s, -s, c, 0, 0];
      t = a.length >= 3 ? mul(mul([1, 0, 0, 1, a[1]!, a[2]!], rot), [1, 0, 0, 1, -a[1]!, -a[2]!]) : rot;
    } else if (name === "skewX" && a.length === 1) t = [1, 0, Math.tan((a[0]! * Math.PI) / 180), 1, 0, 0];
    else if (name === "skewY" && a.length === 1) t = [1, Math.tan((a[0]! * Math.PI) / 180), 0, 1, 0, 0];
    else return null;
    m = mul(m, t);
  }
  return m;
}

/** The style properties we honour, from attributes and an inline `style`; class rules and `<style>` sheets are ignored. */
function props(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["fill", "stroke", "stroke-width", "fill-rule", "opacity", "fill-opacity", "stroke-opacity", "display", "visibility"]) if (attrs[k] !== undefined) out[k] = attrs[k]!;
  for (const decl of (attrs.style ?? "").split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const k = decl.slice(0, i).trim().toLowerCase();
    if (k in out || ["fill", "stroke", "stroke-width", "fill-rule", "opacity", "fill-opacity", "stroke-opacity", "display", "visibility"].includes(k)) out[k] = decl.slice(i + 1).replace(/!important/i, "").trim();
  }
  return out;
}

// ---------- path data ----------

type Seg = ["M", number, number] | ["L", number, number] | ["C", number, number, number, number, number, number] | ["Z"];

/** Path data as absolute M/L/C/Z; null when it holds anything but path syntax. */
export function normalizePath(d: string): Seg[] | null {
  if (!/^[\sMmLlHhVvCcSsQqTtAaZz0-9eE.,+-]*$/.test(d)) return null;
  const tokens = d.match(/[MmLlHhVvCcSsQqTtAaZz]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? [];
  const out: Seg[] = [];
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, qx = 0, qy = 0, prev = "";
  const isCmd = (t: string | undefined) => t !== undefined && /^[A-Za-z]$/.test(t);
  const next = (): number => {
    const t = tokens[i];
    if (t === undefined || isCmd(t)) throw new Error("missing number");
    i++;
    return Number(t);
  };
  // Arc flags may run together ("a1 1 0 011 1"): read one 0/1 digit off the front of the token.
  const flag = (): number => {
    const t = tokens[i];
    if (t === undefined || isCmd(t)) throw new Error("missing flag");
    if (t === "0" || t === "1") { i++; return Number(t); }
    if (/^[01]/.test(t)) { tokens[i] = t.slice(1); return Number(t[0]); }
    throw new Error("bad flag");
  };
  try {
    while (i < tokens.length) {
      if (isCmd(tokens[i])) cmd = tokens[i++]!;
      else if (!cmd) return null;
      const rel = cmd === cmd.toLowerCase();
      const C = cmd.toUpperCase();
      const ox = rel ? x : 0, oy = rel ? y : 0;
      switch (C) {
        case "M": {
          x = ox + next(); y = oy + next(); sx = x; sy = y;
          out.push(["M", x, y]);
          cmd = rel ? "l" : "L"; // further pairs are line-tos
          break;
        }
        case "L": x = ox + next(); y = oy + next(); out.push(["L", x, y]); break;
        case "H": x = ox + next(); out.push(["L", x, y]); break;
        case "V": y = oy + next(); out.push(["L", x, y]); break;
        case "C": {
          const x1 = ox + next(), y1 = oy + next(), x2 = ox + next(), y2 = oy + next();
          x = ox + next(); y = oy + next();
          out.push(["C", x1, y1, x2, y2, x, y]); cx = x2; cy = y2;
          break;
        }
        case "S": {
          const x1 = prev === "C" || prev === "S" ? 2 * x - cx : x, y1 = prev === "C" || prev === "S" ? 2 * y - cy : y;
          const x2 = ox + next(), y2 = oy + next();
          x = ox + next(); y = oy + next();
          out.push(["C", x1, y1, x2, y2, x, y]); cx = x2; cy = y2;
          break;
        }
        case "Q": case "T": {
          const smooth = C === "T";
          const px = x, py = y;
          if (smooth) { qx = prev === "Q" || prev === "T" ? 2 * x - qx : x; qy = prev === "Q" || prev === "T" ? 2 * y - qy : y; }
          else { qx = ox + next(); qy = oy + next(); }
          x = ox + next(); y = oy + next();
          out.push(["C", px + (2 / 3) * (qx - px), py + (2 / 3) * (qy - py), x + (2 / 3) * (qx - x), y + (2 / 3) * (qy - y), x, y]);
          break;
        }
        case "A": {
          const rx = Math.abs(next()), ry = Math.abs(next()), rot = next(), large = flag(), sweep = flag();
          const ex = ox + next(), ey = oy + next();
          out.push(...arc(x, y, rx, ry, rot, large, sweep, ex, ey));
          x = ex; y = ey;
          break;
        }
        case "Z": out.push(["Z"]); x = sx; y = sy; break;
        default: return null;
      }
      prev = C;
      if (C === "Z") cmd = ""; // a number straight after Z is an error, except a following command
    }
  } catch {
    return null;
  }
  return out;
}

/** An elliptical arc as cubic Béziers (SVG 1.1 implementation notes F.6). */
function arc(x1: number, y1: number, rx: number, ry: number, deg: number, large: number, sweep: number, x2: number, y2: number): Seg[] {
  if (x1 === x2 && y1 === y2) return [];
  if (!rx || !ry) return [["L", x2, y2]];
  const phi = (deg * Math.PI) / 180, cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const xp = cos * dx + sin * dy, yp = -sin * dx + cos * dy;
  const lambda = (xp * xp) / (rx * rx) + (yp * yp) / (ry * ry);
  if (lambda > 1) { rx *= Math.sqrt(lambda); ry *= Math.sqrt(lambda); }
  const sign = large === sweep ? -1 : 1;
  const num_ = rx * rx * ry * ry - rx * rx * yp * yp - ry * ry * xp * xp;
  const coef = sign * Math.sqrt(Math.max(0, num_ / (rx * rx * yp * yp + ry * ry * xp * xp)));
  const cxp = (coef * rx * yp) / ry, cyp = (-coef * ry * xp) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const angle = (ux: number, uy: number, vx: number, vy: number) => {
    const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    return a;
  };
  const t1 = angle(1, 0, (xp - cxp) / rx, (yp - cyp) / ry);
  let dt = angle((xp - cxp) / rx, (yp - cyp) / ry, (-xp - cxp) / rx, (-yp - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2)));
  const step = dt / n, k = (4 / 3) * Math.tan(step / 4);
  const out: Seg[] = [];
  let t = t1;
  const pt = (a: number): [number, number] => [cx + rx * Math.cos(a) * cos - ry * Math.sin(a) * sin, cy + rx * Math.cos(a) * sin + ry * Math.sin(a) * cos];
  const dpt = (a: number): [number, number] => [-rx * Math.sin(a) * cos - ry * Math.cos(a) * sin, -rx * Math.sin(a) * sin + ry * Math.cos(a) * cos];
  for (let s = 0; s < n; s++) {
    const a = t, b = t + step;
    const [ax, ay] = pt(a), [bx, by] = s === n - 1 ? [x2, y2] : pt(b);
    const [dax, day] = dpt(a), [dbx, dby] = dpt(b);
    out.push(["C", ax + k * dax, ay + k * day, bx - k * dbx, by - k * dby, bx, by]);
    t = b;
  }
  return out;
}

function shapePath(name: string, a: Record<string, string>): Seg[] | null {
  const n = (k: string, f = 0) => num(a[k], f);
  switch (name) {
    case "path": return a.d ? normalizePath(a.d) : null;
    case "rect": {
      const x = n("x"), y = n("y"), w = n("width"), h = n("height");
      if (w <= 0 || h <= 0) return null;
      let rx = a.rx !== undefined ? n("rx") : a.ry !== undefined ? n("ry") : 0, ry = a.ry !== undefined ? n("ry") : rx;
      rx = Math.min(Math.max(0, rx), w / 2); ry = Math.min(Math.max(0, ry), h / 2);
      if (!rx || !ry) return [["M", x, y], ["L", x + w, y], ["L", x + w, y + h], ["L", x, y + h], ["Z"]];
      return normalizePath(`M${x + rx} ${y}H${x + w - rx}A${rx} ${ry} 0 0 1 ${x + w} ${y + ry}V${y + h - ry}A${rx} ${ry} 0 0 1 ${x + w - rx} ${y + h}H${x + rx}A${rx} ${ry} 0 0 1 ${x} ${y + h - ry}V${y + ry}A${rx} ${ry} 0 0 1 ${x + rx} ${y}Z`);
    }
    case "circle": case "ellipse": {
      const cx = n("cx"), cy = n("cy"), rx = name === "circle" ? n("r") : n("rx"), ry = name === "circle" ? n("r") : n("ry");
      if (rx <= 0 || ry <= 0) return null;
      return normalizePath(`M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`);
    }
    case "line": return [["M", n("x1"), n("y1")], ["L", n("x2"), n("y2")]];
    case "polyline": case "polygon": {
      const p = (a.points ?? "").match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g)?.map(Number) ?? [];
      if (p.length < 4) return null;
      const segs: Seg[] = [["M", p[0]!, p[1]!]];
      for (let i = 2; i + 1 < p.length; i += 2) segs.push(["L", p[i]!, p[i + 1]!]);
      if (name === "polygon") segs.push(["Z"]);
      return segs;
    }
  }
  return null;
}

// ---------- XML ----------

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const decode = (v: string) => v.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e: string) =>
  e[0] === "#" ? String.fromCodePoint(Number.parseInt(e[1] === "x" || e[1] === "X" ? e.slice(2) : e.slice(1), e[1] === "x" || e[1] === "X" ? 16 : 10) || 32) : ENTITIES[e.toLowerCase()] ?? all);

interface Tag { kind: "open" | "close"; name: string; attrs: Record<string, string>; selfClosing: boolean }

/** Tags only; text, comments, CDATA, doctypes (and the entities they declare) and processing instructions are dropped. */
function* tags(src: string): Generator<Tag> {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<![^>]*>|<\?[\s\S]*?\?>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>/g;
  for (const m of src.matchAll(re)) {
    if (m[1]) yield { kind: "close", name: m[1].toLowerCase(), attrs: {}, selfClosing: false };
    else if (m[2]) {
      const attrs: Record<string, string> = {};
      for (const a of (m[3] ?? "").matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        const k = a[1]!.toLowerCase();
        // Only plain presentation attributes are read; on*, href, xlink:*, style urls and the rest are never looked at.
        attrs[k] = decode(a[2] ?? a[3] ?? a[4] ?? "");
      }
      yield { kind: "open", name: m[2].toLowerCase(), attrs, selfClosing: m[4] === "/" };
    }
  }
}

function fmt(n: number, decimals: number): string {
  const v = Number(n.toFixed(decimals));
  return Object.is(v, -0) ? "0" : String(v);
}

/**
 * The glyph for an SVG document, or null when it is not one we can draw safely. `monochrome` (default true) turns a mark
 * drawn in one dark or light colour into currentColor, so it reads on both themes; brand colours stay.
 */
export function svgToGlyph(src: string, { monochrome = true }: { monochrome?: boolean } = {}): ProviderGlyph | null {
  if (typeof src !== "string" || Buffer.byteLength(src) > MAX_SVG_BYTES) return null;
  let viewBox: [number, number, number, number] | null = null;
  const stack: { name: string; style: Style }[] = [];
  let skipping = 0; // depth inside a skipped subtree
  let skipName = "";
  const raw: { segs: Seg[]; style: Style }[] = [];
  let seenRoot = false;
  for (const t of tags(src)) {
    if (skipping) {
      if (t.kind === "open" && !t.selfClosing && t.name === skipName) skipping++;
      else if (t.kind === "close" && t.name === skipName) skipping--;
      continue;
    }
    if (t.kind === "close") {
      if (stack.length && stack.at(-1)!.name === t.name) stack.pop();
      continue;
    }
    const parent: Style = stack.at(-1)?.style ?? { fill: "#000000", stroke: "none", strokeWidth: 1, evenOdd: false, opacity: 1, fillOpacity: 1, strokeOpacity: 1, matrix: IDENTITY };
    if (!seenRoot) {
      if (t.name !== "svg") return null;
      seenRoot = true;
      const vb = (t.attrs.viewbox ?? "").trim().split(/[\s,]+/).map(Number);
      if (vb.length === 4 && vb.every(Number.isFinite) && vb[2]! > 0 && vb[3]! > 0) viewBox = vb as [number, number, number, number];
      else {
        const w = num(t.attrs.width, NaN), h = num(t.attrs.height, NaN);
        if (w > 0 && h > 0) viewBox = [0, 0, w, h];
      }
      if (!viewBox) return null;
    }
    const drawable = CONTAINERS.has(t.name) || SHAPES.has(t.name);
    const p = props(t.attrs);
    const hidden = p.display?.trim() === "none" || p.visibility?.trim() === "hidden";
    if (!hidden && (INCOMPLETE.has(t.name) || (drawable && (t.attrs.mask !== undefined || t.attrs.filter !== undefined)))) return null;
    // A nested <svg> would need its own viewport; skip it with anything else we do not draw.
    const m = drawable && !(t.name === "svg" && stack.length > 0) && !hidden ? transform(t.name === "svg" ? undefined : t.attrs.transform) : null;
    if (!m) {
      if (!t.selfClosing) { skipping = 1; skipName = t.name; }
      continue;
    }
    const style: Style = {
      fill: paint(p.fill) ?? parent.fill,
      stroke: paint(p.stroke) ?? parent.stroke,
      strokeWidth: p["stroke-width"] !== undefined ? Math.max(0, num(p["stroke-width"], parent.strokeWidth)) : parent.strokeWidth,
      evenOdd: p["fill-rule"] !== undefined ? p["fill-rule"].trim() === "evenodd" : parent.evenOdd,
      opacity: parent.opacity * unit(p.opacity, 1),
      fillOpacity: p["fill-opacity"] !== undefined ? unit(p["fill-opacity"], 1) : parent.fillOpacity,
      strokeOpacity: p["stroke-opacity"] !== undefined ? unit(p["stroke-opacity"], 1) : parent.strokeOpacity,
      matrix: mul(parent.matrix, m),
    };
    if (SHAPES.has(t.name)) {
      const segs = shapePath(t.name, t.attrs);
      if (segs?.length && style.opacity > 0) raw.push({ segs, style });
      if (!t.selfClosing) { skipping = 1; skipName = t.name; } // shapes have no drawable children
      continue;
    }
    if (!t.selfClosing) stack.push({ name: t.name, style });
  }
  if (!viewBox || !raw.length || raw.length > MAX_PATHS) return null;
  const decimals = Math.max(0, Math.min(3, 3 - Math.floor(Math.log10(Math.max(viewBox[2], viewBox[3])))));
  const colours = new Set<string>();
  for (const r of raw) {
    if (r.style.fill !== "none") colours.add(r.style.fill);
    if (r.style.stroke !== "none") colours.add(r.style.stroke);
  }
  let mono: string | null = null;
  if (monochrome && colours.size === 1) {
    const only = [...colours][0]!;
    if (only !== "currentColor") {
      const v = Number.parseInt(only.slice(1), 16), lum = (0.2126 * ((v >> 16) & 255) + 0.7152 * ((v >> 8) & 255) + 0.0722 * (v & 255)) / 255;
      if (lum < 0.2 || lum > 0.85) mono = only;
    }
  }
  const tone = (c: string) => (c === mono ? "currentColor" : c);
  let total = 0;
  const paths: ProviderGlyph["paths"] = [];
  for (const { segs, style } of raw) {
    const [a, b, c, d, e, f] = style.matrix;
    const X = (x: number, y: number) => fmt(a * x + c * y + e, decimals) + " " + fmt(b * x + d * y + f, decimals);
    const dText = segs.map((s) => s[0] === "Z" ? "Z" : s[0] === "C" ? `C${X(s[1], s[2])} ${X(s[3], s[4])} ${X(s[5], s[6])}` : `${s[0]}${X(s[1], s[2])}`).join("").replace(/ -/g, "-");
    const fillOn = style.fill !== "none";
    const strokeOn = style.stroke !== "none" && style.strokeWidth > 0;
    if (!fillOn && !strokeOn) continue;
    const opacity = style.opacity * (fillOn ? style.fillOpacity : style.strokeOpacity);
    const entry: ProviderGlyph["paths"][number] = { d: dText };
    entry.fill = fillOn ? tone(style.fill) : "none";
    if (style.evenOdd) entry.evenOdd = true;
    if (opacity < 1) entry.opacity = Number(opacity.toFixed(3));
    if (strokeOn) { entry.stroke = tone(style.stroke); entry.strokeWidth = Number((style.strokeWidth * Math.sqrt(Math.abs(a * d - b * c))).toFixed(decimals + 1)); }
    total += dText.length;
    if (total > MAX_PATH_CHARS) return null;
    paths.push(entry);
  }
  if (!paths.length) return null;
  return { viewBox: viewBox.map((v) => Number(v.toFixed(3))) as ProviderGlyph["viewBox"], paths };
}

const SAFE_D = /^[MLCZ0-9.\s-]*$/;
const SAFE_PAINT = /^(?:#[0-9a-f]{6}|currentColor|none)$/;

/** A glyph from the wire or disk, checked again before use; null when any field is off-shape. */
export function validGlyph(g: unknown): ProviderGlyph | null {
  if (!g || typeof g !== "object") return null;
  const { viewBox, paths } = g as ProviderGlyph;
  if (!Array.isArray(viewBox) || viewBox.length !== 4 || !viewBox.every((v) => typeof v === "number" && Number.isFinite(v)) || !(viewBox[2] > 0 && viewBox[3] > 0)) return null;
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_PATHS) return null;
  for (const p of paths) {
    if (!p || typeof p.d !== "string" || !SAFE_D.test(p.d) || p.d.length > MAX_PATH_CHARS) return null;
    if (p.fill !== undefined && !SAFE_PAINT.test(p.fill)) return null;
    if (p.stroke !== undefined && !SAFE_PAINT.test(p.stroke)) return null;
  }
  return g as ProviderGlyph;
}

/** A clean standalone SVG for a glyph (tests and previews); clients draw glyphs themselves. */
export function glyphToSvg(g: ProviderGlyph): string {
  const body = g.paths.map((p) => `<path d="${p.d}" fill="${p.fill ?? "currentColor"}"${p.evenOdd ? ' fill-rule="evenodd"' : ""}${p.opacity !== undefined ? ` opacity="${p.opacity}"` : ""}${p.stroke ? ` stroke="${p.stroke}" stroke-width="${p.strokeWidth ?? 1}"` : ""}/>`).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${g.viewBox.join(" ")}">${body}</svg>`;
}
