import type { ExecResult } from "@apollo/plugin-sdk";
import { int, resolvePath, str, tool } from "./util.js";

export const DEFAULT_TIMEOUT_MS = 120_000;
/** Output bytes the model gets: under the core's 64 KiB tool-output bound with room for the notes. */
export const BASH_OUTPUT_BYTES = 48 * 1024;
/** Live terminal updates: at most one per interval, showing the latest text. */
export const PROGRESS_INTERVAL_MS = 500;
export const PROGRESS_CHARS = 16 * 1024;

export const bash = tool(async (input, ctx) => {
  const command = str(input, "command");
  const cwdInput = str(input, "cwd", true);
  const cwd = cwdInput === undefined ? ctx.projectRoot ?? undefined : resolvePath(cwdInput, ctx.projectRoot);
  const timeoutMs = int(input, "timeoutMs") ?? DEFAULT_TIMEOUT_MS;
  ctx.progress({ type: "terminal", command, output: "", exitCode: null });
  // Runners that stream call onOutput; others give one start block and one final block, as before.
  let live = "";
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    ctx.progress({ type: "terminal", command, output: live, exitCode: null });
  };
  const onOutput = (_stream: "stdout" | "stderr", text: string) => {
    live += text;
    if (live.length > PROGRESS_CHARS) live = live.slice(-PROGRESS_CHARS);
    timer ??= setTimeout(flush, PROGRESS_INTERVAL_MS);
  };
  let res: ExecResult;
  try {
    // head_tail keeps the end of a long build or test log, where failures usually are; fullLog keeps all of it.
    res = await ctx.runner.exec(command, { cwd, timeoutMs, signal: ctx.signal, keep: "head_tail", fullLog: true, maxOutputBytes: BASH_OUTPUT_BYTES, onOutput });
  } finally {
    if (timer) clearTimeout(timer);
  }
  const sep = res.stdout && res.stderr && !res.stdout.endsWith("\n") ? "\n" : "";
  const output = res.stdout + sep + res.stderr;
  const block = { type: "terminal" as const, command, output, exitCode: res.exitCode };
  ctx.progress(block);
  const total = res.totalBytes ? res.totalBytes.stdout + res.totalBytes.stderr : null;
  const notes = [
    res.timedOut ? `[timed out after ${timeoutMs} ms]` : "",
    res.interrupted ? "[stopped before it finished]" : "",
    res.truncated ? (total !== null ? `[output truncated: showing the start and end of ${total} bytes]` : "[output truncated]") : "",
    res.truncated && res.logFiles ? `[full output on this connection: ${res.logFiles.stdout} and ${res.logFiles.stderr}]` : "",
    `[exit code: ${res.exitCode ?? "none"}]`,
  ].filter(Boolean);
  const body = output && !output.endsWith("\n") ? `${output}\n` : output;
  return { output: body + notes.join("\n"), content: [block], isError: res.exitCode !== 0 };
});
