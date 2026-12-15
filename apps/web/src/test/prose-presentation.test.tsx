// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { Prose } from "../views/common";
import { presentationMarkdown } from "./fixtures/presentation";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.restoreAllMocks(); });

async function mount(text: string, folded = false) {
  const call = vi.fn(async (_method: string, params: { path: string }) => ({ path: params.path, text: presentationMarkdown }));
  const store = new Store();
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const render = async (next: string, foldCode = folded) => {
    await act(async () => root!.render(<AppContext value={{ store, call: call as Call, openSettings: () => {} }}><Prose text={next} foldCode={foldCode} /></AppContext>));
  };
  await render(text);
  return { el, call, render, click: async (selector: string, within: ParentNode = el) => act(async () => within.querySelector<HTMLButtonElement>(selector)!.click()) };
}

describe("shared Markdown presentation", () => {
  it("retains semantic heading levels, nested/task lists, quotations, table alignment and accessible scroll regions", async () => {
    const ui = await mount(presentationMarkdown);
    expect([...ui.el.querySelectorAll("h1,h2,h3,h4,h5,h6")].map((el) => el.tagName)).toEqual(["H1", "H2", "H3", "H4", "H5", "H6"]);
    expect(ui.el.querySelector("ul ul ol li")?.textContent).toBe("Ordered within nested");
    const checks = [...ui.el.querySelectorAll<HTMLInputElement>(".task-list-item input")];
    expect(checks.map((input) => [input.checked, input.disabled])).toEqual([[true, true], [false, true]]);
    expect(ui.el.querySelectorAll("blockquote p")).toHaveLength(2);
    expect(ui.el.querySelector(".table-scroll")?.getAttribute("tabindex")).toBe("0");
    expect(ui.el.querySelector(".table-scroll")?.getAttribute("role")).toBe("region");
    expect(ui.el.querySelector<HTMLTableCellElement>("th:last-child")?.style.textAlign).toBe("right");
    expect(ui.el.querySelector("p code")?.textContent).toBe("inline(value)");
    expect(ui.call).not.toHaveBeenCalled();
  });

  it("highlights declared code without injecting markup and copies the exact original text", async () => {
    const copy = vi.fn(async () => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: copy } });
    try {
      const ui = await mount(presentationMarkdown);
      const code = ui.el.querySelector("pre code")!;
      const expected = 'const value = "<script> & literal";\n// Preserve exact code when copying\nreturn value;';
      expect(code.textContent).toBe(expected);
      expect(code.querySelector(".hljs-keyword")?.textContent).toBe("const");
      expect(code.querySelector(".hljs-string")?.textContent).toBe('"<script> & literal"');
      expect(code.querySelector("script")).toBeNull();
      expect(ui.el.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
      expect(ui.el.querySelector(".code-head")?.textContent).toContain("ts");
      expect(ui.el.querySelector(".code-line-count")?.textContent).toBe("3 lines");
      await ui.click('button[aria-label="Copy code"]');
      expect(copy).toHaveBeenCalledWith(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps manual code disclosure and DOM identity while the response streams", async () => {
    const initial = "```ts\nconst value = 1;\n```";
    const ui = await mount(initial, true);
    const block = ui.el.querySelector(".code-block");
    expect(block?.querySelector("pre")).toBeNull();
    await ui.click(".code-toggle");
    const pre = block?.querySelector("pre");
    await ui.render(initial + "\n\nA streamed update.", true);
    expect(ui.el.querySelector(".code-block")).toBe(block);
    expect(ui.el.querySelector("pre")).toBe(pre);
    expect(ui.el.querySelector("pre")?.textContent).toBe("const value = 1;");
    await ui.click(".code-toggle");
    await ui.render(initial + "\n\nA longer streamed update.", true);
    expect(ui.el.querySelector(".code-block")).toBe(block);
    expect(ui.el.querySelector("pre")).toBeNull();
  });

  it("keeps partial and unknown fences readable with exact text and no unsupported syntax guesses", async () => {
    const ui = await mount("```mermaid\ngraph TD; A-->B");
    expect(ui.el.querySelector("pre")?.textContent).toBe("graph TD; A-->B");
    expect(ui.el.querySelector('[class^="hljs-"]')).toBeNull();
    await ui.render("```ts\nconst value = \"unfinished");
    expect(ui.el.querySelector("pre")?.textContent).toBe('const value = "unfinished');
    expect(ui.el.querySelector(".hljs-keyword")?.textContent).toBe("const");
    const large = "const value = 1;\n".repeat(7000);
    await ui.render("```ts\n" + large + "```");
    expect(ui.el.querySelector("pre")?.textContent).toBe(large.replace(/\n$/, ""));
    expect(ui.el.querySelector('[class^="hljs-"]')).toBeNull();
  });

  it("keeps authenticated local document routing and safe external links in the shared renderer", async () => {
    const ui = await mount(presentationMarkdown);
    const external = ui.el.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')!;
    expect(external.target).toBe("_blank");
    expect(external.rel).toContain("noopener");
    expect(ui.call).not.toHaveBeenCalled();
    await ui.click('a[href="/tmp/review.md"]');
    expect(ui.call).toHaveBeenCalledExactlyOnceWith("documents/read", { path: "/tmp/review.md" });
    expect(document.querySelector("dialog .prose h1")?.textContent).toBe("Response title");
    expect(document.querySelector("dialog .table-scroll")).not.toBeNull();
    expect(document.querySelector("dialog .hljs-keyword")).not.toBeNull();
    await ui.click('button[aria-label="Close"]', document);
    await ui.render("[unsafe](javascript:alert%281%29)");
    expect(ui.el.querySelector("a")?.getAttribute("href")).toBeNull();
  });
});
