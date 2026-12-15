// Usage add-ons (manifest `contributes.usageFor`): a plugin may answer `usage` for another plugin's accounts. Clients
// (desktop/web, iPhone, older builds alike) keep calling `plugin/<owner>/usage` and `.../usage/accounts`; the core sends
// a served provider's `usage` to the add-on and marks that account supported. With no add-on, the owner plugin answers.
import type { PluginHandle, PluginManifest } from "@apollo/plugin-sdk";
import type { UsageAccount } from "@apollo/protocol";
import { isRecord } from "./guards.js";
import type { PluginRegistry } from "./plugins.js";

/**
 * The plugins whose usage `id` reads (`contributes.usageFor` keys), so it starts with the core's home and their app-saved
 * secrets; none for a plugin installed in-app (it never reads another plugin's keys).
 */
export function usageReaderTargets(manifests: readonly PluginManifest[], id: string, installedInApp: readonly string[]): string[] {
  if (installedInApp.includes(id)) return [];
  const usageFor = manifests.find((m) => m.id === id)?.contributes.usageFor;
  return usageFor && typeof usageFor === "object" ? Object.keys(usageFor).filter((t) => t !== id) : [];
}

/** The account a parameterless `usage` call means: the plugin's first provider (image-fal, which has none, is fal). */
export function defaultUsageProvider(handle: PluginHandle): string {
  const first = handle.manifest.contributes.providers?.[0];
  if (first) return first;
  if (handle.manifest.id === "image-fal") return "fal";
  return handle.manifest.id;
}

/** `plugin/<id>/usage`: the add-on serving the requested account, else the owning plugin itself. */
export function routedUsage(plugins: PluginRegistry, handle: PluginHandle, params: unknown): Promise<unknown> {
  const provider = isRecord(params) && typeof params.provider === "string" ? params.provider : defaultUsageProvider(handle);
  const reader = plugins.usageReader(handle.manifest.id, provider);
  if (reader) return reader.callRpc("usage", { provider, plugin: handle.manifest.id });
  return handle.callRpc("usage", params);
}

/** `plugin/<id>/usage/accounts`, with each account an add-on serves marked supported. Other answers pass through. */
export async function routedUsageAccounts(plugins: PluginRegistry, handle: PluginHandle, params: unknown = {}): Promise<unknown> {
  const res = await handle.callRpc("usage/accounts", params);
  const list: unknown = Array.isArray(res) ? res : isRecord(res) ? res.accounts : undefined;
  if (!Array.isArray(list)) return res;
  const mark = (a: unknown): unknown => {
    if (!isRecord(a) || typeof a.id !== "string") return a;
    const provider = isRecord(a.params) && typeof a.params.provider === "string" ? a.params.provider : a.id;
    return a.usage !== "supported" && plugins.usageReader(handle.manifest.id, provider) ? { ...a, usage: "supported" satisfies UsageAccount["usage"] } : a;
  };
  const accounts = list.map(mark);
  return Array.isArray(res) ? accounts : { ...(res as Record<string, unknown>), accounts };
}
