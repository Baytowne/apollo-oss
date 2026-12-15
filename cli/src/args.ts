// Command-line flags, named as omp names them.
export interface Args {
  /** `apollo login` / `apollo logout`: the sign-in, then exit; `apollo update`: update this install, then exit. */
  command: "login" | "logout" | "update" | null;
  /** `apollo update --rollback`: point `current` back at the previous version. */
  rollback: boolean;
  prompt: string | null;
  print: boolean;
  continue: boolean;
  resume: string | true | null;
  core: string | null;
  model: string | null;
  cwd: string | null;
  home: string | null;
  version: boolean;
  help: boolean;
}

export class UsageError extends Error {}

const takesValue = new Set(["--core", "--model", "--cwd", "--home"]);

export function parseArgs(argv: string[]): Args {
  const a: Args = { command: null, rollback: false, prompt: null, print: false, continue: false, resume: null, core: null, model: null, cwd: null, home: null, version: false, help: false };
  const positional: string[] = [];
  let start = 0;
  if (argv[0] === "login" || argv[0] === "logout" || argv[0] === "update") {
    a.command = argv[0];
    start = 1;
  }
  for (let i = start; i < argv.length; i++) {
    let arg = argv[i]!;
    let inline: string | undefined;
    if (arg.startsWith("--") && arg.includes("=")) {
      inline = arg.slice(arg.indexOf("=") + 1);
      arg = arg.slice(0, arg.indexOf("="));
    }
    const next = () => {
      if (inline !== undefined) return inline;
      const v = argv[++i];
      if (v === undefined) throw new UsageError(`${arg} needs a value`);
      return v;
    };
    switch (arg) {
      case "-h":
      case "--help": a.help = true; break;
      case "-v":
      case "--version": a.version = true; break;
      case "-c":
      case "--continue": a.continue = true; break;
      case "--rollback":
        if (a.command !== "update") throw new UsageError("--rollback goes with apollo update");
        a.rollback = true;
        break;
      case "-r":
      case "--resume": {
        const v = inline ?? argv[i + 1];
        // An id prefix is one word; anything with spaces is the prompt.
        if (v !== undefined && !v.startsWith("-") && !/\s/.test(v)) {
          a.resume = v;
          if (inline === undefined) i++;
        } else a.resume = true;
        break;
      }
      case "-p":
      case "--print": {
        a.print = true;
        const v = inline ?? argv[i + 1];
        if (v !== undefined && !v.startsWith("-")) {
          a.prompt = v;
          if (inline === undefined) i++;
        }
        break;
      }
      default:
        if (takesValue.has(arg)) {
          const v = next();
          if (arg === "--core") a.core = v;
          else if (arg === "--model") a.model = v;
          else if (arg === "--cwd") a.cwd = v;
          else a.home = v;
        } else if (arg.startsWith("-") && arg !== "-") throw new UsageError(`unknown flag ${arg}`);
        else positional.push(arg);
    }
  }
  if (positional.length) a.prompt = a.prompt ? `${a.prompt} ${positional.join(" ")}` : positional.join(" ");
  if (a.command && (a.prompt || a.print || a.continue || a.resume)) throw new UsageError(`apollo ${a.command} takes only --core and --home`);
  if (a.command === "update" && (a.core || a.home || a.model || a.cwd)) throw new UsageError("apollo update takes only --rollback");
  return a;
}

export const HELP = `apollo: a terminal client for Apollo

Usage
  apollo                       open a chat in this folder, on the Apollo this computer already uses
  apollo "prompt"              open and send a prompt
  apollo -c, --continue        continue the latest chat for this folder
  apollo -r, --resume [id]     resume a chat (picker, or by id prefix)
  apollo -p, --print "prompt"  no screen: stream the reply to stdout and exit
  apollo login [--core <url>]  sign in with the core's account sign-in (Bay ID) in the browser
  apollo logout [--core <url>] revoke and forget that sign-in
  apollo update [--rollback]   install the latest release from bayuniverse.com (or go back to the previous one)

Options
  --core <url>    use the Apollo on another computer (host:port); signs in with its account sign-in when it
                  offers one, else asks for its token; either is kept in the OS credential store
  --model <name>  model for this chat (fuzzy)
  --cwd <dir>     project folder (default: the current directory)
  --home <dir>    Apollo home for this computer's own engine (default: ~/.apollo, or APOLLO_HOME)
  -v, --version   print the version
  -h, --help      this help

Print mode exits 0 when the reply completes, 1 when the turn fails, 2 on bad usage,
3 when the agent needs an approval or an answer it cannot get, 130 when interrupted.

With no --core, apollo finds Apollo itself: the one the desktop app on this computer is
connected to when that runs on another computer, else the engine already running here, else
it starts the engine this install carries (APOLLO_CORE_BIN and APOLLO_NODE override it).
--home or APOLLO_HOME always means this computer's own engine. Without --core, login and
logout use this install's Bay ID sign-in, which downloads updates and brings the models
shared with your account into a core apollo started. apollo checks for an update at most
once a day when the screen opens.`;
