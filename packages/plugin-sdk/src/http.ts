// The one User-Agent Apollo's own HTTP clients send (the key-based and local model providers): an honest product name,
// its version and where it comes from. Sign-in plugins that must present a vendor client's own User-Agent keep theirs.
import { readFileSync } from "node:fs";

function sdkVersion(): string {
  try {
    const pkg: unknown = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    return typeof pkg === "object" && pkg !== null && "version" in pkg && typeof pkg.version === "string" && pkg.version ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** Apollo's version, the plugin SDK's package version (released together with the core). */
export const APOLLO_VERSION = sdkVersion();
export const APOLLO_USER_AGENT = `Apollo/${APOLLO_VERSION} (+https://bayuniverse.com/apollo)`;

const WRAPPED = Symbol.for("apollo.userAgentFetch");

/**
 * `fetchImpl` with `User-Agent: Apollo/<version> (+https://bayuniverse.com/apollo)` on every request, replacing any other
 * User-Agent. Plain header objects stay plain objects (other keys untouched), so callers and tests that read them keep
 * working. Wrapping an already wrapped fetch returns it unchanged.
 */
export function withUserAgent(fetchImpl: typeof fetch = globalThis.fetch): typeof fetch {
  if ((fetchImpl as unknown as Record<symbol, unknown>)[WRAPPED]) return fetchImpl;
  const wrapped = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const given = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    return fetchImpl(input, { ...init, headers: withAgentHeader(given) });
  }) as typeof fetch;
  (wrapped as unknown as Record<symbol, unknown>)[WRAPPED] = true;
  return wrapped;
}

type HeaderInit = NonNullable<RequestInit["headers"]>;

function withAgentHeader(given: HeaderInit | Headers | undefined): HeaderInit {
  if (given instanceof Headers) {
    const h = new Headers(given);
    h.set("user-agent", APOLLO_USER_AGENT);
    return h;
  }
  if (Array.isArray(given)) return [...given.filter(([k]) => k!.toLowerCase() !== "user-agent"), ["user-agent", APOLLO_USER_AGENT]] as [string, string][];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries((given ?? {}) as Record<string, string>)) if (k.toLowerCase() !== "user-agent") out[k] = v;
  out["user-agent"] = APOLLO_USER_AGENT;
  return out;
}
