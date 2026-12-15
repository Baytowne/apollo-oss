// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { ImageViewer, ToolAttachments } from "../views/attachments";
import { CHAT_WIDTHS, CHAT_WIDTH_DEFAULT } from "../views/chatWidth";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.unstubAllGlobals(); });

async function mount(node: React.ReactNode): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(node));
  return host;
}

it("the chat width setting defaults to the Codex narrow column and only knows its three values", () => {
  expect(CHAT_WIDTH_DEFAULT).toBe("narrow");
  expect(CHAT_WIDTHS).toEqual(["narrow", "wide", "full"]);
});

it("the image viewer fits the picture first, zooms with the buttons and keys, and returns to fit", async () => {
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get() { return 1000; } });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return 500; } });
  const host = await mount(<ImageViewer src="blob:test" name="shot.png" />);
  const img = host.querySelector("img")!;
  Object.defineProperty(img, "naturalWidth", { value: 2000 });
  Object.defineProperty(img, "naturalHeight", { value: 1000 });
  await act(async () => img.dispatchEvent(new Event("load")));
  const stage = host.querySelector(".image-stage")!;
  const level = () => host.querySelector(".zoom-level")!.textContent;
  expect(stage.classList.contains("zoomed")).toBe(false);
  expect(level()).toBe("50%"); // 2000 px wide fitted into 1000 px
  const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
  await act(async () => button("Zoom in").click());
  expect(level()).toBe("75%");
  expect(stage.classList.contains("zoomed")).toBe(true);
  expect((stage as HTMLElement).style.getPropertyValue("--zoom")).toBe("0.75");
  await act(async () => button("Zoom in").click());
  expect(level()).toBe("100%");
  await act(async () => host.querySelector(".image-viewer")!.dispatchEvent(new KeyboardEvent("keydown", { key: "0", bubbles: true })));
  expect(level()).toBe("50%");
  expect(stage.classList.contains("zoomed")).toBe(false);
  await act(async () => button("Zoom out").click());
  expect(level()).toBe("33%");
  expect(host.querySelector(".zoom-hint")!.textContent).toContain("2000 × 1000");
});

it("opening a tool image shows the zoomable viewer with copy and save", async () => {
  const image = { id: "image", name: "picture.png", mimeType: "image/png", size: 12 };
  const call = (async () => ({ ...image, dataBase64: btoa("png") })) as Call;
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:test-image" });
  const host = await mount(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><ToolAttachments list={[image]} /></AppContext>);
  await act(async () => { await Promise.resolve(); });
  await act(async () => host.querySelector<HTMLButtonElement>(".tool-image-button")!.click());
  const dialog = document.querySelector("dialog.overlay")!;
  expect(dialog.querySelector(".image-stage img")?.getAttribute("src")).toBe("blob:test-image");
  expect([...dialog.querySelectorAll("button, a")].map((b) => b.textContent || b.getAttribute("aria-label"))).toEqual(expect.arrayContaining(["Zoom out", "Zoom in", "Fit", "1:1", "Copy Image", "Save Image As…"]));
});
