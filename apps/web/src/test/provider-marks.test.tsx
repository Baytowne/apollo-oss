// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { HarnessSettings, ModelInfo, ProviderLogo, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer } from "../views/Composer";
import { Settings } from "../views/Settings";
import { ProviderMark, loadLogos, monogram, nameHash } from "../views/providerMarks";
import { matchScore, parseQuery, priceLabel, modelFacts } from "../views/modelSearch";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function render(node: React.ReactNode, call: Call, store = new Store()) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{node}</AppContext>));
  await flush();
  return el;
}

it("monograms are stable and shared with iOS: same letter, same hue for the same name", () => {
  // The iOS test (test-provider-marks-headless.py) checks these exact values.
  expect(nameHash("UncensoredLLM")).toBe(1150239088);
  expect(monogram("UncensoredLLM")).toEqual({ letter: "U", hue: 208 });
  expect(monogram("  refuseless ")).toEqual(monogram("Refuseless"));
  expect(monogram("Refuseless").letter).toBe("R");
  expect(monogram("—").letter).toBe("?");
});

it("draws the bundled mark, then the core's glyph or image, else a monogram; unsafe glyphs never render", async () => {
  const logos: ProviderLogo[] = [
    { provider: "groq", source: "models.dev", version: "1", glyph: { viewBox: [0, 0, 24, 24], paths: [{ d: "M0 0L24 24Z", fill: "currentColor" }] } },
    { provider: "custom-a", source: "favicon", version: "2", image: { mimeType: "image/png", dataBase64: "iVBORw0KGgo=" } },
    { provider: "custom-evil", source: "favicon", version: "3", glyph: { viewBox: [0, 0, 1, 1], paths: [{ d: "M0 0\" onload=\"alert(1)", fill: "url(https://evil.test)" }] } },
  ];
  const call = (async (method: string) => method === "providers/logos" ? { logos } : {}) as Call;
  await loadLogos(call, ["groq", "custom-a", "custom-evil", "custom-none", "claude"]);
  const el = await render(<>
    <ProviderMark provider="claude" name="Claude" />
    <ProviderMark provider="groq" name="Groq" />
    <ProviderMark provider="custom-a" name="Abliteration" />
    <ProviderMark provider="custom-evil" name="Evil" />
    <ProviderMark provider="custom-none" name="Refuseless" />
  </>, call);
  const marks = [...el.querySelectorAll(".provider-mark")];
  expect(marks[0]!.querySelector("svg")).not.toBeNull();
  expect(marks[1]!.querySelector("path")!.getAttribute("d")).toBe("M0 0L24 24Z");
  expect(marks[2]!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
  expect(marks[3]!.className).toContain("is-monogram");
  expect(el.innerHTML).not.toContain("evil");
  expect(marks[4]!.textContent).toBe("R");
});

it("parses tags and ranks label starts first", () => {
  const q = parseQuery("vision 1M opus");
  expect(q).toMatchObject({ text: "opus", tags: ["vision"], minContext: 970_000 });
  const opus: ModelInfo = { id: "claude/opus", provider: "claude", contextWindow: 1_000_000, displayName: "Opus 5.5", inputModalities: ["text", "image"] };
  expect(matchScore(opus, "Opus 5.5", "", "Claude", q)).toBe(5);
  expect(matchScore({ ...opus, contextWindow: 200_000 }, "Opus 5.5", "", "Claude", q)).toBe(0);
  expect(matchScore({ ...opus, inputModalities: ["text"] }, "Opus 5.5", "", "Claude", q)).toBe(0);
  const free: ModelInfo = { id: "custom-1/m", provider: "custom-1", contextWindow: null, catalog_v1: { provider: "x", inputPerMTok: 0, outputPerMTok: 0 } };
  expect(matchScore(free, "m", "", "X", parseQuery("free"))).toBe(1);
  expect(priceLabel(modelFacts({ ...free, catalog_v1: { provider: "x", inputPerMTok: 3, outputPerMTok: 15 } }))).toBe("$3 / $15 per 1M");
});

it("a typed search spans providers under logo headings, plans first, and shows catalog stats for keys only", async () => {
  const models: ModelInfo[] = [
    { id: "custom-u/llama-vision", provider: "custom-u", contextWindow: null, displayName: "UncensoredLLM · llama-vision", providerName: "UncensoredLLM" },
    { id: "custom-a/abliterated-model", provider: "custom-a", contextWindow: null, displayName: "Abliteration · abliterated-model", providerName: "Abliteration", catalog_v1: { provider: "abliteration-ai", name: "Abliterated Model", contextWindow: 150_000, inputPerMTok: 3, outputPerMTok: 3, vision: true, reasoning: true } },
    { id: "codex/gpt-6.1-sol", provider: "codex", contextWindow: 828_400, displayName: "GPT-6.1 Sol", inputModalities: ["text", "image"], catalog_v1: { provider: "openai", inputPerMTok: 5, outputPerMTok: 30 } },
    { id: "groq/llama-3.1-8b", provider: "groq", contextWindow: 131_072, displayName: "Llama 3.1 8B", inputModalities: ["text"] },
  ];
  const store = new Store();
  store.patch({ models, defaultModel: null });
  const thread: Thread = { id: "t1", title: "", projectRoot: null, projectLabel: null, connectionId: "local", model: "groq/llama-3.1-8b", mode: "normal", autonomy: "low", status: "idle", createdAt: "", updatedAt: "", usage: null };
  const el = await render(<Composer thread={thread} />, (async () => ({})) as Call, store);
  await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Model"]')!.click());
  const search = el.querySelector<HTMLInputElement>(".picker-search")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "vision"); search.dispatchEvent(new Event("input", { bubbles: true })); });
  const groups = [...el.querySelectorAll('[role="group"]')];
  expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["ChatGPT subscription", "Abliteration", "UncensoredLLM"]);
  expect(groups.every((g) => g.querySelector(".picker-group-head .provider-mark"))).toBe(true);
  const rows = [...el.querySelectorAll('[role="option"]')];
  expect(rows.map((r) => r.querySelector("span")!.textContent)).toEqual(["GPT-6.1 Sol", "Abliterated Model", "llama-vision"]);
  // A plan shows no list price; a key shows the catalog's context and price, with reasoning and vision marks.
  expect(rows[0]!.querySelector("small")!.textContent).toBe("828K context");
  expect(rows[1]!.querySelector("small")!.textContent).toBe("150K context · $3 / $3 per 1M");
  expect([...rows[1]!.querySelectorAll(".cap")].map((c) => c.getAttribute("aria-label"))).toEqual(["Reasoning", "Vision"]);
  expect(el.querySelector(".sheet-provider")!.hasAttribute("hidden")).toBe(true);
  // Keyboard: down then Enter picks across groups.
  await act(async () => { search.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
  expect(rows[1]!.className).toBe("active");
});

it("a custom API's edit form changes its logo through the core and resets it to automatic", async () => {
  const calls: { method: string; params: any }[] = [];
  const settings: HarnessSettings = { defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true };
  const plugins = [{ id: "model-litellm", state: "active", version: "0.1.0", permissions: [], panels: [], error: null, settingsSchema: null }];
  const own: ProviderLogo = { provider: "custom-r", source: "custom", version: "9", image: { mimeType: "image/png", dataBase64: "iVBORw0KGgo=" } };
  const call = (async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "settings/get") return { settings, plugins, tools: [], skills: [], rules: [], mcpServers: [] };
    if (method === "models/list") return { models: [], default: null };
    if (method.endsWith("connections/list")) return { connections: [{ id: "custom-r", name: "Refuseless", baseUrl: "https://api.refuseless.test/v1", hasKey: true, modelIds: [], format: "openai-chat-completions", modelPrefix: "custom-r/" }] };
    if (method === "providers/logos") return { logos: [] };
    if (method === "providers/logo/set") return { logo: own };
    if (method === "providers/logo/reset") return { logo: null };
    if (method.endsWith("/key/status")) return { configured: false };
    throw new Error("unknown rpc: " + method);
  }) as Call;
  const store = new Store();
  store.patch({ connState: "open", models: [], modelsLoaded: true });
  const el = await render(<Settings current={{ coreUrl: "ws://localhost:7345/rpc", token: null }} onSaved={() => {}} onClose={() => {}} />, call, store);
  await flush();
  expect(el.querySelector(".custom-api-row .provider-mark")!.textContent).toBe("R");
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Edit Refuseless")!.click());
  const input = el.querySelector<HTMLInputElement>('.custom-api-logo input[type="file"]')!;
  const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "logo.png", { type: "image/png" });
  Object.defineProperty(input, "files", { value: [file] });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await flush();
  expect(calls.find((c) => c.method === "providers/logo/set")!.params).toEqual({ provider: "custom-r", mimeType: "image/png", dataBase64: "iVBORw==" });
  expect(el.querySelector(".custom-api-logo img")).not.toBeNull();
  await act(async () => [...el.querySelectorAll("button")].find((b) => b.textContent === "Use automatic logo")!.click());
  await flush();
  expect(calls.at(-1)).toEqual({ method: "providers/logo/reset", params: { provider: "custom-r" } });
  expect(el.querySelector(".custom-api-logo .provider-mark")!.textContent).toBe("R");
});
