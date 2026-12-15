import type { FallbackChain, ModelInfo, ThinkingLevel } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import { RpcError } from "./store.js";

const LEVELS: readonly string[] = ["auto", "none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
function invalid(message: string): never { throw new RpcError("invalid_params", message); }

/** Parse at the RPC boundary; never coerce or invent a fallback. */
export function parseFallbackChain(value: unknown): FallbackChain | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 5) invalid("fallbackChain_v1 must be an array with at most five entries");
  return value.map((entry: unknown) => {
    if (!isRecord(entry) || typeof entry.model !== "string" || !entry.model.trim()) invalid("each fallback needs a model");
    if (entry.thinking !== undefined && (typeof entry.thinking !== "string" || !LEVELS.includes(entry.thinking))) invalid("invalid fallback thinking level");
    return { model: entry.model, ...(entry.thinking === undefined ? {} : { thinking: entry.thinking as ThinkingLevel }) };
  });
}

export function validateModelSetting(setting: FallbackChain[number], models: readonly ModelInfo[]): void {
  const model = models.find(m => m.id === setting.model);
  if (!model) invalid(`model is not in the active provider catalog: ${setting.model}`);
  if (setting.thinking && setting.thinking !== "auto" && !model.thinkingLevels?.includes(setting.thinking))
    invalid(`${setting.model} does not offer thinking "${setting.thinking}"`);
  // Only reject a capability explicitly ruled out by the provider. Missing metadata remains unknown.
  if (model.inputModalities?.length && !model.inputModalities.includes("text")) invalid(`${setting.model} does not accept text input`);
}

export function validateFallbackChain(chain: FallbackChain | undefined, primary: string, models: readonly ModelInfo[]): void {
  const parsed = parseFallbackChain(chain);
  const seen = new Set([primary]);
  for (const entry of parsed ?? []) {
    if (seen.has(entry.model)) invalid(`duplicate fallback or primary model: ${entry.model}`);
    seen.add(entry.model);
    validateModelSetting(entry, models);
  }
}

/**
 * Whether the owner's next fallback may take over: any retry-safe failure, or the selected account being out of quota
 * (`usage_limit`), which a retry of the same model cannot fix but another account or provider can.
 */
export function fallbackEligibleFailure(message: string, retryable: boolean, code?: string): boolean {
  return code === "usage_limit" || retryableProviderFailure(message, retryable, code);
}

/** A provider's explicit retryable flag is necessary, but never overrides an owner/safety/configuration boundary. */
export function retryableProviderFailure(message: string, retryable: boolean, code?: string): boolean {
  return retryable === true && !code && !/\b(?:400|401|403|404|422|unauthenticated|unauthorized|forbidden|authentication|authorization|api[ _-]?key|credentials?|permission|approval|denied|cancelled|canceled|aborted|refusal|refused|safety|content[ _-]?filter|policy[ _-]?violation|bad[ _-]?request|invalid[ _-]?(?:request|argument|config|model)|expired[ _-]?token|does not exist|unsupported|not[ _-]?supported|not[ _-]?found|configuration)\b/i.test(message.replace(/[_-]+/g, " "));
}

/**
 * The visible switch notice. `code` is the failure's error code: `usage_limit` means the selected account is out of
 * plan usage or a provider's spend guard refused it (no existing balance it may use), not a transient failure.
 */
export function fallbackNotice(from: FallbackChain[number], to: FallbackChain[number], code?: string | null): string {
  const why = code === "usage_limit"
    ? "usage limit reached or refused by the spend guard (no plan allowance or usable existing balance) before any output or tool call."
    : "retryable provider failure before any output or tool call.";
  return `Provider fallback: ${from.model} (effort: ${from.thinking ?? "auto"}) → ${to.model} (effort: ${to.thinking ?? "auto"}); ${why}`;
}
