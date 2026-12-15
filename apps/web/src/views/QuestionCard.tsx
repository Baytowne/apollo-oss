import { useRef, useState, type KeyboardEvent } from "react";
import type { QuestionRequestItem } from "@apollo/protocol";
import { RpcError } from "../client/rpc";
import { useStore } from "../client/store";
import { useApp } from "../context";
import { Icon, errorText } from "./common";
import "./question.css";

/** Same bound the core enforces on a written answer. */
const MAX_ANSWER = 8000;

type Payload = { answer: string } | { answers: string[]; answer?: string };

/**
 * Docked questions the owner minimized, by requestId, newest last. Kept in localStorage so a reload or another chat tab
 * does not pop the card open again; capped so it cannot grow without bound (old questions have long expired).
 */
const MINIMIZED_KEY = "apollo.minimizedQuestions";
const MINIMIZED_CAP = 50;
function minimizedIds(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(MINIMIZED_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
  } catch { return []; }
}
function rememberMinimized(requestId: string, on: boolean): void {
  try {
    const rest = minimizedIds().filter((id) => id !== requestId);
    localStorage.setItem(MINIMIZED_KEY, JSON.stringify(on ? [...rest, requestId].slice(-MINIMIZED_CAP) : rest));
  } catch { /* storage unavailable: the choice lasts for this page only */ }
}

/** The owner's text follows the "; "-joined options in a confirmed multiple answer. */
function ownText(answer: string, answers: string[]): string {
  const ticked = answers.join("; ");
  if (!answers.length) return answer;
  if (answer === ticked) return "";
  return answer.startsWith(`${ticked}; `) ? answer.slice(ticked.length + 2) : "";
}

/** Open questions docked above the composer, oldest first, so the owner answers without hunting the transcript. */
export function PendingQuestions({ requests }: { requests: readonly QuestionRequestItem[] }) {
  if (!requests.length) return null;
  return (
    <div className="pending-questions" aria-label="Questions for you">
      {requests.map((r) => <QuestionCard key={r.requestId} request={r} docked />)}
    </div>
  );
}

/** Selection is a draft. Only question/answered confirms an answer. */
/**
 * `docked`: the copy above the composer, which holds the controls while the question is open. `inline`: its place in
 * the transcript, a one-line note until it is answered, so the open card is never shown twice.
 */
export function QuestionCard({ request, docked = false, inline = false }: { request: QuestionRequestItem; docked?: boolean; inline?: boolean }) {
  const { call, store } = useApp();
  const open = useStore(store, (s) =>
    Boolean(s.threads[request.threadId]?.pendingQuestions.some((q) => q.requestId === request.requestId)),
  );
  const multiple = request.multiple === true;
  const [selected, setSelected] = useState<number | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [sending, setSending] = useState(false);
  const [awaiting, setAwaiting] = useState(false);
  const [text, setText] = useState("");
  const [refused, setRefused] = useState(false);
  const [error, setError] = useState<{ message: string; payload: Payload } | null>(null);
  const [minimized, setMinimizedState] = useState(() => docked && minimizedIds().includes(request.requestId));
  const setMinimized = (on: boolean) => { setMinimizedState(on); rememberMinimized(request.requestId, on); };
  const inFlight = useRef(false);
  const rows = useRef<(HTMLInputElement | null)[]>([]);
  const headingId = `question-${request.id}`;
  const textId = `${headingId}-answer`;
  const hintId = `${headingId}-hint`;

  if (request.answer !== null) {
    const chosen = multiple && request.answers ? request.answers : [];
    const own = multiple && request.answers ? ownText(request.answer, request.answers) : multiple ? request.answer : "";
    return (
      <div className={`request question resolved question-answered${docked ? " docked" : ""}`} role="status">
        <Icon name="check" />
        <div className="question-summary">
          <span className="question-summary-q">{request.question}</span>
          <ul className="question-summary-a" aria-label="Confirmed answer">
            {multiple ? (
              <>
                {chosen.map((a) => <li key={a}><strong>{a}</strong></li>)}
                {own && <li className="own"><strong>{own}</strong></li>}
              </>
            ) : (
              <li><strong>{request.answer}</strong></li>
            )}
          </ul>
        </div>
      </div>
    );
  }
  // The turn ended with no answer (stopped, steered or restarted): the question closed unanswered.
  if (!open || refused) {
    return (
      <div className={`request question resolved question-expired${docked ? " docked" : ""}`} role="status">
        <Icon name="alert" />
        <div className="question-summary">
          <span className="question-summary-q">{request.question}</span>
          <span className="question-expired-tag">No answer</span>
        </div>
      </div>
    );
  }

  if (inline) {
    return (
      <div className="request question resolved question-waiting" role="status">
        <Icon name="question" />
        <div className="question-summary">
          <span className="question-summary-q">{request.question}</span>
          <span className="question-waiting-tag">Waiting for your answer below</span>
        </div>
      </div>
    );
  }

  const locked = sending;
  const trimmed = text.trim();
  const picks = request.options.filter((o) => ticked.has(o));
  const ownSelected = selected === request.options.length;
  const hasAnswer = multiple ? picks.length > 0 || Boolean(trimmed) : selected !== null && (!ownSelected || Boolean(trimmed));

  const send = async (payload: Payload) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    setAwaiting(false);
    setError(null);
    try {
      await call("question/resolve", { threadId: request.threadId, requestId: request.requestId, ...payload });
      setAwaiting(true);
      // An RPC acknowledgment is not confirmation. Keep controls locked until the core event.
    } catch (e) {
      if (e instanceof RpcError && (e.rpcCode === "request_expired" || e.rpcCode === "not_found")) setRefused(true);
      else setError({ message: errorText(e), payload });
      inFlight.current = false;
      setSending(false);
    }
  };
  const submit = () => {
    if (locked || !hasAnswer) return;
    if (multiple) {
      void send(trimmed ? { answers: picks, answer: trimmed } : { answers: picks });
    } else {
      void send({ answer: ownSelected ? trimmed : request.options[selected!]! });
    }
  };
  const choose = (index: number) => {
    if (locked) return;
    setError(null);
    if (!multiple) {
      setSelected(index);
      return;
    }
    const option = request.options[index]!;
    setTicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(option)) next.add(option);
      return next;
    });
  };

  // Native controls supply Tab/Space and radio arrow-key navigation. Digits only change the draft.
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    // A minimized card shows no options, so digit shortcuts must not change a draft the owner cannot see.
    if (minimized || locked || e.nativeEvent.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLButtonElement) return;
    if (/^[1-9]$/.test(e.key)) {
      const index = Number(e.key) - 1;
      if (index >= request.options.length) return;
      e.preventDefault();
      rows.current[index]?.focus();
      choose(index);
    }
  };
  const bodyId = `${headingId}-body`;
  // Minimizing only hides the body: the form stays mounted, so a chosen option or half-written answer survives it.
  const toggle = docked ? (
    <button
      type="button"
      className="icon-button question-min-toggle"
      aria-expanded={!minimized}
      aria-controls={bodyId}
      aria-label={minimized ? "Expand question" : "Minimize question"}
      title={minimized ? "Expand question" : "Minimize question"}
      onClick={() => setMinimized(!minimized)}
    >
      <Icon name={minimized ? "chevron-down" : "minus"} />
    </button>
  ) : null;

  return (
    <section
      className={`request question${docked ? " docked" : ""}${multiple ? " multiple" : ""}${minimized ? " minimized" : ""}`}
      role="group"
      aria-labelledby={headingId}
      onKeyDown={onKeyDown}
    >
      <header className="question-head">
        <h3 id={headingId} className="question-title">
          {minimized ? (
            <button type="button" className="question-title-expand" onClick={() => setMinimized(false)}>{request.question}</button>
          ) : request.question}
        </h3>
        <span className="question-waits" title="This waits until you answer; nothing expires">Waiting</span>
        {toggle}
      </header>
      <div id={bodyId} className="question-body" hidden={minimized}>
      <p id={hintId} className="question-hint">
        {multiple ? "Choose any that apply, or add your own answer." : "Choose one, or write your own answer."}
      </p>
      <form onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <fieldset className="question-options" disabled={locked} aria-busy={sending} aria-describedby={hintId}>
          <legend className="sr-only">{multiple ? "Options, choose any" : "Options, choose one"}</legend>
          {request.options.map((option, i) => {
            const on = multiple ? ticked.has(option) : selected === i;
            return (
              <label key={option} className={`question-option${on ? " on" : ""}`}>
                <input
                  ref={(el) => { rows.current[i] = el; }}
                  type={multiple ? "checkbox" : "radio"}
                  role={multiple ? "checkbox" : "radio"}
                  name={headingId}
                  value={option}
                  checked={on}
                  aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                  onChange={() => choose(i)}
                  onKeyDown={(e) => {
                    // Reviewing an option with Enter must not implicitly submit the form.
                    if (e.key === "Enter") e.preventDefault();
                  }}
                />
                <span className="question-option-label">{option}</span>
                {i < 9 && <span className="question-shortcut" aria-hidden="true">{i + 1}</span>}
              </label>
            );
          })}
          <div className="question-other">
            {multiple ? (
              <label className="question-own-label" htmlFor={textId}>Your answer <span>(optional)</span></label>
            ) : (
              <label className={`question-option question-own-label${ownSelected ? " on" : ""}`}>
                <input
                  type="radio"
                  role="radio"
                  name={headingId}
                  checked={ownSelected}
                  onChange={() => { setSelected(request.options.length); setError(null); }}
                  onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
                />
                <span>Write your own answer</span>
              </label>
            )}
            <textarea
              id={textId}
              aria-label="Your answer"
              placeholder={multiple ? "Add context or another answer…" : "Type your answer…"}
              rows={2}
              maxLength={MAX_ANSWER}
              value={text}
              aria-keyshortcuts="Enter"
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
                if (!multiple) setSelected(request.options.length);
              }}
              onKeyDown={(e) => {
                // Enter submits and Shift+Enter adds a line, as in the composer. IME composition keeps its Enter.
                if (e.key !== "Enter" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.nativeEvent.isComposing) return;
                e.preventDefault();
                // Typed text is what Enter in this field sends, even if an option was picked after typing it.
                if (!multiple && trimmed) {
                  if (locked) return;
                  setSelected(request.options.length);
                  void send({ answer: trimmed });
                  return;
                }
                submit();
              }}
            />
          </div>
        </fieldset>
        {error && (
          <div className="question-error" role="alert">
            <span>Couldn’t submit your answer. {error.message}</span>
            <button type="button" className="text-button" disabled={locked} onClick={() => void send(error.payload)}>
              <Icon name="retry" />Retry answer
            </button>
          </div>
        )}
        <footer className="question-foot">
          <span className="question-status" role="status">
            {sending ? (
              <>{!awaiting && <span className="question-spinner" aria-hidden="true" />}{awaiting ? "Waiting for confirmation…" : "Submitting answer…"}</>
            ) : multiple && (picks.length > 0 || trimmed) ? (
              `${picks.length} selected${trimmed ? " · Own answer added" : ""}`
            ) : (
              "Review your answer before submitting."
            )}
          </span>
          <button type="submit" className="primary question-submit" disabled={locked || !hasAnswer}>
            {sending ? "Submitting…" : "Submit answer"}
          </button>
        </footer>
      </form>
      </div>
    </section>
  );
}
