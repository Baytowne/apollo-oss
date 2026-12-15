// @vitest-environment jsdom
/// <reference types="node" />
// Artifacts on desktop/web: the transcript card, the pane's list/version picker, the sandboxed frame and its
// attributes, apollo://artifact links in replies, and the list reread when a page is published. Mock RPC only: this
// proves the contracts and the DOM, not that a person saw the page render in a real browser.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import type { ArtifactSummary, ArtifactVersion, ThreadId, ToolCallItem } from "@apollo/protocol";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";
import { AppContext, useApp } from "../context";
import { ARTIFACTS_DEFAULT, ARTIFACTS_MAX, ARTIFACTS_MIN, ArtifactCard, ArtifactsHandle, ArtifactsPane, clampArtifacts, publishedArtifact, useArtifacts } from "../views/Artifacts";
import { OPEN_ARTIFACT_EVENT, openArtifact, parseArtifactLink, type ArtifactRef } from "../views/artifactLinks";
import { Prose } from "../views/common";
import { markdownUrlTransform } from "../views/file-links";
import { toEntries, withWorkHistory } from "../views/Trajectory";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; });

const ID = "art_0123456789abcdef";
const OTHER = "art_fedcba9876543210";
const version = (id: string, v: number, extra: Partial<ArtifactVersion> = {}): ArtifactVersion => ({
  id, threadId: "t1", publishedBy: "t1", title: id === ID ? "Sales dashboard" : "Logo sheet", version: v, bytes: 2048 * v, sha256: "a".repeat(64),
  at: `2026-11-11T1${v}:00:00.000Z`, path: "/work/site/index.html", external: [], ...extra,
});
const summary = (id: string, n: number, extra: Partial<ArtifactVersion> = {}): ArtifactSummary => ({
  id, threadId: "t1", title: version(id, 1).title, versions: Array.from({ length: n }, (_, i) => version(id, i + 1, extra)),
});
const publishCall = (extra: Partial<ToolCallItem> = {}, output: unknown = { id: ID, title: "Sales dashboard", version: 2, url: `apollo://artifact/${ID}`, bytes: 10, note: "Published v2." }): ToolCallItem => ({
  id: "i1", threadId: "t1", turnId: "u1", createdAt: "2026-11-11T17:00:00.000Z", kind: "tool_call", toolCallId: "c1", name: "artifact", title: "artifact index.html", tier: "write",
  status: "completed", input: { action: "publish", path: "index.html" }, content: [], locations: [], output: JSON.stringify(output), error: null, startedAt: null, endedAt: "2026-11-11T17:00:01.000Z", ...extra,
});

async function mount(node: ReactNode, answer: (m: string, p: Record<string, unknown>) => unknown, store = new Store()) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const call = (async (method: string, params: Record<string, unknown>) => { calls.push({ method, params }); return answer(method, params); }) as unknown as Call;
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<AppContext value={{ call, store, openSettings: () => {} }}>{node}</AppContext>));
  await act(async () => {});
  return { el, calls, store };
}

const opened = () => {
  const refs: ArtifactRef[] = [];
  const on = (e: Event) => refs.push((e as CustomEvent<ArtifactRef>).detail);
  window.addEventListener(OPEN_ARTIFACT_EVENT, on);
  return { refs, stop: () => window.removeEventListener(OPEN_ARTIFACT_EVENT, on) };
};

it("reads a completed publish call's result; anything else is not a published artifact", () => {
  expect(publishedArtifact(publishCall())).toEqual({ id: ID, title: "Sales dashboard", version: 2, external: [] });
  expect(publishedArtifact(publishCall({ status: "failed" }))).toBeNull();
  expect(publishedArtifact(publishCall({ input: { action: "list" } }))).toBeNull();
  expect(publishedArtifact(publishCall({ name: "bash" }))).toBeNull();
  expect(publishedArtifact(publishCall({ output: "Error: nope" }))).toBeNull();
  expect(publishedArtifact(publishCall({}, { id: ID, title: "x", version: 1, external: ["https://cdn.example.com/a.js", 4] }))!.external).toEqual(["https://cdn.example.com/a.js"]);
});

it("in the transcript a publish is its own card: never folded into a tool line or finished work", () => {
  const read: ToolCallItem = { ...publishCall(), id: "i0", name: "read_file", input: { path: "a" }, output: "x" };
  const after: ToolCallItem = { ...read, id: "i2" };
  const items = [read, publishCall(), after];
  const entries = toEntries(items, "normal", new Set());
  expect(entries.map((e) => e.kind)).toEqual(["tool_call", "artifact", "tool_call"]);
  const turns = [{ id: "u1", threadId: "t1", index: 0, status: "completed", startedAt: "2026-11-11T17:00:00.000Z", endedAt: "2026-11-11T17:01:00.000Z", error: null } as never];
  // Both reads fold into the turn's finished work; the card stays out in the open.
  expect(withWorkHistory(entries, turns).map((e) => e.kind)).toEqual(["work_history", "artifact"]);
  expect(toEntries(items, "verbose", new Set()).map((e) => e.kind)).toEqual(["tool_call", "artifact", "tool_call"]);
  // A failed publish stays an ordinary (failed) tool call.
  expect(toEntries([publishCall({ status: "failed", output: "Error: too big" })], "normal", new Set()).map((e) => e.kind)).toEqual(["tool_call"]);
});

it("the card says what was published and opens the pane on that version", async () => {
  const seen = opened();
  try {
    const ui = await mount(<ArtifactCard item={publishCall({}, { id: ID, title: "Sales dashboard", version: 2, external: ["https://cdn.example.com/x.js"] })} />, () => null);
    expect(ui.el.querySelector(".artifact-card-text")!.textContent).toBe("Published Sales dashboard v2");
    expect(ui.el.querySelector(".artifact-card-warn")!.textContent).toBe("References 1 external URL that will not load");
    await act(async () => ui.el.querySelector<HTMLButtonElement>(".artifact-card-open")!.click());
    expect(seen.refs).toEqual([{ id: ID, version: 2 }]);
  } finally { seen.stop(); }
});

it("the pane lists the chat's artifacts in its header switcher, opens the requested version in a sandbox with no same-origin access, supports viewport scaling and switches versions", async () => {
  const list = [summary(ID, 2, { external: ["https://cdn.example.com/chart.js"] }), summary(OTHER, 1)];
  const html = (id: string, v: number) => `<h1>${id} v${v}</h1>`;
  const layouts: string[] = [];
  const ui = await mount(
    <ArtifactsPane list={list} open={{ id: ID, version: 2 }} layout="stage" onLayout={(next) => layouts.push(next)} />,
    (m, p) =>
      m === "artifact/get"
        ? { artifact: version(p.id as string, (p.version as number) ?? 2, p.id === ID ? { external: ["https://cdn.example.com/chart.js"] } : {}), versions: list.find((a) => a.id === p.id)!.versions, html: html(p.id as string, (p.version as number) ?? 2) }
        : null,
  );
  expect(ui.calls).toEqual([{ method: "artifact/get", params: { id: ID, version: 2 } }]);
  expect(ui.el.querySelector(".artifact-title")!.textContent).toBe("Sales dashboard");
  // Metadata stays tucked behind the info button until clicked.
  expect(ui.el.querySelector(".artifact-meta")).toBeNull();
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button[aria-label='Artifact details']")!.click());
  expect(ui.el.querySelector(".artifact-meta")!.textContent).toContain("Sandboxed · no network");
  expect(ui.el.querySelector(".artifact-warning summary")!.textContent).toBe("This page references 1 external URL. The viewer has no network, so they do not load.");

  // Switch between Stage and Dock, and test viewport modes (Fit, 1280, 390).
  await act(async () => ui.el.querySelector<HTMLButtonElement>("button[aria-label='Dock to side']")!.click());
  expect(layouts).toEqual(["dock"]);
  expect(ui.el.querySelector(".artifact-canvas")!.getAttribute("data-viewport")).toBe("fit");
  await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>(".artifact-viewport-seg button")].find((b) => b.textContent === "1280")!.click());
  expect(ui.el.querySelector(".artifact-canvas")!.getAttribute("data-viewport")).toBe("desktop");
  await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>(".artifact-viewport-seg button")].find((b) => b.textContent === "390")!.click());
  expect(ui.el.querySelector(".artifact-canvas")!.getAttribute("data-viewport")).toBe("mobile");
  await act(async () => [...ui.el.querySelectorAll<HTMLButtonElement>(".artifact-viewport-seg button")].find((b) => b.textContent === "Fit")!.click());

  const frame = ui.el.querySelector<HTMLIFrameElement>("iframe.artifact-frame")!;
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.getAttribute("sandbox")).not.toMatch(/allow-same-origin|allow-top-navigation|allow-popups|allow-forms/);
  expect(frame.getAttribute("src")).toMatch(/artifact-frame\.html$/);
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.getAttribute("title")).toBe("Sales dashboard");

  // The host page says it is ready: the page goes to that frame only, and nothing else answers it.
  const posted: unknown[] = [];
  const win = frame.contentWindow!;
  win.postMessage = ((m: unknown) => void posted.push(m)) as typeof win.postMessage;
  await act(async () => window.dispatchEvent(new MessageEvent("message", { data: { artifactReady: true }, source: win })));
  await act(async () => window.dispatchEvent(new MessageEvent("message", { data: { artifactReady: true }, source: window })));
  // Only to that frame, only the page (the host page keeps the first copy).
  expect(posted.length).toBeGreaterThan(0);
  expect(posted.every((m) => JSON.stringify(m) === JSON.stringify({ artifact: html(ID, 2) }))).toBe(true);
  const before = posted.length;
  await act(async () => frame.dispatchEvent(new Event("load")));
  expect(posted.length).toBe(before + 1);
  await act(async () => window.dispatchEvent(new MessageEvent("message", { data: { artifactBlocked: "https://example.com/next" }, source: win })));
  expect(ui.el.textContent).toContain("Links do not open from an artifact: https://example.com/next");

  const select = ui.el.querySelector<HTMLSelectElement>("select[aria-label='Version']")!;
  expect([...select.options].map((o) => o.value)).toEqual(["2", "1"]);
  await act(async () => { select.value = "1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(ui.calls.at(-1)).toEqual({ method: "artifact/get", params: { id: ID, version: 1 } });
  expect(ui.el.querySelector<HTMLIFrameElement>("iframe.artifact-frame")).not.toBe(frame);

  // Open the compact header switcher popover and switch to the other artifact.
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".artifact-switcher")!.click());
  expect([...ui.el.querySelectorAll(".artifact-list-title")].map((n) => n.textContent)).toEqual(["Sales dashboard", "Logo sheet"]);
  expect(ui.el.querySelector(".artifact-list [aria-current='true'] .artifact-list-title")!.textContent).toBe("Sales dashboard");
  await act(async () => ui.el.querySelectorAll<HTMLButtonElement>(".artifact-list button")[1]!.click());
  expect(ui.calls.at(-1)).toEqual({ method: "artifact/get", params: { id: OTHER } });
  expect(ui.el.querySelector(".artifact-warning")).toBeNull();
  expect(ui.el.querySelector(".artifact-list")).toBeNull();
});

it("without a requested artifact the newest one opens; an empty chat says how one is made; a failed read says so", async () => {
  const one = await mount(<ArtifactsPane list={[summary(OTHER, 1), summary(ID, 2)]} open={null} />, (_m, p) => ({ artifact: version(p.id as string, 1), versions: [version(p.id as string, 1)], html: "<p>x</p>" }));
  expect(one.calls[0]).toEqual({ method: "artifact/get", params: { id: OTHER } });
  act(() => root?.unmount());
  const empty = await mount(<ArtifactsPane list={[]} open={null} />, () => null);
  expect(empty.el.textContent).toContain("No artifacts in this chat yet");
  expect(empty.calls).toEqual([]);
  act(() => root?.unmount());
  const failed = await mount(<ArtifactsPane list={[]} open={{ id: ID }} />, () => { throw new Error("no artifact art_0123456789abcdef"); });
  expect(failed.el.querySelector("[role='alert']")!.textContent).toContain("Couldn't open the artifact");
  expect(failed.el.querySelector("iframe")).toBeNull();
});

it("an artifact another chat owns (an agent's card) still opens and is listed", async () => {
  const theirs = summary(OTHER, 1);
  const ui = await mount(<ArtifactsPane list={[summary(ID, 1)]} open={{ id: OTHER }} />, () => ({ artifact: theirs.versions[0], versions: theirs.versions, html: "<p>agent</p>" }));
  expect(ui.el.querySelector(".artifact-title")!.textContent).toBe("Logo sheet");
  await act(async () => ui.el.querySelector<HTMLButtonElement>(".artifact-switcher")!.click());
  expect([...ui.el.querySelectorAll(".artifact-list-title")].map((n) => n.textContent)).toEqual(["Logo sheet", "Sales dashboard"]);
});

function ListProbe({ threadId }: { threadId: ThreadId }) {
  const { call, store } = useApp();
  const list = useArtifacts(call, store, threadId);
  return <output>{list === null ? "loading" : list.map((a) => a.title).join(",") || "none"}</output>;
}

it("the chat's list is read once, and again when artifact/published arrives for that chat only; older cores read as none", async () => {
  const store = new Store();
  store.patch({ connState: "open" });
  let reads = 0;
  const ui = await mount(<ListProbe threadId="t1" />, (m) => { if (m !== "artifact/list") return null; reads++; return { artifacts: reads > 1 ? [summary(ID, 1)] : [] }; }, store);
  expect(ui.el.textContent).toBe("none");
  const published = (threadId: string, seq: number) => act(async () => { store.apply({ seq, threadId, at: "2026-11-11T17:00:00.000Z", event: { type: "artifact/published", ...version(ID, 1), threadId } }); });
  await published("other", 5);
  expect(reads).toBe(1);
  await published("t1", 6);
  await act(async () => {});
  expect(reads).toBe(2);
  expect(ui.el.textContent).toBe("Sales dashboard");
  act(() => root?.unmount());
  const old = await mount(<ListProbe threadId="t1" />, () => { throw new Error("unknown rpc: artifact/list"); }, store);
  expect(old.el.textContent).toBe("none");
});

it("apollo://artifact links in replies survive the URL policy and open the pane; other apollo: links do not", async () => {
  expect(parseArtifactLink(`apollo://artifact/${ID}`)).toEqual({ id: ID });
  expect(parseArtifactLink(`APOLLO://artifact/${ID.toUpperCase()}?v=3`)).toEqual({ id: ID, version: 3 });
  for (const bad of ["apollo://artifact/", "apollo://artifact/art_123", `apollo://artifact/${ID}/x`, `apollo://artifact/${ID}?v=0`, "apollo://thread/t1", "https://artifact/x", null])
    expect(parseArtifactLink(bad)).toBeNull();
  expect(markdownUrlTransform(`apollo://artifact/${ID}`, "href")).toBe(`apollo://artifact/${ID}`);
  expect(markdownUrlTransform(`apollo://artifact/${ID}`, "src")).toBe("");
  expect(markdownUrlTransform("apollo://thread/t1", "href")).toBe("");
  const seen = opened();
  try {
    const ui = await mount(<Prose text={`See [the dashboard](apollo://artifact/${ID}?v=2).`} />, () => null);
    const link = ui.el.querySelector<HTMLAnchorElement>("a.artifact-link")!;
    expect(link.textContent).toBe("the dashboard");
    await act(async () => link.click());
    expect(seen.refs).toEqual([{ id: ID, version: 2 }]);
    openArtifact({ id: OTHER });
    expect(seen.refs.at(-1)).toEqual({ id: OTHER });
  } finally { seen.stop(); }
});

it("the artifact host page allows only its own inline code: no network, no same-origin escape, links swallowed", () => {
  // vitest runs in apps/web.
  const page = readFileSync(join(process.cwd(), "public", "artifact-frame.html"), "utf8");
  const policy = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(page)![1]!;
  expect(policy).toBe("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'");
  expect(policy).not.toMatch(/connect-src|https?:|'self'/);
  expect(page).toContain("RTCPeerConnection");
  expect(page).toContain("artifactBlocked");
  // The policy is written ahead of the page's own markup.
  expect(page.indexOf("document.write('<!doctype html><meta http-equiv=\"Content-Security-Policy\"")).toBeGreaterThan(0);
});

it("resizes the Artifacts pane from its left edge by drag, keyboard and double-click", () => {
  expect([clampArtifacts(10), clampArtifacts(900.4), clampArtifacts(99999), clampArtifacts(Number.NaN)]).toEqual([ARTIFACTS_MIN, 900, ARTIFACTS_MAX, ARTIFACTS_DEFAULT]);
  const sizes: number[] = [];
  function Host() {
    const [w, setW] = useState(ARTIFACTS_DEFAULT);
    return <div className="artifacts-shell"><ArtifactsHandle width={w} onResize={(n) => { sizes.push(n); setW(n); }} /></div>;
  }
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Host />));
  const handle = host.querySelector<HTMLElement>(".artifacts-handle")!;
  expect([handle.getAttribute("role"), handle.getAttribute("aria-label")]).toEqual(["separator", "Resize artifacts"]);
  act(() => void handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(handle.getAttribute("aria-valuenow")).toBe(String(ARTIFACTS_DEFAULT + 32));
  act(() => void handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(handle.getAttribute("aria-valuenow")).toBe(String(ARTIFACTS_DEFAULT));
  // Dragging left widens the pane (it sits on the right).
  act(() => {
    handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 800, button: 0 }));
    handle.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 600 }));
    handle.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 600 }));
  });
  expect(handle.getAttribute("aria-valuenow")).toBe(String(ARTIFACTS_DEFAULT + 200));
  act(() => {
    handle.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 600, button: 0 }));
    handle.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 5000 }));
    handle.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 5000 }));
  });
  expect(handle.getAttribute("aria-valuenow")).toBe(String(ARTIFACTS_MIN));
  act(() => void handle.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
  expect(sizes.at(-1)).toBe(ARTIFACTS_DEFAULT);
});
