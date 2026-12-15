import { useSyncExternalStore } from "react";
import type { ProviderAuthState } from "@apollo/protocol";

type Phase = ProviderAuthState["phase"];
type AuthFlow = NonNullable<ProviderAuthState["flow"]>;
export interface ProviderSpec {
  /** `ModelInfo.provider` of its models. */
  id: string;
  plugin: string;
  name: string;
  account: string;
  /** Who runs the sign-in page. */
  apiKey?: boolean;
  /** A plan accessed through a key, such as OpenCode Go. */
  subscription?: boolean;
  /** Signs in through another provider's card (OpenCode Go uses the OpenCode key); not listed on its own. */
  sharedWith?: string;
  /**
   * One bill, several sign-ins: the first entry is the card's own account, the rest sign in through it. The X Subscription
   * covers Grok and Cursor (x.ai/news/x-subscription), and each still has its own stored sign-in and usage report.
   */
  combined?: { id: string; plugin: string; name: string; hosts: string[]; note: string }[];
  /** Combined entry: whose usage report the row shows; the others are listed under it. */
  usageOf?: string;
  keyUrl?: string;
  params?: Record<string, string>;
  site: string;
  /** The only hosts a sign-in link may open. */
  hosts: string[];
  /** Read before signing out; only a second, explicit click signs out. */
  signOut: { title: string; body: string };
}
/** Account choices stay discoverable even before their plugin is connected. */
export const PROVIDERS: ProviderSpec[] = [
  {
    id: "claude",
    plugin: "claude-agent",
    name: "Claude",
    account: "Claude subscription",
    site: "Claude",
    hosts: ["claude.com", "claude.ai"],
    signOut: {
      title: "Sign out of Claude on this host?",
      body: "Apollo uses Claude Code's own sign-out. It revokes this host's Claude sign-in at Anthropic and deletes the saved sign-in that every Claude Code app on the host shares under the same user account, including the claude terminal app, editor extensions and other Claude Agent SDK apps. They all stay signed out until someone signs in again. Claude sign-ins on your other devices are not affected.",
    },
  },
  {
    id: "codex",
    plugin: "codex-agent",
    name: "ChatGPT",
    account: "ChatGPT subscription",
    site: "OpenAI",
    hosts: ["auth.openai.com", "chatgpt.com"],
    signOut: {
      title: "Sign out of ChatGPT in Apollo?",
      body: "This removes the ChatGPT sign-in that Apollo keeps for itself on this host. Other Codex and ChatGPT sign-ins on that computer are not affected. Chats on ChatGPT models stop until you sign in again.",
    },
  },
  {
    // One plan bills Grok, Cursor and X together with a shared model-usage pool (x.ai/news/x-subscription).
    id: "grok", plugin: "grok-agent", name: "X Subscription", site: "xAI",
    account: "Grok, Cursor and X on one plan",
    hosts: ["accounts.x.ai", "auth.x.ai", "cursor.com"],
    combined: [{ id: "cursor", plugin: "cursor-agent", name: "Cursor", hosts: ["cursor.com"], note: "Shares this plan's model usage. Models from other providers are billed separately at API list price." }],
    signOut: { title: "Sign out of the X Subscription in Apollo?", body: "This removes Apollo’s saved Grok sign-in. Sign out of Cursor separately below; the official Cursor CLI keeps its own sign-in, which other apps on this computer share. Your chats stay in Apollo." },
  },
  {
    id: "antigravity", plugin: "model-antigravity", name: "Antigravity", account: "Antigravity subscription · official Antigravity CLI", site: "Google", hosts: ["accounts.google.com"],
    signOut: { title: "Sign out of Antigravity?", body: "This signs out the Antigravity CLI on this computer, which other apps using it share (the Antigravity app keeps its own sign-in). Your chats stay in Apollo." },
  },
  {
    id: "openrouter", plugin: "model-openrouter", name: "OpenRouter", account: "API key · pay-as-you-go", site: "OpenRouter", hosts: ["openrouter.ai"], apiKey: true,
    keyUrl: "https://openrouter.ai/settings/keys",
    signOut: { title: "Remove your OpenRouter key?", body: "This removes the key saved in Apollo. It does not revoke the key at OpenRouter or remove your chats." },
  },
  {
    id: "opencode", plugin: "model-openrouter", params: { provider: "opencode" }, name: "OpenCode", account: "API key · pay-as-you-go and Go plan", site: "OpenCode", hosts: ["opencode.ai"], apiKey: true,
    keyUrl: "https://opencode.ai/auth",
    signOut: { title: "Remove your OpenCode key?", body: "This removes the key saved in Apollo. It does not revoke it at OpenCode or remove your chats." },
  },
  {
    id: "opencode-go", plugin: "model-openrouter", params: { provider: "opencode" }, name: "OpenCode Go", sharedWith: "opencode",
    account: "Go / Go Plus subscription · API key", site: "OpenCode", hosts: ["opencode.ai"], apiKey: true, subscription: true,
    keyUrl: "https://opencode.ai/auth",
    signOut: { title: "Remove your OpenCode Go key?", body: "This removes only Apollo’s OpenCode Go key. Your subscription, other provider connections and chats stay unchanged." },
  },
  {
    id: "fal", plugin: "image-fal", name: "fal", account: "Image & video generation · API key · pay-as-you-go", site: "fal", hosts: ["fal.ai"], apiKey: true,
    keyUrl: "https://fal.ai/dashboard/keys",
    signOut: { title: "Remove your fal key?", body: "This removes the key saved in Apollo. It does not revoke the key at fal or remove generated media." },
  },
];
export const PHASE: Record<Phase, { label: string; dot: string }> = {
  signed_out: { label: "Not signed in", dot: "unknown" },
  pending: { label: "Signing in", dot: "pending" },
  connected: { label: "Connected", dot: "ok" },
  needs_reauth: { label: "Sign-in expired", dot: "pending" },
  unavailable: { label: "Unavailable", dot: "unknown" },
  error: { label: "Sign-in failed", dot: "error" },
};
const str = (v: unknown) => (typeof v === "string" ? v : null);
const optionalText = (v: unknown) => v === undefined || v === null || typeof v === "string";

/** A plugin's auth answer, checked field by field and copied: anything malformed is an error, never a guessed state. */
export function authState(v: unknown): ProviderAuthState {
  const bad = new Error("The provider sent a sign-in status Apollo could not read.");
  if (typeof v !== "object" || v === null || !("phase" in v) || typeof v.phase !== "string" || !Object.hasOwn(PHASE, v.phase)) throw bad;
  // Checked against PHASE just above.
  const out: ProviderAuthState = { phase: v.phase as Phase, account: null, flow: null, message: null };
  if ("message" in v && v.message != null) {
    if (typeof v.message !== "string") throw bad;
    out.message = v.message;
  }
  if ("account" in v && v.account != null) {
    const a = v.account;
    if (typeof a !== "object") throw bad;
    const label = "label" in a ? a.label : null;
    const plan = "plan" in a ? a.plan : null;
    if (!optionalText(label) || !optionalText(plan)) throw bad;
    out.account = { label: str(label), plan: str(plan) };
  }
  if ("flow" in v && v.flow != null) {
    const f = v.flow;
    if (typeof f !== "object" || !("id" in f) || typeof f.id !== "string" || !("url" in f) || typeof f.url !== "string") throw bad;
    if (!("mode" in f) || (f.mode !== "device" && f.mode !== "code") || !("expiresAt" in f) || typeof f.expiresAt !== "number" || !Number.isFinite(f.expiresAt)) throw bad;
    const userCode = "userCode" in f ? f.userCode : null;
    if (!optionalText(userCode)) throw bad;
    out.flow = { id: f.id, url: f.url, mode: f.mode, userCode: str(userCode), expiresAt: f.expiresAt };
  }
  return out;
}

export const COMPATIBLE: ProviderSpec = {
  id: "openai-compatible", plugin: "model-openrouter", name: "Your model server", account: "OpenAI-compatible endpoint", site: "Your provider", hosts: [], apiKey: true, params: { provider: "openai-compatible" },
  signOut: { title: "Remove this server’s key?", body: "Only Apollo’s saved key is removed. The server address and your chats stay." },
};


/** One entry of model-openrouter's API-key catalog, as `catalog/list` answers it. */
export interface CatalogEntry { id: string; name: string; plan: boolean; keyUrl: string | null; hosts: string[]; models: number }

let catalog: ProviderSpec[] = [];
const listeners = new Set<() => void>();

/** The catalog providers Settings lists after the built-in ones; empty until the core answers. */
export function catalogProviders(): ProviderSpec[] { return catalog; }
/** Every provider Apollo knows, built-in first. */
export function allProviders(): ProviderSpec[] { return [...PROVIDERS, ...catalog, COMPATIBLE]; }

/** Providers listed under a combined card instead of on their own: they sign in and report usage through it. */
export const COMBINED = new Set(PROVIDERS.flatMap((p) => p.combined?.map((c) => c.id) ?? []));
export function onCatalogChange(listener: () => void): () => void { listeners.add(listener); return () => void listeners.delete(listener); }

/** Reads the catalog from its plugin; malformed rows are dropped, never guessed. */
export function setCatalog(raw: unknown): ProviderSpec[] {
  const rows = typeof raw === "object" && raw !== null && "providers" in raw && Array.isArray(raw.providers) ? raw.providers as unknown[] : [];
  catalog = rows.flatMap((r): ProviderSpec[] => {
    if (typeof r !== "object" || r === null) return [];
    const c = r as Partial<CatalogEntry>;
    if (typeof c.id !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/.test(c.id) || typeof c.name !== "string" || PROVIDERS.some((p) => p.id === c.id)) return [];
    const keyUrl = typeof c.keyUrl === "string" && /^https:\/\//.test(c.keyUrl) ? c.keyUrl : undefined;
    const hosts = Array.isArray(c.hosts) ? c.hosts.filter((h): h is string => typeof h === "string") : [];
    const name = c.name.slice(0, 80);
    return [{
      id: c.id, plugin: "model-openrouter", params: { provider: c.id }, name, apiKey: true, subscription: c.plan === true,
      account: `${c.plan === true ? "Plan · API key" : "API key · pay-as-you-go"}${typeof c.models === "number" ? ` · ${c.models} models` : ""}`,
      site: name, hosts, ...(keyUrl ? { keyUrl } : {}),
      signOut: { title: `Remove your ${name} key?`, body: `This removes only the key saved in Apollo. It does not revoke it at ${name} or remove your chats.` },
    }];
  });
  for (const listener of listeners) listener();
  return catalog;
}

/** The catalog providers, re-rendering when the core's answer arrives. */
export function useCatalogProviders(): ProviderSpec[] { return useSyncExternalStore(onCatalogChange, catalogProviders); }
