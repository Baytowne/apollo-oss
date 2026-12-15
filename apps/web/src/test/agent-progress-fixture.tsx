// Synthetic isolated review fixture; never connects to a live core.
import { createRoot } from "react-dom/client";
import type { Item, Thread, ToolCallItem } from "@apollo/protocol";
import { AppContext } from "../context";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AgentGroup } from "../views/TaskCard";
import { presentationParent as parent, presentationChild as child, presentationTask as task, presentationTurn as turn, presentationRequest as request } from "./fixtures/presentation";
import "../styles.css";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
const store = new Store();
const configs = [
 { title: "Inspect agent events", state: "done", completed: 4, total: 4 },
 { title: "Verify request details", state: "done", completed: 3, total: 3 },
 { title: "Native layout review", state: "done", completed: 1, total: 3 },
 { title: "Web progress overview", state: "running", completed: 2, total: 5 },
 { title: "Reconnect regression", state: "running", completed: 0, total: 4 },
 { title: "Check narrow layout and long task names", state: "paused", completed: 1, total: 4 },
 { title: "Choose the review device", state: "waiting", completed: 2, total: 3 },
 { title: "Provider request", state: "failed", completed: 0, total: 0 },
];
const calls: ToolCallItem[] = [];
const threads: Thread[] = [parent];
configs.forEach((config, i) => {
 const id = `agent-${i}`;
 const t = child(id, { title: config.title, status: config.state === "done" ? "idle" : config.state === "waiting" ? "waiting_approval" : config.state === "failed" ? "error" : "running", agentPaused: config.state === "paused", createdAt: ago(180), updatedAt: ago(10) });
 threads.push(t);
 calls.push(task(id, { createdAt: ago(181), startedAt: ago(180), endedAt: ago(179), input: { title: config.title, task: `Complete the ${config.title.toLowerCase()} review.`, detached: true }, output: `Detached agent thread ${id} is running (job job-${i}).`, status: "completed" }));
 const tr = turn(id, { status: config.state === "done" ? "completed" : config.state === "failed" ? "error" : "running", startedAt: ago(180), endedAt: ["done", "failed"].includes(config.state) ? ago(20) : null, error: config.state === "failed" ? "Provider rate limit reached" : null });
 const items: Item[] = [{ ...request(id), createdAt: ago(120), startedAt: ago(120), firstTokenAt: ago(119), endedAt: ago(50) }];
 if (config.total) items.push(task(`todo-${i}`, { threadId: id, turnId: tr.id, createdAt: ago(60), startedAt: ago(60), endedAt: ago(59), name: "todo", title: "Update checklist", output: `Todos (${config.completed}/${config.total} done):\n` + Array.from({ length: config.total }, (_, n) => `${n + 1}. [${n < config.completed ? "x" : n === config.completed ? "~" : " "}] ${["Inspect source", "Implement progress", "Run regression checks", "Review responsive layout", "Prepare candidate"][n]}`).join("\n") }));
 store.applySnapshot({ thread: t, items, turns: [tr], pendingApprovals: [], pendingQuestions: [], seq: 1 });
});
store.setThreads([...threads, child("nested", { title: "Nested verifier", parentThreadId: "agent-3", status: "running", depth: 2 })]);
const call = (async () => { throw new Error("Fixture does not access a core"); }) as Call;
createRoot(document.getElementById("root")!).render(<AppContext value={{ store, call, openSettings: () => {}, openThread: id => { document.getElementById("action")!.textContent = `Open ${id}`; } }}>
 <style>{`body { overflow: auto; } #root { height: auto; } main { width: min(860px, calc(100% - 40px)); margin: 32px auto; } h1 { font-size: 18px; font-weight: 500; margin-bottom: 8px; } .fixture-note { color: var(--muted); font-size: 13px; margin-bottom: 20px; } @media (max-width: 560px) { main { width: calc(100% - 24px); margin-block: 20px; } }`}</style>
 <main><h1>Agent progress overview</h1><p className="fixture-note">Isolated review fixture · synthetic recorded states</p><AgentGroup items={calls} /><output id="action" /></main>
 </AppContext>);
