import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { APOLLO_USER_AGENT, APOLLO_VERSION, withUserAgent } from "../http.js";

const version = (JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

test("the User-Agent names Apollo, its version and where it comes from", () => {
  assert.equal(APOLLO_VERSION, version);
  assert.equal(APOLLO_USER_AGENT, `Apollo/${version} (+https://bayuniverse.com/apollo)`);
});

test("withUserAgent sets the header on every header shape and replaces any other User-Agent", async () => {
  const seen: Headers[] = [];
  const raw: unknown[] = [];
  const fake = (async (_input: unknown, init?: RequestInit) => {
    raw.push(init?.headers);
    seen.push(new Headers(init?.headers));
    return new Response("{}");
  }) as typeof fetch;
  const f = withUserAgent(fake);
  await f("https://example.test/a");
  await f("https://example.test/b", { headers: { Authorization: "Bearer k", "User-Agent": "other" } });
  await f("https://example.test/c", { headers: new Headers({ "user-agent": "x", accept: "text/event-stream" }) });
  await f("https://example.test/d", { headers: [["USER-AGENT", "y"], ["x-api-key", "k"]] });
  await f(new Request("https://example.test/e", { headers: { "x-test": "1" } }));
  assert.ok(seen.every((h) => h.get("user-agent") === APOLLO_USER_AGENT));
  assert.equal(seen[1]!.get("authorization"), "Bearer k");
  assert.equal(seen[2]!.get("accept"), "text/event-stream");
  assert.equal(seen[3]!.get("x-api-key"), "k");
  assert.equal(seen[4]!.get("x-test"), "1");
  // A plain header object stays a plain object, so code reading `headers.authorization` keeps working.
  assert.deepEqual(raw[1], { Authorization: "Bearer k", "user-agent": APOLLO_USER_AGENT });
  assert.equal(withUserAgent(f), f, "wrapping twice is a no-op");
});

test("a real request carries the header on the wire", async () => {
  let ua: string | undefined;
  const server = createServer((req, res) => { ua = req.headers["user-agent"]; res.end("ok"); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    await (await withUserAgent()(`http://127.0.0.1:${port}/`)).text();
    assert.equal(ua, APOLLO_USER_AGENT);
  } finally {
    server.close();
  }
});
