// Remote core tokens live in the OS credential store (Bun.secrets), keyed by the core URL. APOLLO_CLI_SECRET_SERVICE names
// another service (as auth.ts's sign-in store does), so tests and captures never touch the real entries.
const service = (): string => process.env.APOLLO_CLI_SECRET_SERVICE || "apollo-cli";

export async function getToken(url: string): Promise<string | null> {
  try {
    return (await Bun.secrets.get({ service: service(), name: url })) ?? null;
  } catch {
    return null;
  }
}

export async function setToken(url: string, token: string): Promise<void> {
  await Bun.secrets.set({ service: service(), name: url, value: token });
}

export async function deleteToken(url: string): Promise<void> {
  try {
    await Bun.secrets.delete({ service: service(), name: url });
  } catch {
    /* nothing stored */
  }
}

/** Read a line from the terminal without echoing it (one `*` per character). Before the TUI starts only. */
export async function promptSecret(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) throw new Error("a token is needed and stdin is not a terminal");
  process.stderr.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    return await new Promise<string>((done, fail) => {
      const onData = (chunk: Buffer) => {
        for (const ch of chunk.toString("utf8")) {
          if (ch === "\r" || ch === "\n") {
            stdin.off("data", onData);
            process.stderr.write("\n");
            return done(value);
          }
          if (ch === "\u0003") {
            stdin.off("data", onData);
            process.stderr.write("\n");
            return fail(new Error("cancelled"));
          }
          if (ch === "\u007f" || ch === "\b") {
            if (value) {
              value = value.slice(0, -1);
              process.stderr.write("\b \b");
            }
          } else if (ch >= " ") {
            value += ch;
            process.stderr.write("*");
          }
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
  }
}

/** `wss://host:8443` -> `wss://host:8443/rpc`; a bare host gets wss. */
export function normalizeCoreUrl(input: string): string {
  let url = input.trim();
  if (!/^wss?:\/\//i.test(url)) url = /^(localhost|127\.|\[::1\])/.test(url) ? `ws://${url}` : `wss://${url}`;
  const parsed = new URL(url);
  if (parsed.pathname === "/" || parsed.pathname === "") parsed.pathname = "/rpc";
  return parsed.toString();
}
