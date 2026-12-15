import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APOLLO_USER_AGENT } from "@apollo/plugin-sdk";
import { KeyStore } from "../providers/openrouter/credentials.js";
import { CATALOG_PROVIDERS } from "../providers/openrouter/catalog-providers.js";
import type { Endpoint } from "../providers/openrouter/provider.js";
import { ABLITERATION_CREDITS_URL, DEEPSEEK_BALANCE_URL, abliterationUsage, deepSeekUsage, openRouterUsage } from "../providers/openrouter/balance-usage.js";
import { usageAccounts, usageFor } from "../providers/openrouter/usage-accounts.js";

const KEY = "balance-fixture-key-0001";
interface Seen { url: string; auth: string | null; ua?: string | null }
/** A fetch that answers one JSON body (or status) and records where the key went. */
function fake(answer: { status?: number; body?: unknown } | Error, seen: Seen[] = [], agents: (string | null)[] = []): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    agents.push(new Headers(init?.headers).get("user-agent"));
    if (answer instanceof Error) throw answer;
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
const timeout = () => Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
const keys = (key?: string) => new KeyStore(join(mkdtempSync(join(tmpdir(), "usage-")), "k.key"), key, "Fixture");
function endpoint(id: string, key?: string): Endpoint {
  const c = CATALOG_PROVIDERS.find((p) => p.id === id);
  return { id, name: c?.name ?? id, baseUrl: id === "openrouter" ? "https://openrouter.test/api/v1" : "", keys: keys(key), keyRequired: true, verifyPath: "" };
}

test("DeepSeek reads its documented balance URL with the saved key and keeps decimal strings and components", async () => {
  const seen: Seen[] = [];
  const r = await deepSeekUsage(KEY, fake({ body: { is_available: true, balance_infos: [{ currency: "USD", total_balance: "110.05", granted_balance: "10.00", topped_up_balance: "100.05" }] } }, seen));
  assert.deepEqual(seen, [{ url: DEEPSEEK_BALANCE_URL, auth: `Bearer ${KEY}` }]);
  assert.equal(r.status, "ok");
  assert.equal(r.error, null);
  assert.deepEqual(r.balance?.amounts, [{ currency: "USD", available: 110.05, granted: 10, toppedUp: 100.05 }]);
  assert.equal(r.balance?.usd, 110.05);
  assert.equal(r.balance?.usable, true);
  assert.equal(r.balance?.label, "$110.05 left ($100.05 topped up, $10.00 granted)");
});

test("DeepSeek CNY stays yuan: no dollar field, no conversion", async () => {
  const r = await deepSeekUsage(KEY, fake({ body: { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "42.5000", granted_balance: "0.00", topped_up_balance: "42.5000" }] } }));
  assert.equal(r.balance?.usd, undefined);
  assert.deepEqual(r.balance?.amounts, [{ currency: "CNY", available: 42.5, granted: 0, toppedUp: 42.5 }]);
  assert.equal(r.balance?.label, "¥42.5000 left (¥42.5000 topped up, ¥0.00 granted)");
});

test("DeepSeek with several currencies lists each and never sums them", async () => {
  const r = await deepSeekUsage(KEY, fake({ body: { is_available: true, balance_infos: [
    { currency: "CNY", total_balance: "20.00", granted_balance: "5.00", topped_up_balance: "15.00" },
    { currency: "USD", total_balance: "3.10", granted_balance: "0.00", topped_up_balance: "3.10" },
  ] } }));
  assert.equal(r.balance?.usd, undefined, "a USD part of a mixed balance is not the account's dollar total");
  assert.deepEqual(r.balance?.amounts?.map((a) => [a.currency, a.available]), [["CNY", 20], ["USD", 3.1]]);
  assert.equal(r.balance?.label, "¥20.00 left (¥15.00 topped up, ¥5.00 granted) · $3.10 left ($3.10 topped up, $0.00 granted)");
});

test("DeepSeek reported zero is a real zero and says when it cannot pay for calls", async () => {
  const r = await deepSeekUsage(KEY, fake({ body: { is_available: false, balance_infos: [{ currency: "USD", total_balance: "0.00", granted_balance: "0.00", topped_up_balance: "0.00" }] } }));
  assert.equal(r.status, "ok");
  assert.equal(r.balance?.usd, 0);
  assert.equal(r.balance?.usable, false);
  assert.match(r.balance!.label, /^\$0\.00 left .* not enough for API calls$/);
});

test("DeepSeek blanks, malformed decimals and empty lists are failed reads, not zero", async () => {
  for (const body of [
    { is_available: true, balance_infos: [] },
    { is_available: true, balance_infos: [{ currency: "USD", total_balance: "" }] },
    { is_available: true, balance_infos: [{ currency: "USD", total_balance: "1,000.00" }] },
    { is_available: true, balance_infos: [{ currency: "usd dollars", total_balance: "1.00" }] },
    { unexpected: true },
  ]) {
    const r = await deepSeekUsage(KEY, fake({ body }));
    assert.equal(r.status, "error", JSON.stringify(body));
    assert.equal(r.balance, null);
    assert.equal(r.error, "DeepSeek did not return a balance.");
  }
});

test("DeepSeek auth, rate-limit, timeout and missing key are distinguished and never echo the key", async () => {
  const cases: [Parameters<typeof fake>[0], RegExp][] = [
    [{ status: 401, body: { error: { message: `bad key ${KEY}` } } }, /rejected the saved key/],
    [{ status: 403 }, /rejected the saved key/],
    [{ status: 429 }, /rate limiting/],
    [{ status: 500 }, /HTTP 500/],
    [timeout(), /did not answer the balance read in time/],
    [new TypeError("fetch failed"), /could not be read: fetch failed/],
  ];
  for (const [answer, message] of cases) {
    const r = await deepSeekUsage(KEY, fake(answer));
    assert.equal(r.status, "error");
    assert.equal(r.balance, null);
    assert.match(r.error!, message);
    assert.ok(!JSON.stringify(r).includes(KEY));
  }
  let called = false;
  const none = await deepSeekUsage(null, (async () => { called = true; return new Response("{}"); }) as typeof fetch);
  assert.equal(called, false);
  assert.equal(none.status, "disconnected");
  assert.equal(none.balance, null);
});

test("Abliteration shows reported credits and finalized usage separately and claims no spendable balance", async () => {
  const seen: Seen[] = [];
  const r = await abliterationUsage(KEY, fake({ body: { data: { total_credits: 25, total_usage: 7.3 } } }, seen));
  assert.deepEqual(seen, [{ url: ABLITERATION_CREDITS_URL, auth: `Bearer ${KEY}` }]);
  assert.equal(r.status, "ok");
  assert.equal(r.error, null);
  // The API does not say whether usage is already deducted, so nothing is subtracted or offered as dollars left.
  assert.deepEqual(r.balance, { label: "$25.00 credits · $7.30 used" });
  assert.doesNotMatch(r.balance!.label, /left|owed|17\.7/);
});

test("Abliteration zero, decimal strings, sub-cent and usage above credits are shown as reported", async () => {
  assert.deepEqual((await abliterationUsage(KEY, fake({ body: { data: { total_credits: 0, total_usage: 0 } } }))).balance, { label: "$0.00 credits · $0.00 used" });
  assert.deepEqual((await abliterationUsage(KEY, fake({ body: { data: { total_credits: "10.10", total_usage: "0.20" } } }))).balance, { label: "$10.10 credits · $0.20 used" });
  assert.deepEqual((await abliterationUsage(KEY, fake({ body: { data: { total_credits: 1, total_usage: 0.0042 } } }))).balance, { label: "$1.00 credits · $0.0042 used" });
  const over = await abliterationUsage(KEY, fake({ body: { data: { total_credits: 5, total_usage: 6.25 } } }));
  assert.deepEqual(over.balance, { label: "$5.00 credits · $6.25 used" });
  assert.equal(over.status, "ok");
});

test("Abliteration missing fields, 503 and auth failures are failed reads", async () => {
  for (const body of [{ data: { total_credits: 5 } }, { data: { total_credits: "", total_usage: "" } }, {}]) {
    const r = await abliterationUsage(KEY, fake({ body }));
    assert.equal(r.status, "error");
    assert.equal(r.balance, null);
  }
  assert.match((await abliterationUsage(KEY, fake({ status: 503, body: { error: { code: "credit_balance_unavailable" } } }))).error!, /temporarily unavailable/);
  assert.match((await abliterationUsage(KEY, fake({ status: 401 }))).error!, /rejected the saved key/);
  assert.match((await abliterationUsage(KEY, fake(timeout()))).error!, /in time/);
  assert.equal((await abliterationUsage(null)).status, "disconnected");
});

test("OpenRouter blank credit fields are not read as a zero balance", async () => {
  const r = await openRouterUsage("https://openrouter.test/api/v1", KEY, fake({ body: { data: { total_credits: "", total_usage: "" } } }));
  assert.equal(r.balance, null);
  assert.equal(r.status, "error");
  assert.equal((await openRouterUsage("https://openrouter.test/api/v1", null)).status, "disconnected");
});

test("usage answers each provider for itself: a catalog provider never gets OpenRouter's credit", async () => {
  const endpoints = [endpoint("openrouter", KEY), endpoint("deepseek", KEY), endpoint("groq", KEY), endpoint("mistral")];
  const seen: Seen[] = [];
  const f = fake({ body: { data: { total_credits: 9, total_usage: 1 } } }, seen);
  const groq = await usageFor(endpoints, "groq", f);
  assert.equal(groq.status, "unsupported");
  assert.equal(groq.provider, "groq");
  assert.equal(groq.balance, null);
  assert.equal(groq.error, null);
  assert.equal(seen.length, 0, "an unsupported provider makes no request with its key");
  const mistral = await usageFor(endpoints, "mistral", f);
  assert.equal(mistral.status, "disconnected");
  const missing = await usageFor(endpoints, "venice", f);
  assert.equal(missing.status, "disconnected");
  const ds = await usageFor(endpoints, "deepseek", fake({ body: { balance_infos: [{ currency: "CNY", total_balance: "1.00" }] } }, seen));
  assert.equal(ds.provider, "deepseek");
  assert.deepEqual(seen.map((s) => s.url), [DEEPSEEK_BALANCE_URL]);
  const or = await usageFor(endpoints, "openrouter", f);
  assert.equal(or.balance?.usd, 8);
});

test("every unsupported catalog provider answers as itself with no request, even with OpenRouter connected", async () => {
  const supported = new Set(["deepseek", "abliteration"]);
  const ids = CATALOG_PROVIDERS.map((c) => c.id).filter((id) => !supported.has(id));
  assert.ok(ids.length > 30);
  const endpoints = [endpoint("openrouter", KEY), ...ids.map((id) => endpoint(id, `${id}-fixture-key-0001`))];
  const seen: Seen[] = [];
  const f = fake({ body: { data: { total_credits: 99, total_usage: 0 } } }, seen);
  for (const id of ids) {
    const r = await usageFor(endpoints, id, f);
    assert.deepEqual([r.provider, r.status, r.balance, r.error], [id, "unsupported", null, null], id);
  }
  assert.deepEqual(seen, [], "no OpenRouter (or any) request for an unsupported provider");
});

test("OpenCode Go has no reader here: it answers unsupported with no request (a usage add-on may serve it)", async () => {
  const opencode = keys(KEY);
  const endpoints: Endpoint[] = [{ ...endpoint("opencode"), keys: opencode }, { ...endpoint("opencode-go"), keys: opencode }];
  const seen: Seen[] = [];
  const r = await usageFor(endpoints, "opencode-go", fake({ body: { usage: { rolling: { percent: 5 } } } }, seen));
  assert.deepEqual([r.provider, r.status, r.windows, r.error], ["opencode-go", "unsupported", [], null]);
  assert.deepEqual(seen, []);
});

test("every balance read names Apollo in its User-Agent", async () => {
  const agents: (string | null)[] = [];
  const endpoints = [endpoint("openrouter", KEY), endpoint("deepseek", KEY), endpoint("abliteration", KEY)];
  for (const id of ["openrouter", "deepseek", "abliteration"]) await usageFor(endpoints, id, fake({ body: {} }, [], agents));
  await openRouterUsage("https://openrouter.test/api/v1", KEY, fake({ body: {} }, [], agents));
  assert.equal(agents.length, 4);
  assert.ok(agents.every((a) => a === APOLLO_USER_AGENT), JSON.stringify(agents));
});

test("usage/accounts lists every connected account once, with its capability and no key", () => {
  const opencode = keys(KEY);
  const endpoints: Endpoint[] = [
    endpoint("openrouter", KEY), { ...endpoint("opencode"), keys: opencode }, { ...endpoint("opencode-go"), keys: opencode },
    endpoint("deepseek", KEY), endpoint("abliteration", KEY), endpoint("groq", KEY), endpoint("zai", KEY), endpoint("mistral"),
  ];
  const accounts = usageAccounts(endpoints);
  assert.deepEqual(accounts.map((a) => [a.id, a.usage, a.plan]), [
    ["openrouter", "supported", "pay-as-you-go"],
    ["opencode", "unsupported", "pay-as-you-go"],
    ["opencode-go", "unsupported", "subscription"],
    ["deepseek", "supported", "pay-as-you-go"],
    ["abliteration", "supported", "pay-as-you-go"],
    ["groq", "unsupported", "pay-as-you-go"],
    ["zai", "unsupported", "subscription"],
  ]);
  assert.equal(accounts.find((a) => a.id === "opencode-go")?.sharedWith, "opencode");
  assert.deepEqual(accounts.find((a) => a.id === "deepseek")?.params, { provider: "deepseek" });
  assert.ok(!JSON.stringify(accounts).includes(KEY));
});
