// Model picker preview with the Local (Ollama) group. Uses src/test/fixtures/local-models-live.json when present (a
// capture of the model-ollama plugin's real listModels + local/models output), else a small made-up sample. No core.
// ?view=providers expands the provider select so its optgroups show in a screenshot (a native dropdown can't be captured);
// ?scroll=bottom scrolls the model list to its end.
import { createRoot } from "react-dom/client";
import type { ModelInfo } from "@apollo/protocol";
import { Composer } from "../views/Composer";
import { AppContext } from "../context";
import { Store } from "../client/store";
import type { LocalReport } from "../views/localModels";
import "../styles.css";

const live = Object.values(import.meta.glob<{ default: { models: ModelInfo[]; report: LocalReport } }>("./fixtures/local-models-live.json", { eager: true }))[0]?.default;
const host = { id: "local", name: "This Mac", reachable: true, error: null, budgetBytes: 22.9e9, budgetSource: "default 2/3 of RAM", totalRamBytes: 34.4e9, loadedBytes: 12.2e9 };
const sample: { models: ModelInfo[]; report: LocalReport } = {
  models: [{ id: "ollama/sample:8b", provider: "ollama", contextWindow: 32768, displayName: "sample:8b" }],
  report: { host, hosts: [host], models: [{ id: "ollama/sample:8b", host: "local", name: "sample:8b", family: "x", parameterSize: "8B", quantization: "Q4_K_M", sizeBytes: 5e9, contextLength: 32768, capabilities: ["completion", "tools"], loaded: null, speed: null, fit: { state: "fits", needBytes: 6e9, budgetBytes: 22.9e9, measured: false, unloads: [] } }] },
};
const data = live ?? sample;
const others: ModelInfo[] = [
  { id: "claude/opus", provider: "claude", contextWindow: 200000, displayName: "Opus 5.5" },
  { id: "codex/gpt-6-astra", provider: "codex", contextWindow: 828400, displayName: "GPT-6 Astra" },
  { id: "grok/grok-4.7", provider: "grok", contextWindow: 256000, displayName: "Grok 4.7" },
  { id: "openrouter/openai/gpt-5.6-sol", provider: "openrouter", contextWindow: 272000 },
  { id: "litellm/deepseek-flash", provider: "litellm", contextWindow: 128000 },
];
const first = data.models.find((m) => m.id === "ollama/flint-abliterated:12g") ?? data.models[0]!;
const now = new Date().toISOString();
const thread = { id: "t1", title: "Preview", projectRoot: null, projectLabel: null, connectionId: "c1", model: first.id, thinking: "auto" as const, mode: "normal" as const, autonomy: "low" as const, status: "idle" as const, createdAt: now, updatedAt: now, usage: null };
const store = new Store();
store.patch({ models: [...others, ...data.models] as never, defaultModel: null, connState: "open" } as never);
const call = (async (method: string) => (method === "plugin/model-ollama/local/models" ? data.report : {})) as never;
createRoot(document.getElementById("root")!).render(
  <AppContext value={{ call, store, openSettings: () => {} }}>
    <div style={{ padding: "24px", paddingTop: "720px", width: "640px", position: "relative" }}><Composer thread={thread as never} /></div>
  </AppContext>,
);
setTimeout(() => { (document.querySelector('[aria-label="Model"]') as HTMLButtonElement)?.click(); }, 400);
setTimeout(() => {
  const s = document.querySelector(".sheet-scrim") as HTMLElement | null;
  if (s) s.style.pointerEvents = "none";
  if (new URLSearchParams(location.search).get("view") === "providers") {
    const select = document.querySelector(".sheet-field select") as HTMLSelectElement | null;
    if (select) { select.size = select.options.length + select.querySelectorAll("optgroup").length; select.style.height = "auto"; }
  }
  // ?scroll=bottom shows the end of the model list (the largest models).
  if (new URLSearchParams(location.search).get("scroll") === "bottom") {
    const list = document.querySelector(".sheet .picker-options") as HTMLElement | null;
    if (list) list.scrollTop = list.scrollHeight;
  }
  document.body.dataset.ready = "1";
}, 900);
