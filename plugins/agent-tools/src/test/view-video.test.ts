import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecOptions, ExecResult, Runner, ToolContext, ToolResult } from "@apollo/plugin-sdk";
import { sampleTimes, viewVideo } from "../tools/video.js";

/** ffmpeg on this machine (the test's own setup only; the tool finds it on the connection). */
function find(name: string): string | null {
  for (const dir of [...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin")]) {
    try {
      accessSync(join(dir, name), constants.X_OK);
      return join(dir, name);
    } catch {
      // next
    }
  }
  return null;
}
const FFMPEG = find("ffmpeg");
const SKIP = !FFMPEG || !find("ffprobe") ? "ffmpeg/ffprobe not installed on this machine" : false;

/** A local POSIX connection: shell strings through sh, `args` as literal arguments, as the local runner does. */
const nodeRunner: Runner = {
  exec: (command: string, opts: ExecOptions = {}) =>
    new Promise<ExecResult>((resolve) => {
      const [file, args] = opts.args ? [command, opts.args] : ["/bin/sh", ["-c", command]];
      execFile(file, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: opts.timeoutMs }, (err, stdout, stderr) =>
        resolve({ exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr, truncated: false, timedOut: false }));
    }),
  readFile: async (path, opts) => {
    const buf = readFileSync(path);
    const max = opts?.maxBytes ?? buf.length;
    return { text: buf.subarray(0, max).toString(opts?.encoding ?? "utf8"), truncated: buf.length > max };
  },
  writeFile: async () => assert.fail("view_video writes nothing through writeFile"),
  stat: async (path) => {
    try {
      const st = statSync(path);
      return { kind: st.isFile() ? "file" : st.isDirectory() ? "dir" : "other", size: st.size };
    } catch {
      return null;
    }
  },
  listDir: async () => [],
  home: async () => homedir(),
};

const ctx = (runner: Runner, projectRoot: string | null, shell?: "sh" | "powershell"): ToolContext => ({
  threadId: "t", toolCallId: "c", projectRoot, runner, signal: new AbortController().signal, progress: () => {},
  ...(shell ? { connection: { id: "c", kind: "ssh" as const, revision: "r", shell } } : {}),
});
const run = (input: unknown, runner: Runner, root: string | null, shell?: "sh" | "powershell") => viewVideo(input, ctx(runner, root, shell)) as Promise<ToolResult>;

test("sample times: the middle of equal slices between start and end", () => {
  assert.deepEqual(sampleTimes(0, 4, 4), [0.5, 1.5, 2.5, 3.5]);
  assert.deepEqual(sampleTimes(1, 3, 2), [1.5, 2.5]);
  assert.deepEqual(sampleTimes(2, 2, 5), [2]);
});

test("view_video takes frames of a generated clip and a GIF with the connection's ffmpeg", { skip: SKIP }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "view-video-"));
  try {
    execFileSync(FFMPEG!, ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=1280x720:rate=25", "-pix_fmt", "yuv420p", join(dir, "clip.mp4")]);
    execFileSync(FFMPEG!, ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10", join(dir, "loop.gif")]);
    const execs: string[] = [];
    const watched: Runner = { ...nodeRunner, exec: (command, opts) => (execs.push(command), nodeRunner.exec(command, opts)) };
    const r = await run({ path: "clip.mp4", count: 4 }, watched, dir);
    // The frames' folder comes from mktemp -d and is gone afterwards.
    const made = execs.find((c) => c.startsWith("mktemp -d "));
    assert.ok(made, execs.join("\n"));
    const removed = execs.find((c) => c.startsWith("rm -rf "))!;
    const tempDir = /'([^']+)'/.exec(removed)![1]!;
    assert.match(tempDir, /apollo-view-video\.[A-Za-z0-9]{8}$/);
    assert.equal(existsSync(tempDir), false);
    assert.equal(r.isError, undefined, r.output);
    assert.equal(r.images?.length, 4);
    assert.deepEqual(r.images!.map((i) => i.name), ["clip.mp4 at 0.5s.jpg", "clip.mp4 at 1.5s.jpg", "clip.mp4 at 2.5s.jpg", "clip.mp4 at 3.5s.jpg"]);
    for (const img of r.images!) {
      const b = Buffer.from(img.dataBase64, "base64");
      assert.deepEqual([...b.subarray(0, 3)], [0xff, 0xd8, 0xff], "a JPEG");
    }
    assert.match(r.output, /duration: 4\.00s/);
    assert.match(r.output, /size: 1280x720/);
    assert.match(r.output, /frames \(4, in order, at most 768px on the long side\): 0\.5s, 1\.5s, 2\.5s, 3\.5s/);
    assert.ok(!r.output.includes("/9j/"), "no base64 in the text");
    const window = await run({ path: join(dir, "clip.mp4"), start: 1, end: 3, count: 2 }, nodeRunner, null);
    assert.match(window.output, /: 1\.5s, 2\.5s/);
    const gif = await run({ path: "loop.gif" }, nodeRunner, dir);
    assert.equal(gif.isError, undefined, gif.output);
    assert.equal(gif.images?.length, 8, "default count");
    assert.match(gif.output, /format: gif/);
    assert.deepEqual(readFileSync(join(dir, "clip.mp4")).length > 0, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("view_video refuses bad input and says how to install a missing ffmpeg", async () => {
  const missing: Runner = {
    ...nodeRunner,
    exec: async (command) => ({ exitCode: 0, stdout: command.includes("printf") ? "/tmp" : "", stderr: "", truncated: false, timedOut: false }),
    stat: async (path) => (path.endsWith("dir") ? { kind: "dir", size: 0 } : path.endsWith("gone.mp4") ? null : { kind: "file", size: 10 }),
  };
  const noTools = await run({ path: "/x/clip.mp4" }, missing, null);
  assert.equal(noTools.isError, true);
  assert.match(noTools.output, /ffmpeg is not installed on this chat's computer.*winget install Gyan\.FFmpeg.*brew install ffmpeg/);
  const ps: string[] = [];
  const windows: Runner = { ...missing, exec: async (command) => { ps.push(command); return { exitCode: 0, stdout: "", stderr: "", truncated: false, timedOut: false }; } };
  assert.match((await run({ path: "C:\\v\\clip.mp4" }, windows, null, "powershell")).output, /winget install Gyan\.FFmpeg/);
  assert.ok(ps.some((c) => c.includes("Get-Command ffmpeg") && c.includes("WinGet\\Links")), "PowerShell lookup on a Windows connection");
  assert.match((await run({ path: "/x/gone.mp4" }, missing, null)).output, /does not exist/);
  assert.match((await run({ path: "/x/dir" }, missing, null)).output, /is not a file/);
  assert.match((await run({ path: "/x/a.mp4", count: 17 }, missing, null)).output, /count must be a whole number from 1 to 16/);
  assert.match((await run({ path: "/x/a.mp4", start: 3, end: 2 }, missing, null)).output, /end must be after start/);
  assert.match((await run({ path: "/x/a.mp4", start: -1 }, missing, null)).output, /start must be a number of seconds/);
});

test("view_video on a Windows connection makes its frames' folder as a new GUID folder and removes it", async () => {
  const scripts: string[] = [];
  const windows: Runner = {
    ...nodeRunner,
    exec: async (command, opts) => {
      const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "", truncated: false, timedOut: false });
      if (opts?.args) return ok(command.endsWith("ffprobe.exe") ? JSON.stringify({ streams: [{ codec_name: "h264", width: 2, height: 2 }], format: { duration: "1" } }) : "");
      scripts.push(command);
      if (command.includes("Get-Command ffmpeg")) return ok("C:\\ff\\ffmpeg.exe\r\n");
      if (command.includes("Get-Command ffprobe")) return ok("C:\\ff\\ffprobe.exe\r\n");
      if (command.includes("NewGuid")) return ok("C:\\Users\\u\\AppData\\Local\\Temp\\apollo-view-video-0123abcd\r\n");
      return ok("");
    },
    stat: async (path) => (path.endsWith(".mp4") ? { kind: "file", size: 10 } : null),
  };
  const r = await run({ path: "C:\\v\\clip.mp4", count: 1 }, windows, null, "powershell");
  assert.match(r.output, /ffmpeg took no frames/, "the fake makes no JPEGs");
  const make = scripts.find((c) => c.includes("NewGuid"))!;
  assert.match(make, /Join-Path \(\[IO\.Path\]::GetTempPath\(\)\) \('apollo-view-video-' \+ \[guid\]::NewGuid\(\)\.ToString\('N'\)\); New-Item -ItemType Directory -Path \$d \| Out-Null; \$d/);
  assert.doesNotMatch(make, /-Force/, "a folder that already exists is an error, not reused");
  assert.ok(scripts.some((c) => c === "Remove-Item -LiteralPath 'C:\\Users\\u\\AppData\\Local\\Temp\\apollo-view-video-0123abcd' -Recurse -Force -ErrorAction SilentlyContinue"), scripts.join("\n"));
});
