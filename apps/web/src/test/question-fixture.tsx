// Isolated visual fixture for the question card. Synthetic records only; no network connection to an Apollo core.
// ?state=single|multiple|other|answered|expired|error|all; add &frame=390 to show that state inside a 390px-wide viewport.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import type { QuestionRequestItem, Thread } from "@apollo/protocol";
import { AppContext } from "../context";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { QuestionCard } from "../views/QuestionCard";

import "../styles.css";

const params = new URLSearchParams(location.search);
const state = params.get("state") ?? "all";
const frame = params.get("frame");
const at = new Date().toISOString();
const thread: Thread = { id: "fx", title: "Question fixture", projectRoot: null, projectLabel: null, connectionId: "local", model: "m", mode: "normal", autonomy: "low", status: "waiting_approval", createdAt: at, updatedAt: at, usage: null };
const base = { threadId: "fx", turnId: "u", createdAt: at, kind: "question_request" as const };
const single: QuestionRequestItem = { ...base, id: "single", requestId: "single", question: "Which database should the sync service use?", options: ["Postgres, the existing cluster", "SQLite on each device", "Decide after the prototype"], answer: null };
const multiple: QuestionRequestItem = { ...base, id: "multiple", requestId: "multiple", multiple: true, question: "Which platforms should the first release cover?", options: ["macOS desktop", "Web", "iPhone (native)", "Windows desktop"], answer: null };
const answeredSingle: QuestionRequestItem = { ...single, id: "a1", requestId: "a1", answer: "Postgres, the existing cluster" };
const answeredMultiple: QuestionRequestItem = { ...multiple, id: "a2", requestId: "a2", answer: "macOS desktop; Web; Ship Linux as a tarball too", answers: ["macOS desktop", "Web"] };
const expired: QuestionRequestItem = { ...single, id: "e1", requestId: "e1", question: "Should I rename the settings files now or after review?", options: ["Now", "After review"] };
const failing: QuestionRequestItem = { ...multiple, id: "err", requestId: "err" };

const sets: Record<string, QuestionRequestItem[]> = {
  single: [single],
  multiple: [multiple],
  answered: [answeredSingle, answeredMultiple],
  expired: [expired],
  error: [failing],
  other: [multiple],
};
const shown = state === "all" ? [single, multiple, answeredSingle, answeredMultiple, expired] : sets[state] ?? [];
const store = new Store();
store.setThreads([thread]);
store.applySnapshot({ thread, items: shown, turns: [], pendingApprovals: [], pendingQuestions: shown.filter((q) => q.answer === null && q !== expired), seq: 1 });
const call = (async (method: string) => {
  if (method === "question/resolve" && state === "error") throw new Error("Lost the connection to the Apollo core before the answer arrived.");
  return method === "question/resolve" ? new Promise(() => {}) : { ok: true };
}) as Call;

function Fixture() {
  useEffect(() => {
    // Two ticks on each multiple-choice card, as an owner would.
    const t = setTimeout(() => {
      document.querySelectorAll(".request.question.multiple").forEach((card) => {
        const boxes = card.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
        boxes[0]?.click();
        boxes[2]?.click();
      });
      if (state === "other") {
        document.querySelector<HTMLButtonElement>(".question-other")?.click();
        setTimeout(() => {
          const area = document.querySelector<HTMLTextAreaElement>(".question-other textarea")!;
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, "Linux as a tarball, no installer yet");
          area.dispatchEvent(new Event("input", { bubbles: true }));
        }, 30);
      }
      if (state === "error") setTimeout(() => document.querySelector<HTMLButtonElement>(".question-submit")?.click(), 50);
    }, 50);
    return () => clearTimeout(t);
  }, []);
  return <AppContext value={{ store, call, openSettings: () => {} }}>
    <style>{`*, *::before, *::after { transition: none !important; animation: none !important; } body { overflow: auto; } #root { height: auto; } .fx-col { max-width: var(--col); margin: 0 auto; padding: 28px 24px; display: grid; gap: 18px; }`}</style>
    <main className="fx-col">{shown.map((q) => <QuestionCard key={q.id} request={q} />)}</main>
  </AppContext>;
}

if (frame) {
  document.body.style.cssText = "margin:0;background:#0f0e0d;overflow:auto";
  const src = `${location.pathname}?state=${state}`;
  document.getElementById("root")!.innerHTML = `<iframe title="narrow" src="${src}" style="display:block;width:${frame}px;height:760px;margin:20px;border:0;background:var(--canvas)"></iframe>`;
} else {
  createRoot(document.getElementById("root")!).render(<Fixture />);
}
