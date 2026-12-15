// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Thread } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { NewChat } from "../views/NewChat";
import { ACCEPT, MessageAttachments, VIDEO_CHUNK_BYTES } from "../views/attachments";
import { frameSize, frameSource, frameTimes } from "../views/video-frames";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
const realExtract = frameSource.extract;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  frameSource.extract = realExtract;
  vi.unstubAllGlobals();
});

const tick = async () => {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
};
const made = (id: string, params: unknown): { thread: Thread } => ({ thread: { id, title: "t", projectRoot: null, connectionId: "local", model: "litellm/test", mode: "normal", autonomy: "low", status: "idle", createdAt: "x", updatedAt: "x", usage: null, ...(params as object) } as Thread });

async function mount(call: Call) {
  const store = new Store();
  store.patch({ connections: [{ id: "local", kind: "local", name: "My PC", settings: {}, health: "ok", lastCheckedAt: null, lastError: null }], models: [{ id: "litellm/test", provider: "litellm", contextWindow: null }], defaultModel: "litellm/test" });
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}><NewChat onOpen={() => {}} /></AppContext>));
  const drop = async (files: File[]) => {
    const ev = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(ev, "dataTransfer", { value: { types: ["Files"], files } });
    await act(async () => el.querySelector(".composer-surface")!.dispatchEvent(ev));
    await tick();
  };
  return { el, drop };
}

it("the picker takes MP4, M4V, MOV and WebM alongside text and images", async () => {
  expect(ACCEPT.split(",")).toEqual(expect.arrayContaining([".mp4", ".m4v", ".mov", ".webm", ".png", ".txt"]));
  const { el } = await mount((async () => ({})) as Call);
  expect(el.querySelector<HTMLInputElement>('input[type="file"]')!.accept).toContain(".mov");
});

it("uploads a video in ordered 4 MiB chunks with progress and the browser's frames, and refuses one over 512 MB", async () => {
  const calls: { method: string; params: any }[] = [];
  let gate: (() => void) | null = null;
  frameSource.extract = async () => ({ durationSeconds: 3, width: 640, height: 360, frames: [{ blob: new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: "image/jpeg" }), atSeconds: 0.5 }] });
  const call = (async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "attachment/begin") return { uploadId: "up-1", chunkBytes: VIDEO_CHUNK_BYTES };
    if (method === "attachment/put") return { id: "frame-1", name: params.name, mimeType: "image/jpeg", size: 3 };
    if (method === "attachment/chunk") {
      if (params.offset === VIDEO_CHUNK_BYTES) await new Promise<void>((r) => { gate = r; });
      return { received: params.offset + atob(params.dataBase64).length };
    }
    if (method === "attachment/finish") return { id: "video-1", name: "clip.mov", mimeType: "video/quicktime", size: 9 * 1024 * 1024, video: { durationSeconds: 3, width: 640, height: 360, codec: null, frames: 1 } };
    if (method === "thread/create") return made("created", params);
    return { turnId: "turn" };
  }) as Call;
  const { el, drop } = await mount(call);

  const huge = new File(["x"], "huge.mp4", { type: "video/mp4" });
  Object.defineProperty(huge, "size", { value: 512 * 1024 * 1024 + 1 });
  await drop([huge]);
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("videos are limited to 512 MB");
  expect(calls).toEqual([]);

  const bytes = new Uint8Array(9 * 1024 * 1024).fill(7);
  await drop([new File([bytes], "clip.mov", { type: "video/quicktime" })]);
  // Paused on the second chunk: the chip shows how far it got.
  expect(el.querySelector(".attachment-chip")!.textContent).toContain("Uploading 44% of 9.0 MB");
  expect(el.querySelector<HTMLProgressElement>(".attachment-progress")!.value).toBeCloseTo(4 / 9, 2);
  expect(el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.disabled).toBe(true);
  await act(async () => gate!());
  await tick();
  expect(calls.map((c) => c.method)).toEqual(["attachment/begin", "attachment/put", "attachment/chunk", "attachment/chunk", "attachment/chunk", "attachment/finish"]);
  expect(calls[0]!.params).toEqual({ name: "clip.mov", mimeType: "video/quicktime", size: bytes.length });
  expect(calls[1]!.params).toMatchObject({ name: "clip.mov frame 1 at 0.5s.jpg", mimeType: "image/jpeg" });
  expect(calls.filter((c) => c.method === "attachment/chunk").map((c) => c.params.offset)).toEqual([0, VIDEO_CHUNK_BYTES, 2 * VIDEO_CHUNK_BYTES]);
  expect(calls.at(-1)!.params).toEqual({ uploadId: "up-1", frames: [{ attachmentId: "frame-1", atSeconds: 0.5 }], width: 640, height: 360, durationSeconds: 3 });
  expect(el.querySelector(".attachment-chip")!.textContent).toContain("9.0 MB");
  expect(el.querySelector(".attachment-progress")).toBeNull();

  const setText = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  const area = el.querySelector("textarea")!;
  await act(async () => { setText.call(area, "convert this to a gif"); area.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Start chat"]')!.click());
  expect(calls.at(-1)).toEqual({ method: "thread/prompt", params: { threadId: "created", text: "convert this to a gif", attachmentIds: ["video-1"] } });
});

it("a removed chip stops its upload and aborts it; a failed chunk aborts and says why", async () => {
  const calls: { method: string; params: any }[] = [];
  let gate: (() => void) | null = null;
  let fail = false;
  frameSource.extract = async () => null;
  const call = (async (method: string, params: any) => {
    calls.push({ method, params });
    if (method === "attachment/begin") return { uploadId: `up-${calls.length}`, chunkBytes: VIDEO_CHUNK_BYTES };
    if (method === "attachment/chunk") {
      if (fail) throw new Error("disk full");
      await new Promise<void>((r) => { gate = r; });
      return { received: params.offset + atob(params.dataBase64).length };
    }
    return { aborted: true };
  }) as Call;
  const { el, drop } = await mount(call);
  await drop([new File([new Uint8Array(5 * 1024 * 1024)], "a.webm", { type: "video/webm" })]);
  await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label="Remove a.webm"]')!.click());
  await act(async () => gate!());
  await tick();
  expect(calls.map((c) => c.method)).toEqual(["attachment/begin", "attachment/chunk", "attachment/abort"]);
  expect(el.querySelector(".attachment-chip")).toBeNull();

  fail = true;
  await drop([new File([new Uint8Array(10)], "b.m4v", { type: "" })]);
  expect(calls.at(-3)).toEqual({ method: "attachment/begin", params: { name: "b.m4v", mimeType: "video/mp4", size: 10 } });
  expect(calls.at(-1)!.method).toBe("attachment/abort");
  expect(el.querySelector('[role="alert"]')!.textContent).toContain("b.m4v: disk full");
  expect(el.querySelector(".attachment-chip")).toBeNull();
});

it("a sent video plays in place from ranged reads, with its name and size; a large one waits for a click", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const objectUrl = vi.fn((blob: Blob) => `blob:video-${blob.size}`);
  Object.defineProperty(URL, "createObjectURL", { configurable: true, value: objectUrl });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: () => {} });
  const reads: any[] = [];
  const call = (async (method: string, params: any) => {
    reads.push({ method, params });
    return { dataBase64: btoa("x".repeat(Math.min(params.length, 1_500_000 - params.offset))) };
  }) as Call;
  const video = { id: "v1", name: "clip.mp4", mimeType: "video/mp4", size: 1_500_000 };
  const big = { id: "v2", name: "long.mov", mimeType: "video/quicktime", size: 40 * 1024 * 1024 };
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<AppContext value={{ call, store: new Store(), openSettings: () => {} }}><MessageAttachments list={[video, big]} /></AppContext>));
  await tick();
  expect(reads).toEqual([
    { method: "attachment/chunk-read", params: { id: "v1", offset: 0, length: 1024 * 1024 } },
    { method: "attachment/chunk-read", params: { id: "v1", offset: 1024 * 1024, length: 1024 * 1024 } },
  ]);
  const player = host.querySelector<HTMLVideoElement>(".attachment-video video")!;
  expect(player.getAttribute("src")).toBe("blob:video-1500000");
  expect(host.querySelectorAll(".attachment-video")[0]!.textContent).toContain("clip.mp4 · 1.4 MB");
  expect(host.querySelector(".attachment-chip")).toBeNull();
  const load = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Load video (40.0 MB)")!;
  expect(load).toBeDefined();
  expect(reads.some((r) => r.params.id === "v2")).toBe(false);
});

it("frame rules match the core: times per second up to 8, at most 768 px, never upscaled", () => {
  expect(frameTimes(6)).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
  expect(frameTimes(null)).toEqual([0]);
  expect(frameSize(1920, 1080)).toEqual({ width: 768, height: 432 });
  expect(frameSize(1080, 1920)).toEqual({ width: 432, height: 768 });
  expect(frameSize(640, 360)).toEqual({ width: 640, height: 360 });
});
