// The golden fixture for model-openrouter and model-litellm: one loopback server, home and settings, used to record the
// old spawned plugins (provider-golden-recorded.ts) and to check the built-ins against that recording. Deterministic
// except the port, which `norm` replaces with <base>.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHandle } from "@apollo/plugin-sdk";

export const CUSTOM_ID = "custom-0b7c3c5e-2f7a-4d55-9a49-5a8b8e0f6a11";
const MODELS: Record<string, unknown> = {
  "/or/api/v1/models": {
    data: [
      { id: "openai/gpt-tools", context_length: 400000, supported_parameters: ["tools", "reasoning"] },
      { id: "x/no-tools", supported_parameters: [] },
      { id: "google/vision", context_length: 1000, supported_parameters: ["tools"], architecture: { input_modalities: ["text", "image"] } },
    ],
  },
  "/compat/v1/models": { data: [{ id: "org/compat", context_length: 8192 }] },
  "/litellm/v1/models": { data: [{ id: "gpt-sol" }, { id: "omp-hidden" }, { id: "claude-opus" }] },
  "/custom/v1/models": { data: [{ id: "vendor/found" }] },
};
export const sha = (v: unknown): string => createHash("sha256").update(JSON.stringify(v)).digest("hex");

export type Fixture = Awaited<ReturnType<typeof goldenFixture>>;

/** The loopback APIs and a home with a key saved for OpenRouter and every catalog provider, and one custom API. */
export async function goldenFixture(catalogIds: string[], extraRoutes: Record<string, unknown> = {}) {
  const server = createServer((rq, res) => {
    const body = MODELS[rq.url ?? ""] ?? extraRoutes[rq.url ?? ""];
    if (body) return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  if (!address || typeof address !== "object") throw new Error("no port");
  const base = `http://127.0.0.1:${address.port}`;
  const home = mkdtempSync(join(tmpdir(), "apollo-golden-"));
  const or = join(home, "secrets", "model-openrouter");
  mkdirSync(or, { recursive: true });
  writeFileSync(join(or, "openrouter.key"), "sk-or-v1-golden-fixture-key\n");
  for (const id of catalogIds) writeFileSync(join(or, `${id}.key`), `golden-${id}-key-0000000000\n`);
  const ll = join(home, "secrets", "model-litellm");
  mkdirSync(ll, { recursive: true });
  writeFileSync(
    join(ll, "connections.json"),
    JSON.stringify({ version: 1, connections: [{ id: CUSTOM_ID, name: "Golden API", baseUrl: `${base}/custom/v1`, modelIds: ["manual/model"], apiKey: "sk-golden-custom" }] }),
  );
  const settings: Record<string, Record<string, unknown>> = {
    "model-openrouter": { baseUrl: `${base}/or/api/v1`, compatBaseUrl: `${base}/compat/v1`, compatName: "Golden compat", homeDir: home },
    "model-litellm": { baseUrl: `${base}/litellm/v1`, exclude: "omp", homeDir: home },
  };
  return {
    base,
    home,
    settings,
    env: { APOLLO_LITELLM_KEY: "sk-golden-litellm" } as Record<string, string | undefined>,
    norm: <T>(v: T): T => JSON.parse(JSON.stringify(v).replaceAll(base, "<base>")) as T,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((r) => server.close(() => r()));
    },
  };
}

type Handle = Pick<PluginHandle, "manifest" | "provider" | "callRpc">;

/** What the golden locks for both plugins. */
export async function recordGolden(fx: Fixture, get: (id: string) => Handle) {
  const or = get("model-openrouter");
  const ll = get("model-litellm");
  const orModels = await or.provider!.listModels();
  const byProvider: Record<string, typeof orModels> = {};
  for (const m of orModels) (byProvider[m.provider] ??= []).push(m);
  const status: Record<string, unknown> = {};
  for (const p of or.manifest.contributes.providers ?? []) status[p] = ((await or.callRpc("auth/status", { provider: p })) as { phase: string }).phase;
  const props = (h: Handle) => Object.keys((h.manifest.settingsSchema as { properties: object }).properties);
  return fx.norm({
    openrouter: {
      providers: or.manifest.contributes.providers,
      secretRefs: or.manifest.secretRefs,
      settings: props(or),
      modelCount: orModels.length,
      models: Object.fromEntries(Object.entries(byProvider).map(([p, ms]) => [p, { count: ms.length, first: ms[0]!.id, sha256: sha(ms) }])),
      openrouterModels: byProvider.openrouter,
      compatModels: byProvider["openai-compatible"],
      catalogList: sha(await or.callRpc("catalog/list", {})),
      usageAccounts: sha(await or.callRpc("usage/accounts", {})),
      authStatus: status,
    },
    litellm: {
      providers: ll.manifest.contributes.providers,
      secretRefs: ll.manifest.secretRefs,
      settings: props(ll),
      offByDefault: ll.manifest.offByDefault,
      models: await ll.provider!.listModels(),
      connections: await ll.callRpc("connections/list", {}),
      usageAccounts: await ll.callRpc("usage/accounts", {}),
      authStatus: await ll.callRpc("auth/status", {}),
    },
  });
}