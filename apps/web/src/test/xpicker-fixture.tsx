// Synthetic model picker preview: the X Subscription group as it now reads. Made-up models, no core.
import { createRoot } from "react-dom/client";
import { Composer } from "../views/Composer";
import { AppContext } from "../context";
import { Store } from "../client/store";
import "../styles.css";
const now = new Date().toISOString();
const thread = { id: "t1", title: "Preview", projectRoot: null, projectLabel: null, connectionId: "c1", model: "grok/grok-4.7", thinking: "auto" as const, mode: "normal" as const, autonomy: "low" as const, status: "idle" as const, createdAt: now, updatedAt: now, usage: null };
const models = [
  { id: "grok/grok-4.7", provider: "grok", contextWindow: 256000, displayName: "Grok 4.7" },
  { id: "grok/grok-4.1-fast", provider: "grok", contextWindow: 256000, displayName: "Grok 4.1 Fast" },
  { id: "cursor/gpt-5.6-sol[context=272k,reasoning=medium,fast=false]", provider: "cursor", contextWindow: null },
  { id: "cursor/composer-2.5[fast=true]", provider: "cursor", contextWindow: null },
  { id: "codex/gpt-6-astra", provider: "codex", contextWindow: 828400, displayName: "GPT-6 Astra" },
];
const store = new Store();
store.patch({ models: models as never, defaultModel: null });
const call = (async () => ({})) as never;
createRoot(document.getElementById("root")!).render(
  <AppContext value={{ call, store, openSettings: () => {} }}>
    <div style={{ padding: 24, width: 640 }}><Composer thread={thread as never} /></div>
  </AppContext>,
);
// Open once, after the store settles; the screenshot then shows the sheet instead of catching a toggle.
setTimeout(() => { (document.querySelector('[aria-label="Model"]') as HTMLButtonElement)?.click(); }, 400);
// Keep the sheet open for the capture: disable the outside-click scrim the fixture would otherwise close it with.
setTimeout(() => { const s = document.querySelector(".sheet-scrim") as HTMLElement | null; if (s) s.style.pointerEvents = "none"; }, 900);
