import type { Runner } from "@apollo/plugin-sdk";

export const CONTEXT_FILE_MAX = 32 * 1024;
export const CONTEXT_TOTAL_MAX = 96 * 1024;
export const MAX_ANCESTOR_DIRS = 6;
export const MAX_IMPORT_DEPTH = 4;
export const MAX_CONTEXT_FILES = 32;
/**
 * Per directory, lowest precedence first. Apollo's own files (AGENTS.md, then .omp) come after Claude Code's, which are
 * read for compatibility: in one folder AGENTS.md wins a conflict with CLAUDE.md, and gets the budget first.
 */
export const CANDIDATES = ["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".omp/AGENTS.md", ".omp/RULES.md"];
const CLAUDE_FILES = new Set(["CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md"]);

export interface ContextFile {
  path: string;
  text: string;
}

/** One instruction file as `instructions/list` reports it (protocol InstructionFile_v1 without location/editable). */
export interface ContextDetail {
  path: string;
  scope: "project" | "ancestor" | "import";
  kind: "apollo" | "claude";
  size: number | null;
  chars: number;
  truncated: boolean;
  loaded: boolean;
  reason?: "duplicate" | "empty" | "budget" | "error";
  duplicateOf?: string;
}

const key = (p: string) => (/^[A-Za-z]:/.test(p) ? p.toLowerCase() : p);

/** Absolute `/`-separated path with `.`/`..` resolved lexically; null when relative or escaping the root. */
export function normalizePath(p: string): string | null {
  const s = p.replace(/\\/g, "/");
  const root = /^([A-Za-z]:)?\//.exec(s)?.[0];
  if (!root) return null;
  const segs: string[] = [];
  for (const seg of s.slice(root.length).split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg !== "..") segs.push(seg);
    else if (segs.pop() === undefined) return null;
  }
  return root + segs.join("/");
}

function parentDir(p: string): string | null {
  if (/^([A-Za-z]:)?\/$/.test(p)) return null;
  const up = p.slice(0, p.lastIndexOf("/"));
  return up === "" ? "/" : /^[A-Za-z]:$/.test(up) ? `${up}/` : up;
}

const joinPath = (dir: string, rel: string) => (dir.endsWith("/") ? dir + rel : `${dir}/${rel}`);

interface Walk {
  runner: Runner;
  seen: Set<string>;
  remaining: number;
  files: number;
  /** Files pulled in by `@path` lines, in the order read. */
  imports: { path: string; chars: number; truncated: boolean }[];
}

async function isFile(runner: Runner, path: string): Promise<boolean> {
  try {
    return (await runner.stat(path))?.kind === "file";
  } catch {
    return false;
  }
}

/** How many existence checks run at once. On an SSH connection each is its own round trip. */
const STAT_PARALLEL = 6;

/** Which of `paths` are files (by key, with their size), checked several at a time. */
async function whichAreFiles(runner: Runner, paths: readonly string[]): Promise<Map<string, number | null>> {
  const files = new Map<string, number | null>();
  let next = 0;
  const worker = async () => {
    while (next < paths.length) {
      const path = paths[next++]!;
      try {
        const st = await runner.stat(path);
        if (st?.kind === "file") files.set(key(path), Number.isFinite(st.size) ? st.size : null);
      } catch {
        // Unreadable counts as absent, as before.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_PARALLEL, paths.length) }, worker));
  return files;
}

/** Reads `path` and inlines whole-line `@path` imports that stay inside `base`, outside code fences. */
async function expand(w: Walk, path: string, base: string, depth: number, stack: Set<string>): Promise<string> {
  const read = await w.runner.readFile(path, { maxBytes: Math.min(CONTEXT_FILE_MAX, w.remaining) });
  w.remaining -= read.text.length;
  w.files++;
  const out: string[] = [];
  let fenced = false;
  for (const line of read.text.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const ref = fenced ? undefined : /^\s*@(\S+)\s*$/.exec(line)?.[1];
    if (!ref) {
      out.push(line);
      continue;
    }
    const target = normalizePath(/^([A-Za-z]:)?[\\/]/.test(ref) ? ref : joinPath(parentDir(path) ?? "/", ref));
    if (!target || !key(target).startsWith(key(joinPath(base, "")))) out.push(`[import skipped: ${ref} is outside ${base}]`);
    else if (stack.has(key(target))) out.push(`[import skipped: cycle at ${ref}]`);
    else if (w.seen.has(key(target))) out.push(`[import skipped: ${ref} already included]`);
    else if (!(await isFile(w.runner, target))) out.push(line); // not an import, e.g. an @mention
    else if (depth >= MAX_IMPORT_DEPTH) out.push(`[import skipped: ${ref} nests deeper than ${MAX_IMPORT_DEPTH}]`);
    else if (w.files >= MAX_CONTEXT_FILES || w.remaining <= 0) out.push(`[import skipped: ${ref}; project context budget exhausted]`);
    else {
      w.seen.add(key(target));
      stack.add(key(target));
      const entry = { path: target, chars: 0, truncated: false };
      w.imports.push(entry);
      const before = w.remaining;
      const text = await expand(w, target, base, depth + 1, stack);
      Object.assign(entry, { chars: before - w.remaining, truncated: text.includes("\n…[truncated]") });
      out.push(text);
      stack.delete(key(target));
    }
  }
  return out.join("\n") + (read.truncated ? "\n…[truncated]" : "");
}

/** For a file that only imports files already loaded: the first of them, resolved like `expand` resolves it. */
function pointedAt(text: string, path: string): string | undefined {
  const ref = /^\[import skipped: (.*) already included\]$/m.exec(text)?.[1];
  if (!ref) return undefined;
  return normalizePath(/^([A-Za-z]:)?[\\/]/.test(ref) ? ref : joinPath(parentDir(path) ?? "/", ref)) ?? undefined;
}

/** Text with Apollo's own markers for skipped imports removed: what is left once a file only pointed at another. */
const own = (text: string) => text.split("\n").filter((l) => !/^\[import skipped: .* already included\]$/.test(l)).join("\n").replace(/\s+/g, " ").trim();

/**
 * Project instruction files read through the thread runner: `AGENTS.md`, `.omp/AGENTS.md` and `.omp/RULES.md`, and for
 * compatibility Claude Code's `CLAUDE.md`, `.claude/CLAUDE.md` and `CLAUDE.local.md`, in the project root and up to
 * MAX_ANCESTOR_DIRS - 1 ancestors, stopping below the runner's home directory (user-level context comes from the
 * Apollo-owned import instead). Files are ordered lowest precedence first: outer directories before inner; in one
 * directory Claude Code's files, then AGENTS.md, then .omp (RULES last). A file whose content repeats a file already
 * loaded (a copy, a symlink, or a CLAUDE.md that only imports AGENTS.md) is left out as a duplicate. `details` lists
 * every file found, loaded or not, for `instructions/list`.
 */
export async function loadProjectContext(runner: Runner, projectRoot: string): Promise<{ files: ContextFile[]; prompt: string; details: ContextDetail[]; budget: number; used: number }> {
  // Every candidate is checked at once, beside the home lookup. One after another, each check was its own round trip
  // on an SSH connection: a project three folders deep on a Windows host waited 4.5 s before every message (2026-12-02).
  const chain: string[] = [];
  for (let d = normalizePath(projectRoot); d && chain.length < MAX_ANCESTOR_DIRS; d = parentDir(d)) chain.push(d);
  const [home, present] = await Promise.all([
    runner.home().then(normalizePath, () => null),
    whichAreFiles(runner, chain.flatMap((dir) => CANDIDATES.map((name) => joinPath(dir, name)))),
  ]);
  const dirs: string[] = [];
  for (const d of chain) {
    if (dirs.length > 0 && home && key(d) === key(home)) break;
    dirs.push(d);
  }
  const w: Walk = { runner, seen: new Set(), remaining: CONTEXT_TOTAL_MAX, files: 0, imports: [] };
  // The budget goes to the highest-precedence files first: inner directories, RULES before AGENTS before CLAUDE.
  const found: { file: ContextFile; detail: ContextDetail; imports: ContextDetail[] }[] = [];
  const skipped: ContextDetail[] = [];
  const texts = new Map<string, string>();
  const root = dirs[0];
  for (const dir of dirs) {
    for (const name of [...CANDIDATES].reverse()) {
      const path = joinPath(dir, name);
      if (w.seen.has(key(path)) || !present.has(key(path))) continue;
      const detail: ContextDetail = { path, scope: dir === root ? "project" : "ancestor", kind: CLAUDE_FILES.has(name) ? "claude" : "apollo", size: present.get(key(path)) ?? null, chars: 0, truncated: false, loaded: false };
      if (w.files >= MAX_CONTEXT_FILES || w.remaining <= 0) { skipped.push({ ...detail, reason: "budget" }); continue; }
      w.seen.add(key(path));
      const firstImport = w.imports.length;
      const before = w.remaining;
      try {
        const text = await expand(w, path, dir, 0, new Set([key(path)]));
        const mine = own(text);
        const same = mine ? [...texts].find(([, t]) => t === mine)?.[0] : pointedAt(text, path);
        if (!mine || same) {
          // Nothing of its own: a copy of a file already loaded, or only `@` lines pointing at one.
          w.remaining = before;
          skipped.push({ ...detail, ...(same ? { reason: "duplicate" as const, duplicateOf: same } : { reason: "empty" as const }) });
          continue;
        }
        texts.set(path, mine);
        const imports = w.imports.slice(firstImport).map((i): ContextDetail => ({ path: i.path, scope: "import", kind: "apollo", size: null, chars: i.chars, truncated: i.truncated, loaded: true }));
        found.push({ file: { path, text }, detail: { ...detail, loaded: true, chars: before - w.remaining, truncated: text.endsWith("…[truncated]") }, imports });
      } catch (e) {
        skipped.push({ ...detail, reason: "error" });
        console.error(`[apollo:core] project context read failed for ${path}: ${(e as Error).message}`);
      }
    }
  }
  found.reverse();
  const files = found.map((f) => f.file);
  // Loaded files in prompt order, each followed by the files it imported, then the ones left out.
  const details = [...found.flatMap((f) => [f.detail, ...f.imports]), ...skipped];
  const result = { details, budget: CONTEXT_TOTAL_MAX, used: CONTEXT_TOTAL_MAX - w.remaining };
  if (files.length === 0) return { files, prompt: "", ...result };
  const body = files.map((f) => `<project_file path="${f.path}">\n${f.text}\n</project_file>`).join("\n");
  return {
    files,
    ...result,
    prompt: `<project_context>\nProject instruction files, outermost first. They override user-level instructions; when files conflict, the later file wins.\n${body}\n</project_context>`,
  };
}
