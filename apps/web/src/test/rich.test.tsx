// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Prose, lineHint } from "../views/common";
import { hasMath, normalizeMath, parseChart } from "../views/rich";

vi.mock("mermaid", () => ({ default: {
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, text: string) => {
    if (text.includes("broken")) throw new Error("Parse error on line 1:\nmore");
    return { svg: `<svg xmlns="http://www.w3.org/2000/svg"><script>window.pwned=1</script><g onclick="alert(1)"><text>${text.length}</text></g></svg>` };
  }),
} }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.useRealTimers(); });

async function render(text: string, open = vi.fn()) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call: vi.fn() as unknown as Call, store: new Store(), openSettings: () => {} }}><Prose text={text} onOpenDocument={open} /></AppContext>));
  return el;
}
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 450)); });

it("math markers: $$, \\( \\) and \\[ \\] count; single dollars stay money; code is never rewritten", () => {
  expect(hasMath("costs $5 and $10")).toBe(false);
  expect(hasMath("Energy is \\(E = mc^2\\).")).toBe(true);
  expect(normalizeMath("Energy is \\(E = mc^2\\).")).toBe("Energy is $$E = mc^2$$.");
  expect(normalizeMath("\\[\n\\int_0^1 x\\,dx\n\\]")).toBe("$$\n\\int_0^1 x\\,dx\n$$");
  expect(normalizeMath("`\\(x\\)` and\n```\n\\(y\\)\n```")).toBe("`\\(x\\)` and\n```\n\\(y\\)\n```");
});

it("renders LaTeX with KaTeX, display and inline, and leaves dollar amounts alone", async () => {
  const el = await render("Inline \\(E = mc^2\\) costs $5 or $10.\n\n$$\n\\int_0^1 x^2\\,dx = \\tfrac13\n$$");
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  await settle();
  expect(el.querySelectorAll(".katex").length).toBe(2);
  expect(el.querySelector(".katex-display")).not.toBeNull();
  expect(el.textContent).toContain("costs $5 or $10.");
  // trust is off: \href stays inert source, never a link.
  const bad = await render("$$\\href{javascript:alert(1)}{x}$$");
  await settle();
  expect(bad.querySelector("a[href^='javascript']")).toBeNull();
});

it("file references render as chips with the line; prose links to documents stay links", async () => {
  expect(lineHint("/a/Row.tsx:973")).toBe("L973");
  expect(lineHint("/a/Row.tsx#L10-L20")).toBe("L10–20");
  expect(lineHint("D:\\Projects\\x.ts")).toBeNull();
  const open = vi.fn();
  const el = await render("See [SidebarThreadRow.tsx](/src/SidebarThreadRow.tsx:973) and [the review](/docs/review.md).", open);
  const chip = el.querySelector("a.file-chip")!;
  expect(chip.querySelector(".file-chip-name")!.textContent).toBe("SidebarThreadRow.tsx");
  expect(chip.querySelector(".file-chip-line")!.textContent).toBe("L973");
  await act(async () => (chip as HTMLElement).click());
  expect(open).toHaveBeenCalledWith("/src/SidebarThreadRow.tsx");
  expect(el.querySelectorAll("a.file-chip")).toHaveLength(1);
  expect([...el.querySelectorAll("a")].some((a) => a.textContent === "the review" && !a.classList.contains("file-chip"))).toBe(true);
});

it("charts: checked JSON draws an SVG with no agent code; bad JSON shows the reason and the source", async () => {
  expect(parseChart("{")).toBe("the block is not valid JSON");
  expect(parseChart(JSON.stringify({ type: "bar", labels: ["a"], series: [{ name: "x", values: [1, 2] }] }))).toMatch(/one finite number per label/);
  expect(parseChart(JSON.stringify({ type: "pie", labels: ["a", "b"], values: [3, -1] }))).toMatch(/non-negative/);
  const spec = { type: "bar", title: "Scores", labels: ["Claude", "GPT", "Gemini"], series: [{ name: "Fix", values: [83, 85, 81] }, { name: "Explain", values: [80, 82, 78] }] };
  const el = await render("```chart\n" + JSON.stringify(spec) + "\n```");
  await settle();
  expect(el.querySelector(".rich-chart figcaption")!.textContent).toBe("Scores");
  expect(el.querySelectorAll(".rich-chart rect")).toHaveLength(6);
  // The axis reaches past the tallest bar (85 rounds up to 100), never stopping below it.
  expect([...el.querySelectorAll(".rich-tick")].map((t) => t.textContent)).toContain("100");
  expect(el.querySelector(".rich-legend")!.textContent).toContain("Explain");
  expect(el.querySelector("script")).toBeNull();
  const line = await render("```chart\n" + JSON.stringify({ type: "line", labels: ["1", "2", "3"], values: [1, 4, 9] }) + "\n```");
  await settle();
  expect(line.querySelector(".rich-chart polyline")).not.toBeNull();
  const bad = await render("```chart\n{nope\n```");
  await settle();
  expect(bad.querySelector(".rich-error")!.textContent).toContain("not valid JSON");
  expect(bad.querySelector("pre")!.textContent).toContain("{nope");
});

it("Mermaid diagrams draw sanitized SVG, and a broken one falls back to its source with the error", async () => {
  const el = await render("```mermaid\nflowchart LR\n  A --> B\n```");
  await settle();
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  // Drawn as an image (its <style> survives the page's style-src 'self'); sanitized first, and an image never runs script.
  const img = el.querySelector<HTMLImageElement>(".rich-diagram-svg img")!;
  expect(img.src.startsWith("data:image/svg+xml")).toBe(true);
  const drawn = decodeURIComponent(img.src.slice(img.src.indexOf(",") + 1));
  expect(drawn).toContain("<text>");
  expect(drawn).not.toMatch(/<script|onclick/i);
  expect(Reflect.get(window, "pwned")).toBeUndefined();
  const bad = await render("```mermaid\nbroken\n```");
  await settle();
  await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
  expect(bad.querySelector(".rich-error")!.textContent).toBe("Diagram didn't render: Parse error on line 1:");
  expect(bad.querySelector("pre")!.textContent).toContain("broken");
});

it("widgets run only on Run, in a sandboxed frame with no same-origin access, and stop on Stop", async () => {
  const el = await render("```widget\n<button id=b>Count</button><script>let n=0;b.onclick=()=>b.textContent=++n</script>\n```");
  await settle();
  expect(el.querySelector("iframe")).toBeNull();
  expect(el.querySelector(".rich-widget-label")!.textContent).toContain("sandboxed, no network");
  const run = [...el.querySelectorAll("button")].find((b) => b.textContent === "Run")!;
  await act(async () => run.click());
  const frame = el.querySelector("iframe")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("src")).toMatch(/widget-frame\.html$/);
  const stop = [...el.querySelectorAll("button")].find((b) => b.textContent === "Stop")!;
  await act(async () => stop.click());
  expect(el.querySelector("iframe")).toBeNull();
  const big = await render("```widget\n" + "x".repeat(200_001) + "\n```");
  await settle();
  expect(big.querySelector(".rich-error")!.textContent).toContain("over 200,000 characters");
  expect(big.querySelector("iframe")).toBeNull();
});
