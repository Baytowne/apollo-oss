// Smoke over real transports, all offline: loopback HTTP servers stand in for the Claude API, and the built-in
// model-anthropic runs behind the core's plugin host. Live inference is never attempted here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import type { ProviderEvent } from "@apollo/plugin-sdk";
import { PluginRegistry } from "../plugins.js";
import { MODEL_ANTHROPIC } from "../providers/anthropic/index.js";
import { KEY_ENV, createProvider } from "../providers/anthropic/provider.js";
import { CATALOG, TOOL_ROUND, TOOL_ROUND_EVENTS, answer, collect, req, sse } from "./anthropic-fixtures.js";

const KEY = { [KEY_ENV]: "sk-ant-api03-fixture" };
const MODELS_PATH = "/v1/models?limit=1000";

interface Seen {
  method: string;
  url: string;
  headers: IncomingHttpHeaders;
  body: string;
}
type Route = (res: ServerResponse) => void | Promise<void>;

const serveCatalog: Route = (res) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(CATALOG));
const openStream = (res: ServerResponse) => res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });

/** Loopback server answering GET /v1/models with `models` (the catalog by default) and POST /v1/messages with `messages`. */
async function fixtureApi(routes: { models?: Route; messages?: Route }) {
  const seen: Seen[] = [];
  const server = createServer(async (rq, res) => {
    let body = "";
    for await (const chunk of rq) body += chunk;
    seen.push({ method: rq.method ?? "", url: rq.url ?? "", headers: rq.headers, body });
    const route = rq.method === "GET" && rq.url === MODELS_PATH ? (routes.models ?? serveCatalog) : rq.method === "POST" && rq.url === "/v1/messages" ? routes.messages : undefined;
    if (route) await route(res);
    else res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    seen,
    requests: () => seen.map((s) => `${s.method} ${s.url}`),
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("loopback HTTP: live-shaped catalog and a tool round streamed in uneven socket writes", async () => {
  const api = await fixtureApi({
    messages: async (res) => {
      openStream(res);
      const text = sse(TOOL_ROUND);
      // 97-byte writes split JSON lines and event boundaries the way TCP may.
      for (let i = 0; i < text.length; i += 97) {
        res.write(text.slice(i, i + 97));
        await delay(1);
      }
      res.end();
    },
  });
  try {
    const p = createProvider(KEY, fetch, api.origin);
    const models = await p.listModels();
    assert.deepEqual(models[0], { id: "anthropic/claude-opus-5-5", provider: "anthropic", inputModalities: ["text", "image"], contextWindow: 1_000_000, thinkingLevels: ["low", "medium", "high", "xhigh", "max"] });
    const events = await collect(
      p.stream(
        req({
          reasoningEffort: "high",
          cacheKey: "thread-1",
          tools: [{ name: "read_file", description: "Read", tier: "read", inputSchema: { type: "object" } }],
        }),
      ),
    );
    assert.deepEqual(events, TOOL_ROUND_EVENTS);

    assert.deepEqual(api.requests(), [`GET ${MODELS_PATH}`, "POST /v1/messages"]);
    for (const s of api.seen) {
      assert.equal(s.headers["x-api-key"], KEY[KEY_ENV]);
      assert.equal(s.headers["anthropic-version"], "2023-06-01");
      assert.equal(s.headers.authorization, undefined);
    }
    assert.deepEqual(JSON.parse(api.seen[1].body), {
      model: "claude-opus-5-5",
      max_tokens: 128_000,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      stream: true,
      tools: [{ name: "read_file", description: "Read", input_schema: { type: "object" } }],
      cache_control: { type: "ephemeral" },
      output_config: { effort: "high" },
      thinking: { type: "adaptive", display: "summarized" },
    });
  } finally {
    await api.close();
  }
});

test("loopback HTTP: a redirect on either request is refused, so the key and prompt never reach another origin", async () => {
  const elsewhere = await fixtureApi({ messages: (res) => void openStream(res).end(sse(answer("leaked"))) });
  const redirect =
    (path: string): Route =>
    (res) =>
      void res.writeHead(307, { location: `${elsewhere.origin}${path}` }).end();
  const viaModels = await fixtureApi({ models: redirect(MODELS_PATH) });
  const viaMessages = await fixtureApi({ messages: redirect("/v1/messages") });
  try {
    await assert.rejects(createProvider(KEY, fetch, viaModels.origin).listModels(), /redirect/);
    const unread = await collect(createProvider(KEY, fetch, viaModels.origin).stream(req()));
    assert.ok(unread.length === 1 && unread[0].type === "error" && /^Claude API model list unavailable, so nothing was sent: .*redirect/.test(unread[0].message), JSON.stringify(unread));
    assert.deepEqual(viaModels.requests(), [`GET ${MODELS_PATH}`, `GET ${MODELS_PATH}`]);

    const unsent = await collect(createProvider(KEY, fetch, viaMessages.origin).stream(req()));
    assert.ok(unsent.length === 1 && unsent[0].type === "error" && /^Claude API request failed: .*redirect/.test(unsent[0].message), JSON.stringify(unsent));
    assert.deepEqual(viaMessages.requests(), [`GET ${MODELS_PATH}`, "POST /v1/messages"]);
    assert.ok(viaMessages.seen.every((s) => s.headers["x-api-key"] === KEY[KEY_ENV]), "the key went to the configured origin only");

    assert.deepEqual(elsewhere.seen, [], "nothing followed a redirect");
  } finally {
    await Promise.all([elsewhere.close(), viaModels.close(), viaMessages.close()]);
  }
});

test("loopback HTTP: abort ends a catalog read the API never answers, closes it, and sends nothing", async () => {
  let asked!: () => void;
  const reached = new Promise<void>((resolve) => (asked = resolve));
  let closed: Promise<void> | null = null;
  const api = await fixtureApi({
    models: (res) => {
      closed = new Promise<void>((resolve) => res.on("close", () => resolve()));
      asked(); // and never answers
    },
  });
  try {
    const ac = new AbortController();
    const started = Date.now();
    const pending = collect(createProvider(KEY, fetch, api.origin).stream(req({ signal: ac.signal, reasoningEffort: "high" })));
    await reached;
    ac.abort();
    assert.deepEqual(await pending, [{ type: "error", message: "aborted", retryable: false }]);
    assert.ok(Date.now() - started < 5000, "the abort did not wait for the 10 s catalog timeout");
    assert.ok(closed, "the catalog request reached the server");
    await Promise.race([closed, delay(5000).then(() => assert.fail("the catalog connection stayed open after abort"))]);
    assert.deepEqual(api.requests(), [`GET ${MODELS_PATH}`]);
  } finally {
    await api.close();
  }
});

test("loopback HTTP: abort tears down the open streaming connection", async () => {
  let closed: Promise<void> | null = null;
  const api = await fixtureApi({
    messages: async (res) => {
      closed = new Promise<void>((resolve) => res.on("close", () => resolve()));
      openStream(res).write(sse(answer("a").slice(0, 3)));
      await closed; // Never finishes on its own: only the client can end it.
    },
  });
  try {
    const ac = new AbortController();
    const events: ProviderEvent[] = [];
    for await (const e of createProvider(KEY, fetch, api.origin).stream(req({ signal: ac.signal }))) {
      events.push(e);
      if (e.type === "text") ac.abort();
    }
    assert.deepEqual(events, [
      { type: "text", text: "a" },
      { type: "error", message: "aborted", retryable: false },
    ]);
    assert.ok(closed, "the request reached the server");
    await Promise.race([closed, delay(5000).then(() => assert.fail("the server connection stayed open after abort"))]);
  } finally {
    await api.close();
  }
});

/** The built-in as the core runs it: started by the plugin host, receiving only manifest-declared secrets from the env. */
async function plugin(key: string | undefined) {
  const registry = new PluginRegistry();
  registry.addBuiltin(MODEL_ANTHROPIC.def, MODEL_ANTHROPIC.manifest);
  await registry.start([], { settings: () => ({}), disabled: [], env: { ...process.env, [KEY_ENV]: key } });
  assert.equal(registry.isBuiltin("model-anthropic"), true);
  const handle = registry.get("model-anthropic");
  assert.ok(handle, "the built-in is active");
  assert.equal(handle.manifest.id, "model-anthropic");
  assert.deepEqual(handle.manifest.contributes.providers, ["anthropic"]);
  assert.deepEqual(handle.manifest.secretRefs, [KEY_ENV]);
  assert.ok(handle.provider);
  return { handle, provider: handle.provider };
}

test("built-in without a key: empty catalog and inference blocked, no request made", async () => {
  const { handle, provider } = await plugin(undefined);
  try {
    assert.deepEqual(await provider.listModels(), []);
    const events = await collect(provider.stream(req()));
    assert.equal(events.length, 1);
    assert.ok(events[0].type === "error" && !events[0].retryable && events[0].message.includes(KEY_ENV), JSON.stringify(events));
  } finally {
    await handle.stop();
  }
});

test("built-in receives the key through secretRefs and refuses a subscription OAuth token offline", async () => {
  const { handle, provider } = await plugin("sk-ant-oat01-fixture");
  try {
    await assert.rejects(provider.listModels(), /OAuth token/);
    const events = await collect(provider.stream(req()));
    assert.ok(events.length === 1 && events[0].type === "error" && /OAuth token/.test(events[0].message), JSON.stringify(events));
  } finally {
    await handle.stop();
  }
});
