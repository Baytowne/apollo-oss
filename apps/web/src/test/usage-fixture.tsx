// Synthetic preview: account and balance labels are fixtures, no live RPC, keys or billing writes.
import { createRoot } from "react-dom/client";
import { AppContext } from "../context";
import { Store } from "../client/store";
import type { Call } from "../client/rpc";
import type { UsageReport } from "@apollo/protocol";
import { UsageDialog } from "../views/Usage";
import { UsageDialog as BeforeDialog } from "./fixtures/UsageBefore";
import { Settings } from "../views/Settings";
import "../styles.css";

const query = new URLSearchParams(location.search);
const scenario = query.get("state") ?? "mixed";
const connected = scenario === "empty" ? [] : [...["claude", "codex", "openrouter", "deepseek", "abliteration", "groq", "fal"], ...(query.has("x") ? ["grok", "cursor"] : [])];
const store = new Store(); store.patch({ connState: "open" });
const catalog = [
  { id: "deepseek", name: "DeepSeek", plan: false, hosts: [], models: 2 },
  { id: "abliteration", name: query.has("long") ? "Abliteration with a long organization and account name" : "Abliteration", plan: false, hosts: [], models: 2 },
  { id: "groq", name: "Groq", plan: false, hosts: [], models: 2 },
];
const makeReport = (id: string): UsageReport => ({
  provider: id, status: id === "groq" ? "unsupported" : id === "fal" ? "error" : "ok", account: id === "claude" ? "owner@example.test" : null, plan: id === "claude" ? "max" : id === "codex" ? "plus" : "pay-as-you-go",
  windows: id === "grok" ? [{ id: "week", label: "Weekly · shared with Cursor", usedFraction: .42, status: "ok", resetsAt: Date.now() + 259_200_000 }] : id === "claude" ? [{ id: "five_hour", label: "5 hour", usedFraction: .76, status: "ok", resetsAt: Date.now() + 7_200_000 }, { id: "week", label: "Weekly", usedFraction: .14, status: "ok", resetsAt: Date.now() + 259_200_000 }] : id === "codex" ? [{ id: "5h", label: "5 hour", usedFraction: .92, status: "ok", resetsAt: Date.now() + 1_800_000 }] : [],
  balance: id === "openrouter" ? { usd: 17.5, label: "$17.50 left" } : id === "deepseek" ? { label: "CNY 0.00 left" } : id === "abliteration" ? { label: "$12.4002 credits · $0.0312 used" } : null,
  fetchedAt: Date.now() - (scenario === "stale" ? 600_000 : 12_000), resets: [], error: id === "fal" ? "fal balance HTTP 503. Try again." : null,
});
const call = (async (method: string, params: Record<string, unknown> = {}) => {
  if (scenario === "loading" && method.endsWith("/usage")) return new Promise(() => {});
  if (method === "settings/get") return { settings: { disabledPlugins: [], defaultModel: null, defaultMode: "normal", defaultAutonomy: "low", toolPolicy: {}, memoryEnabled: true, disabledSkills: [], disabledRules: [], pluginSettings: {}, notificationsEnabled: true }, plugins: [], skills: [], rules: [], tools: [], mcpServers: [] };
  if (method === "models/list") return { models: [] };
  if (method.endsWith("/catalog/list")) return { providers: catalog };
  if (method.endsWith("/connections/list")) return { connections: [] };
  const id = params.provider as string ?? ({ "claude-agent": "claude", "codex-agent": "codex", "model-openrouter": "openrouter", "image-fal": "fal", "grok-agent": "grok", "cursor-agent": "cursor" }[method.split("/")[1]!] ?? method.split("/")[1]);
  if (method.endsWith("/auth/status")) return { phase: connected.includes(id!) ? "connected" : "signed_out", account: null, flow: null, message: null };
  if (method.endsWith("/usage")) return connected.includes(id!) ? makeReport(id!) : { ...makeReport(id!), windows: [], balance: null, error: "Not signed in." };
  if (method.endsWith("/key/status")) return { configured: false };
  throw new Error("Preview does not support " + method);
}) as Call;
const api = { call, store, openSettings: (section?: string) => { document.querySelector<HTMLElement>(`[data-section="${section}"]`)?.click(); } };
createRoot(document.getElementById("root")!).render(<AppContext value={api}>
  {query.has("before") ? <BeforeDialog onClose={() => {}} /> : query.has("dialog") ? <UsageDialog onClose={() => {}} /> : <Settings initialSection="usage" current={{ coreUrl: "ws://127.0.0.1:7345/rpc", token: null }} onClose={() => {}} onSaved={() => {}} />}
</AppContext>);

if (query.has("bottom")) setTimeout(() => { const panel = document.querySelector(".settings-panel, .usage-dialog-panel"); if (panel) panel.scrollTop = panel.scrollHeight; }, 600);
setTimeout(() => {
  const rows = [...document.querySelectorAll<HTMLElement>(".usage-account-row")];
  const metrics = { width: innerWidth, overflow: document.documentElement.scrollWidth > innerWidth, rowOverflow: rows.some(el => el.scrollWidth > el.clientWidth), controls: [...document.querySelectorAll<HTMLElement>(".usage-overview button")].filter(el => el.getClientRects().length).map(el => ({ text: el.textContent, height: el.getBoundingClientRect().height })), rows: rows.length };
  const meta = document.createElement("meta"); meta.name = "usage-layout"; meta.content = JSON.stringify(metrics); document.head.append(meta);
}, 900);
