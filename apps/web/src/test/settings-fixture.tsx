// Synthetic Settings preview only. No core connection, credentials or live writes.
import { createRoot } from "react-dom/client";
import { AppContext } from "../context";
import { Store } from "../client/store";
import type { Call } from "../client/rpc";
import type { HarnessSettings, ModelInfo } from "@apollo/protocol";
import { Settings, type SettingsSection } from "../views/Settings";
import "../styles.css";
const store = new Store();
const models: ModelInfo[] = [
  { id: "codex/gpt-5", provider: "codex", contextWindow: 400000 },
  { id: "codex/gpt-5-mini", provider: "codex", contextWindow: 200000 },
  { id: "codex/gpt-6-astra", provider: "codex", contextWindow: 828400 },
  { id: "claude/sonnet", provider: "claude", contextWindow: 200000 },
  { id: "claude/opus", provider: "claude", contextWindow: 200000 },
  { id: "claude/haiku", provider: "claude", contextWindow: 200000 },
];
const live = Object.values(import.meta.glob<{ default: { models: ModelInfo[]; report: unknown } }>("./fixtures/local-models-live.json", { eager: true }))[0]?.default;
const sampleHost = { id: "local", name: "This Mac", baseUrl: "http://127.0.0.1:11434", reachable: true, error: null, budgetBytes: 22.9e9, budgetSource: "default 2/3 of RAM", totalRamBytes: 34.4e9, loadedBytes: 0 };
const localReport = live?.report ?? { host: sampleHost, hosts: [sampleHost], models: [] };
models.push(...(live?.models ?? [{ id: "ollama/sample:8b", provider: "ollama", contextWindow: 32768 }]));
store.patch({ connState: "open", models, defaultModel: models[0].id, modelsLoaded: true });
let settings: HarnessSettings = { defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], disabledPlugins: [], pluginSettings: {}, notificationsEnabled: true, compactionThreshold_v1: 0.5, compactionKeepRecent_v1: 20000, compactionIdle_v1: true, modelRoles_v1: [
  { name: "fast_scout", description: "Searching, reading files and summarising.", model: "codex/gpt-5", thinking: "low" },
  { name: "fast_work", description: "Mechanical edits, renames and small fixes.", model: null, thinking: "auto" },
  { name: "builder", description: "Implementing features and multi-file changes.", model: "claude/sonnet", thinking: "auto", fallbacks: [{ model: "codex/gpt-5", thinking: "auto" }] },
  { name: "review_model", description: "Code review, verification and finding bugs.", model: null, thinking: "auto" },
] };
const plugins = ["claude-agent", "codex-agent", "cursor-agent", "model-litellm", "model-ollama", "mcp-bridge"].map(id => ({ id, version: "0.1.0", state: "active", error: null, panels: [], permissions: [], settingsSchema: null }));
const call = (async (method: string, params: { patch: Partial<HarnessSettings> }) => {
  if (method === "settings/get") return { settings, plugins, tools: [], skills: [], rules: [], mcpServers: [] };
  if (method === "settings/update") { settings = { ...settings, ...params.patch }; return { settings, plugins }; }
  if (method === "plugin/model-litellm/connections/list") return { connections: [{ id: "custom-11111111-1111-4111-8111-111111111111", name: "Local server", baseUrl: "http://localhost:1234/v1", modelIds: ["my-model"], hasKey: false, format: "openai-chat-completions", modelPrefix: "custom-11111111-1111-4111-8111-111111111111/" }] };
  if (method === "models/list") return { models, default: models[0].id };
  // The Local card: a capture of the model-ollama plugin's real report when one was saved beside the fixtures, else a sample.
  if (method === "plugin/model-ollama/local/models") return localReport;
  // Synthetic usage so the cards' limit rows are visible in a preview; never real account data.
  if (method.endsWith("/usage")) {
    const provider = method.split("/")[1] === "codex-agent" ? "codex" : method.split("/")[1] === "claude-agent" ? "claude" : "other";
    const now = Date.now();
    if (provider === "codex") return { provider, account: null, plan: "prolite", windows: [{ id: "week", label: "7 day", usedFraction: 1, status: "exhausted", resetsAt: now + 5 * 86400000 }], resets: [], balance: null, fetchedAt: now, error: null };
    if (provider === "claude") return { provider, account: null, plan: "max", windows: [{ id: "5h", label: "5 hour", usedFraction: .76, status: "ok", resetsAt: now + 7200000 }, { id: "week", label: "Weekly", usedFraction: .14, status: "ok", resetsAt: now + 3 * 86400000 }], resets: [], balance: null, fetchedAt: now, error: null };
    return { provider, account: null, plan: null, windows: [], resets: [], balance: null, fetchedAt: now, error: null };
  }
  // ?design=pending shows the Claude chats Claude Design sign-in waiting for a pasted code.
  if (method === "plugin/claude-agent/design/status") return new URLSearchParams(location.search).get("design") === "pending"
    ? { phase: "pending", account: null, flow: { id: "fixture", url: "https://claude.ai/oauth/authorize?state=fixture", mode: "code", userCode: null, expiresAt: Date.now() + 600_000 }, message: null }
    : { phase: "connected", account: { label: "owner@example.test", plan: null }, flow: null, message: null };
  // ?x shows the combined X Subscription card: Grok signed in, Cursor not yet.
  const x = new URLSearchParams(location.search).has("x");
  if (method.endsWith("/auth/status")) return { phase: method.includes("codex") || (x && method.includes("grok-agent")) ? "connected" : "signed_out", account: method.includes("codex") ? { label: "owner@example.test", plan: "ChatGPT Pro" } : x && method.includes("grok-agent") ? { label: "owner@example.test", plan: "premium" } : null, flow: null, message: null };
  if (method.endsWith("/key/status")) return { configured: false };
  throw new Error("Preview does not support " + method);
}) as Call;
// ?scroll=N scrolls the settings page down for a screenshot of a lower section.
if (!location.search.includes("scroll=") ) {}
createRoot(document.getElementById("root")!).render(<AppContext value={{ store, call, openSettings: () => {} }}><Settings current={{ coreUrl: "ws://127.0.0.1:7345/rpc", token: null }} initialSection={(new URLSearchParams(location.search).get("section") ?? "providers") as SettingsSection} onSaved={() => {}} onClose={() => {}} /></AppContext>);

if (new URLSearchParams(location.search).has("bottom")) setTimeout(() => { const panel = document.querySelector(".settings-panel")!; panel.scrollTop = panel.scrollHeight; }, 750);

// ?card=claude-design scrolls that provider card to the top of the panel.
const cardId = new URLSearchParams(location.search).get("card");
if (cardId) setTimeout(() => document.getElementById(`provider-${cardId}`)?.closest(".provider-card")?.scrollIntoView({ block: "start" }), 600);

if (new URLSearchParams(location.search).has("addApi")) setTimeout(() => {
  [...document.querySelectorAll("button")].find(b => b.textContent === "Add custom API")?.click();
}, 500);

setTimeout(() => {
  const panel = document.querySelector<HTMLElement>(".settings-panel")!;
  const controls = [...document.querySelectorAll<HTMLElement>(".settings-row button, .provider-actions button, .custom-apis button, .custom-api-form input")].filter(el => el.getClientRects().length);
  const metrics = { viewport: innerWidth, panelWidth: panel.clientWidth, panelScrollWidth: panel.scrollWidth, overflow: panel.scrollWidth > panel.clientWidth, sectionMenuVisible: !!document.querySelector<HTMLElement>(".settings-mobile-nav")!.getClientRects().length, minControlHeight: Math.min(...controls.map(el => el.getBoundingClientRect().height)) };
  const meta = document.createElement("meta"); meta.name = "settings-layout"; meta.content = JSON.stringify(metrics); document.head.append(meta);
  if (parent !== window) parent.postMessage(metrics, location.origin);
}, 800);

// The page scrolls inside .settings-page; ?scroll=<px> sets it after render for a full-length capture.
const wantScroll = Number(new URLSearchParams(location.search).get("scroll") ?? "0");
if (wantScroll) setTimeout(() => { const el = document.querySelector(".settings-page"); if (el) el.scrollTop = wantScroll; }, 600);
// ?expand=<selector> clicks every matching element first (disclosures, cards).
const expand = new URLSearchParams(location.search).get("expand");
if (expand) setTimeout(() => document.querySelectorAll<HTMLElement>(expand).forEach((e) => e.click()), 500);

// ?measure renders the computed widths, so a layout can be checked without a screenshot.
if (new URLSearchParams(location.search).has("measure")) {
  setTimeout(() => {
    const w = (sel: string) => Math.round((document.querySelector(sel) as HTMLElement | null)?.getBoundingClientRect().width ?? -1);
    const out = document.createElement("pre");
    out.id = "measure";
    const cs = getComputedStyle(document.querySelector(".settings-page")!);
    out.textContent = `maxw ${cs.maxWidth} | modal ${w(".modal")} panel ${w(".settings-panel")} page ${w(".settings-page")} layout ${w(".providers-layout")} main ${w(".providers-main")} grid ${w(".provider-grid")} card ${w(".provider-grid .provider-card")} rail ${w(".providers-rail")}`;
    document.body.append(out);
  }, 800);
}
