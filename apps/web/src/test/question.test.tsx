// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { EventEnvelope, QuestionRequestItem, RpcErrorCode, ApolloEvent, Thread } from "@apollo/protocol";
import { RpcError, type Call } from "../client/rpc";
import { Store, useStore } from "../client/store";
import { AppContext } from "../context";
import { QuestionCard } from "../views/QuestionCard";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const at = "2026-01-01T00:00:00.000Z";
const thread: Thread = {
  id: "t1",
  title: "demo",
  projectRoot: null,
  projectLabel: null,
  connectionId: "c1",
  model: "m",
  mode: "normal",
  autonomy: "low",
  status: "waiting_approval",
  createdAt: at,
  updatedAt: at,
  usage: null,
};

function question(requestId: string, extra: Partial<QuestionRequestItem> = {}): QuestionRequestItem {
  return {
    id: `item-${requestId}`,
    threadId: "t1",
    turnId: "u1",
    createdAt: at,
    kind: "question_request",
    requestId,
    question: "Which database?",
    options: ["Postgres", "SQLite", "None yet"],
    answer: null,
    ...extra,
  };
}

function feed(store: Store, events: ApolloEvent[], from: number): void {
  events.forEach((event, i) => store.apply({ seq: from + i, threadId: "t1", at, event }));
}

function storeWith(...events: ApolloEvent[]): Store {
  const store = new Store();
  store.setThreads([thread]);
  feed(store, events, 1);
  return store;
}

const view = (store: Store) => store.getState().threads.t1!;

describe("question fold", () => {
  it("lands an answer only on its exact request", () => {
    const store = storeWith(
      { type: "question/requested", request: question("q1") },
      { type: "question/requested", request: question("q2") },
      { type: "question/answered", threadId: "t1", requestId: "q2", answer: "SQLite" },
      // Another thread's request with the same id, and a request never asked, change nothing here.
      { type: "question/answered", threadId: "t2", requestId: "q1", answer: "Postgres" },
      { type: "question/answered", threadId: "t1", requestId: "q9", answer: "Postgres" },
    );
    expect(view(store).pendingQuestions.map((q) => q.requestId)).toEqual(["q1"]);
    expect(view(store).items).toEqual([question("q1"), { ...question("q2"), answer: "SQLite" }]);
  });

  it("closes an expired or aborted question without an answer", () => {
    const store = storeWith(
      { type: "question/requested", request: question("q1") },
      { type: "question/answered", threadId: "t1", requestId: "q1", answer: null },
    );
    expect(view(store).pendingQuestions).toEqual([]);
    expect(view(store).items).toEqual([question("q1")]);
  });

  it("removes a question when its turn ends without recording an answer", () => {
    const store = storeWith(
      { type: "question/requested", request: question("q1") },
      { type: "turn/ended", turn: {
        id: "u1", threadId: "t1", index: 0, status: "aborted", startedAt: at, endedAt: at, error: "core restarted",
      } },
    );
    expect(view(store).pendingQuestions).toEqual([]);
    expect(view(store).items).toEqual([question("q1")]);
  });

  it("replays an answer that crossed the snapshot exactly once", () => {
    const store = new Store();
    store.setThreads([thread]);
    store.beginLoad("t1");
    const live: EventEnvelope[] = [
      { seq: 5, threadId: "t1", at, event: { type: "question/requested", request: question("q1") } },
      { seq: 7, threadId: "t1", at, event: { type: "question/answered", threadId: "t1", requestId: "q1", answer: "Postgres" } },
    ];
    for (const e of live) store.apply(e);
    // Taken at seq 6: q1 is still pending there; the seq-7 answer must win over it.
    store.applySnapshot({ thread, turns: [], items: [question("q1")], pendingApprovals: [], pendingQuestions: [question("q1")], seq: 6 });
    expect(view(store).pendingQuestions).toEqual([]);
    expect(view(store).items).toEqual([{ ...question("q1"), answer: "Postgres" }]);
    // A late copy of the request cannot reopen it.
    expect(store.apply(live[0]!)).toBe(false);
    expect(view(store).pendingQuestions).toEqual([]);
  });

  it("reads a snapshot from a core without questions as nothing pending", () => {
    const store = new Store();
    store.applySnapshot({ thread, turns: [], items: [], pendingApprovals: [], seq: 1 });
    expect(view(store).pendingQuestions).toEqual([]);
  });
});

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

/** Renders q1's card from the store, as the trajectory does, so only folded events can change it. */
async function renderCard(store: Store, reply: () => unknown = () => ({ ok: true }), inline = false, docked = false) {
  const calls: [string, unknown][] = [];
  const call = (async (method: string, params: unknown) => {
    calls.push([method, params]);
    return reply();
  }) as unknown as Call;
  function Live() {
    const item = useStore(store, (s) => s.threads.t1!.items.find((i) => i.id === "item-q1"));
    return item?.kind === "question_request" ? <QuestionCard request={item} inline={inline} docked={docked} /> : null;
  }
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () =>
    root!.render(
      <AppContext value={{ call, store, openSettings: () => {} }}>
        <Live />
      </AppContext>,
    ),
  );
  const buttons = () => [...el.querySelectorAll("button")];
  return { el, calls, buttons };
}

const submitButton = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".question-submit")!;
const choices = (el: HTMLElement) => [...el.querySelectorAll<HTMLInputElement>(".question-options > .question-option input")];
const ownRadio = (el: HTMLElement) => el.querySelector<HTMLInputElement>(".question-other input")!;
const answerField = (el: HTMLElement) => el.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your answer"]')!;
const press = (target: Element, key: string, extra: KeyboardEventInit = {}) =>
  act(async () => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra })));
async function typeAnswer(el: HTMLElement, value: string) {
  const area = answerField(el);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, value);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return area;
}

describe("question card", () => {
  // The docked copy above the composer holds the controls; the transcript showed the same full card above it.
  it("shows an open question in the transcript as a one-line note, then its answer", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el } = await renderCard(store, undefined, true);
    expect(el.querySelector(".question-waiting .question-summary-q")!.textContent).toBe("Which database?");
    expect(el.querySelector(".question-waiting-tag")!.textContent).toBe("Waiting for your answer below");
    expect(el.querySelectorAll("input, textarea, button").length).toBe(0);
    await act(async () => feed(store, [{ type: "question/answered", threadId: "t1", requestId: "q1", answer: "SQLite" }], 2));
    expect(el.querySelector(".question-waiting")).toBeNull();
    expect(el.querySelector(".question-answered strong")!.textContent).toBe("SQLite");
  });

  it("selects deliberately, submits once, and confirms only after the core event", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls, buttons } = await renderCard(store);
    expect(el.querySelector('[role="group"]')!.getAttribute("aria-labelledby")).toBe("question-item-q1");
    expect(el.querySelector("h3#question-item-q1")!.textContent).toBe("Which database?");
    expect(choices(el).map((c) => c.type)).toEqual(["radio", "radio", "radio"]);
    expect(choices(el).map((c) => c.checked)).toEqual([false, false, false]);
    expect(choices(el).map((c) => c.getAttribute("aria-keyshortcuts"))).toEqual(["1", "2", "3"]);
    expect(submitButton(el).textContent).toBe("Submit answer");
    expect(submitButton(el).disabled).toBe(true);
    expect(answerField(el).maxLength).toBe(8000);

    await act(async () => choices(el)[0]!.click());
    await act(async () => choices(el)[1]!.click());
    expect(calls).toEqual([]);
    expect(choices(el).map((c) => c.checked)).toEqual([false, true, false]);
    expect(submitButton(el).disabled).toBe(false);
    await act(async () => { submitButton(el).click(); submitButton(el).click(); });
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "SQLite" }]]);
    expect(submitButton(el).disabled).toBe(true);
    expect(choices(el).every((c) => c.matches(":disabled"))).toBe(true);
    expect(answerField(el).matches(":disabled")).toBe(true);
    expect(el.querySelector(".question-status")!.textContent).toBe("Waiting for confirmation…");
    expect(el.querySelector(".question.resolved")).toBeNull();

    await act(async () => feed(store, [{ type: "question/answered", threadId: "t1", requestId: "q1", answer: "SQLite" }], 2));
    expect(buttons()).toHaveLength(0);
    expect(el.querySelector(".question.resolved strong")!.textContent).toBe("SQLite");
    expect(el.querySelector('[aria-label="Confirmed answer"]')).not.toBeNull();
  });

  it("keeps free text visible, rejects blank text, and Enter submits trimmed text", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store);
    const area = answerField(el);
    expect(area).not.toBeNull();
    expect(el.querySelector(".question-own-label")!.textContent).toBe("Write your own answer");
    expect(document.activeElement).not.toBe(area);
    await typeAnswer(el, "  \n ");
    expect(ownRadio(el).checked).toBe(true);
    expect(submitButton(el).disabled).toBe(true);
    await press(area, "Enter");
    expect(calls).toEqual([]);

    await typeAnswer(el, "  MySQL, we already run it  ");
    expect(submitButton(el).disabled).toBe(false);
    await press(area, "Enter");
    await press(area, "Enter");
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "MySQL, we already run it" }]]);

    await act(async () => feed(store, [{ type: "question/answered", threadId: "t1", requestId: "q1", answer: "MySQL, we already run it" }], 2));
    expect(el.querySelector(".question.resolved strong")!.textContent).toBe("MySQL, we already run it");
  });

  it("preserves a custom draft when switching to an option and back", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store);
    await typeAnswer(el, "DuckDB");
    await act(async () => choices(el)[1]!.click());
    expect(ownRadio(el).checked).toBe(false);
    expect(answerField(el).value).toBe("DuckDB");
    await act(async () => ownRadio(el).click());
    expect(choices(el).every((c) => !c.checked)).toBe(true);
    expect(calls).toEqual([]);
    await act(async () => submitButton(el).click());
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "DuckDB" }]]);
  });

  it("sends the selected option rather than an unselected custom draft", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store);
    await typeAnswer(el, "DuckDB");
    await act(async () => choices(el)[1]!.click());
    await act(async () => submitButton(el).click());
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "SQLite" }]]);
  });

  it("distinguishes a pending RPC from acknowledgment without claiming confirmation", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    let acknowledge!: (value: unknown) => void;
    const { el, calls } = await renderCard(store, () => new Promise((resolve) => { acknowledge = resolve; }));
    await act(async () => choices(el)[0]!.click());
    await act(async () => submitButton(el).click());
    expect(el.querySelector(".question-status")!.textContent).toBe("Submitting answer…");
    await act(async () => acknowledge({ ok: true }));
    expect(el.querySelector(".question-status")!.textContent).toBe("Waiting for confirmation…");
    expect(el.querySelector(".question-answered")).toBeNull();
    await press(el.querySelector(".question")!, "2");
    expect(calls).toHaveLength(1);
  });

  it.each<RpcErrorCode>(["request_expired", "not_found"])("a %s refusal closes the card without an answer", async (code) => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls, buttons } = await renderCard(store, () => { throw new RpcError("refused", code); });
    await act(async () => choices(el)[0]!.click());
    await act(async () => submitButton(el).click());
    expect(calls).toHaveLength(1);
    expect(buttons()).toHaveLength(0);
    expect(el.textContent).toBe("Which database?No answer");
    expect(el.querySelector(".question-summary-a")).toBeNull();
  });

  it("keeps a rejected draft editable and clears stale retry when the choice changes", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el } = await renderCard(store, () => { throw new RpcError("Answer rejected", "invalid_params"); });
    await act(async () => choices(el)[2]!.click());
    await act(async () => submitButton(el).click());
    expect(el.querySelector('[role="alert"]')!.textContent).toContain("Couldn’t submit your answer. Answer rejected");
    expect(choices(el)[2]!.checked).toBe(true);
    expect(choices(el).every((c) => !c.matches(":disabled"))).toBe(true);
    expect(submitButton(el).disabled).toBe(false);
    await act(async () => choices(el)[1]!.click());
    expect(el.querySelector(".question-error")).toBeNull();
  });

  it("retries exactly the same custom answer after failure", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    let fail = true;
    const { el, calls } = await renderCard(store, () => {
      if (fail) throw new Error("socket closed");
      return { ok: true };
    });
    await typeAnswer(el, "  Keep our existing database  ");
    await act(async () => submitButton(el).click());
    expect(answerField(el).value).toBe("  Keep our existing database  ");
    expect(el.querySelector(".question-error")!.textContent).toContain("socket closed");
    fail = false;
    await act(async () => el.querySelector<HTMLButtonElement>(".question-error button")!.click());
    expect(calls.map(([, p]) => p)).toEqual([
      { threadId: "t1", requestId: "q1", answer: "Keep our existing database" },
      { threadId: "t1", requestId: "q1", answer: "Keep our existing database" },
    ]);
    expect(el.querySelector(".question-error")).toBeNull();
    expect(el.querySelector(".question-answered")).toBeNull();
  });

  it("waits with no countdown, and shows no controls for a question the core closed", async () => {
    const open = storeWith({ type: "question/requested", request: question("q1") });
    const first = await renderCard(open);
    expect(first.el.querySelector(".question-expired")).toBeNull();
    expect(first.el.querySelector(".question-waits")?.textContent).toBe("Waiting");
    expect(first.el.querySelector(".question-timer")).toBeNull();
    expect(first.buttons().length).toBeGreaterThan(0);
    act(() => root?.unmount());
    const closed = storeWith(
      { type: "question/requested", request: question("q1") },
      { type: "question/answered", threadId: "t1", requestId: "q1", answer: null },
    );
    const second = await renderCard(closed);
    expect(second.el.textContent).toBe("Which database?No answer");
    expect(second.buttons()).toHaveLength(0);
    expect(second.calls).toEqual([]);
  });

  it("does not turn a submitted draft into an answer when the core closes it", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el } = await renderCard(store);
    await act(async () => choices(el)[0]!.click());
    await act(async () => submitButton(el).click());
    await act(async () => feed(store, [{ type: "question/answered", threadId: "t1", requestId: "q1", answer: null }], 2));
    expect(el.querySelector(".question-expired")).not.toBeNull();
    expect(el.querySelector(".question-summary-a")).toBeNull();
  });

  it("digits select a draft and Enter on an option never submits it", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store);
    const card = el.querySelector(".question")!;
    await press(card, "3");
    expect(choices(el)[2]!.checked).toBe(true);
    expect(document.activeElement).toBe(choices(el)[2]);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => choices(el)[2]!.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(true);
    await press(card, "1", { isComposing: true });
    await press(card, "1", { ctrlKey: true });
    expect(choices(el)[2]!.checked).toBe(true);
    expect(calls).toEqual([]);
    await act(async () => submitButton(el).click());
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "None yet" }]]);
  });

  it("retains long questions and options as the input labels", async () => {
    const longQuestion = "Which approach should we use? " + "Include the existing requirements. ".repeat(20);
    const longOption = "Keep the existing service " + "and its compatibility guarantees ".repeat(20);
    const store = storeWith({
      type: "question/requested",
      request: question("q1", { question: longQuestion, options: [longOption, "Revisit later"] }),
    });
    const { el, calls } = await renderCard(store);
    expect(el.querySelector("h3")!.textContent).toBe(longQuestion);
    expect(choices(el)[0]!.labels![0]!.querySelector(".question-option-label")!.textContent).toBe(longOption);
    await act(async () => choices(el)[0]!.labels![0]!.click());
    expect(calls).toEqual([]);
    await act(async () => submitButton(el).click());
    expect(calls[0]![1]).toEqual({ threadId: "t1", requestId: "q1", answer: longOption });
  });

  it("leaves digits, Shift+Enter newlines and IME Enter in the text field alone; plain Enter submits", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store);
    await typeAnswer(el, "Line one\nLine two");
    await press(answerField(el), "1");
    for (const extra of [{ shiftKey: true }, { isComposing: true }]) {
      const kept = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...extra });
      await act(async () => answerField(el).dispatchEvent(kept));
      expect(kept.defaultPrevented).toBe(false);
    }
    expect(choices(el).every((c) => !c.checked)).toBe(true);
    expect(calls).toEqual([]);
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    await act(async () => answerField(el).dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(true);
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "Line one\nLine two" }]]);
  });

  it("Enter in the text field sends the typed text even after an option was picked; empty, it submits the pick", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store);
    await typeAnswer(el, "DuckDB");
    await act(async () => choices(el)[1]!.click());
    await press(answerField(el), "Enter");
    expect(ownRadio(el).checked).toBe(true);
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "DuckDB" }]]);
    act(() => root?.unmount());
    const second = await renderCard(storeWith({ type: "question/requested", request: question("q1") }));
    await act(async () => choices(second.el)[0]!.click());
    await press(answerField(second.el), "Enter");
    expect(second.calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "Postgres" }]]);
  });
});

describe("minimizing a docked question", () => {
  afterEach(() => localStorage.clear());
  const toggle = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".question-min-toggle")!;

  it("folds to one line, keeps the draft, and expands from the title or the toggle", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const { el, calls } = await renderCard(store, undefined, false, true);
    await act(async () => choices(el)[1]!.click());
    expect(toggle(el).getAttribute("aria-expanded")).toBe("true");
    await act(async () => toggle(el).click());
    const card = el.querySelector(".question")!;
    expect(card.classList.contains("minimized")).toBe(true);
    expect(el.querySelector<HTMLElement>(".question-body")!.hidden).toBe(true);
    expect(toggle(el).getAttribute("aria-label")).toBe("Expand question");
    expect(el.querySelector(".question-waits")?.textContent).toBe("Waiting");
    // Digit shortcuts cannot change a draft the owner cannot see.
    await press(card, "3");
    expect(choices(el)[1]!.checked).toBe(true);
    await act(async () => el.querySelector<HTMLButtonElement>(".question-title-expand")!.click());
    expect(el.querySelector<HTMLElement>(".question-body")!.hidden).toBe(false);
    expect(choices(el)[1]!.checked).toBe(true);
    await act(async () => submitButton(el).click());
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answer: "SQLite" }]]);
  });

  it("stays minimized after a remount, and only the docked copy offers it", async () => {
    const store = storeWith({ type: "question/requested", request: question("q1") });
    const first = await renderCard(store, undefined, false, true);
    await act(async () => toggle(first.el).click());
    act(() => root?.unmount());
    const again = await renderCard(store, undefined, false, true);
    expect(again.el.querySelector(".question")!.classList.contains("minimized")).toBe(true);
    act(() => root?.unmount());
    const transcript = await renderCard(store);
    expect(transcript.el.querySelector(".question-min-toggle")).toBeNull();
    expect(transcript.el.querySelector(".question.minimized")).toBeNull();
  });
});

describe("multiple-choice question card", () => {
  const multi = (extra: Partial<QuestionRequestItem> = {}) => question("q1", { multiple: true, ...extra });

  it("requires a selection or nonblank text and never sends on selection alone", async () => {
    const store = storeWith({ type: "question/requested", request: multi() });
    const { el, calls } = await renderCard(store);
    expect(choices(el).map((c) => c.type)).toEqual(["checkbox", "checkbox", "checkbox"]);
    expect(submitButton(el).disabled).toBe(true);
    expect(submitButton(el).textContent).toBe("Submit answer");
    expect(answerField(el)).not.toBeNull();
    await act(async () => choices(el)[0]!.click());
    expect(submitButton(el).disabled).toBe(false);
    await act(async () => choices(el)[0]!.click());
    expect(submitButton(el).disabled).toBe(true);
    await typeAnswer(el, "   ");
    expect(submitButton(el).disabled).toBe(true);
    expect(calls).toEqual([]);
  });

  it("sends ticked options once in option order without an answer field", async () => {
    const store = storeWith({ type: "question/requested", request: multi() });
    const { el, calls } = await renderCard(store);
    await act(async () => choices(el)[2]!.click());
    await act(async () => choices(el)[0]!.click());
    expect(choices(el).map((c) => c.checked)).toEqual([true, false, true]);
    expect(el.querySelector(".question-status")!.textContent).toBe("2 selected");
    expect(calls).toEqual([]);
    await act(async () => submitButton(el).click());
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answers: ["Postgres", "None yet"] }]]);
    expect(choices(el).every((c) => c.matches(":disabled"))).toBe(true);
    await act(async () => submitButton(el).click());
    expect(calls).toHaveLength(1);
  });

  it("sends own text alongside selections, or by itself, using the multiple payload", async () => {
    const store = storeWith({ type: "question/requested", request: multi() });
    const { el, calls } = await renderCard(store);
    await act(async () => choices(el)[1]!.click());
    const area = await typeAnswer(el, "  DuckDB for analytics ");
    await press(area, "Enter", { shiftKey: true });
    expect(calls).toEqual([]);
    await press(area, "Enter");
    expect(calls).toEqual([
      ["question/resolve", { threadId: "t1", requestId: "q1", answers: ["SQLite"], answer: "DuckDB for analytics" }],
    ]);
    act(() => root?.unmount());
    const second = await renderCard(storeWith({ type: "question/requested", request: multi() }));
    await typeAnswer(second.el, "Whatever is cheapest");
    await act(async () => submitButton(second.el).click());
    expect(second.calls).toEqual([
      ["question/resolve", { threadId: "t1", requestId: "q1", answers: [], answer: "Whatever is cheapest" }],
    ]);
  });

  it("digits toggle draft choices while textarea keys do not change them", async () => {
    const store = storeWith({ type: "question/requested", request: multi() });
    const { el, calls } = await renderCard(store);
    const card = el.querySelector(".question")!;
    await press(card, "1");
    await press(card, "3");
    await press(card, "3");
    await press(card, "2");
    await press(card, "9");
    await press(answerField(el), "3");
    expect(choices(el).map((c) => c.checked)).toEqual([true, true, false]);
    await press(choices(el)[0]!, "Enter");
    expect(calls).toEqual([]);
    await act(async () => submitButton(el).click());
    expect(calls).toEqual([["question/resolve", { threadId: "t1", requestId: "q1", answers: ["Postgres", "SQLite"] }]]);
  });

  it("collapses only after confirmation to the question and every confirmed choice", async () => {
    const store = storeWith({ type: "question/requested", request: multi() });
    const { el, buttons } = await renderCard(store);
    await act(async () =>
      feed(store, [{
        type: "question/answered", threadId: "t1", requestId: "q1",
        answer: "Postgres; None yet; DuckDB for analytics", answers: ["Postgres", "None yet"],
      }], 2),
    );
    expect(buttons()).toHaveLength(0);
    expect(el.querySelector(".question-summary-q")!.textContent).toBe("Which database?");
    expect([...el.querySelectorAll(".question-summary-a li")].map((li) => li.textContent)).toEqual([
      "Postgres", "None yet", "DuckDB for analytics",
    ]);
  });

  it("shows confirmed own text when no option was ticked", async () => {
    const store = storeWith(
      { type: "question/requested", request: multi() },
      { type: "question/answered", threadId: "t1", requestId: "q1", answer: "Whatever is cheapest", answers: [] },
    );
    const { el } = await renderCard(store);
    expect([...el.querySelectorAll(".question-summary-a li")].map((li) => li.textContent)).toEqual(["Whatever is cheapest"]);
  });
});
