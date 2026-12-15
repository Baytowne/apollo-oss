import { DEFAULT_ASK_RULES, type AskRule, type Autonomy, type ToolTier } from "@apollo/protocol";
import { createHash } from "node:crypto";
import { isRecord } from "./guards.js";

/** Commands that ask at `medium` (Ask before risky commands); Full access runs them. */
const DANGER: RegExp[] = [
  /\brm\s+(-\w*r\w*f|-\w*f\w*r|-r\s+-f|-f\s+-r)\b/i,
  /\bgit\s+push\b.*(--force\b|--force-with-lease\b|\s-f\b)/,
  /\bgit\s+reset\s+--hard\b/,
  /\bsudo\b/,
  /\bshutdown\b/,
  /\bmkfs\b/,
  // `> /dev/<device>`; the usual sinks (null, stdout, stderr, tty) are harmless.
  />\s*\/dev\/(?!null\b|stdout\b|stderr\b|tty\b)/,
  /\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/,
];

/** Commands that never run, whatever the autonomy or session allows. */
const HARD_DENY: RegExp[] = [
  /\brm\s+(-\w*r\w*f|-\w*f\w*r|-r\s+-f|-f\s+-r)\w*\s+(--no-preserve-root\s+)?(\/|~|\$HOME)\/?\*?(\s|;|&|\||$)/i,
  /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\bmkfs(\.\w+)?\b.*\/dev\//,
  /(>>?|\btee\b(\s+-a)?)\s*\/etc\/passwd\b|\b(cp|mv|install)\b.*\s\/etc\/passwd\s*$/,
];

export type PolicyDecision = "allow" | "ask" | "deny";

const commandOf = (input: unknown): string | null => (isRecord(input) && typeof input.command === "string" ? input.command : null);

/** `command_start`'s structured script (`{interpreter, source, args}`): the text whose effects an approval covers. */
const SHELL_INTERPRETERS = new Set(["sh", "bash", "powershell"]);
export function scriptOf(input: unknown): { interpreter: string; source: string; args: string[] } | null {
  if (!isRecord(input) || !isRecord(input.script)) return null;
  const { interpreter, source, args } = input.script;
  if (typeof interpreter !== "string" || typeof source !== "string") return null;
  return { interpreter, source, args: Array.isArray(args) ? args.filter((a): a is string => typeof a === "string") : [] };
}
/** The shell text a call would run, for the danger checks: a command, or a shell-interpreter script's source. */
const shellTextOf = (input: unknown): string | null => {
  const cmd = commandOf(input);
  if (cmd !== null) return cmd;
  const script = scriptOf(input);
  return script && SHELL_INTERPRETERS.has(script.interpreter) ? script.source : null;
};

export const isDangerous = (command: string): boolean => DANGER.some((r) => r.test(command));

/**
 * A gate the owner keeps even at Full access: ask before `match`, saying `say` on the approval card. `match` is words
 * in order within one simple command (other words may sit between them); `a|b` accepts either word; a word holding a
 * slash also matches inside a path. Set in Settings (`askBefore_v1`); these apply until the owner changes them.
 */
export { DEFAULT_ASK_RULES, type AskRule };

const POSIX_RM = new Set(["rm", "rimraf"]);
const PS_REMOVE = new Set(["remove-item", "ri", "del", "erase"]);
const CMD_RMDIR = new Set(["rmdir", "rd"]);
/** Quote, escape and grouping marks around a word, from nested shells (`ssh host 'powershell -Command "..."'`). */
const cleanWord = (w: string) => w.replace(/^[\\'"(`{]+|[\\'")`};]+$/g, "");
const segmentsOf = (text: string) => text.split(/&&|\|\||[;&|\n\r]/).map((raw) => ({ raw, words: raw.trim().split(/\s+/).filter(Boolean) }));
const baseOf = (word: string) => (word.split(/[\\/]/).pop() ?? word).replace(/\.(exe|cmd|bat)$/, "");

/**
 * What a delete of `raw` would hit, when that is something no ordinary task deletes: a whole drive or share, the
 * operating system, every user's folders, the owner's home folder itself or a key folder in it. Anything else (a
 * project folder, build output, a temp folder, a path in a variable) is ordinary work and returns null.
 */
export function protectedTarget(raw: string): string | null {
  let t = cleanWord(raw).replace(/\\/g, "/").trim();
  if (!t) return null;
  t = t
    .replace(/^(\$\{?home\}?|%userprofile%|\$env:userprofile)(?=\/|$)/i, "~")
    .replace(/^(%windir%|%systemroot%|\$env:(windir|systemroot))(?=\/|$)/i, "c:/windows")
    .replace(/^(%programfiles%|\$env:programfiles)(?=\/|$)/i, "c:/program files");
  const wasRoot = /^\/+\*?$/.test(t);
  t = t.replace(/\/\.?\*$/, "").replace(/\/+$/, "");
  const l = t.toLowerCase();
  if (wasRoot || l === "") return "the whole disk";
  if (/^[a-z]:$/.test(l)) return `the whole ${l.toUpperCase()} drive`;
  if (/^\/\/[^/]+(\/[^/]+)?$/.test(l)) return "a whole network share";
  if (/^\/volumes\/[^/]+$/.test(l)) return "a whole drive";
  const home = String.raw`(~|/users/[^/]+|/home/[^/]+|[a-z]:/users/[^/]+)`;
  if (new RegExp(`^${home}$`).test(l) || l === "/root") return "your home folder";
  if (/^(\/users|\/home|[a-z]:\/users)$/.test(l)) return "every user's home folder";
  if (new RegExp(`^${home}/(\\.ssh|\\.gnupg|\\.apollo|library|documents|desktop|pictures|music|movies|videos|appdata|onedrive)$`).test(l))
    return "a protected folder in your home";
  if (/^(\/system|\/bin|\/sbin|\/usr(?!\/local(\/|$))|\/etc|\/private\/etc|\/library|\/applications|\/boot|\/dev|\/proc|\/lib|\/lib64|[a-z]:\/windows|[a-z]:\/program files( \(x86\))?)(\/|$)/.test(l))
    return "a system folder";
  if (/^(\/var|\/private|\/private\/var|\/opt|\/usr\/local|[a-z]:\/programdata)$/.test(l)) return "a system folder";
  return null;
}

/** Target words after a delete verb, rejoining a quoted path split at its spaces (`"C:\Program Files"`). */
function deleteTargets(words: string[]): string[] {
  const out: string[] = [];
  let open: string | null = null;
  for (const w of words) {
    if (open !== null) {
      open += ` ${w}`;
      if (/["']\)?;?$/.test(w)) { out.push(open); open = null; }
      continue;
    }
    if (/^\\*["']/.test(w) && !/["']\)?;?$/.test(w.replace(/^\\*["']/, ""))) { open = w; continue; }
    out.push(w);
  }
  if (open !== null) out.push(open);
  return out.filter((w) => !/^-/.test(cleanWord(w)) && !/^\/[a-z]$/i.test(cleanWord(w)));
}

/** Why a simple command must be confirmed whatever the access level: it deletes or erases something protected. */
function protectedReasonOf(words: string[]): string | null {
  for (let i = 0; i < words.length; i++) {
    const base = baseOf(cleanWord(words[i]).toLowerCase());
    if (POSIX_RM.has(base) || PS_REMOVE.has(base) || CMD_RMDIR.has(base)) {
      for (const target of deleteTargets(words.slice(i + 1))) {
        const kind = protectedTarget(target);
        if (kind) return `Delete ${cleanWord(target)}, ${kind}`;
      }
    }
    if (base === "find" && words.slice(i + 1).some((x) => cleanWord(x) === "-delete")) {
      const start = words.slice(i + 1).find((x) => !cleanWord(x).startsWith("-"));
      const kind = start ? protectedTarget(start) : null;
      if (kind) return `Delete everything found in ${cleanWord(start!)}, ${kind}`;
    }
    if (base === "format-volume" || base === "clear-disk" || base === "diskpart") return "Erase a disk";
    if (base === "format" && words.slice(i + 1).some((x) => /^[a-z]:$/i.test(cleanWord(x)))) return "Erase a disk";
    if (base === "diskutil" && /^(erase|zero|secureerase|partition|reformat)/i.test(cleanWord(words[i + 1] ?? ""))) return "Erase a disk";
  }
  return null;
}

function ruleMatches(words: string[], rule: AskRule): boolean {
  const want = rule.match.trim().toLowerCase().split(/\s+/).filter(Boolean).map((w) => w.split("|").filter(Boolean));
  if (!want.length || want.some((alts) => !alts.length)) return false;
  let j = 0;
  for (const w of words) {
    const word = cleanWord(w).toLowerCase();
    const base = baseOf(word);
    if (want[j].some((alt) => alt === word || alt === base || (alt.includes("/") && word.replace(/\\/g, "/").includes(alt)))) {
      j++;
      if (j === want.length) return true;
    }
  }
  return false;
}

/** A commit's `-m` message, for the card (nested shells escape its quotes). */
const commitMessage = (raw: string) => /(?:^|\s)(?:-m|--message)(?:\s+|=)\\*["']([^"'\\]{1,300})/.exec(raw)?.[1]?.trim();

/** Why this shell text needs the owner even at Full access: a protected delete or erase. Never covered by a chat grant. */
export function protectedReason(text: string): string | null {
  for (const seg of segmentsOf(text)) {
    const r = protectedReasonOf(seg.words);
    if (r) return r;
  }
  return null;
}

/** Which of the owner's gates this shell text hits, as the sentence the card shows. */
export function ruleReason(text: string, rules: readonly AskRule[]): string | null {
  for (const seg of segmentsOf(text)) {
    for (const rule of rules) {
      if (!ruleMatches(seg.words, rule)) continue;
      const message = /\bcommit\b/i.test(rule.match) ? commitMessage(seg.raw) : undefined;
      return message ? `${rule.say}: “${message}”` : rule.say;
    }
  }
  return null;
}

/** The plain-language reason a call needs the owner (protected delete first, then a gate), or null. */
export function ownerReasonFor(input: unknown, rules: readonly AskRule[]): string | null {
  const text = shellTextOf(input);
  return text === null ? null : protectedReason(text) ?? ruleReason(text, rules);
}

export const isHardDenied = (command: string): boolean => HARD_DENY.some((r) => r.test(command));

/**
 * Programs whose first argument names the action (`git push` is not `git status`), or, for package runners, the
 * package that runs: a grant covers that program and that word only.
 */
const SUBCOMMAND = new Set(["git", "npm", "pnpm", "yarn", "bun", "npx", "bunx", "pnpx", "uvx", "pipx", "cargo", "go", "dotnet", "docker", "podman", "kubectl", "helm", "gh", "brew", "pip", "pip3", "uv", "apt", "apt-get", "systemctl", "launchctl", "terraform", "make", "gradle", "mvn"]);
/**
 * Shells, interpreters, wrappers and remote runners execute whatever follows them, so their first word says nothing
 * about the action: a grant covers only the exact command that was approved.
 */
const EXACT_ONLY = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "pwsh", "powershell", "cmd", "python", "python3", "py", "node", "deno", "ruby", "perl", "php", "lua", "osascript", "env", "sudo", "doas", "su", "xargs", "nohup", "timeout", "time", "nice", "watch", "exec", "eval", "command", "builtin", "source", ".", "ssh", "scp", "rsync", "find", "awk", "gawk", "busybox", "parallel", "script", "open", "start", "invoke-expression", "iex", "sed", "tar", "vi", "vim", "nvim", "emacs", "less", "more", "man", "crontab", "at"]);
/**
 * Chaining, pipes, substitution, expansion, redirection, escapes or a line break, anywhere (quoted or not): the first
 * word no longer names the whole action.
 */
const COMPOUND = /[;&|`$<>()\\\n\r]/;

const digest24 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

/** `mcp_call:<server>/<tool>` for one MCP call: its "Allow for this chat" key and its own tool-policy entry. */
export function mcpPolicyKey(input: unknown): string | null {
  return isRecord(input) && typeof input.server === "string" && typeof input.tool === "string" ? `mcp_call:${input.server}/${input.tool}` : null;
}

/**
 * `session_allow` key for one tool call, the scope "Allow for this chat" grants:
 * - `mcp_call:<server>/<tool>` for an MCP call: one tool on one configured server, never the whole bridge;
 * - `<tool>:<program>` for a simple, non-dangerous command of an ordinary program (the key format of older grants);
 * - `<tool>:<program> <word>` for programs in SUBCOMMAND, so `git status` does not grant `git push`;
 * - `<tool>:#<digest>` for any other command (compound, dangerous, env-prefixed, or a shell/interpreter/wrapper):
 *   exactly that command again, stored as a digest so the command's text (and any secret in it) is not kept;
 * - `<tool>` for every other tool, as before.
 * MCP tool annotations (readOnlyHint, destructiveHint) never take part: server hints are not owner authorization.
 * Older keys stay valid only where they mean the same or less: `<tool>`, and `<tool>:<program>` for ordinary
 * programs. A legacy bare `mcp_call` or `bash:<subcommand program|shell|wrapper>` key matches nothing now, so that
 * call asks again (agent threads never wait on the owner, so they are not blocked by it).
 */
export function sessionKey(toolName: string, tier: ToolTier, input: unknown): string {
  const mcp = toolName === "mcp_call" ? mcpPolicyKey(input) : null;
  if (mcp) return mcp;
  // A script grant covers exactly that script (interpreter, source and arguments), never every later script.
  const script = tier === "exec" ? scriptOf(input) : null;
  if (script) return `${toolName}:#${digest24(JSON.stringify([script.interpreter, script.source, script.args]))}`;
  const cmd = tier === "exec" ? commandOf(input) : null;
  if (cmd === null || !cmd.trim()) return toolName;
  const words = cmd.trim().split(/\s+/);
  const program = words[0];
  const exact = `${toolName}:#${digest24(cmd.trim())}`;
  // An env assignment, a path or a quoted first word: what actually runs is not plainly this word.
  if (COMPOUND.test(cmd) || isDangerous(cmd) || /[=/'"]/.test(program)) return exact;
  const base = program.toLowerCase().replace(/\.exe$/, "");
  if (EXACT_ONLY.has(base)) return exact;
  if (SUBCOMMAND.has(base)) {
    const sub = words[1];
    // A flag before the action (`git -C dir push`) can change what the word means; only the plain form is scoped.
    if (sub?.startsWith("-") || /['"]/.test(sub ?? "")) return exact;
    return sub ? `${toolName}:${base} ${sub}` : `${toolName}:${base}`;
  }
  return `${toolName}:${program}`;
}

/**
 * The approval matrix from BUILD.md. `sessionKeys` are the thread's `session_allow` keys.
 * `toolPolicy` is the settings override for this tool: `deny` is absolute, `ask` always prompts,
 * `allow` skips the autonomy matrix; none of them lifts a hard deny.
 */
export function decide(
  tier: ToolTier,
  autonomy: Autonomy,
  toolName: string,
  input: unknown,
  sessionKeys: ReadonlySet<string>,
  toolPolicy?: PolicyDecision,
  rules: readonly AskRule[] = DEFAULT_ASK_RULES,
): PolicyDecision {
  const cmd = shellTextOf(input);
  if (cmd !== null && isHardDenied(cmd)) return "deny";
  if (toolPolicy === "deny" || toolPolicy === "ask" || toolPolicy === "allow") return toolPolicy;
  if (tier === "read") return "allow";
  // A drive, the OS or the home folder: asks at every level, and "Allow for this chat" never covers it.
  if (cmd !== null && protectedReason(cmd) !== null) return "ask";
  if (sessionKeys.has(sessionKey(toolName, tier, input))) return "allow";
  // The owner's own gates (commits, publishing...) ask at every level, until allowed for the chat.
  if (cmd !== null && ruleReason(cmd, rules) !== null) return "ask";
  switch (autonomy) {
    case "off":
      return "ask";
    case "low":
      return tier === "write" ? "allow" : "ask";
    case "medium":
      // A script in a language Apollo cannot screen (node, python) asks, unlike a plain command it can.
      if (tier === "exec" && cmd === null && scriptOf(input)) return "ask";
      return tier === "write" || cmd === null || !isDangerous(cmd) ? "allow" : "ask";
    case "high":
      // Full access: everything runs; only the protected deletes and the owner's gates above ask.
      return "allow";
  }
}
