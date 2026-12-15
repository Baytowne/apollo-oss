import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRETS_DIR, cookieMatches, netscapeJar, siteOf, sweepSecrets } from "../helper.js";
import { existsSync } from "node:fs";
import { Daemon, EXTENSION_ID, ExtensionCdp, ExtensionHub, WsPeer, browserCandidates, extensionSetup, keyOf, parseActivePort, profileNameOf, riskOf } from "../helper.js";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";

test("buttons that buy, send, post or delete stop for the owner; ordinary buttons and links do not", () => {
  for (const name of ["Buy now", "Place your order", "Send", "Post", "Delete account", "Reply", "Follow", "Submit report"])
    assert.ok(riskOf("click", { role: "button", name }), name);
  for (const name of ["Next", "Show more", "Open panel", "Search"]) assert.equal(riskOf("click", { role: "button", name }), null, name);
  assert.equal(riskOf("click", { role: "link", name: "Delete account", href: "/settings/account" }), null, "a link is judged by where it goes, not its words");
  assert.ok(riskOf("click", { role: "button", name: "", submit: true, formPost: true }), "a posting form's unnamed submit button");
  assert.equal(riskOf("click", { role: "button", name: "", submit: true, formPost: true, search: true }), null, "a search form");
});

test("links whose address does the action stop too, relative or not (Hacker News writes vote?id=â€¦)", () => {
  for (const href of ["vote?id=1&how=up", "/vote?id=1", "https://x.com/i/delete/42", "fave?id=3", "/user/unfollow?u=a", "?action=like&id=2"])
    assert.ok(riskOf("click", { role: "link", href }), href);
  for (const href of ["/newest", "/item?id=50835083", "https://github.com/votes-app/readme", "/favorites-guide"]) assert.equal(riskOf("click", { role: "link", href }), null, href);
});

test("Enter stops in a posting form or a message box, never in a search box", () => {
  assert.ok(riskOf("enter", { formPost: true }));
  assert.ok(riskOf("enter", { editable: true }));
  assert.ok(riskOf("enter", { textarea: true }));
  assert.equal(riskOf("enter", { formPost: true, search: true }), null);
  assert.equal(riskOf("enter", {}), null);
});

test("key names, modifiers and single characters map to DevTools key events", () => {
  assert.deepEqual(keyOf("Enter"), { key: "Enter", code: "Enter", keyCode: 13, text: "\r", modifiers: 0 });
  assert.deepEqual(keyOf("Ctrl+A"), { key: "A", code: "KeyA", keyCode: 65, modifiers: 2 });
  assert.equal(keyOf("Shift+a")?.text, "a", "shift alone still types");
  assert.equal(keyOf("Hyper+K"), null);
  assert.equal(keyOf("NotAKey"), null);
});

test("the browser is found by its DevToolsActivePort, and the setup line names the browser in use", () => {
  assert.deepEqual(parseActivePort("51071\n/devtools/browser/abc\n"), { port: 51071, path: "/devtools/browser/abc" });
  assert.equal(parseActivePort("0\n/devtools/browser/abc"), null);
  assert.equal(parseActivePort("9222\n/json"), null);
  const root = mkdtempSync(join(tmpdir(), "lb-"));
  const brave = join(root, "brave");
  mkdirSync(brave);
  writeFileSync(join(brave, "DevToolsActivePort"), "9333\n/devtools/browser/x");
  const [found, missing] = browserCandidates("win32", { APOLLO_LIVE_BROWSER_DIRS: `Brave=${brave};Chrome=${join(root, "none")}` });
  assert.equal(found!.port, 9333);
  assert.equal(missing!.installed, false);
  assert.match(extensionSetup("Brave", "C:\\x\\extension"), /^SETUP: Brave needs Apollo's browser extension, once\. .*brave:\/\/extensions.*Load unpacked.*C:\\x\\extension/);
  assert.doesNotMatch(extensionSetup("Brave", "d"), /remote/i, "never asks for remote debugging");
});

test("the extension's id is the one its manifest key gives, so only it is let in", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../extension/manifest.json", import.meta.url), "utf8"));
  const id = [...createHash("sha256").update(Buffer.from(manifest.key, "base64")).digest("hex").slice(0, 32)].map((h) => String.fromCharCode(97 + parseInt(h, 16))).join("");
  assert.equal(id, EXTENSION_ID);
  assert.deepEqual(manifest.permissions, ["debugger", "tabs", "alarms", "storage"]);
});

test("the extension link carries tab calls and page commands, both ways, over real WebSocket frames", async () => {
  // Server side reads masked client frames; build one the way a browser does.
  const clientFrame = (text: string) => {
    const data = Buffer.from(text);
    const mask = Buffer.from([1, 2, 3, 4]);
    const head = data.length < 126 ? Buffer.from([0x81, 0x80 | data.length]) : Buffer.from([0x81, 0x80 | 126, data.length >> 8, data.length & 255]);
    return Buffer.concat([head, mask, Buffer.from(data.map((b, i) => b ^ mask[i & 3]!))]);
  };
  const sock = new PassThrough();
  const written: Buffer[] = [];
  const peer = new WsPeer(sock as never);
  (sock as unknown as { write: (b: Buffer) => boolean }).write = (b: Buffer) => (written.push(b), true);
  const cdp = new ExtensionCdp(peer);
  const lastSent = () => { const f = written.at(-1)!; const len = f[1]! & 127; return JSON.parse(f.subarray(len === 126 ? 4 : 2).toString()); };

  sock.emit("data", clientFrame(JSON.stringify({ hello: true, brave: true })));
  assert.equal(cdp.brave, true);

  const tabs = cdp.send("Target.getTargets");
  assert.deepEqual(lastSent(), { id: 1, op: "tabs" });
  sock.emit("data", clientFrame(JSON.stringify({ id: 1, result: [{ id: 42, title: "Mail", url: "https://mail.example/" }] })));
  assert.deepEqual(await tabs, { targetInfos: [{ targetId: "42", type: "page", title: "Mail", url: "https://mail.example/" }] });

  const opened = cdp.send("Target.createTarget", { url: "https://a.example/", background: true });
  assert.deepEqual(lastSent(), { id: 2, op: "create", url: "https://a.example/", active: false });
  sock.emit("data", clientFrame(JSON.stringify({ id: 2, result: { id: 7 } })));
  assert.deepEqual(await opened, { targetId: "7" });

  const evaluated = cdp.send("Runtime.evaluate", { expression: "1+1" }, "7");
  assert.deepEqual(lastSent(), { id: 3, op: "cdp", tabId: 7, method: "Runtime.evaluate", params: { expression: "1+1" } });
  sock.emit("data", clientFrame(JSON.stringify({ id: 3, error: "Cannot access a chrome:// URL" })));
  await assert.rejects(evaluated, /Cannot access a chrome:\/\/ URL/);

  const events: unknown[] = [];
  cdp.on((m) => events.push(m));
  sock.emit("data", clientFrame(JSON.stringify({ event: "detached", tabId: 7 })));
  assert.deepEqual(events, [{ method: "Target.detachedFromTarget", params: { sessionId: "7" } }]);

  const pending = cdp.send("Target.getTargets");
  sock.emit("close");
  await assert.rejects(pending, /extension disconnected/);
  assert.equal(cdp.closed, true);
});

/** A fake extension link: records what the helper sends, answers by the given handler. */
function fakeExtension(instance: string, tabs: { id: number; title: string; url: string }[], log: string[]) {
  const peer = { onText: (_s: string) => {}, onClose: () => {}, closed: false, send(text: string) {
    const m = JSON.parse(text);
    log.push(`${instance}:${m.op}${m.tabId ? `:${m.tabId}` : ""}`);
    const result = m.op === "tabs" ? tabs : m.op === "create" ? { id: 900 + tabs.length } : m.op === "cdp" ? { from: instance } : {};
    queueMicrotask(() => peer.onText(JSON.stringify({ id: m.id, result })));
  }, close() { if (!peer.closed) { peer.closed = true; peer.onClose(); } } };
  const c = new ExtensionCdp(peer);
  return { c, peer, hello: () => peer.onText(JSON.stringify({ hello: true, brave: true, instance })) };
}

test("two browser profiles stay connected at once and each tab call goes to the profile that owns it", async () => {
  const log: string[] = [];
  const hub = new ExtensionHub(() => []);
  const personal = fakeExtension("aaaaaaaa-1111", [{ id: 1, title: "Mail", url: "https://mail.example/" }], log);
  const imperial = fakeExtension("bbbbbbbb-2222", [{ id: 2, title: "Roblox", url: "https://www.roblox.com/" }], log);
  hub.add(personal.c); personal.hello();
  hub.add(imperial.c); imperial.hello();
  assert.equal(personal.peer.closed, false, "a second profile connecting does not knock the first off");
  const { targetInfos } = await hub.send("Target.getTargets");
  assert.deepEqual(targetInfos.map((t: { targetId: string; profile: string }) => [t.targetId, t.profile]), [["1", "profile 1"], ["2", "profile 2"]]);
  assert.deepEqual(await hub.send("Runtime.evaluate", { expression: "1" }, "2"), { from: "bbbbbbbb-2222" });
  assert.deepEqual(await hub.send("Runtime.evaluate", { expression: "1" }, "1"), { from: "aaaaaaaa-1111" });
  // A new tab opens in the named profile, or by default beside the chat's current tab.
  await hub.send("Target.createTarget", { url: "https://x.example/", profile: "profile 2" });
  await hub.send("Target.createTarget", { url: "https://y.example/", near: "1" });
  assert.deepEqual(log.filter((l) => l.includes("create")), ["bbbbbbbb-2222:create", "aaaaaaaa-1111:create"]);
  await assert.rejects(hub.send("Target.createTarget", { url: "https://z.example/", profile: "Work" }), /no connected browser profile is "Work".*profile 1, profile 2/);
  // The same profile reconnecting replaces only its own old link.
  const again = fakeExtension("aaaaaaaa-1111", [{ id: 1, title: "Mail", url: "https://mail.example/" }], log);
  hub.add(again.c); again.hello();
  assert.equal(personal.peer.closed, true);
  assert.equal(imperial.peer.closed, false);
  assert.equal(hub.live().length, 2);
});

test("a fresh helper waits a moment for every profile to connect, so its first answer is not one profile only", async () => {
  const log: string[] = [];
  const d = new Daemon();
  const one = fakeExtension("aaaaaaaa-1111", [{ id: 1, title: "Mail", url: "https://mail.example/" }], log);
  const two = fakeExtension("bbbbbbbb-2222", [{ id: 2, title: "Roblox", url: "https://www.roblox.com/" }], log);
  d.attachExtension(one.c); one.hello();
  setTimeout(() => { d.attachExtension(two.c); two.hello(); }, 1000);
  const r = await d.handle({ op: "tabs", thread: "t", candidates: [] });
  assert.match(r.text, /^Connected to Brave\./);
  assert.match(r.text, /Profile "profile 1":[\s\S]*Mail[\s\S]*Profile "profile 2":[\s\S]*Roblox/);
  d.hub.close();
});

test("a profile is named from Brave's own profile list by the id the extension stored in that profile", () => {
  const root = mkdtempSync(join(tmpdir(), "lb-profiles-"));
  writeFileSync(join(root, "Local State"), JSON.stringify({ profile: { info_cache: { Default: { name: "Personal" }, "Profile 1": { name: "ImperialArchive" } } } }));
  for (const [dir, id] of [["Default", "aaaaaaaa-1111"], ["Profile 1", "bbbbbbbb-2222"]] as const) {
    const store = join(root, dir, "Local Extension Settings", EXTENSION_ID);
    mkdirSync(store, { recursive: true });
    writeFileSync(join(store, "000003.log"), Buffer.concat([Buffer.from([1, 2, 3]), Buffer.from(`instance"${id}"`), Buffer.from([0])]));
  }
  assert.equal(profileNameOf("bbbbbbbb-2222", [root]), "ImperialArchive");
  assert.equal(profileNameOf("aaaaaaaa-1111", [root]), "Personal");
  assert.equal(profileNameOf("cccccccc-3333", [root]), null);
});

test("secrets are asked for by one host name, and only that site's cookies match", () => {
  assert.equal(siteOf("https://www.Roblox.com/home?x=1"), "www.roblox.com");
  assert.equal(siteOf(".roblox.com"), "roblox.com");
  for (const bad of ["", "*", "com", "roblox", "javascript:alert(1)", "a b.com"]) assert.equal(siteOf(bad), null, bad);
  assert.equal(cookieMatches(".roblox.com", "roblox.com"), true);
  assert.equal(cookieMatches("users.roblox.com", "roblox.com"), true, "a subdomain of the site");
  assert.equal(cookieMatches(".roblox.com", "www.roblox.com"), true, "a parent the site's requests carry");
  assert.equal(cookieMatches("users.roblox.com", "www.roblox.com"), false, "a sibling subdomain is not sent there");
  assert.equal(cookieMatches(".notroblox.com", "roblox.com"), false);
  assert.equal(cookieMatches(".google.com", "roblox.com"), false);
});

test("the cookie jar is Netscape format curl and MozillaCookieJar read, session cookies with expiry 0", () => {
  const jar = netscapeJar([
    { name: "a", value: "1", domain: ".x.com", path: "/", expires: 1893456000.5, httpOnly: true, secure: true },
    { name: "b", value: "2", domain: "x.com", path: "/p", expires: -1, httpOnly: false, secure: false, session: true },
  ]);
  const rows = jar.trim().split("\n").slice(2);
  assert.match(jar, /^# Netscape HTTP Cookie File\n/);
  assert.deepEqual(rows, ["#HttpOnly_.x.com\tTRUE\t/\tTRUE\t1893456000\ta\t1", "x.com\tFALSE\t/p\tFALSE\t0\tb\t2"]);
});

test("secret files go when their time is up, and all of them when the helper lets go of the browser", () => {
  mkdirSync(SECRETS_DIR, { recursive: true });
  const now = Date.now();
  const old = join(SECRETS_DIR, `${now - 1000}-test.example-aa.json`);
  const live = join(SECRETS_DIR, `${now + 600_000}-test.example-bb.json`);
  writeFileSync(old, "{}");
  writeFileSync(live, "{}");
  sweepSecrets(false, now);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(live), true);
  sweepSecrets(true, now);
  assert.equal(existsSync(live), false);
});
