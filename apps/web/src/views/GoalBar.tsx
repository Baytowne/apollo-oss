import { useState } from "react";
import type { Goal, Thread } from "@apollo/protocol";
import { useApp } from "../context";
import { errorText, tokenCount } from "./common";

const STATUS_LABEL: Record<Goal["status"], string> = { active: "Goal active", paused: "Goal paused", complete: "Goal complete" };

/** First non-empty line of the objective, without a leading markdown heading for "## Objective". */
function headline(objective: string): string {
  const lines = objective.split("\n").map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? "";
  return /^#+\s*objective$/i.test(first) ? (lines[1] ?? first) : first.replace(/^#+\s*/, "");
}

/** The thread's goal above the composer: status, objective (expandable), tokens against the budget, and its controls. */
export function GoalBar({ thread }: { thread: Thread }) {
  const { call } = useApp();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const goal = thread.goal;
  if (!goal) return null;

  const run = async (op: "pause" | "resume" | "drop") => {
    setBusy(true);
    setError(null);
    try {
      await call("thread/goal", { threadId: thread.id, op });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={`goal-bar ${goal.status}`} aria-label="Goal">
      <div className="goal-row">
        <span className="goal-status">{STATUS_LABEL[goal.status]}</span>
        <button type="button" className="goal-objective" aria-expanded={open} title={open ? "Show less" : "Show the whole objective"} onClick={() => setOpen(!open)}>
          {headline(goal.objective)}
        </button>
        <span className="goal-tokens" title="Tokens used on this goal">
          {tokenCount(goal.tokensUsed)}
          {goal.tokenBudget !== null && ` / ${tokenCount(goal.tokenBudget)}`} tokens
        </span>
        {goal.status === "active" && (
          <button type="button" disabled={busy} onClick={() => void run("pause")}>
            Pause
          </button>
        )}
        {goal.status === "paused" && (
          <button type="button" disabled={busy} onClick={() => void run("resume")}>
            Resume
          </button>
        )}
        <button type="button" className="danger" disabled={busy} onClick={() => void run("drop")}>
          Drop
        </button>
      </div>
      {open && <pre className="goal-full">{goal.objective}</pre>}
      {error && <div className="error" role="alert">{error}</div>}
    </section>
  );
}
