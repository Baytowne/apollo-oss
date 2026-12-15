import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnPlugin, type Runner, type ToolContext, type ToolHandler } from "@apollo/plugin-sdk";
import { spawnSync } from "node:child_process";
import { Browser, PROFILE_ROOT, browserCandidates, browserOptions, checkUrl, createBrowserTools, findBrowser } from "../browser.js";

const exe = findBrowser();
const ctx: ToolContext = {
  threadId: "t",
  toolCallId: "c",
  projectRoot: null,
  runner: {} as Runner,
  signal: new AbortController().signal,
  progress: () => {},
};

test("missing browser is a recoverable tool setup error, not a plugin startup crash", async () => {
  const handle = await spawnPlugin({ manifestPath: fileURLToPath(new URL("../../apollo.plugin.json", import.meta.url)), settings: { executablePath: join(tmpdir(), "apollo-no-browser-installed.exe") }, env: process.env, log: () => {}, onExit: () => {} });
  try {
    const result = await handle.callTool("browser_open", { url: "https://example.com" }, ctx, ctx.runner, ctx.progress, ctx.signal);
    assert.equal(handle.state, "active");
    assert.equal(result.isError, true);
    assert.match(result.output, /browser executablePath does not exist/);
  } finally { await handle.stop(); }
});

test("checkUrl allows only http(s)", () => {
  assert.equal(checkUrl("https://example.com/a").hostname, "example.com");
  assert.equal(checkUrl("http://127.0.0.1:8080/").port, "8080");
  for (const bad of ["file:///C:/Windows/win.ini", "javascript:alert(1)", "data:text/html,hi", "chrome://settings", "about:blank", "edge://flags"]) {
    assert.throws(() => checkUrl(bad), /not allowed/, bad);
  }
  assert.throws(() => checkUrl("not a url"), /invalid URL/);
});

const EDGE_X86 = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
test("Windows Edge under Program Files (x86) is found from copied or trimmed env", { skip: process.platform !== "win32" && "Windows only" }, () => {
  // Plain env objects lose process.env's case-insensitivity; a host may also pass no ProgramFiles vars at all.
  assert.ok(browserCandidates({ "ProgramFiles(x86)": "D:\\PF86" }).includes("D:\\PF86\\Microsoft\\Edge\\Application\\msedge.exe"));
  assert.ok(browserCandidates({ PATH: "x" }).includes(EDGE_X86));
  assert.ok(browserCandidates({ SystemDrive: "E:" }).includes("E:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"));
  if (existsSync(EDGE_X86)) {
    assert.equal(findBrowser("", {}), EDGE_X86);
    assert.equal(findBrowser("", { ...process.env }), EDGE_X86);
  }
});

test("browserOptions validates explicit path and clamps limits", () => {
  assert.throws(() => browserOptions({ executablePath: join(tmpdir(), "no-such-browser.exe") }), /does not exist/);
  if (!exe) return;
  const o = browserOptions({ executablePath: exe, maxPages: 99, timeoutMs: 5, maxExtractChars: "x" }, { APOLLO_HOME: "/h" });
  assert.equal(o.maxPages, 16);
  assert.equal(o.timeoutMs, 1000);
  assert.equal(o.maxExtractChars, 20_000);
  assert.equal(o.outputDir, join("/h", "blobs", "browser-tools"));
});

const PAGES: Record<string, string> = {
  "/": `<!doctype html><title>Home Page</title><body><h1 id="h">Hello Apollo</h1>
    <p id="p">${"lorem ".repeat(50)}</p>
    <button id="btn" onclick="document.getElementById('h').textContent='clicked!'">Press</button>
    <a id="go" href="/next">Next page</a><a id="hidden" style="display:none" href="/next">x</a></body>`,
  "/next": `<!doctype html><title>Next</title><body><p>Second page</p></body>`,
  "/tall": `<!doctype html><title>Tall</title><body style="margin:0"><div style="height:3000px;background:linear-gradient(red,blue)"></div></body>`,
};

let server: Server;
let base = "";
before(async () => {
  server = createServer((req, res) => {
    if (req.url === "/redir") return res.writeHead(302, { location: "file:///C:/Windows/win.ini" }).end();
    if (req.url === "/slow") return res.writeHead(200, { "content-type": "text/html" }).write("<title>Slow</title><p>partial");
    const html = PAGES[req.url ?? ""];
    if (!html) return res.writeHead(404).end("nope");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const run = async (tools: Record<string, ToolHandler>, name: string, input: Record<string, unknown>) => tools[name]!(input, ctx);

const winSkip = process.platform === "win32" && !process.env.APOLLO_ALLOW_BROWSER_TESTS
  ? "real browser launch disabled on Windows (prevents fresh-profile account lockout; set APOLLO_ALLOW_BROWSER_TESTS=1 to opt in)"
  : false;

test("real headless browser: open, extract, click, screenshot, bounds", { skip: (process.platform === "win32" && !process.env.APOLLO_ALLOW_BROWSER_TESTS && winSkip) || (exe ? false : "no Edge/Chrome/Chromium installed"), timeout: 120_000 }, async () => {
  const outputDir = mkdtempSync(join(tmpdir(), "apollo-shots-"));
  const browser = new Browser({ ...browserOptions({ executablePath: exe! }), outputDir, maxPages: 2, timeoutMs: 15_000 });
  const tools = createBrowserTools(browser);
  try {
    const open = await run(tools, "browser_open", { url: `${base}/` });
    assert.ok(!open.isError, open.output);
    assert.match(open.output, /pageId: p1/);
    assert.match(open.output, /title: Home Page/);

    const text = await run(tools, "browser_extract", { pageId: "p1" });
    assert.match(text.output, /Hello Apollo/);
    const scoped = await run(tools, "browser_extract", { pageId: "p1", selector: "#p", maxChars: 10 });
    assert.match(scoped.output, /\[truncated: 10 of \d+ chars\]/);
    const links = await run(tools, "browser_extract", { pageId: "p1", format: "links" });
    assert.match(links.output, new RegExp(`Next page -> ${base}/next`));
    const html = await run(tools, "browser_extract", { pageId: "p1", selector: "#h", format: "html" });
    assert.match(html.output, /<h1 id="h">Hello Apollo<\/h1>/);
    assert.ok((await run(tools, "browser_extract", { pageId: "p1", selector: "#missing" })).isError);

    const press = await run(tools, "browser_click", { pageId: "p1", selector: "#btn" });
    assert.match(press.output, /no navigation/);
    assert.match((await run(tools, "browser_extract", { pageId: "p1", selector: "#h" })).output, /clicked!/);
    assert.match((await run(tools, "browser_click", { pageId: "p1", selector: "#hidden" })).output, /not visible/);

    const shot = await run(tools, "browser_screenshot", { pageId: "p1" });
    assert.ok(!shot.isError, shot.output);
    const path = /screenshot: (.+)/.exec(shot.output)![1]!;
    assert.deepEqual(shot.locations, [path]);
    assert.ok(path.startsWith(outputDir));
    assert.deepEqual([...readFileSync(path).subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.match(shot.output, /mimeType: image\/png/);
    assert.match(shot.output, /size: 1280x800/);
    assert.ok(shot.output.length < 1000 && !shot.output.includes("iVBOR"), "no inline image bytes");
    assert.deepEqual(shot.images, [{ name: path.split(/[\\/]/).pop(), mimeType: "image/png", dataBase64: readFileSync(path).toString("base64") }]);

    const go = await run(tools, "browser_click", { pageId: "p1", selector: "#go" });
    assert.match(go.output, /\(navigated\)/);
    assert.match(go.output, new RegExp(`url: ${base}/next`));

    await run(tools, "browser_open", { url: `${base}/tall`, pageId: "p1" });
    const full = await run(tools, "browser_screenshot", { pageId: "p1", fullPage: true });
    assert.match(full.output, /size: \d+x3000/);

    for (const url of ["file:///C:/Windows/win.ini", "javascript:alert(1)", `${base}/redir`]) {
      const r = await run(tools, "browser_open", { url, pageId: "p1" });
      assert.ok(r.isError, `${url} => ${r.output}`);
    }

    const slow = await run(tools, "browser_open", { url: `${base}/slow`, timeoutMs: 1500 });
    assert.ok(!slow.isError, slow.output);
    assert.match(slow.output, /pageId: p2/);
    assert.match(slow.output, /content may be partial/);

    const third = await run(tools, "browser_open", { url: `${base}/next` });
    assert.match(third.output, /pageId: p3\n[\s\S]*closed least recently used page p1 \(limit 2 pages per chat\)/);
    assert.match((await run(tools, "browser_extract", { pageId: "p1" })).output, /unknown pageId p1; your open pages: p2, p3/);

    // Another chat (a parallel agent) has its own pages: it neither closes nor reads this chat's.
    const other: ToolContext = { ...ctx, threadId: "u" };
    for (const id of ["p4", "p5"]) assert.match((await tools.browser_open!({ url: `${base}/` }, other)).output, new RegExp(`pageId: ${id}\\n(?![\\s\\S]*closed)`));
    assert.deepEqual(browser.pageIdsOf("t"), ["p2", "p3"]);
    assert.match((await run(tools, "browser_extract", { pageId: "p3" })).output, /Second page/);
    assert.match((await tools.browser_extract!({ pageId: "p3" }, other)).output, /unknown pageId p3; your open pages: p4, p5/);
  } finally {
    await browser.close();
    rmSync(outputDir, { recursive: true, force: true });
  }
  assert.deepEqual(browser.pageIds, []);
});

test("browser restarts after close, removes its profile and sweeps dead owners' profiles", { skip: (process.platform === "win32" && !process.env.APOLLO_ALLOW_BROWSER_TESTS && winSkip) || (exe ? false : "no Edge/Chrome/Chromium installed"), timeout: 60_000 }, async () => {
  const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
  const stale = join(PROFILE_ROOT, `${deadPid}-stale`);
  mkdirSync(join(stale, "Default"), { recursive: true });
  const existing = new Set(readTmpProfiles());
  const browser = new Browser(browserOptions({ executablePath: exe! }));
  const tools = createBrowserTools(browser);
  assert.ok(!(await run(tools, "browser_open", { url: `${base}/next` })).isError);
  assert.ok(!existsSync(stale), "launch sweeps profiles of exited plugin processes");
  await browser.close();
  assert.ok((await run(tools, "browser_extract", { pageId: "p1" })).isError, "pages are gone after close");
  const again = await run(tools, "browser_open", { url: `${base}/` });
  assert.match(again.output, /title: Home Page/);
  await browser.close();
  // close() resolves after the browser exit handler has removed the profile.
  const leaked = readTmpProfiles().filter((d) => !existing.has(d));
  assert.deepEqual(leaked, []);
});

function readTmpProfiles(): string[] {
  return existsSync(PROFILE_ROOT) ? readdirSync(PROFILE_ROOT) : [];
}
