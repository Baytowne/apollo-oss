// Screenshot harness: run a command under a headless pseudo-terminal (ConPTY on Windows, never a window), drive it
// with scripted keys, mirror its output in @xterm/headless, and render chosen screens to PNG as SVG rasterized by
// resvg. Never a browser: a headless Edge launch on Windows makes Edge try the owner's account with a blank password,
// and enough of those lock the account. Dev-only; nothing here ships in the archive.
//
//   bun scripts/shoot.ts [options] -- <command> [args...]
//
// Options
//   --name <base>         file name prefix of the shots (default "shot")
//   --out <dir>           where PNG/HTML/TXT files go (default %TEMP%/apollo-cli-shots)
//   --size <cols>x<rows>  terminal size (default 120x32)
//   --steps <file>        JSON steps (below); --steps-json '<json>' inline
//   --cwd <dir>           working directory of the command
//   --env K=V             extra environment (repeatable); K= removes K
//   --fake-core <name>    start scripts/fake-core-server.ts <name> first; {home} {url} {token} in the command and
//                         env are replaced with its temporary home, URL and token
//   --keys <mode>         auto (default: win32-input-mode records once ConPTY asks for them), win32 or vt
//   --scale <n>           zoom of the PNG (default 1: 10x20 px cells, Cascadia Mono 16 px)
//   --theme <name>        terminal colors: campbell (Windows Terminal's default, default) or omp
//
// Steps (JSON array, run in order)
//   { "wait": "text" | "/regex/", "timeoutMs": 30000 }   until the screen shows it
//   { "gone": "text" | "/regex/", "timeoutMs": 30000 }   until the screen no longer shows it
//   { "sleep": ms }
//   { "type": "hello", "delayMs": 12 }                   typed key by key
//   { "key": "enter" | ["ctrl+c", "ctrl+c"], "delayMs": 60 }
//   { "paste": "text" }                                  bracketed paste
//   { "raw": "\u001b[24~" }                              bytes as they are
//   { "shot": "name" }                                   PNG + HTML + TXT of the visible screen
//   { "expect": "text" | "/regex/" }                     fail unless the screen shows it now
//   { "reject": "text" | "/regex/" }                     fail if the screen shows it now
//   { "resize": "80x24" }
//   { "exit": ms }                                       wait up to ms for the command to exit (fails if it does not)
//
// Exit code: 0 when every step passed, 1 otherwise. The command and the fake core are always stopped.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PtySession } from "@oh-my-pi/pi-natives";
import { SerializeAddon } from "@xterm/addon-serialize";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type IBufferCell } from "@xterm/headless";

type Step = {
  wait?: string; gone?: string; timeoutMs?: number; sleep?: number; type?: string; delayMs?: number; key?: string | string[];
  paste?: string; raw?: string; shot?: string; expect?: string; reject?: string; resize?: string; exit?: number;
};

// ---------- arguments ----------

const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
if (sep < 0 || sep === argv.length - 1) {
  console.error("usage: bun scripts/shoot.ts [options] -- <command> [args...]");
  process.exit(2);
}
const opts = argv.slice(0, sep);
let command = argv.slice(sep + 1);
const flag = (name: string): string | undefined => {
  const i = opts.indexOf(name);
  return i >= 0 ? opts[i + 1] : undefined;
};
const flags = (name: string): string[] => opts.flatMap((o, i) => (o === name && opts[i + 1] !== undefined ? [opts[i + 1]!] : []));

const name = flag("--name") ?? "shot";
const outDir = resolve(flag("--out") ?? join(tmpdir(), "apollo-cli-shots"));
let [cols, rows] = (flag("--size") ?? "120x32").split("x").map(Number) as [number, number];
const keyMode = (flag("--keys") ?? "auto") as "auto" | "win32" | "vt";
const scale = Number(flag("--scale") ?? "1");
const palette = flag("--theme") ?? "campbell";
const stepsFile = flag("--steps");
// A BOM (PowerShell 5.1 writes one with -Encoding utf8) is not JSON.
const steps: Step[] = JSON.parse((stepsFile ? readFileSync(stepsFile, "utf8") : flag("--steps-json") ?? "[]").replace(/^\uFEFF/, ""));
const cwd = flag("--cwd") ? resolve(flag("--cwd")!) : process.cwd();
mkdirSync(outDir, { recursive: true });

// ---------- fake core ----------

let fake: ChildProcess | null = null;
let fakeInfo: { url: string; token: string; home: string } | null = null;
const fakeName = flag("--fake-core");
const stopFake = () => {
  if (!fake || fake.exitCode !== null) return;
  try { fake.stdin?.end(); } catch { /* closed */ }
  try { fake.kill(); } catch { /* gone */ }
};
if (fakeName) {
  const script = join(import.meta.dir, "fake-core-server.ts");
  fake = spawn(process.execPath, [script, fakeName], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  fakeInfo = await new Promise((done, fail) => {
    let buf = "";
    const timer = setTimeout(() => fail(new Error("fake core did not start")), 15_000);
    fake!.stdout!.on("data", (d: Buffer) => {
      buf += d.toString();
      const line = buf.split("\n").find((l) => l.startsWith("{"));
      if (line) { clearTimeout(timer); done(JSON.parse(line)); }
    });
    fake!.once("exit", (code) => { clearTimeout(timer); fail(new Error(`fake core exited ${code}`)); });
  });
}
const subst = (s: string) => (fakeInfo ? s.replaceAll("{home}", fakeInfo.home).replaceAll("{url}", fakeInfo.url).replaceAll("{token}", fakeInfo.token) : s);
command = command.map(subst);

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
// A Windows Terminal session as the owner runs it: truecolor, WT_SESSION set (what pi-tui reads for its capabilities).
Object.assign(env, { TERM: "xterm-256color", COLORTERM: "truecolor", WT_SESSION: "00000000-0000-4000-8000-000000000000" });
for (const kv of flags("--env")) {
  const i = kv.indexOf("=");
  const k = kv.slice(0, i);
  const v = subst(kv.slice(i + 1));
  if (v === "") delete env[k];
  else env[k] = v;
}

// ---------- terminal mirror ----------

const term = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true, convertEol: false });
const serializer = new SerializeAddon();
term.loadAddon(serializer as unknown as Parameters<typeof term.loadAddon>[0]);
// Unicode 11 widths (emoji two cells), as ConPTY measures them; xterm's default Unicode 6 table would shift rows.
term.loadAddon(new Unicode11Addon() as unknown as Parameters<typeof term.loadAddon>[0]);
term.unicode.activeVersion = "11";
const pty = new PtySession();
let win32 = keyMode === "win32";
let exited: number | null = null;
let pending = Promise.resolve();
let raw = "";
// Responses the terminal owes the program (cursor reports, device attributes) go back through the PTY.
let replies = "";
term.onData((d) => {
  replies += `${JSON.stringify(d)}\n`;
  try { pty.write(d); } catch { /* the program exited */ }
});

const run = pty.startArgv(
  { application: command[0]!, args: command.slice(1), cwd, cols, rows, env, timeoutMs: 600_000 },
  (err, chunk) => {
    if (err || !chunk) return;
    raw += chunk;
    if (keyMode === "auto" && !win32 && raw.includes("\x1b[?9001h")) win32 = true;
    pending = pending.then(() => new Promise<void>((done) => term.write(chunk, done)));
  },
);
run.then((r) => { exited = r.exitCode ?? -1; }, () => { exited = -1; });

const settled = async () => { await pending; await Bun.sleep(0); await pending; };

function screenText(): string {
  const buf = term.buffer.active;
  const out: string[] = [];
  for (let r = 0; r < rows; r++) out.push(buf.getLine(buf.viewportY + r)?.translateToString(true) ?? "");
  return out.join("\n");
}

const matches = (text: string, pattern: string) => {
  const re = /^\/(.+)\/([a-z]*)$/s.exec(pattern);
  return re ? new RegExp(re[1]!, re[2]).test(text) : text.includes(pattern);
};

// ---------- key encoding ----------

const LEFT_ALT = 0x2, LEFT_CTRL = 0x8, SHIFT = 0x10, ENHANCED = 0x100;
const NAMED: Record<string, { vk: number; sc: number; uc: number; enhanced?: boolean; vt: string }> = {
  enter: { vk: 13, sc: 0x1c, uc: 13, vt: "\r" },
  tab: { vk: 9, sc: 0x0f, uc: 9, vt: "\t" },
  escape: { vk: 27, sc: 0x01, uc: 27, vt: "\x1b" },
  esc: { vk: 27, sc: 0x01, uc: 27, vt: "\x1b" },
  backspace: { vk: 8, sc: 0x0e, uc: 8, vt: "\x7f" },
  space: { vk: 32, sc: 0x39, uc: 32, vt: " " },
  up: { vk: 38, sc: 0x48, uc: 0, enhanced: true, vt: "A" },
  down: { vk: 40, sc: 0x50, uc: 0, enhanced: true, vt: "B" },
  right: { vk: 39, sc: 0x4d, uc: 0, enhanced: true, vt: "C" },
  left: { vk: 37, sc: 0x4b, uc: 0, enhanced: true, vt: "D" },
  home: { vk: 36, sc: 0x47, uc: 0, enhanced: true, vt: "H" },
  end: { vk: 35, sc: 0x4f, uc: 0, enhanced: true, vt: "F" },
  pageup: { vk: 33, sc: 0x49, uc: 0, enhanced: true, vt: "5~" },
  pagedown: { vk: 34, sc: 0x51, uc: 0, enhanced: true, vt: "6~" },
  insert: { vk: 45, sc: 0x52, uc: 0, enhanced: true, vt: "2~" },
  delete: { vk: 46, sc: 0x53, uc: 0, enhanced: true, vt: "3~" },
  f5: { vk: 116, sc: 0x3f, uc: 0, vt: "15~" },
  f12: { vk: 123, sc: 0x58, uc: 0, vt: "24~" },
};
// US layout: the key that types each punctuation mark, and whether it needs Shift.
const OEM: Record<string, [number, boolean]> = {
  ";": [0xba, false], ":": [0xba, true], "=": [0xbb, false], "+": [0xbb, true], ",": [0xbc, false], "<": [0xbc, true],
  "-": [0xbd, false], "_": [0xbd, true], ".": [0xbe, false], ">": [0xbe, true], "/": [0xbf, false], "?": [0xbf, true],
  "`": [0xc0, false], "~": [0xc0, true], "[": [0xdb, false], "{": [0xdb, true], "\\": [0xdc, false], "|": [0xdc, true],
  "]": [0xdd, false], "}": [0xdd, true], "'": [0xde, false], '"': [0xde, true],
};
const SHIFTED_DIGITS = ")!@#$%^&*(";

/** win32-input-mode record: `CSI Vk ; Sc ; Uc ; Kd ; Cs ; Rc _`. */
const rec = (vk: number, sc: number, uc: number, down: boolean, cs: number) => `\x1b[${vk};${sc};${uc};${down ? 1 : 0};${cs};1_`;

function win32Key(vk: number, sc: number, uc: number, mods: { ctrl: boolean; alt: boolean; shift: boolean }, enhanced = false): string {
  const cs = (mods.ctrl ? LEFT_CTRL : 0) | (mods.alt ? LEFT_ALT : 0) | (mods.shift ? SHIFT : 0) | (enhanced ? ENHANCED : 0);
  let out = "";
  let held = 0;
  // Modifier presses first and releases last, as a terminal reports them.
  if (mods.ctrl) { held |= LEFT_CTRL; out += rec(17, 0x1d, 0, true, held); }
  if (mods.alt) { held |= LEFT_ALT; out += rec(18, 0x38, 0, true, held); }
  if (mods.shift) { held |= SHIFT; out += rec(16, 0x2a, 0, true, held); }
  out += rec(vk, sc, uc, true, cs) + rec(vk, sc, uc, false, cs);
  if (mods.shift) { held &= ~SHIFT; out += rec(16, 0x2a, 0, false, held); }
  if (mods.alt) { held &= ~LEFT_ALT; out += rec(18, 0x38, 0, false, held); }
  if (mods.ctrl) { held &= ~LEFT_CTRL; out += rec(17, 0x1d, 0, false, held); }
  return out;
}

function vtMods(m: { ctrl: boolean; alt: boolean; shift: boolean }) {
  return 1 + (m.shift ? 1 : 0) + (m.alt ? 2 : 0) + (m.ctrl ? 4 : 0);
}

/** The bytes for one chord (`ctrl+c`, `shift+tab`, `a`, `?`). */
function encodeChord(chord: string): string {
  const parts = chord.length === 1 ? [chord] : chord.split("+");
  const base = parts.length > 1 && parts.at(-1) === "" ? "+" : parts.at(-1)!;
  const m = { ctrl: parts.includes("ctrl"), alt: parts.includes("alt"), shift: parts.includes("shift") };
  const key = base.length === 1 ? base : base.toLowerCase();
  const named = NAMED[key];
  if (named) {
    if (win32) {
      const uc = m.ctrl && key === "enter" ? 10 : named.uc;
      return win32Key(named.vk, named.sc, uc, m, named.enhanced);
    }
    const mod = vtMods(m);
    if (named.enhanced || key === "f5" || key === "f12") {
      if (named.vt.endsWith("~")) return mod === 1 ? `\x1b[${named.vt}` : `\x1b[${named.vt.slice(0, -1)};${mod}~`;
      return mod === 1 ? `\x1b[${named.vt}` : `\x1b[1;${mod}${named.vt}`;
    }
    if (key === "tab" && m.shift && !m.ctrl && !m.alt) return "\x1b[Z";
    if (mod !== 1) return `\x1b[${named.uc};${mod}u`;
    return named.vt;
  }
  // A printable character.
  const ch = key;
  if (win32) {
    if (/^[a-z]$/i.test(ch)) {
      const upper = ch.toUpperCase();
      const shift = m.shift || ch !== ch.toLowerCase();
      const uc = m.ctrl ? upper.charCodeAt(0) & 0x1f : (shift ? upper : ch.toLowerCase()).charCodeAt(0);
      return win32Key(upper.charCodeAt(0), 0, uc, { ...m, shift });
    }
    if (/^[0-9]$/.test(ch)) return win32Key(ch.charCodeAt(0), 0, (m.shift ? SHIFTED_DIGITS[Number(ch)]! : ch).charCodeAt(0), m);
    const shiftedDigit = SHIFTED_DIGITS.indexOf(ch);
    if (shiftedDigit >= 0) return win32Key(48 + shiftedDigit, 0, ch.charCodeAt(0), { ...m, shift: true });
    const oem = OEM[ch];
    if (oem) return win32Key(oem[0], 0, ch.charCodeAt(0), { ...m, shift: m.shift || oem[1] });
    // Anything off the keyboard: VK_PACKET with the UTF-16 unit(s).
    let out = "";
    for (let i = 0; i < ch.length; i++) out += rec(231, 0, ch.charCodeAt(i), true, 0) + rec(231, 0, ch.charCodeAt(i), false, 0);
    return out;
  }
  if (m.ctrl && /^[a-z]$/i.test(ch)) return (m.alt ? "\x1b" : "") + String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f);
  return (m.alt ? "\x1b" : "") + (m.shift ? ch.toUpperCase() : ch);
}

async function sendKeys(chords: string[], delayMs: number) {
  for (const chord of chords) {
    // The program may exit on an earlier key (Ctrl+C twice); keys after that have nowhere to go.
    if (exited !== null) return;
    try {
      pty.write(encodeChord(chord));
    } catch {
      return;
    }
    await Bun.sleep(delayMs);
  }
}

// ---------- rendering ----------
// The visible screen becomes an SVG of exact cells (backgrounds as rects, text as per-cell positioned glyphs, block
// elements and box-drawing lines drawn as shapes, the way Windows Terminal's built-in glyphs draw them), rasterized
// by resvg. No browser is involved.

const CAMPBELL = ["#0C0C0C", "#C50F1F", "#13A10E", "#C19C00", "#0037DA", "#881798", "#3A96DD", "#CCCCCC", "#767676", "#E74856", "#16C60C", "#F9F1A5", "#3B78FF", "#B4009E", "#61D6D6", "#F2F2F2"];
const OMP = ["#000000", "#ff5d59", "#0dbc79", "#e5e510", "#4697f4", "#db66d9", "#11a8cd", "#cccccc", "#979797", "#ff8382", "#36de95", "#f7f680", "#71b1ff", "#ea8de7", "#53d3f4", "#f2f2f2"];
const SCHEMES: Record<string, { ansi: string[]; fg: string; bg: string; cursor: string }> = {
  campbell: { ansi: CAMPBELL, fg: "#CCCCCC", bg: "#0C0C0C", cursor: "#FFFFFF" },
  omp: { ansi: OMP, fg: "#d4d4d4", bg: "#18181e", cursor: "#FFFFFF" },
};
const scheme = SCHEMES[palette] ?? SCHEMES.campbell!;

function color256(i: number): string {
  if (i < 16) return scheme.ansi[i]!;
  if (i < 232) {
    const n = i - 16;
    const v = (x: number) => (x === 0 ? 0 : 55 + x * 40);
    return `#${[Math.floor(n / 36), Math.floor(n / 6) % 6, n % 6].map((x) => v(x).toString(16).padStart(2, "0")).join("")}`;
  }
  const g = (8 + (i - 232) * 10).toString(16).padStart(2, "0");
  return `#${g}${g}${g}`;
}

const hex = (n: number) => `#${n.toString(16).padStart(6, "0")}`;
const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

interface CellLook { fg: string; bg: string | null; bold: boolean; italic: boolean; dim: boolean; underline: boolean; strike: boolean; hidden: boolean }

function cellLook(cell: IBufferCell): CellLook {
  let fg = cell.isFgDefault() ? scheme.fg : cell.isFgRGB() ? hex(cell.getFgColor()) : color256(cell.getFgColor());
  let bg: string | null = cell.isBgDefault() ? null : cell.isBgRGB() ? hex(cell.getBgColor()) : color256(cell.getBgColor());
  // Windows Terminal draws bold text in the bright palette color by default.
  if (cell.isBold() && cell.isFgPalette() && cell.getFgColor() < 8) fg = scheme.ansi[cell.getFgColor() + 8]!;
  if (cell.isInverse()) {
    const f = fg;
    fg = bg ?? scheme.bg;
    bg = f;
  }
  return {
    fg, bg, bold: !!cell.isBold(), italic: !!cell.isItalic(), dim: !!cell.isDim(), underline: !!cell.isUnderline(),
    strike: !!cell.isStrikethrough(), hidden: !!cell.isInvisible(),
  };
}

const sameText = (a: CellLook, b: CellLook) =>
  a.fg === b.fg && a.bold === b.bold && a.italic === b.italic && a.dim === b.dim && a.underline === b.underline && a.strike === b.strike && a.hidden === b.hidden;

const CW = 10; // cell width, px
const CH = 20; // cell height, px
const FONT = 16; // Cascadia Mono 12 pt, Windows Terminal's default
const BASELINE = 15;
const PAD = 12;

/** Shapes for a block element (U+2580–U+259F), or null for any other character. */
function blockShapes(ch: string, x: number, y: number, fill: string, opacity: string): string | null {
  const code = ch.codePointAt(0) ?? 0;
  if (code < 0x2580 || code > 0x259f) return null;
  const r = (rx: number, ry: number, w: number, h: number, extra = "") => `<rect x="${x + rx}" y="${y + ry}" width="${w}" height="${h}" fill="${fill}"${opacity}${extra}/>`;
  if (code === 0x2588) return r(0, 0, CW, CH);
  if (code === 0x2580) return r(0, 0, CW, CH / 2);
  if (code === 0x2584) return r(0, CH / 2, CW, CH / 2);
  if (code === 0x258c) return r(0, 0, CW / 2, CH);
  if (code === 0x2590) return r(CW / 2, 0, CW / 2, CH);
  if (code === 0x2594) return r(0, 0, CW, CH / 8);
  if (code === 0x2595) return r(CW - CW / 8, 0, CW / 8, CH);
  if (code >= 0x2581 && code <= 0x2587) { const h = ((code - 0x2580) * CH) / 8; return r(0, CH - h, CW, h); }
  if (code >= 0x2589 && code <= 0x258f) return r(0, 0, ((0x2590 - code) * CW) / 8, CH);
  if (code >= 0x2591 && code <= 0x2593) return r(0, 0, CW, CH, ` fill-opacity="${(code - 0x2590) * 0.25}"`);
  // Quadrants: bit 1 upper left, 2 upper right, 4 lower left, 8 lower right.
  const QUADS: Record<number, number> = { 0x2596: 4, 0x2597: 8, 0x2598: 1, 0x2599: 13, 0x259a: 9, 0x259b: 7, 0x259c: 11, 0x259d: 2, 0x259e: 6, 0x259f: 14 };
  const bits = QUADS[code] ?? 0;
  const at: Array<[number, number]> = [[0, 0], [CW / 2, 0], [0, CH / 2], [CW / 2, CH / 2]];
  return at.map(([qx, qy], i) => (bits & (1 << i) ? r(qx, qy, CW / 2, CH / 2) : "")).join("");
}

// Box drawing: which arms (up, right, down, left) a character has, and their weight (1 light, 2 heavy, 3 double).
const BOX: Record<string, [number, number, number, number]> = {
  "─": [0, 1, 0, 1], "│": [1, 0, 1, 0], "━": [0, 2, 0, 2], "┃": [2, 0, 2, 0], "═": [0, 3, 0, 3], "║": [3, 0, 3, 0],
  "┌": [0, 1, 1, 0], "┐": [0, 0, 1, 1], "└": [1, 1, 0, 0], "┘": [1, 0, 0, 1], "├": [1, 1, 1, 0], "┤": [1, 0, 1, 1],
  "┬": [0, 1, 1, 1], "┴": [1, 1, 0, 1], "┼": [1, 1, 1, 1], "╴": [0, 0, 0, 1], "╶": [0, 1, 0, 0], "╵": [1, 0, 0, 0],
  "╷": [0, 0, 1, 0], "┏": [0, 2, 2, 0], "┓": [0, 0, 2, 2], "┗": [2, 2, 0, 0], "┛": [2, 0, 0, 2], "┣": [2, 2, 2, 0],
  "┫": [2, 0, 2, 2], "┳": [0, 2, 2, 2], "┻": [2, 2, 0, 2], "╋": [2, 2, 2, 2], "╔": [0, 3, 3, 0], "╗": [0, 0, 3, 3],
  "╚": [3, 3, 0, 0], "╝": [3, 0, 0, 3], "╠": [3, 3, 3, 0], "╣": [3, 0, 3, 3], "╦": [0, 3, 3, 3], "╩": [3, 3, 0, 3],
  "╬": [3, 3, 3, 3], "╌": [0, 1, 0, 1], "┄": [0, 1, 0, 1], "┈": [0, 1, 0, 1], "╎": [1, 0, 1, 0], "┆": [1, 0, 1, 0],
};
const ROUND: Record<string, string> = { "╭": "dr", "╮": "dl", "╰": "ur", "╯": "ul" };

function boxShapes(ch: string, x: number, y: number, stroke: string, opacity: string): string | null {
  const cx = x + CW / 2;
  const cy = y + CH / 2;
  const round = ROUND[ch];
  if (round) {
    // A quarter arc from the vertical edge it joins to the horizontal one.
    const v = round[0] === "d" ? y + CH : y;
    const h = round[1] === "r" ? x + CW : x;
    const rad = CW / 2;
    const sy = round[0] === "d" ? cy + rad : cy - rad;
    const ex = round[1] === "r" ? cx + rad : cx - rad;
    return `<path d="M${cx} ${v} L${cx} ${sy} Q${cx} ${cy} ${ex} ${cy} L${h} ${cy}" fill="none" stroke="${stroke}" stroke-width="1"${opacity}/>`;
  }
  const arms = BOX[ch];
  if (!arms) return null;
  const line = (x1: number, y1: number, x2: number, y2: number, w: number) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${w}"${opacity}/>`;
  const [up, right, down, left] = arms;
  let out = "";
  const arm = (weight: number, x2: number, y2: number, horizontal: boolean) => {
    if (!weight) return;
    if (weight === 3) {
      const d = 1.5;
      out += horizontal ? line(cx, cy - d, x2, cy - d, 1) + line(cx, cy + d, x2, cy + d, 1) : line(cx - d, cy, cx - d, y2, 1) + line(cx + d, cy, cx + d, y2, 1);
    } else out += line(cx, cy, x2, y2, weight === 2 ? 2.5 : 1);
  };
  arm(up, cx, y, false);
  arm(down, cx, y + CH, false);
  arm(left, x, cy, true);
  arm(right, x + CW, cy, true);
  return out;
}

type Run = { look: CellLook; xs: number[]; chars: string[] };

function renderSvg(): string {
  const buf = term.buffer.active;
  const cell = buf.getNullCell();
  const core = (term as unknown as { _core?: { coreService?: { isCursorHidden?: boolean } } })._core;
  const cursorHidden = core?.coreService?.isCursorHidden ?? false;
  const width = cols * CW + PAD * 2;
  const height = rows * CH + PAD * 2;
  const bgs: string[] = [];
  const shapes: string[] = [];
  const texts: string[] = [];
  for (let r = 0; r < rows; r++) {
    const line = buf.getLine(buf.viewportY + r);
    if (!line) continue;
    const y = PAD + r * CH;
    let run: Run | null = null;
    const flush = () => {
      const done: Run | null = run;
      run = null;
      if (!done || done.look.hidden) return;
      const { look, xs, chars } = done;
      const attrs = `${look.bold ? ' font-weight="700"' : ""}${look.italic ? ' font-family="Consolas" font-style="italic"' : ""}${look.dim ? ' fill-opacity="0.55"' : ""}`;
      texts.push(`<text x="${xs.join(" ")}" y="${y + BASELINE}" fill="${look.fg}"${attrs}>${xml(chars.join(""))}</text>`);
      const x0 = xs[0]!;
      const x1 = xs.at(-1)! + CW;
      if (look.underline) shapes.push(`<line x1="${x0}" y1="${y + CH - 2.5}" x2="${x1}" y2="${y + CH - 2.5}" stroke="${look.fg}" stroke-width="1"/>`);
      if (look.strike) shapes.push(`<line x1="${x0}" y1="${y + CH / 2}" x2="${x1}" y2="${y + CH / 2}" stroke="${look.fg}" stroke-width="1"/>`);
    };
    for (let c = 0; c < cols; c++) {
      const cl = line.getCell(c, cell);
      if (!cl) break;
      const w = cl.getWidth();
      if (w === 0) continue;
      const look = cellLook(cl);
      const x = PAD + c * CW;
      const isCursor = !cursorHidden && buf.viewportY + r === buf.baseY + buf.cursorY && c === buf.cursorX;
      if (isCursor) {
        look.bg = scheme.cursor;
        look.fg = scheme.bg;
      }
      if (look.bg) bgs.push(`<rect x="${x}" y="${y}" width="${CW * w}" height="${CH}" fill="${look.bg}"/>`);
      const ch = cl.getChars();
      if (!ch || ch === " ") { flush(); continue; }
      const opacity = look.dim ? ' opacity="0.55"' : "";
      const shape = blockShapes(ch, x, y, look.fg, opacity) ?? boxShapes(ch, x, y, look.fg, opacity);
      if (shape) { flush(); shapes.push(shape); continue; }
      const open = run as Run | null;
      if (open && w === 1 && sameText(open.look, look)) {
        open.xs.push(x);
        open.chars.push(ch);
      } else {
        flush();
        // A wide character is centred in its two cells.
        run = { look, xs: [w === 2 ? x + CW / 2 : x], chars: [ch] };
        if (w === 2) flush();
      }
    }
    flush();
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="${width}" height="${height}" fill="${scheme.bg}"/>
${bgs.join("\n")}
${shapes.join("\n")}
<g font-family="Cascadia Mono, Segoe UI Symbol, Segoe UI Emoji" font-size="${FONT}" xml:space="preserve">
${texts.join("\n")}
</g>
</svg>`;
}

// Cascadia Mono has no italic face here, so italic runs use Consolas Italic.
const FONT_FILES = ["CascadiaMono.ttf", "consola.ttf", "consolab.ttf", "consolai.ttf", "consolaz.ttf", "seguisym.ttf", "seguiemj.ttf"]
  .map((f) => join(process.env.WINDIR ?? "C:\\Windows", "Fonts", f))
  .filter((f) => existsSync(f));

async function toPng(svg: string, pngPath: string): Promise<void> {
  const { Resvg } = await import("@resvg/resvg-js");
  const png = new Resvg(svg, {
    fitTo: { mode: "zoom", value: scale },
    font: { fontFiles: FONT_FILES, loadSystemFonts: FONT_FILES.length === 0, defaultFontFamily: "Cascadia Mono" },
  }).render().asPng();
  writeFileSync(pngPath, png);
}

async function shot(label: string) {
  await settled();
  const base = join(outDir, `${name}-${label}`);
  mkdirSync(dirname(base), { recursive: true });
  writeFileSync(`${base}.txt`, screenText());
  // The screen as VT bytes (replayable with `cat` in a terminal of the same size).
  writeFileSync(`${base}.ans`, serializer.serialize({ scrollback: 0 }));
  const svg = renderSvg();
  writeFileSync(`${base}.svg`, svg);
  await toPng(svg, `${base}.png`);
  console.log(`shot ${base}.png`);
}

// ---------- run the steps ----------

let failed = false;
const fail = (why: string) => {
  failed = true;
  console.log(`FAIL ${why}\n----- screen -----\n${screenText()}\n------------------`);
};

try {
  for (const step of steps) {
    if (failed) break;
    if (step.wait || step.gone) {
      const pattern = (step.wait ?? step.gone)!;
      const want = !!step.wait;
      const end = Date.now() + (step.timeoutMs ?? 30_000);
      for (;;) {
        await settled();
        if (matches(screenText(), pattern) === want) break;
        if (exited !== null || Date.now() > end) {
          fail(`${want ? "waiting for" : "waiting for the end of"} ${JSON.stringify(pattern)} (exit ${exited})`);
          break;
        }
        await Bun.sleep(80);
      }
    }
    if (failed) break;
    if (step.sleep) await Bun.sleep(step.sleep);
    if (step.type !== undefined) await sendKeys([...step.type], step.delayMs ?? 12);
    if (step.key !== undefined) await sendKeys(Array.isArray(step.key) ? step.key : [step.key], step.delayMs ?? 60);
    if (step.paste !== undefined) pty.write(`\x1b[200~${step.paste}\x1b[201~`);
    if (step.raw !== undefined) pty.write(step.raw);
    if (step.resize) {
      [cols, rows] = step.resize.split("x").map(Number) as [number, number];
      term.resize(cols, rows);
      pty.resize(cols, rows);
    }
    if (step.expect !== undefined) { await settled(); if (!matches(screenText(), step.expect)) fail(`expected ${JSON.stringify(step.expect)}`); }
    if (step.reject !== undefined) { await settled(); if (matches(screenText(), step.reject)) fail(`did not expect ${JSON.stringify(step.reject)}`); }
    if (step.shot) await shot(step.shot);
    if (step.exit !== undefined) {
      const end = Date.now() + step.exit;
      while (exited === null && Date.now() < end) await Bun.sleep(50);
      if (exited === null) fail(`still running ${step.exit} ms after the exit step`);
      else console.log(`exited ${exited}`);
    }
  }
} finally {
  if (exited === null) {
    try { pty.kill(); } catch { /* gone */ }
    const end = Date.now() + 5000;
    while (exited === null && Date.now() < end) await Bun.sleep(50);
  }
  stopFake();
  // The fake core deletes its home when stdin closes, but not when it is killed first: make sure here.
  if (fakeInfo) for (let i = 0; i < 20; i++) { try { rmSync(fakeInfo.home, { recursive: true, force: true }); break; } catch { await Bun.sleep(150); } }
  writeFileSync(join(outDir, `${name}.raw.log`), raw);
  writeFileSync(join(outDir, `${name}.replies.log`), replies);
  console.log(`keys: ${win32 ? "win32-input-mode records" : "VT bytes"}; exit ${exited}`);
}
process.exit(failed ? 1 : 0);
