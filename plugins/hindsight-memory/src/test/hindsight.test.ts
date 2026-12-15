import { test } from "node:test";
import assert from "node:assert/strict";
import { MEMORY_SCOPE_VERSION } from "@apollo/plugin-sdk";
import { clipQuery, createHindsightMemory, estimateTokens, GLOBAL_TAG, LEGACY_ASSISTANT_TAG, MAX_QUERY_TOKENS, MENTAL_MODELS_CAP, scopeFilter, TRUNCATION_MARKER, type FetchLike } from "../hindsight.js";

const TOKEN = "sekret-token-123";
const BASE = "http://127.0.0.1:8890/v1/default/banks/test-bank";

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: unknown;
}

function fake(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({
      url,
      method: String(init.method),
      headers: init.headers as Record<string, string>,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      signal: init.signal,
    });
    return handler(url, init);
  };
  return { fn, calls };
}

const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const backend = (fn: FetchLike, settings: Record<string, unknown> = {}) =>
  createHindsightMemory({ bankId: "test-bank", ...settings }, { HINDSIGHT_API_TOKEN: TOKEN }, fn);

const PROJECT_READ = { projectTag: "project:pompeii" };
const GLOBAL_READ = { projectTag: null };

test("recall posts exact body and headers with the scope's tag filter, maps `results` shape", async () => {
  const f = fake(() =>
    json({
      results: [
        { id: "a1", text: "uses pnpm", type: "world", tags: ["project:pompeii"], timestamp: "2026-01-02T00:00:00Z", context: "Apollo app chat", document_id: "apollo-t-1" },
        { id: 7, content: "likes dark mode", memory_type: "experience", date: "2026-02-03" },
        { id: "skip-no-text" },
      ],
    }),
  );
  const out = await backend(f.fn).recall({ query: "how to build", scope: PROJECT_READ, maxTokens: 2048 });
  assert.equal(f.calls.length, 1);
  const c = f.calls[0];
  assert.equal(c.url, `${BASE}/memories/recall`);
  assert.equal(c.method, "POST");
  assert.deepEqual(c.headers, {
    authorization: `Bearer ${TOKEN}`,
    accept: "application/json",
    "content-type": "application/json",
  });
  assert.ok(c.signal instanceof AbortSignal);
  // The query is the owner's text only: isolation is the tag filter, not a hint in the query.
  assert.deepEqual(c.body, {
    query: "how to build",
    types: ["world", "experience"],
    budget: "mid",
    max_tokens: 2048,
    tag_groups: [
      { or: [{ tags: [], match: "exact" }, { tags: [GLOBAL_TAG, "project:pompeii"], match: "any_strict" }] },
      { not: { tags: [LEGACY_ASSISTANT_TAG], match: "any_strict" } },
    ],
  });
  assert.deepEqual(out, [
    { id: "a1", text: "uses pnpm", type: "world", tags: ["project:pompeii"], date: "2026-01-02T00:00:00Z", source: "Apollo app chat, apollo-t-1" },
    { id: "7", text: "likes dark mode", type: "experience", tags: [], date: "2026-02-03" },
  ]);
});

test("the backend reports the scope contract it enforces, so the host accepts this build", () => {
  assert.equal(MEMORY_SCOPE_VERSION, 1);
  assert.equal(backend(fake(() => json({})).fn).scopeVersion, MEMORY_SCOPE_VERSION);
});

test("recall without a project reads global only; handles `memories` shape and custom settings", async () => {
  const f = fake(() => json({ memories: [{ id: "m", content: "x", type: "world", tags: "bad" }] }));
  const out = await backend(f.fn, { apiUrl: "https://hs.example.com/api/", bankId: "my bank" }).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 100, types: ["world", "experience", "observation"] });
  assert.equal(f.calls[0].url, "https://hs.example.com/api/v1/default/banks/my%20bank/memories/recall");
  assert.deepEqual(f.calls[0].body, {
    query: "q",
    types: ["world", "experience", "observation"],
    budget: "mid",
    max_tokens: 100,
    tag_groups: [
      { or: [{ tags: [], match: "exact" }, { tags: [GLOBAL_TAG], match: "any_strict" }] },
      { not: { tags: [LEGACY_ASSISTANT_TAG], match: "any_strict" } },
    ],
  });
  assert.deepEqual(out, [{ id: "m", text: "x", type: "world", tags: [], date: null }]);
});

test("recall tolerates bare arrays and unknown shapes", async () => {
  const arr = fake(() => json([{ id: "z", text: "t" }]));
  assert.deepEqual(await backend(arr.fn).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), [
    { id: "z", text: "t", type: "unknown", tags: [], date: null },
  ]);
  const other = fake(() => json({ nothing: true }));
  assert.deepEqual(await backend(other.fn).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), []);
});

// Hindsight's documented tag semantics (OpenAPI RecallRequest.tag_groups / tags_match), evaluated locally so the
// isolation tests check what the filter selects, not only the JSON it sends.
type Group = { tags?: string[]; match?: string; and?: Group[]; or?: Group[]; not?: Group };
function matches(g: Group, tags: string[]): boolean {
  if (g.and) return g.and.every((x) => matches(x, tags));
  if (g.or) return g.or.some((x) => matches(x, tags));
  if (g.not) return !matches(g.not, tags);
  const want = g.tags ?? [];
  const m = g.match ?? "any_strict";
  if (m === "exact") return want.length === tags.length && want.every((t) => tags.includes(t));
  if (!tags.length) return m === "any" || m === "all";
  return m.startsWith("any") ? want.some((t) => tags.includes(t)) : want.every((t) => tags.includes(t));
}
const BANK: { id: string; tags: string[] }[] = [
  { id: "legacy-untagged", tags: [] },
  { id: "global", tags: [GLOBAL_TAG] },
  { id: "pompeii", tags: ["project:pompeii"] },
  { id: "other-project", tags: ["project:projectwrap"] },
  { id: "legacy-assistant", tags: [LEGACY_ASSISTANT_TAG] },
  { id: "legacy-assistant-day", tags: [LEGACY_ASSISTANT_TAG, "juno:day-summary"] },
  { id: "legacy-assistant-in-pompeii", tags: [LEGACY_ASSISTANT_TAG, "project:pompeii"] },
  { id: "two-projects", tags: ["project:pompeii", "project:projectwrap"] },
];
const visible = (scope: Parameters<typeof scopeFilter>[0]) => {
  const groups = scopeFilter(scope) as Group[];
  return BANK.filter((m) => groups.every((g) => matches(g, m.tags))).map((m) => m.id);
};

test("isolation: project reads global + exact project, never other projects or the removed assistant's memories", () => {
  assert.deepEqual(visible({ projectTag: "project:pompeii" }), ["legacy-untagged", "global", "pompeii", "two-projects"]);
  assert.deepEqual(visible({ projectTag: "project:projectwrap" }), ["legacy-untagged", "global", "other-project", "two-projects"]);
});

test("isolation: global reads global and legacy untagged only", () => {
  assert.deepEqual(visible({ projectTag: null }), ["legacy-untagged", "global"]);
});

test("isolation: the removed assistant plugin's memories (tag assistant) match no read at all", () => {
  for (const scope of [{ projectTag: null }, { projectTag: "project:pompeii" }, { projectTag: "project:pompeii", only: "global" as const }, { projectTag: "project:pompeii", only: "project" as const }])
    assert.ok(!visible(scope).some((id) => id.startsWith("legacy-assistant")), JSON.stringify(scope));
  // A caller that still sends the old `juno: true` flag (an outdated core) gets no exemption.
  assert.ok(!visible({ projectTag: null, juno: true } as unknown as Parameters<typeof scopeFilter>[0]).some((id) => id.startsWith("legacy-assistant")));
});

test("isolation: `only` narrows to one part of the scope; impossible scopes throw", () => {
  assert.deepEqual(visible({ projectTag: "project:pompeii", only: "global" }), ["legacy-untagged", "global"]);
  assert.deepEqual(visible({ projectTag: "project:pompeii", only: "project" }), ["pompeii", "two-projects"]);
  assert.throws(() => scopeFilter({ projectTag: null, only: "project" }), /no current project/);
  assert.throws(() => scopeFilter({ projectTag: "pompeii" }), /invalid project tag/);
});
test("long queries are clipped under Hindsight's 500-token limit; a 400 'too long' retries once shorter", async () => {
  const long = "word ".repeat(3000) + "最後";
  assert.ok(estimateTokens(clipQuery(long)) <= MAX_QUERY_TOKENS);
  assert.ok(clipQuery(long).length > 800, "ordinary prose keeps a useful head");
  assert.ok(estimateTokens(clipQuery("漢".repeat(2000))) <= MAX_QUERY_TOKENS);
  assert.equal(clipQuery("  short  "), "short");
  let n = 0;
  const f = fake(() => (++n === 1 ? json({ detail: "Query too long: 612 tokens exceeds maximum of 500." }, 400) : json({ results: [] })));
  await backend(f.fn).recall({ query: long, scope: GLOBAL_READ, maxTokens: 10 });
  assert.equal(f.calls.length, 2);
  const [q1, q2] = f.calls.map((c) => (c.body as { query: string }).query);
  assert.ok(q2.length < q1.length && estimateTokens(q2) <= MAX_QUERY_TOKENS / 4);
  const other = fake(() => json({ detail: "bad" }, 400));
  await assert.rejects(backend(other.fn).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), /HTTP 400/);
  assert.equal(other.calls.length, 1);
  const empty = fake(() => json({ results: [] }));
  assert.deepEqual(await backend(empty.fn).recall({ query: "   ", scope: GLOBAL_READ, maxTokens: 1 }), []);
  assert.equal(empty.calls.length, 0);
});

test("retain posts one async item in exactly one scope with flat string metadata", async () => {
  const f = fake(() => json({ success: true }));
  await backend(f.fn).retain({
    documentId: "apollo-th_1-turn_1",
    content: "User: hi\n\nAssistant: hello",
    scope: { kind: "project", projectTag: "project:pompeii" },
    context: "Apollo app chat, project:pompeii",
    metadata: { source: "apollo", channel: "app", projectRoot: null, missing: undefined, replaces: ["a", "b"], turn: 3 },
  });
  const c = f.calls[0];
  assert.equal(c.url, `${BASE}/memories`);
  assert.equal(c.method, "POST");
  assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
  const body = c.body as { items: Record<string, unknown>[]; async: boolean };
  const ts = body.items[0].timestamp as string;
  assert.equal(new Date(ts).toISOString(), ts);
  assert.deepEqual(body, {
    items: [
      {
        content: "User: hi\n\nAssistant: hello",
        document_id: "apollo-th_1-turn_1",
        context: "Apollo app chat, project:pompeii",
        // Null values were rejected by Hindsight with HTTP 422; arrays and numbers become strings.
        metadata: { source: "apollo", channel: "app", replaces: '["a","b"]', turn: "3" },
        timestamp: ts,
        tags: ["project:pompeii"],
      },
    ],
    async: true,
  });
  for (const v of Object.values(body.items[0].metadata as Record<string, unknown>)) assert.equal(typeof v, "string");
});

test("retain tags: global scope:global, a project its tag; never the legacy assistant tag", async () => {
  const f = fake(() => new Response(null, { status: 202 }));
  const m = backend(f.fn);
  await m.retain({ documentId: "d1", content: "t", scope: { kind: "global" }, context: "c" });
  await m.retain({ documentId: "d2", content: "t", scope: { kind: "project", projectTag: "project:pompeii" }, context: "c" });
  const tags = f.calls.map((c) => (c.body as { items: { tags: string[] }[] }).items[0].tags);
  assert.deepEqual(tags, [[GLOBAL_TAG], ["project:pompeii"]]);
  // The removed assistant scope is no longer writable.
  await assert.rejects(m.retain({ documentId: "d3", content: "t", scope: { kind: "juno" } as unknown as { kind: "global" }, context: "c" }), /invalid memory write scope/);
  await assert.rejects(m.retain({ documentId: "d5", content: "t", scope: { kind: "project", projectTag: "pompeii" }, context: "c" }), /invalid memory write scope/);
  await assert.rejects(m.retain({ documentId: "", content: "t", scope: { kind: "global" }, context: "c" }), /document id/);
  assert.equal(f.calls.length, 2);
});

test("invalidate PATCHes each id and reports per-id failures without throwing", async () => {
  const f = fake((url) => (url.endsWith("/bad") ? json({ detail: "nope" }, 404) : json({ ok: true })));
  const out = await backend(f.fn).invalidate(["a b", "bad"], "the user asked to forget: x");
  assert.deepEqual(f.calls.map((c) => [c.method, c.url, c.body]), [
    ["PATCH", `${BASE}/memories/a%20b`, { state: "invalidated", reason: "the user asked to forget: x" }],
    ["PATCH", `${BASE}/memories/bad`, { state: "invalidated", reason: "the user asked to forget: x" }],
  ]);
  assert.deepEqual(out.map((r) => [r.id, r.ok]), [["a b", true], ["bad", false]]);
  assert.match(out[1].error ?? "", /HTTP 404/);
});

test("missing, empty, or invalid configuration fails closed without calling fetch", async () => {
  const f = fake(() => json({}));
  const cases: Record<string, string>[] = [{}, { HINDSIGHT_API_TOKEN: "" }, { HINDSIGHT_API_TOKEN: "   " }];
  for (const secrets of cases) {
    const b = createHindsightMemory({}, secrets, f.fn);
    await assert.rejects(b.recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), /memory backend not configured/);
    await assert.rejects(b.retain({ documentId: "s", content: "t", scope: { kind: "global" }, context: "c" }), /memory backend not configured/);
    await assert.rejects(b.mentalModels("project:x"), /memory backend not configured/);
  }
  const bad = backend(f.fn, { apiUrl: "file:///etc/passwd" });
  await assert.rejects(bad.recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), /memory backend not configured/);
  assert.equal(f.calls.length, 0);
});

test("HTTP errors carry the status and never the token", async () => {
  const f = fake(() => new Response(`denied for Bearer ${TOKEN}`, { status: 500 }));
  await assert.rejects(backend(f.fn).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), (e: Error) => {
    assert.match(e.message, /hindsight recall failed: HTTP 500/);
    assert.equal(e.message.includes(TOKEN), false);
    return true;
  });
});

test("network errors and invalid JSON are wrapped and redacted", async () => {
  const boom = fake(() => {
    throw new Error(`connect ECONNREFUSED token=${TOKEN}`);
  });
  await assert.rejects(backend(boom.fn).retain({ documentId: "s", content: "t", scope: { kind: "global" }, context: "c" }), (e: Error) => {
    assert.match(e.message, /hindsight retain failed: connect ECONNREFUSED/);
    assert.equal(e.message.includes(TOKEN), false);
    return true;
  });
  const garbage = fake(() => new Response("<html>", { status: 200 }));
  await assert.rejects(backend(garbage.fn).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), /HTTP 200 with invalid JSON/);
});

test("oversized responses are rejected", async () => {
  const f = fake(() => new Response("x".repeat(5 * 1024 * 1024)));
  await assert.rejects(backend(f.fn).recall({ query: "q", scope: GLOBAL_READ, maxTokens: 1 }), /response exceeds/);
});

test("mentalModels: tagged listing plus fetched untagged user-preferences, others filtered", async () => {
  const f = fake((url) => {
    if (url === `${BASE}/mental-models?tags=project%3Apompeii`) {
      return json({
        items: [
          { id: "m1", name: "Pompeii conventions", tags: ["project:pompeii"], content: "Use Luau strict." },
          { id: "m2", name: "Other project", tags: ["project:other"], content: "nope" },
        ],
      });
    }
    if (url === `${BASE}/mental-models/user-preferences?detail=content`) {
      return json({ id: "user-preferences", name: "User preferences", tags: [], content: "Terse replies." });
    }
    return json({}, 404);
  });
  const out = await backend(f.fn).mentalModels("project:pompeii");
  assert.equal(out, "<mental_models>\n# User preferences\nTerse replies.\n# Pompeii conventions\nUse Luau strict.\n</mental_models>");
  assert.deepEqual(
    f.calls.map((c) => [c.method, c.url]),
    [
      ["GET", `${BASE}/mental-models?tags=project%3Apompeii`],
      ["GET", `${BASE}/mental-models/user-preferences?detail=content`],
    ],
  );
  assert.equal("content-type" in f.calls[0].headers, false);
  assert.equal(f.calls[0].headers.authorization, `Bearer ${TOKEN}`);
});

test("mentalModels asks for content only, not the server's 4.6 MB reflection record", async () => {
  // The live failure, reproduced: `GET /mental-models/user-preferences` without `detail=content` answers with the full
  // stored record. For user-preferences that is 4,631,467 bytes (4.7 MB of reflect_response) against 4 KB of content,
  // so the bounded read rejected it and every chat lost its mental models.
  const FAT = 4_631_467;
  const f = fake((url) => {
    if (url === `${BASE}/mental-models?tags=project%3Apompeii`) {
      return json({ items: [
        { id: "m1", name: "Pompeii conventions", tags: ["project:pompeii"] },
        { id: "m2", name: "Elsewhere", tags: ["project:other"] },
      ] });
    }
    if (url === `${BASE}/mental-models/user-preferences?detail=content`)
      return json({ id: "user-preferences", name: "User preferences", tags: [], content: "Terse replies." });
    if (url === `${BASE}/mental-models/m1?detail=content`) return json({ id: "m1", content: "Use Luau strict." });
    // The fat record: what the server sends for a single model without the detail param.
    if (/^\/mental-models\/user-preferences$/.test(url.replace(BASE, ""))) {
      return json({ id: "user-preferences", content: "Terse replies.", reflect_response: { blob: "x".repeat(FAT) } });
    }
    return json({}, 404);
  });
  const out = await backend(f.fn).mentalModels("project:pompeii");
  assert.equal(out, "<mental_models>\n# User preferences\nTerse replies.\n# Pompeii conventions\nUse Luau strict.\n</mental_models>");
  for (const c of f.calls.filter((c) => /\/mental-models\/[^?]+$/.test(c.url)))
    assert.fail(`fetched a full record instead of content: ${c.url}`);
});

test("one oversized model is skipped, the others still load", async () => {
  const f = fake((url) => {
    if (url === `${BASE}/mental-models?tags=project%3Ap`) {
      return json({ items: [
        { id: "user-preferences", name: "Prefs", tags: [] },
        { id: "big", name: "Too big", tags: ["project:p"] },
        { id: "m1", name: "Fine", tags: ["project:p"] },
      ] });
    }
    if (url === `${BASE}/mental-models/user-preferences?detail=content`) return json({ id: "user-preferences", name: "Prefs", tags: [], content: "P" });
    if (url === `${BASE}/mental-models/big?detail=content`) return new Response("x".repeat(5 * 1024 * 1024));
    if (url === `${BASE}/mental-models/m1?detail=content`) return json({ id: "m1", content: "M1" });
    return json({}, 404);
  });
  assert.equal(await backend(f.fn).mentalModels("project:p"), "<mental_models>\n# Prefs\nP\n# Fine\nM1\n</mental_models>");
});

test("mentalModels stops fetching once the render budget is full", async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, name: `M${i}`, tags: ["project:p"], content: "y".repeat(2000) }));
  const f = fake((url) => {
    if (url.includes("/mental-models?tags=")) return json({ items: many.map(({ content, ...rest }) => rest) });
    if (url === `${BASE}/mental-models/user-preferences`) return json({ id: "user-preferences", name: "Prefs", tags: [], content: "P" });
    const m = /\/mental-models\/(m\d+)\?detail=content$/.exec(url);
    if (m) return json({ id: m[1], content: many.find((x) => x.id === m[1])!.content });
    return json({}, 404);
  });
  const out = await backend(f.fn).mentalModels("project:p") as string;
  assert.ok(out.length <= 16_000 + 32, `bounded: ${out.length}`);
  assert.ok(f.calls.filter((c) => /\/mental-models\/m\d+$/.test(c.url)).length < 40, "stopped early");
});

test("mentalModels falls back to plain listing and per-id content fetches", async () => {
  const f = fake((url) => {
    if (url.includes("?tags=")) return json({ detail: "unknown param" }, 422);
    if (url === `${BASE}/mental-models`) {
      return json({
        mental_models: [
          { id: "user-preferences", name: "Prefs", tags: [] },
          { id: "m1", name: "Proj", tags: ["project:p"] },
          { id: "m3", name: "Elsewhere", tags: ["project:q"] },
          { id: "m4", name: "Untagged other", tags: [] },
        ],
      });
    }
    if (url === `${BASE}/mental-models/user-preferences?detail=content`) return json({ id: "user-preferences", content: "P content" });
    if (url === `${BASE}/mental-models/m1?detail=content`) return json({ id: "m1", content: "M1 content" });
    return json({}, 404);
  });
  const out = await backend(f.fn).mentalModels("project:p");
  assert.equal(out, "<mental_models>\n# Prefs\nP content\n# Proj\nM1 content\n</mental_models>");
  assert.deepEqual(
    f.calls.map((c) => c.url),
    [
      `${BASE}/mental-models?tags=project%3Ap`,
      `${BASE}/mental-models`,
      `${BASE}/mental-models/user-preferences?detail=content`,
      `${BASE}/mental-models/m1?detail=content`,
    ],
  );
});

test("mentalModels with null projectTag returns only untagged user-preferences", async () => {
  const f = fake((url) =>
    url === `${BASE}/mental-models`
      ? json([
          { id: "user-preferences", name: "Prefs", tags: [], content: "P" },
          { id: "m1", name: "Proj", tags: ["project:p"], content: "M" },
        ])
      : json({}, 404),
  );
  assert.equal(await backend(f.fn).mentalModels(null), "<mental_models>\n# Prefs\nP\n</mental_models>");
  assert.equal(f.calls.length, 1);
});

test("mentalModels returns null when nothing matches and preferences are missing", async () => {
  const f = fake((url) => (url.endsWith("/user-preferences") ? json({ detail: "not found" }, 404) : json({ items: [] })));
  assert.equal(await backend(f.fn).mentalModels("project:p"), null);
});

test("mentalModels does not fall back on auth errors", async () => {
  const f = fake(() => json({ detail: "unauthorized" }, 401));
  await assert.rejects(backend(f.fn).mentalModels("project:p"), /HTTP 401/);
  assert.equal(f.calls.length, 1);
});

test("mentalModels output is capped at 16000 chars with the last model truncated", async () => {
  const f = fake(() =>
    json({
      items: [
        { id: "user-preferences", name: "Prefs", tags: [], content: "a".repeat(10_000) },
        { id: "m1", name: "Big", tags: ["project:p"], content: "b".repeat(10_000) },
        { id: "m2", name: "Dropped", tags: ["project:p"], content: "c" },
      ],
    }),
  );
  const out = (await backend(f.fn).mentalModels("project:p")) as string;
  assert.equal(out.length, MENTAL_MODELS_CAP);
  assert.ok(out.startsWith(`<mental_models>\n# Prefs\n${"a".repeat(10_000)}\n# Big\nbbb`));
  assert.ok(out.endsWith(`${TRUNCATION_MARKER}\n</mental_models>`));
  assert.equal(out.includes("Dropped"), false);
});

test("recall skips punctuation-only queries without hitting HTTP", async () => {
  const f = fake(() => json({ detail: "HTTP 422" }, 422));
  assert.deepEqual(await backend(f.fn).recall({ query: "?", maxTokens: 500, scope: { projectTag: null } }), []);
  assert.deepEqual(await backend(f.fn).recall({ query: "... !!", maxTokens: 500, scope: { projectTag: null } }), []);
  assert.equal(f.calls.length, 0);
});
