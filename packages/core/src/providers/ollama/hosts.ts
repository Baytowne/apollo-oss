// Ollama servers this plugin talks to. The first is this computer's (`baseUrl`), whose models are `ollama/<name>`;
// any extra server from `settings.hosts` lists its models as `ollama/@<id>/<name>` (Ollama names never start with "@").

export const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
export const PROVIDER = "ollama";

export interface OllamaHost {
  /** "local" for this computer, else the settings id. */
  id: string;
  name: string;
  baseUrl: string;
  /** Runs on the computer this plugin runs on, so its memory budget can be read here. */
  local: boolean;
  /** Owner-given GPU budget for a remote host, in bytes; local hosts read theirs. */
  budgetBytes: number | null;
}

const HOST_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

function cleanUrl(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" && raw.trim() ? raw.trim() : fallback;
  const u = URL.canParse(s) ? new URL(s) : null;
  if (!u || (u.protocol !== "http:" && u.protocol !== "https:")) throw new Error(`Ollama baseUrl must be an http(s) URL, got ${JSON.stringify(s.slice(0, 80))}`);
  if (u.username || u.password) throw new Error("Ollama baseUrl must not contain credentials");
  return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
}

export function hostsFrom(settings: Record<string, unknown>): OllamaHost[] {
  const hosts: OllamaHost[] = [{ id: "local", name: "This Mac", baseUrl: cleanUrl(settings.baseUrl, DEFAULT_BASE_URL), local: true, budgetBytes: null }];
  if (process.platform !== "darwin") hosts[0]!.name = "This computer";
  for (const raw of Array.isArray(settings.hosts) ? settings.hosts : []) {
    if (!raw || typeof raw !== "object") continue;
    const h = raw as Record<string, unknown>;
    if (typeof h.id !== "string" || !HOST_ID.test(h.id) || h.id === "local" || hosts.some((x) => x.id === h.id)) continue;
    if (typeof h.baseUrl !== "string") continue;
    hosts.push({
      id: h.id,
      name: typeof h.name === "string" && h.name.trim() ? h.name.trim() : h.id,
      baseUrl: cleanUrl(h.baseUrl, ""),
      local: false,
      budgetBytes: typeof h.budgetMb === "number" && h.budgetMb > 0 ? Math.round(h.budgetMb * 1024 * 1024) : null,
    });
  }
  return hosts;
}

/** Apollo model id for an Ollama model on a host. */
export const modelId = (host: OllamaHost, name: string) => `${PROVIDER}/${host.id === "local" ? "" : `@${host.id}/`}${name}`;

/** The host and Ollama model name an Apollo model id names, or null. */
export function parseModelId(hosts: OllamaHost[], id: string): { host: OllamaHost; name: string } | null {
  if (!id.startsWith(`${PROVIDER}/`)) return null;
  const rest = id.slice(PROVIDER.length + 1);
  if (rest.startsWith("@")) {
    const cut = rest.indexOf("/");
    const host = cut > 1 ? hosts.find((h) => h.id === rest.slice(1, cut) && !h.local) : undefined;
    return host && rest.slice(cut + 1) ? { host, name: rest.slice(cut + 1) } : null;
  }
  return rest ? { host: hosts[0]!, name: rest } : null;
}
