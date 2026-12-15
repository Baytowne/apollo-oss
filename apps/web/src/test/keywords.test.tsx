// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Item, Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Composer, MODES, editInComposer } from "../views/Composer";
import { Trajectory } from "../views/Trajectory";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

// jsdom has no layout; give the virtualizer a viewport so it renders rows.
const sizeProps = ["offsetHeight", "offsetWidth"] as const;
const original = sizeProps.map((p) => Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
beforeAll(() => {
  for (const p of sizeProps) Object.defineProperty(HTMLElement.prototype, p, { configurable: true, get: () => 800 });
});
afterAll(() => {
  sizeProps.forEach((p, i) => (original[i] ? Object.defineProperty(HTMLElement.prototype, p, original[i]) : Reflect.deleteProperty(HTMLElement.prototype, p)));
});

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
});

const thread: Thread = {
  id: "t1", title: "Work", projectRoot: null, projectLabel: null, connectionId: "local", model: "litellm/m",
  mode: "normal", autonomy: "low", status: "idle", createdAt: "2026-01-01", updatedAt: "2026-01-02", usage: null,
};

async function mount(node: React.ReactNode) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const call = (async () => ({ turnId: "turn2" })) as unknown as Call;
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}>{node}</AppContext>));
  return el;
}

const keywords = (el: Element) => [...el.querySelectorAll<HTMLElement>("[data-keyword]")].map((s) => [s.dataset.keyword, s.textContent]);

describe("magic keywords", () => {
  it("glow in the composer behind a transparent textarea, and stop glowing when gone", async () => {
    const el = await mount(<Composer thread={thread} />);
    const textarea = el.querySelector("textarea")!;
    expect(el.querySelector(".kw-mirror")).toBeNull();
    await act(async () => editInComposer("t1", "ultrathink, then orchestrate `jevify` and run workflowz"));
    expect(keywords(el.querySelector(".kw-mirror")!)).toEqual([["ultrathink", "ultrathink"], ["orchestrate", "orchestrate"], ["workflow", "workflowz"]]);
    expect(el.querySelector(".kw-mirror")!.textContent).toBe(textarea.value);
    expect(el.querySelector(".kw-mirror")!.getAttribute("aria-hidden")).toBe("true");
    expect(textarea.classList.contains("kw-input")).toBe(true);
    expect((el.querySelector('[data-keyword="ultrathink"]') as HTMLElement).style.getPropertyValue("--kw-gradient")).toMatch(/^linear-gradient/);

    await act(async () => editInComposer("t1", "nothing special in src/orchestrate.ts"));
    expect(el.querySelector(".kw-mirror")).toBeNull();
    expect(textarea.classList.contains("kw-input")).toBe(false);
  });

  it("glow in sent messages without changing their text", async () => {
    const text = "please jevify these and ultrathink\nnot `orchestrate`";
    const item: Item = { id: "u1", threadId: "t1", turnId: "turn1", createdAt: "2026-01-01T00:00:00.000Z", kind: "user_message", text };
    const el = await mount(<Trajectory items={[item]} density="normal" />);
    const bubble = el.querySelector(".msg.user .bubble")!;
    expect(keywords(bubble)).toEqual([["jevify", "jevify"], ["ultrathink", "ultrathink"]]);
    expect(bubble.textContent).toBe(text);
  });

  it("orchestrate mode says what it does", () => {
    expect(MODES.find((m) => m.id === "orchestrate")!.detail).toMatch(/subagents/);
  });
});
