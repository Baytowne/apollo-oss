/**
 * Refuses a pkill/killall that would kill far more than its author meant. On December 14, 2026 an agent ran
 * `pkill -f "bash -c" -f run_ink9um` on the Mac: BSD pkill reads options only before the first pattern, so the second
 * `-f` became a pattern of its own and matched every command line containing "-f" (Claude Code's `--output-format`,
 * Brave, Spotify, a plugin). Three agents and a compaction died with exit 143. The safe way is always the same: list
 * the exact processes with `pgrep -fl`, then `kill` those ids.
 */

/** Names and -f patterns that match whole families of processes, Apollo's own among them. */
const BROAD = new Set(["node", "python", "python3", "bash", "sh", "zsh", "claude", "apollo", "ollama", "ssh", "brave", "electron", "npm", "npx", "git", "java", "ruby", "perl", "deno", "bun", "uv", "tsx", "vite", "chrome", "-c"]);
/** pkill/pgrep options that take a value (the next token is not the pattern). */
const VALUED = new Set(["-F", "-G", "-g", "-P", "-t", "-U", "-u", "-s", "-J", "-j", "-T", "-c"]);

function words(segment: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(segment); m; m = re.exec(segment)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

/** Why `command` (shell text) would kill far beyond its target, or null. */
export function broadKill(command: string): string | null {
  for (const raw of command.split(/\n|;|&&|\|\||\||&(?!>)/)) {
    const w = words(raw.trim());
    while (w[0] === "sudo" || w[0] === "-n" || w[0] === "exec" || w[0] === "command") w.shift();
    const tool = w[0]?.split("/").pop();
    if (tool !== "pkill" && tool !== "killall") continue;
    const args = w.slice(1).filter((a) => !/^[<>0-9]*[<>]/.test(a) && a !== "2>/dev/null");
    let full = false;
    let i = 0;
    for (; i < args.length && args[i]!.startsWith("-"); i++) {
      const a = args[i]!;
      if (/^-[a-zA-Z]*f[a-zA-Z]*$/.test(a)) full = true;
      if (VALUED.has(a)) i++;
    }
    const patterns = args.slice(i);
    const late = patterns.find((p) => p.startsWith("-"));
    if (tool === "pkill" && late)
      return `\`${raw.trim()}\`: pkill reads options only before the pattern, so "${late}" became a pattern of its own and would match nearly every process (Apollo's model processes, the browser)`;
    for (const p of patterns) {
      const bare = p.replace(/^\^|\$$/g, "").toLowerCase();
      if (BROAD.has(bare) || bare.replace(/\s+-c$/, "") !== bare && BROAD.has(bare.replace(/\s+-c$/, "")) || (full && bare.length < 4))
        return `\`${raw.trim()}\`: "${p}" matches every ${full ? "command line containing it" : "process with that name"}, Apollo's own among them`;
    }
  }
  return null;
}

/** The shell text a bash or command_start call would run, when it has any. */
export function shellText(name: string, input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  const i = input as { command?: unknown; script?: { interpreter?: unknown; source?: unknown } };
  if ((name === "bash" || name === "command_start") && typeof i.command === "string") return i.command;
  if (name === "command_start" && typeof i.script?.source === "string" && (i.script.interpreter === "bash" || i.script.interpreter === "sh")) return i.script.source;
  return null;
}

export const broadKillDenial = (why: string): string =>
  `Denied: ${why}. List the exact processes first with \`pgrep -fl '<a pattern only your process has>'\`, check that list, then \`kill <pid>\` those ids. Nothing was run.`;
