import assert from "node:assert/strict";
import { test } from "node:test";
import type { Runner } from "@apollo/plugin-sdk";
import { CONTEXT_FILE_MAX, loadProjectContext, MAX_ANCESTOR_DIRS, MAX_IMPORT_DEPTH, normalizePath } from "../project-context.js";

/** Runner over an in-memory file map; directories are implied by file paths. */
function fsRunner(files: Record<string, string>, home = "/home/u"): Runner & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "", truncated: false, timedOut: false }),
    readFile: async (path, opts) => {
      reads.push(path);
      const text = files[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      const max = opts?.maxBytes ?? Infinity;
      return { text: text.slice(0, max), truncated: text.length > max };
    },
    writeFile: async () => {},
    stat: async (path) =>
      Object.hasOwn(files, path) ? { kind: "file", size: files[path].length } : Object.keys(files).some((f) => f.startsWith(`${path}/`)) ? { kind: "dir", size: 0 } : null,
    listDir: async () => [],
    home: async () => home,
  };
}

test("ancestor files are ordered outermost first, RULES last per directory, home excluded", async () => {
  const runner = fsRunner({
    "/home/u/AGENTS.md": "HOME",
    "/home/u/work/AGENTS.md": "ANCESTOR",
    "/home/u/work/proj/AGENTS.md": "ROOT AGENTS",
    "/home/u/work/proj/.omp/AGENTS.md": "OMP AGENTS",
    "/home/u/work/proj/.omp/RULES.md": "OMP RULES",
  });
  const { files, prompt } = await loadProjectContext(runner, "/home/u/work/proj/");
  assert.deepEqual(
    files.map((f) => [f.path, f.text]),
    [
      ["/home/u/work/AGENTS.md", "ANCESTOR"],
      ["/home/u/work/proj/AGENTS.md", "ROOT AGENTS"],
      ["/home/u/work/proj/.omp/AGENTS.md", "OMP AGENTS"],
      ["/home/u/work/proj/.omp/RULES.md", "OMP RULES"],
    ],
  );
  assert.doesNotMatch(prompt, /HOME/);
  assert.match(prompt, /^<project_context>\n.*later file wins/);
});

test("@imports inline inside the project, with cycle, escape, depth and fence guards", async () => {
  const chain: Record<string, string> = {};
  for (let i = 0; i <= MAX_IMPORT_DEPTH + 1; i++) chain[`/p/deep/${i}.md`] = `level ${i}\n@${i + 1}.md`;
  const runner = fsRunner({
    "/p/AGENTS.md": ["top", "@docs/style.md", "```", "@docs/style.md", "```", "@someone", "@../secret.md", "@/etc/passwd", "@deep/0.md"].join("\n"),
    "/p/docs/style.md": "STYLE\n@../AGENTS.md\n@./style.md",
    "/secret.md": "SECRET",
    "/etc/passwd": "root:x",
    ...chain,
  });
  const { files } = await loadProjectContext(runner, "/p");
  assert.equal(files.length, 1);
  const text = files[0].text;
  assert.match(text, /^top\nSTYLE\n\[import skipped: cycle at \.\.\/AGENTS\.md\]\n\[import skipped: cycle at \.\/style\.md\]\n```\n@docs\/style\.md\n```\n@someone\n/);
  assert.match(text, /\[import skipped: \.\.\/secret\.md is outside \/p\]/);
  assert.match(text, /\[import skipped: \/etc\/passwd is outside \/p\]/);
  assert.doesNotMatch(text, /SECRET|root:x/);
  for (let i = 0; i < MAX_IMPORT_DEPTH; i++) assert.match(text, new RegExp(`level ${i}\\n`));
  assert.match(text, new RegExp(`nests deeper than ${MAX_IMPORT_DEPTH}`));
  assert.doesNotMatch(text, new RegExp(`level ${MAX_IMPORT_DEPTH}\\n`));
});

test("files are bounded, ancestors capped, Windows roots resolved", async () => {
  const deep = `/a/${Array.from({ length: MAX_ANCESTOR_DIRS }, (_, i) => `d${i}`).join("/")}`;
  const runner = fsRunner({ "/a/AGENTS.md": "TOO FAR", [`${deep}/AGENTS.md`]: "x".repeat(CONTEXT_FILE_MAX + 10) }, "/home/u");
  const { files } = await loadProjectContext(runner, deep);
  assert.deepEqual(files.map((f) => f.path), [`${deep}/AGENTS.md`]);
  assert.ok(files[0].text.endsWith("…[truncated]") && files[0].text.length < CONTEXT_FILE_MAX + 20);

  const win = fsRunner({ "C:/work/proj/AGENTS.md": "WIN", "C:/work/AGENTS.md": "UP" }, "C:\\Users\\u");
  const res = await loadProjectContext(win, "C:\\work\\proj");
  assert.deepEqual(res.files.map((f) => f.text), ["UP", "WIN"]);
  assert.equal(normalizePath("C:\\a\\..\\b\\.\\c"), "C:/b/c");
  assert.equal(normalizePath("/a/../.."), null);
  assert.equal(normalizePath("rel/x"), null);
});

// The owner's report (2026-12-02): a delay before every message in a project on another computer. Each existence check
// is its own round trip on an SSH connection, and they ran one after another: 9 checks for a project three folders deep.
test("candidate files are checked several at a time, never more than six, with the same result", async () => {
  const base = fsRunner({ "/srv/a/b/proj/AGENTS.md": "ROOT", "/srv/a/AGENTS.md": "OUTER" });
  let inFlight = 0;
  let peak = 0;
  let stats = 0;
  const runner: Runner = {
    ...base,
    stat: async (path) => {
      stats++;
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return base.stat(path);
    },
  };
  const { files } = await loadProjectContext(runner, "/srv/a/b/proj");
  assert.deepEqual(files.map((f) => [f.path, f.text]), [["/srv/a/AGENTS.md", "OUTER"], ["/srv/a/b/proj/AGENTS.md", "ROOT"]]);
  assert.equal(stats, 30, "five folders, six candidates each (Apollo's three and Claude Code's three)");
  assert.equal(peak, 6);
});
