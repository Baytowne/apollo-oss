// Isolated visual fixture. Synthetic records only; no network connection to an Apollo core.
import { createRoot } from "react-dom/client";
import type { ModelRequestItem, Thread, ToolCallItem } from "@apollo/protocol";
import { AppContext } from "../context";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { Composer } from "../views/Composer";

import "../styles.css";

const store = new Store();
const longModel = new URLSearchParams(location.search).has("long-model");
const idle = new URLSearchParams(location.search).has("idle");
const project = "/Users/example/Workspace/customer-project/feature/technical-visibility";
const thread: Thread = { id: "fixture", title: "Execution visibility", projectRoot: project, projectLabel: "customer-project", connectionId: "fixture-local", model: "codex/primary", thinking: "high", mode: "normal", autonomy: "low", status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), usage: { modelId: "route/fallback", inputTokens: 188000, outputTokens: 240, contextWindow: 1000000, cacheReadTokens: 180000, costUsd: null }, fallbackChain_v1: [{ model: "route/fallback", thinking: "medium" }] };
const tool: ToolCallItem = { id: "fixture-tool", threadId: thread.id, turnId: "fixture-turn", kind: "tool_call", createdAt: thread.createdAt, toolCallId: "fixture-call", name: "read_file", title: "Read apps/web/src/views/Composer.tsx", tier: "read", status: "in_progress", input: { path: "apps/web/src/views/Composer.tsx", offset: 114, limit: 40 }, locations: ["apps/web/src/views/Composer.tsx"], content: [], output: Array.from({ length: 40 }, (_, i) => `${String(i + 114).padStart(6)}\tconst sourceLine${i} = "Actual fixture output";`).join("\n"), error: null, startedAt: thread.createdAt, endedAt: null };
const started = new Date(Date.now() - 8_000).toISOString();
const firstToken = new Date(Date.now() - 4_000).toISOString();
const request: ModelRequestItem = { id: "fixture-request", threadId: thread.id, turnId: "fixture-turn", kind: "model_request", model: "route/fallback", thinking: "medium", createdAt: started, startedAt: started, firstTokenAt: firstToken, endedAt: null, inputTokens: 188000, outputTokens: 240, cacheReadTokens: 180000, toolCalls: 1, error: null, contextWindow: 1000000 };
if (longModel) {
  thread.model = "openrouter/~deepseek/deepseek-flash-latest";
  thread.projectRoot = null;
  request.model = thread.model;
  request.thinking = "high";
  thread.usage = { ...thread.usage!, modelId: thread.model };
}
store.patch({ connState: "open", models: [{ id: thread.model, displayName: longModel ? "DeepSeek Flash Latest via OpenRouter" : "GPT Sol", provider: longModel ? "openrouter" : "codex", thinkingLevels: ["low", "medium", "high"], contextWindow: 400000 }, { id: "route/fallback", displayName: "GPT Astra", provider: "codex", thinkingLevels: ["low", "medium", "high"], contextWindow: 1000000 }], connections: [{ id: "fixture-local", name: "Mac development connection", kind: "local", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }] });
store.applySnapshot({ thread, items: [request, tool], turns: [{ id: "fixture-turn", threadId: thread.id, index: 0, status: "running", startedAt: thread.createdAt, endedAt: null, error: null }], pendingApprovals: [], pendingQuestions: [], seq: 1 });
if (idle) {
  thread.status = "idle";
  thread.todos = Array.from({ length: 4 }, (_, i) => ({ id: String(i), text: ["Inspect the composer", "Refine status details", "Verify responsive layout", "Build and test"][i], status: "done" as const }));
  request.endedAt = new Date(Date.parse(firstToken) + 4_800).toISOString();
  tool.status = "completed";
  const child: Thread = { ...thread, id: "child", title: "Review composer layout", parentThreadId: thread.id, lineageKind: "subagent" };
  store.setThreads([thread, child]);
  store.applySnapshot({ thread, items: [request, tool], turns: [], pendingApprovals: [], pendingQuestions: [], seq: 2 });
}
const call = (async (method: string, params: { threadId?: string }) => method === "thread/get" ? { thread: store.getState().threads[params.threadId!]!.thread, items: [], turns: [], pendingApprovals: [], pendingQuestions: [], seq: 1 } : method === "plugin/codex-agent/auth/status" ? { phase: "connected", account: { label: "designer@example.test", plan: "chatgpt_pro" } } : method === "thread/workspace" ? { repositoryRoot: "/Users/example/Workspace/customer-project", worktreePath: project, branch: "feature/desktop-visibility-and-fallback-settings", staged: 2, unstaged: 1, untracked: 0, pr: null } : { ok: true }) as Call;
function Fixture() {
  return <AppContext value={{ store, call, openSettings: () => {} }}>
    <style>{`body { overflow: auto; } #root { height: auto; } .fixture { margin: 24px; padding: 20px; border: 1px solid var(--line); } .fixture-wide { width: min(820px, calc(100vw - 48px)); } .fixture-narrow { width: 390px; } .fixture .composer { padding: 12px 0 0; } .fixture h1 { font-size: 18px; margin: 0 0 16px; } .fixture .fixture-tools { max-width: 780px; margin: 0 auto 20px; } .fixture-result { margin: 24px; white-space: pre-wrap; }`}</style>
    {[false, true].map(narrow => <section key={String(narrow)} className={`fixture ${narrow ? "fixture-narrow" : "fixture-wide"}`}>
      <h1>{narrow ? "Narrow web layout · 390px" : "Desktop layout · synthetic fixture"}</h1>

      <Composer thread={thread} />
    </section>)}
    <output className="fixture-result" id="layout-result" />
  </AppContext>;
}
createRoot(document.getElementById("root")!).render(<Fixture />);
setTimeout(() => {
  const result = [...document.querySelectorAll<HTMLElement>(".fixture")].map(section => ({
    layout: section.className,
    width: section.clientWidth,
    scrollWidth: section.scrollWidth,
    overflow: section.scrollWidth > section.clientWidth,
    statusWidth: section.querySelector<HTMLElement>(".status-line")?.clientWidth,
    selectorHeight: section.querySelector<HTMLElement>(".run-chip")?.clientHeight,
    modelLines: (() => { const el = section.querySelector<HTMLElement>(".chip-model")!; return { height: el.clientHeight, clipped: el.scrollWidth > el.clientWidth }; })(),
    sendVisible: (() => { const el = section.querySelector<HTMLElement>(".send-button")!; const row = section.querySelector<HTMLElement>(".composer-surface")!; return el.getBoundingClientRect().right <= row.getBoundingClientRect().right; })(),
  }));
  document.getElementById("layout-result")!.textContent = JSON.stringify(result, null, 2);
}, 500);
