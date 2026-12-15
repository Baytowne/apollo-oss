// claude.ai artifacts a provider's own runtime acted on. Today that is Claude Code's built-in `Artifact` tool in Claude
// chats (plugins/claude-agent), which Claude Code runs itself; Apollo only records the finished call as a tool card.
// Shared by the provider (which fills it from Claude Code's structured result) and the clients (which fall back to
// the call's recorded input and output when a card carries no `artifact` field, as older cores record it).

/** Claude Code's built-in tool name. */
export const ARTIFACT_TOOL = "Artifact";

/** What a card shows about the artifact a call published, updated or read. */
export interface ProviderArtifact {
  /** The tool's action: `publish` (its default), `read`, `list`, `upload_asset`, `pin`, … */
  action: string;
  /**
   * The artifact's claude.ai link, normalized to https: `https://claude.ai/artifact/{id}` or
   * `https://claude.ai/code/artifact/{uuid}`. Only claude.ai links are ever kept; null when none is known (a list, or
   * a publish that was refused or returned no link).
   */
  url: string | null;
  title: string | null;
  /** The short name the agent gave this publish (`label`, at most 60 characters). */
  label: string | null;
  /** A publish that updated an existing artifact in place rather than creating one. */
  updated: boolean;
  /**
   * Claude Code refused the call: it needed an approval Claude Code could not ask for in Apollo (it runs under
   * `permissionMode: "dontAsk"`). Nothing was published or changed.
   */
  refused: boolean;
}

const LINK = /(?:https?:\/\/)?(?<![A-Za-z0-9.-])claude\.ai\/(?:code\/)?artifact\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}/i;
/** Claude Code's wording when it refused a call it could not ask about (permission denials, consent it needs). */
const REFUSAL = /has been denied|requires interactive approval|permission prompts are not available|needs (?:a|the) (?:consent surface|approval card)|nothing was published|was NOT performed/i;
const MAX_TITLE = 200;
const MAX_LABEL = 60;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max: number): string | null => {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t ? (t.length > max ? `${t.slice(0, max - 1)}…` : t) : null;
};

/** The first claude.ai artifact link in `value`, as an https URL; null for anything else (no other host is accepted). */
export function artifactLink(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const m = LINK.exec(value);
  if (!m) return null;
  const raw = /^https?:\/\//i.test(m[0]) ? m[0].replace(/^http:/i, "https:") : `https://${m[0]}`;
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" || u.hostname.toLowerCase() !== "claude.ai") return null;
    return `https://claude.ai${u.pathname}`;
  } catch {
    return null;
  }
}

/** Whether a failed or link-less result is Claude Code refusing the call rather than the call failing on its own. */
export function artifactRefusal(message: string | null | undefined): boolean {
  return !!message && REFUSAL.test(message);
}

export interface ArtifactCall {
  name: string;
  input: unknown;
  output: string | null;
  error: string | null;
  status?: string;
}

/**
 * The artifact an `Artifact` call acted on, or null for any other tool. `result` is Claude Code's structured output
 * (`tool_use_result`, the ArtifactOutput shape) when the provider has it; otherwise the link comes from the recorded
 * output text. A refused or failed call never yields a published link: at most the existing artifact it addressed.
 */
export function providerArtifact(call: ArtifactCall, result?: unknown): ProviderArtifact | null {
  if (call.name !== ARTIFACT_TOOL) return null;
  const input = isRecord(call.input) ? call.input : {};
  const action = typeof input.action === "string" && input.action.trim() ? input.action.trim() : "publish";
  const publish = action === "publish";
  const r = isRecord(result) ? result : null;
  const read = r && isRecord(r.read) ? r.read : null;
  const failed = call.status === "failed" || call.status === "denied";
  const said = [call.error, call.output].filter(Boolean).join("\n");
  const target = artifactLink(input.url);
  const returned = artifactLink(r?.url) ?? artifactLink(read?.url);
  // A completed publish with no link that says it was refused is a refusal too; a read's own content is never judged.
  const refused = failed ? artifactRefusal(said) : publish && !returned && !artifactLink(call.output) && artifactRefusal(said);
  const url = refused || failed ? target : publish ? (returned ?? artifactLink(call.output) ?? target) : (target ?? returned);
  return {
    action,
    url,
    title: text(r?.title, MAX_TITLE) ?? text(read?.title, MAX_TITLE) ?? (publish ? text(input.title, MAX_TITLE) : null),
    label: publish ? text(input.label, MAX_LABEL) : null,
    updated: publish && !refused && !failed && (r?.updated === true || (r?.updated === undefined && target !== null)),
    refused,
  };
}

/** Blocks a user message carries that are not the owner's words: recalled memory, notices, imported context. */
const NOT_OWNER = /<(assistant_context|system-notice|imported_context|memories)\b[^>]*>[\s\S]*?<\/\1>/gi;
const ASKS = /\b(?:publish(?:e[sd]|ing)?|artifacts?)\b/i;
/**
 * Whether the owner's own words in `text` ask for a publish or mention an artifact. Apollo offers Claude Code's
 * `Artifact` tool only on such a turn, the owner's choice: a publish uploads a file from the core host to the owner's
 * claude.ai with no approval card. Background blocks riding on the message are not consulted.
 */
export function ownerAsksToPublish(text: string | null | undefined): boolean {
  return !!text && ASKS.test(text.replace(NOT_OWNER, ""));
}