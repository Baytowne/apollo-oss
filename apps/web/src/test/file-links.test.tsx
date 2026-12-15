// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext } from "../context";
import { DownloadProject, Prose, saveToFolder } from "../views/common";
import { isReadableDocument, localDocumentPath, markdownUrlTransform, spaceSafeLinks } from "../views/file-links";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.restoreAllMocks(); });

async function render(text: string, call: ReturnType<typeof vi.fn>, project: string | null = null) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(<AppContext value={{ call: call as Call, store: new Store(), openSettings: () => {} }}><DownloadProject value={project}><Prose text={text} /></DownloadProject></AppContext>));
  return container;
}
async function click(selector: string, within: ParentNode = document) {
  await act(async () => (within.querySelector(selector) as HTMLElement).click());
}
const reviewPath = "/tmp/apollo-integration/docs/integration-review.md";

it("opens the exact broken review link only on click and renders Markdown in a portal", async () => {
  const call = vi.fn(async () => ({ path: reviewPath, text: "# Integration review\n\nThe contents are readable.\n\n| Gate | Status |\n| --- | --- |\n| RPC | Passed |" }));
  const container = await render("[review](/tmp/apollo-integration/docs/integration-review.md)", call);
  expect(call).not.toHaveBeenCalled();
  await click("a", container);
  expect(call).toHaveBeenCalledExactlyOnceWith("documents/read", { path: reviewPath });
  const dialog = document.querySelector("dialog")!;
  expect(dialog.getAttribute("aria-label")).toBe("Document");
  expect(dialog.querySelector("h1")?.textContent).toBe("Integration review");
  expect(dialog.textContent).toContain("The contents are readable.");
  expect(dialog.querySelector("table")?.textContent).toContain("Passed");
  expect(dialog.parentElement).toBe(document.body);
  expect(container.querySelector("dialog")).toBeNull();
  expect(document.querySelector("p dialog")).toBeNull();
  await click('button[aria-label="Close"]', dialog);
  expect(document.querySelector("dialog")).toBeNull();
});

it("resolves relative document links against the opened document and keeps one reader", async () => {
  const call = vi.fn(async (_method: string, { path }: { path: string }) => ({
    path, text: path === reviewPath ? "[next](<../notes/next review.md#L12>)" : "# Next review",
  }));
  await render(`[review](${reviewPath})`, call);
  await click("a");
  const originalDialog = document.querySelector("dialog");
  await click("dialog a");
  expect(document.querySelector("dialog")).toBe(originalDialog);
  expect(call).toHaveBeenLastCalledWith("documents/read", { path: "/tmp/apollo-integration/notes/next review.md" });
  expect(document.querySelectorAll("dialog")).toHaveLength(1);
  expect(document.querySelector("dialog h1")?.textContent).toBe("Next review");
});

it.each([
  ["/tmp/My Report.md:12", "/tmp/My Report.md"],
  ["/tmp/My%20Report.md#L12-L14", "/tmp/My Report.md"],
  ["C:/work/My Report.md:12", "C:/work/My Report.md"],
  ["C:%5Cwork%5CMy%20Report.md#L12", "C:\\work\\My Report.md"],
  // Agents often write file:// links; a local one opens like the plain path (the Geo Research chat's dead blue links).
  ["file:///Users/alex/Research/REPORT.md", "/Users/alex/Research/REPORT.md"],
  ["file:///tmp/My%20Report.md", "/tmp/My Report.md"],
  ["file://localhost/tmp/review.md", "/tmp/review.md"],
  ["file:///C:/work/My%20Report.md", "C:/work/My Report.md"],
])("opens absolute Markdown href %s", async (href, path) => {
  const call = vi.fn(async () => ({ path, text: "file contents" }));
  await render(`[open](<${href}>)`, call);
  await click("a");
  expect(call).toHaveBeenCalledExactlyOnceWith("documents/read", { path });
  expect(document.querySelector("dialog")?.textContent).toContain("file contents");
});

it("resolves Windows relative paths and rejects drive-relative paths", () => {
  expect(localDocumentPath("../notes/review.md:4", "C:\\work\\docs\\index.md")).toBe("C:\\work\\notes\\review.md");
  expect(localDocumentPath("C:review.md")).toBeNull();
  expect(localDocumentPath("javascript:alert", reviewPath)).toBeNull();
});

it.each(["javascript:alert%281%29", "%6Aavascript:alert%281%29", "data:text/html,hello", "//evil.example/path", "/%2Fevil.example/path", "%5C%5Cevil.example/path", "/%5Cevil.example/path", "file://evil.example/share/review.md", "file:////evil.example/share/review.md", "file:///%2Fevil.example/path"])("blocks unsafe href %s", async (href) => {
  const call = vi.fn();
  await render(`[unsafe](${href})`, call);
  expect(document.querySelector("a")?.getAttribute("href")).toBeNull();
  expect(call).not.toHaveBeenCalled();
  expect(markdownUrlTransform(href, "href")).toBe("");
});

it("keeps http and mailto external and renders raw HTML as inert text", async () => {
  const call = vi.fn();
  await render('[site](https://example.com/path) [mail](mailto:owner@example.com)\n\n<script>window.pwned = true</script>', call);
  const links = [...document.querySelectorAll("a")];
  expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com/path", "mailto:owner@example.com"]);
  expect(links.every((a) => a.target === "_blank" && a.rel.includes("noopener"))).toBe(true);
  expect(document.querySelector("script")).toBeNull();
  expect(call).not.toHaveBeenCalled();
});

it.each(["html", "js", "txt"])("renders %s documents as code without executing markup", async (extension) => {
  const path = "/tmp/source." + extension;
  const text = "<script>alert('bad')</script>\n<img src=x onerror=alert(1)>";
  const call = vi.fn(async () => ({ path, text }));
  await render(`[source](${path})`, call);
  await click("a");
  expect(document.querySelector("dialog pre code")?.textContent).toBe(text);
  expect(document.querySelector("dialog script, dialog img")).toBeNull();
});

it("shows loading and retry, then ignores a response after the reader closes", async () => {
  const pending = Promise.withResolvers<{ path: string; text: string }>();
  const call = vi.fn().mockRejectedValueOnce(new Error("Document not found.")).mockImplementationOnce(() => pending.promise);
  await render(`[review](${reviewPath})`, call);
  await click("a");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Document not found.");
  await click(".document-error button");
  expect(document.querySelector('[role="status"]')?.textContent).toBe("Loading document…");
  await click('button[aria-label="Close"]');
  await act(async () => pending.resolve({ path: reviewPath, text: "# Late result" }));
  expect(document.querySelector("dialog")).toBeNull();
  expect(document.body.textContent).not.toContain("Late result");
});

it("retries successfully and reports empty documents", async () => {
  const call = vi.fn().mockRejectedValueOnce(new Error("Disconnected")).mockResolvedValueOnce({ path: reviewPath, text: "" });
  await render(`[review](${reviewPath})`, call);
  await click("a");
  await click(".document-error button");
  expect(document.querySelector("dialog")?.textContent).toContain("This document is empty.");
  expect(document.querySelector('[role="alert"]')).toBeNull();
});

it("continues to load local videos through media RPCs", async () => {
  const create = vi.fn(() => "blob:preview");
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL { static createObjectURL = create; static revokeObjectURL = revoke; });
  try {
    const call = vi.fn(async (method: string) => method === "media/info"
      ? { size: 3, mimeType: "video/mp4", modifiedAt: 1 } : { dataBase64: "YWJj" });
    await render("[clip](/tmp/clip.mp4)", call);
    expect(call).not.toHaveBeenCalled();
    await click("a");
    expect(call).toHaveBeenNthCalledWith(1, "media/info", { path: "/tmp/clip.mp4" });
    expect(call).toHaveBeenNthCalledWith(2, "media/chunk", { path: "/tmp/clip.mp4", offset: 0, modifiedAt: 1 });
    expect(document.querySelector("video")?.getAttribute("src")).toBe("blob:preview");
    act(() => root?.unmount()); root = null;
    expect(revoke).toHaveBeenCalledWith("blob:preview");
  } finally { vi.unstubAllGlobals(); }
});

describe("local video and audio in replies", () => {
  const media = (mimeType: string, size = 3) => vi.fn(async (method: string) => method === "media/info"
    ? { size, mimeType, modifiedAt: 1 } : { dataBase64: "YWJj" });
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  // Unmount first: the players release their object URLs through the stubbed URL.
  afterEach(() => { act(() => root?.unmount()); root = null; vi.unstubAllGlobals(); });
  const stubUrls = () => vi.stubGlobal("URL", class extends URL { static createObjectURL = vi.fn(() => "blob:media"); static revokeObjectURL = vi.fn(); });

  it("image syntax for a video shows the player in place, with its name and a Download, spaces in the path included", async () => {
    stubUrls();
    const call = media("video/mp4");
    const container = await render("Here it is:\n\n![Bridge picket march](/Volumes/Samsung SSD/caps/picket march.mp4)", call);
    await settle();
    expect(call).toHaveBeenCalledWith("media/info", { path: "/Volumes/Samsung SSD/caps/picket march.mp4" });
    expect(container.querySelector(".local-media video")?.getAttribute("src")).toBe("blob:media");
    expect(container.querySelector(".local-media-caption")?.textContent).toContain("Bridge picket march");
    expect(container.querySelector('button[aria-label="Download picket march.mp4"]')).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).not.toContain("](");
  });

  it("image syntax for an mp3 shows an audio player", async () => {
    stubUrls();
    const container = await render("![take 2](/tmp/vocals/take 2.mp3)", media("audio/mpeg"));
    await settle();
    expect(container.querySelector(".local-media.is-audio audio")?.getAttribute("src")).toBe("blob:media");
  });

  it("a link to an mp3 plays it on click instead of downloading it", async () => {
    stubUrls();
    const call = media("audio/mpeg");
    await render("[take 2](/tmp/take2.mp3)", call);
    expect(call).not.toHaveBeenCalled();
    await click("a");
    expect(call).toHaveBeenNthCalledWith(1, "media/info", { path: "/tmp/take2.mp3" });
    expect(call).not.toHaveBeenCalledWith("files/info", expect.anything());
    expect(document.querySelector("audio")?.getAttribute("src")).toBe("blob:media");
    await click("a");
    expect(document.querySelector("audio")).toBeNull();
  });

  it("a large embedded video waits for a click before loading its bytes", async () => {
    stubUrls();
    const call = media("video/mp4", 90 * 1024 * 1024);
    const container = await render("![long](/tmp/long.mp4)", call);
    await settle();
    expect(call.mock.calls.map((c) => c[0])).toEqual(["media/info"]);
    expect(container.querySelector(".local-media-slot button")?.textContent).toBe("Load video (90.0 MB)");
    expect(container.querySelector("video")).toBeNull();
  });
});

it("wraps local paths with spaces so CommonMark keeps the link, leaving code and URLs alone", () => {
  expect(spaceSafeLinks("![B](/Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png)")).toBe("![B](</Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png>)");
  expect(spaceSafeLinks("[doc](C:\\My Docs\\a.md) and [x](/no-spaces.md)")).toBe("[doc](<C:\\My Docs\\a.md>) and [x](/no-spaces.md)");
  expect(spaceSafeLinks("`![a](/a b.png)` and ```")).toBe("`![a](/a b.png)` and ```");
  expect(spaceSafeLinks("```md\n![a](/a b.png)\n```\n![a](/a b.png)")).toBe("```md\n![a](/a b.png)\n```\n![a](</a b.png>)");
  expect(spaceSafeLinks("[site](https://example.com/a b) [rel](notes/a b.md) [w](</a b.png>)")).toBe("[site](https://example.com/a b) [rel](notes/a b.md) [w](</a b.png>)");
});

it("shows a reply's local images inline, spaces in the path included, with the text around them", async () => {
  const bytes = btoa("\x89PNG");
  const call = vi.fn(async (method: string, params: { path: string }) => {
    if (method === "media/info") return params.path.includes("missing") ? Promise.reject(new Error("media file not found")) : { size: 4, mimeType: "image/png", modifiedAt: 1 };
    if (method === "media/chunk") return { dataBase64: bytes };
    throw new Error(method);
  });
  Reflect.set(URL, "createObjectURL", () => "blob:shot");
  const text = "![Job card](/Volumes/Samsung SSD/Projects/Pompeii/captures/jobcard-v2.jpg)\n\n**B: small gold ring** ![B](/Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png)\n\n![C](/Volumes/Samsung SSD/missing.png)";
  const container = await render(text, call as never);
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(container.textContent).not.toContain("](");
  expect(container.textContent).toContain("B: small gold ring");
  const images = [...container.querySelectorAll<HTMLImageElement>(".tool-image img")];
  expect(images.map((i) => [i.alt, i.getAttribute("src")])).toEqual([["Job card", "blob:shot"], ["B", "blob:shot"]]);
  expect(call).toHaveBeenCalledWith("media/info", { path: "/Volumes/Samsung SSD/Projects/Pompeii/captures/lvlcrop_ZZ_LB.png" });
  expect(container.querySelector("p .tool-image")).toBeNull();
  // A missing file says so and names the path, never raw Markdown.
  expect(container.textContent).toContain("media file not found");
  expect(container.textContent).toContain("/Volumes/Samsung SSD/missing.png");
});

describe("local file downloads", () => {
  const exportsDir = "/Users/alex/HandyMouse/exports";
  // Every byte value across two chunks plus a tail: base64 and chunk joins must be exact.
  const payload = Uint8Array.from({ length: 256 * 1024 + 300 }, (_, i) => (i * 7 + (i >> 9)) & 0xff);
  const b64 = (u: Uint8Array) => { let s = ""; for (const b of u) s += String.fromCharCode(b); return btoa(s); };
  function fakeCore(name: string, mimeType: string, data: Uint8Array, fail?: string) {
    return vi.fn(async (method: string, params: { path: string; offset?: number }) => {
      if (method === "files/info") {
        if (fail) throw new Error(fail);
        return { path: params.path, name, size: data.length, mimeType, modifiedAt: 7, host: "Studio-Mac.local" };
      }
      if (method === "files/chunk") return { dataBase64: b64(data.subarray(params.offset!, params.offset! + 256 * 1024)) };
      throw new Error(`unexpected ${method}`);
    });
  }
  function captureDownloads() {
    const blobs: Blob[] = [];
    const saved: { href: string; download: string }[] = [];
    vi.stubGlobal("URL", class extends URL {
      static createObjectURL = vi.fn((b: Blob) => { blobs.push(b); return `blob:file-${blobs.length}`; });
      static revokeObjectURL = vi.fn();
    });
    const original = HTMLAnchorElement.prototype.click;
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      if (this.download) saved.push({ href: this.getAttribute("href")!, download: this.download });
      else original.call(this);
    });
    return { blobs, saved };
  }
  afterEach(() => vi.unstubAllGlobals());
  const read = (blob: Blob) => new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });

  it.each([
    ["monitor-hz-mac-full-captions.srt", "application/x-subrip"],
    ["monitor-hz-mac-cover.png", "image/png"],
  ])("a link to %s saves that file with its own name and exact bytes, only on click", async (name, mimeType) => {
    const { blobs, saved } = captureDownloads();
    const call = fakeCore(name, mimeType, payload);
    const path = `${exportsDir}/${name}`;
    // A link (not an image embed) to a png downloads; the SRT never goes to the text reader.
    await render(`[Download](${path})`, call);
    expect(call).not.toHaveBeenCalled();
    await click("a");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(call.mock.calls.map((c) => c[0])).toEqual(["files/info", "files/chunk", "files/chunk"]);
    expect(call).toHaveBeenNthCalledWith(2, "files/chunk", { path, offset: 0, modifiedAt: 7 });
    expect(call).toHaveBeenNthCalledWith(3, "files/chunk", { path, offset: 256 * 1024, modifiedAt: 7 });
    expect(call).not.toHaveBeenCalledWith("documents/read", expect.anything());
    expect(saved).toEqual([{ href: "blob:file-1", download: name }]);
    expect(blobs[0]!.type).toBe(mimeType);
    expect(await read(blobs[0]!)).toEqual(payload);
    expect(document.querySelector("dialog")).toBeNull();
    expect(document.body.textContent).toContain(`Downloaded ${name}`);
    expect(document.body.textContent).toContain("Studio-Mac.local");
  });

  it("videos keep the inline player and gain a Download button that saves the original bytes", async () => {
    const { blobs, saved } = captureDownloads();
    const call = fakeCore("monitor-hz-mac.mp4", "video/mp4", payload);
    await render(`[Mac Short](${exportsDir}/monitor-hz-mac.mp4)`, call);
    await click('button[aria-label="Download monitor-hz-mac.mp4"]');
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(call.mock.calls[0]).toEqual(["files/info", { path: `${exportsDir}/monitor-hz-mac.mp4` }]);
    expect(saved).toEqual([{ href: "blob:file-1", download: "monitor-hz-mac.mp4" }]);
    expect(await read(blobs[0]!)).toEqual(payload);
    expect(document.querySelector("video")).toBeNull();
  });

  it("the desktop Save dialog opens in the link's folder, else the project's, else the usual place", async () => {
    expect(saveToFolder("save to G:\\Youtube")).toBe("G:\\Youtube");
    expect(saveToFolder("Save To  G:\\My Videos ")).toBe("G:\\My Videos");
    expect(saveToFolder("Download the cover")).toBeNull();
    const prepared: (string | null)[] = [];
    vi.stubGlobal("apollo", { prepareDownload: vi.fn(async (f: string | null) => void prepared.push(f)), downloadFolders: async () => ({ "D:/Projects/YoutubeManager": "G:\\Youtube" }) });
    const run = async (text: string, project: string | null) => {
      const { saved } = captureDownloads();
      await render(text, fakeCore("ep12.mp4", "video/mp4", payload), project);
      await click('button[aria-label="Download ep12.mp4"]');
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(saved).toHaveLength(1);
      act(() => root?.unmount()); root = null; document.body.innerHTML = "";
    };
    await run(`[Ep 12](${exportsDir}/ep12.mp4)`, "D:/Projects/YoutubeManager");
    await run(`[Ep 12](${exportsDir}/ep12.mp4 "save to G:\\Youtube\\Shorts")`, "D:/Projects/YoutubeManager");
    await run(`[Ep 12](${exportsDir}/ep12.mp4)`, "D:/Projects/Other");
    await run(`[Ep 12](${exportsDir}/ep12.mp4)`, null);
    expect(prepared).toEqual(["G:\\Youtube", "G:\\Youtube\\Shorts", null, null]);
  });

  it("a missing or refused file reports the core's error beside the link and saves nothing", async () => {
    const { saved } = captureDownloads();
    const call = fakeCore("gone.zip", "application/zip", payload, "File not found on Studio-Mac.local.");
    await render(`[archive](${exportsDir}/gone.zip)`, call);
    await click("a");
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(saved).toEqual([]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("File not found on Studio-Mac.local.");
  });

  it("readable documents still open in the reader and offer a Download", async () => {
    const call = vi.fn(async () => ({ path: reviewPath, text: "# Review" }));
    await render(`[review](${reviewPath})`, call);
    await click("a");
    expect(call).toHaveBeenCalledExactlyOnceWith("documents/read", { path: reviewPath });
    expect(document.querySelector('dialog button[aria-label="Download integration-review.md"]')).not.toBeNull();
  });

  it("classifies links by what the reader can show", () => {
    expect(isReadableDocument("/a/notes.md")).toBe(true);
    expect(isReadableDocument("C:\\x\\README")).toBe(true);
    expect(isReadableDocument("/a/b.srt")).toBe(false);
    expect(isReadableDocument("/a/b.PNG")).toBe(false);
    expect(isReadableDocument("/a/b.mp4")).toBe(false);
  });
});
