import { useState } from "react";
import type { PlanProposalItem } from "@apollo/protocol";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Icon, Prose, errorText } from "./common";

type Decision = NonNullable<PlanProposalItem["decision"]>;

const DECISION_LABEL: Record<Decision, string> = {
  approved: "Approved and running",
  refine: "Sent back to refine",
  keep_planning: "Kept planning",
};
const LONG_PLAN_LINES = 30;

/**
 * Plan mode's finished plan. Only the thread's latest undecided proposal offers Approve & run, Refine (with a note)
 * and Keep planning; the decision shows once the core records it on the item.
 */
export function PlanCard({ item }: { item: PlanProposalItem }) {
  const { call, store } = useApp();
  const latest = useStore(store, (s) => s.threads[item.threadId]?.items.findLast((i) => i.kind === "plan_proposal")?.id === item.id);
  const busy = useStore(store, (s) => {
    const status = s.threads[item.threadId]?.thread.status;
    return status === "running" || status === "waiting_approval";
  });
  const long = item.text.split("\n").length > LONG_PLAN_LINES;
  const [full, setFull] = useState(false);
  const [refining, setRefining] = useState(false);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const actionable = latest && item.decision === null;

  const resolve = async (decision: Decision) => {
    setSending(true);
    setError(null);
    try {
      await call("plan/resolve", { threadId: item.threadId, itemId: item.id, decision, ...(decision === "refine" ? { note: note.trim() } : {}) });
      setRefining(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <section className={`request plan${actionable ? "" : " decided"}`} role="group" aria-labelledby={`plan-${item.id}`}>
      <header className="request-head">
        <Icon name="file" />
        <strong id={`plan-${item.id}`}>{item.title}</strong>
        {item.decision && <span className="plan-decision">{DECISION_LABEL[item.decision]}</span>}
      </header>
      <div className={`plan-body${long && !full ? " clamped" : ""}`}>
        <Prose text={item.text} />
      </div>
      {long && (
        <button type="button" className="text-button" aria-expanded={full} onClick={() => setFull(!full)}>
          {full ? "Show less" : "Show the whole plan"}
        </button>
      )}
      {actionable && (
        <>
          {refining && (
            <textarea
              className="plan-note"
              aria-label="What to change"
              placeholder="What should change in the plan?"
              autoFocus
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          )}
          <div className="request-actions">
            {refining ? (
              <>
                <button className="primary" disabled={sending || busy || !note.trim()} onClick={() => void resolve("refine")}>
                  Send refinement
                </button>
                <button disabled={sending} onClick={() => setRefining(false)}>
                  Cancel
                </button>
              </>
            ) : (
              <>
                <button className="primary" disabled={sending || busy} onClick={() => void resolve("approved")}>
                  Approve & run
                </button>
                <button disabled={sending || busy} onClick={() => setRefining(true)}>
                  Refine
                </button>
                <button disabled={sending || busy} onClick={() => void resolve("keep_planning")}>
                  Keep planning
                </button>
              </>
            )}
          </div>
        </>
      )}
      {error && <div className="error" role="alert">{error}</div>}
    </section>
  );
}
