// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { MessageAttachments, ToolAttachments } from "../views/attachments";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("copies a tool image from a click and confirms the result", async () => {
  const image = { id: "image", name: "picture.png", mimeType: "image/png", size: 12 };
  const call = (async () => ({ ...image, dataBase64: btoa("png") })) as Call;
  const store = new Store();
  const write = vi.fn(async () => {});
  const clipboardItem = vi.fn().mockImplementation(function(this: object, data: object) { Object.assign(this, { data }); });
  vi.stubGlobal("ClipboardItem", clipboardItem);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { write } });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:test-image" });
  vi.stubGlobal("fetch", vi.fn(async () => ({ blob: async () => new Blob(["png"], { type: "image/png" }) })));

  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><ToolAttachments list={[image]} /></AppContext>));
  await act(async () => { await Promise.resolve(); });
  const copy = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Copy Image")!;
  expect(copy).toBeDefined();
  await act(async () => copy.click());
  expect(write).toHaveBeenCalledTimes(1);
  expect(clipboardItem).toHaveBeenCalledTimes(1);
  const png = (clipboardItem.mock.calls[0]![0] as { "image/png": Promise<Blob> })["image/png"];
  expect((await png).type).toBe("image/png");
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Image copied");
  expect(copy.textContent).toBe("Copied");
});


function mountMessages(call: Call, list: Parameters<typeof MessageAttachments>[0]["list"]) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  root.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><MessageAttachments list={list} /></AppContext>);
  return host;
}

it("loads every sent image without a click and leaves text files as chips", async () => {
  const first = { id: "sent-first", name: "first.png", mimeType: "image/png", size: 3 };
  const second = { ...first, id: "sent-second", name: "second.png" };
  const text = { id: "sent-text", name: "notes.txt", mimeType: "text/plain", size: 5 };
  const call = vi.fn(async (_method, { id }) => ({ dataBase64: btoa(id === text.id ? "hello" : "png") })) as unknown as Call;
  const objectUrl = vi.fn((blob: Blob) => `blob:sent-${blob.size}-${objectUrl.mock.calls.length}`);
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: objectUrl });
  let host!: HTMLDivElement;
  await act(async () => { host = mountMessages(call, [first, text, second]); });
  expect(call).toHaveBeenCalledTimes(2);
  expect(call).toHaveBeenCalledWith("attachment/get", { id: first.id });
  expect(call).toHaveBeenCalledWith("attachment/get", { id: second.id });
  expect([...host.querySelectorAll("img")].map((img) => img.alt)).toEqual([first.name, second.name]);
  expect(objectUrl.mock.calls.map(([blob]) => [blob.type, blob.size])).toEqual([["image/png", 3], ["image/png", 3]]);
  expect(host.querySelectorAll(".attachment-chip")).toHaveLength(1);
  expect(host.querySelector(".attachment-chip")?.textContent).toBe(text.name);
  await act(async () => host.querySelector<HTMLButtonElement>(".tool-image-button")!.click());
  expect(document.querySelector(".image-viewer img")?.getAttribute("src")).toBe(host.querySelector("img")?.src);
  await act(async () => host.querySelector<HTMLButtonElement>(".attachment-chip")!.click());
  expect(host.querySelector("pre")?.textContent).toBe("hello");
  expect(host.querySelectorAll(".tool-image")).toHaveLength(2);
});

it("shows loading, a fetch failure, and retries the actual sent attachment", async () => {
  const info = { id: "sent-retry", name: "retry.png", mimeType: "image/png", size: 3 };
  let reject!: (reason: Error) => void;
  const call = vi.fn().mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }))
    .mockResolvedValue({ dataBase64: btoa("png") });
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: () => "blob:retry" });
  let host!: HTMLDivElement;
  await act(async () => { host = mountMessages(call as Call, [info]); });
  expect(host.querySelector('[aria-busy="true"]')?.textContent).toBe("Loading image…");
  await act(async () => reject(new Error("Offline")));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Offline");
  await act(async () => host.querySelector<HTMLButtonElement>(".tool-image-slot button")!.click());
  expect(call).toHaveBeenCalledTimes(2);
  expect(host.querySelector("img")?.src).toBe("blob:retry");
  await act(async () => host.querySelector("img")!.dispatchEvent(new Event("error")));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not load image");
  await act(async () => host.querySelector<HTMLButtonElement>(".tool-image-slot button")!.click());
  expect(call).toHaveBeenCalledTimes(3);
  expect(host.querySelector("img")?.src).toBe("blob:retry");
});
