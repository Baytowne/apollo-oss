import assert from "node:assert/strict";
import { test } from "node:test";
import type { Item, ToolCallItem } from "@apollo/protocol";
import { compact, estimateTokens, MIN_PART_CHARS, SummaryRequestTooLargeError } from "../compaction.js";

let n = 0;
const base = (turnId: string) => ({ id: `i${++n}`, threadId: "t", turnId, createdAt: "2026-01-01T00:00:00Z" });
const user = (turnId: string, text: string): Item => ({ ...base(turnId), kind: "user_message", text });
const said = (turnId: string, text: string): Item => ({ ...base(turnId), kind: "assistant_message", text, complete: true });
function tool(turnId: string, output: string, status: ToolCallItem["status"] = "completed"): Item {
  return {
    ...base(turnId),
    kind: "tool_call",
    toolCallId: `call-${n}`,
    name: "read",
    title: "read a.ts",
    tier: "read",
    status,
    input: { path: "a.ts" },
    content: [],
    locations: [],
    output,
    error: null,
    startedAt: null,
    endedAt: null,
  };
}
const turn = (id: string, out = "file contents"): Item[] => [user(id, `do ${id}`), said(id, `on it ${id}`), tool(id, out), said(id, `done ${id}`)];

/** Deep-freezes so any mutation of caller history throws. */
function frozen(items: Item[]): Item[] {
  for (const it of items) Object.freeze(it);
  return Object.freeze(items) as Item[];
}

function recorder(reply = "SUMMARY") {
  const prompts: string[] = [];
  return { prompts, summarize: async (p: string) => (prompts.push(p), reply) };
}

test("below threshold: no summarizer call, nothing changes", async () => {
  const items = frozen([...turn("a"), ...turn("b"), ...turn("c")]);
  const s = recorder();
  const r = await compact(items, { contextWindow: 1_000_000, summarize: s.summarize });
  assert.deepEqual(r, { compacted: false, reason: "below_threshold", notice: null });
  assert.equal(s.prompts.length, 0);
});

test("unknown context window never auto-compacts", async () => {
  const s = recorder();
  const r = await compact(frozen([...turn("a"), ...turn("b"), ...turn("c")]), { contextWindow: null, summarize: s.summarize });
  assert.equal(r.compacted, false);
  assert.equal(s.prompts.length, 0);
});

test("over threshold: oldest turn summarized with its tool pair, newest two user turns kept", async () => {
  const a = turn("a");
  const items = frozen([...a, ...turn("b"), ...turn("c")]);
  const snapshot = structuredClone(items);
  const s = recorder("user wanted a; read a.ts");
  const r = await compact(items, { contextWindow: 120, summarize: s.summarize });
  assert.ok(r.compacted);
  assert.equal(r.throughItemId, a[a.length - 1].id);
  assert.equal(r.compactedCount, 4);
  assert.deepEqual(r.keptItems.map((i) => i.turnId), ["b", "b", "b", "b", "c", "c", "c", "c"]);
  assert.equal(r.keptItems.filter((i) => i.kind === "user_message").length, 2);
  assert.equal(r.summary, "user wanted a; read a.ts");
  assert.ok(r.tokensAfter < r.tokensBefore);
  assert.equal(r.notice.level, "info");
  assert.match(r.notice.text, /Compacted 4 earlier items/);
  assert.match(s.prompts[0], /User: do a/);
  assert.match(s.prompts[0], /Tool read \{"path":"a.ts"\} \[completed\]\nfile contents/);
  assert.doesNotMatch(s.prompts[0], /do b/);
  assert.deepEqual(items, snapshot);
});

test("turn with an unfinished tool call is never summarized", async () => {
  const b = [user("b", "do b"), tool("b", "", "in_progress")];
  const items = frozen([...turn("a"), ...b, ...turn("c"), ...turn("d")]);
  const s = recorder();
  const r = await compact(items, { contextWindow: 100, summarize: s.summarize });
  assert.ok(r.compacted);
  assert.equal(r.keptItems[0].id, b[0].id);
  assert.doesNotMatch(s.prompts[0], /do b/);
});

test("an unfinished item blocks summarization only while its turn runs", async () => {
  // Imported from a live session, or left by a crash: turn b ended with its call still marked in progress.
  const b = [user("b", "do b"), tool("b", "", "in_progress")];
  const items = frozen([...turn("a"), ...b, ...turn("c"), ...turn("d")]);
  const ended = recorder();
  const r = await compact(items, { contextWindow: 200, summarize: ended.summarize, runningTurns: new Set(["d"]) });
  assert.ok(r.compacted);
  assert.deepEqual(r.keptItems.map((i) => i.turnId), ["c", "c", "c", "c", "d", "d", "d", "d"]);
  assert.match(ended.prompts[0], /User: do b/);
  const live = recorder();
  const running = await compact(items, { contextWindow: 200, summarize: live.summarize, runningTurns: new Set(["b", "d"]) });
  assert.ok(running.compacted);
  assert.equal(running.keptItems[0].id, b[0].id);
});

test("the newest two user turns stay whole when they fit; manual compaction with nothing older is refused", async () => {
  const items = frozen([...turn("a", "x".repeat(10_000)), ...turn("b")]);
  const s = recorder();
  const manual = await compact(items, { contextWindow: 1_000_000, summarize: s.summarize, force: true });
  assert.deepEqual(manual, { compacted: false, reason: "nothing_to_compact", notice: { level: "info", text: "Nothing to compact yet." } });
  assert.equal(s.prompts.length, 0);
});

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
/** A completed call made at `made` whose result arrived at `ended`. */
const call = (turnId: string, made: number, ended: number, output: string): Item => ({ ...(tool(turnId, output) as ToolCallItem), createdAt: at(made), endedAt: at(ended) });

test("a turn too long for the window is cut between model rounds, never inside one", async () => {
  const big = "x".repeat(600);
  const items = frozen([
    { ...user("a", "do a"), createdAt: at(0) },
    call("a", 1, 2, big),
    // One model request made both calls; the second finished first.
    call("a", 3, 5, big),
    call("a", 3, 4, big),
    call("a", 6, 7, big),
    { ...said("a", "done"), createdAt: at(8) },
  ]);
  const s = recorder();
  const window = 1_000;
  assert.ok(estimateTokens(items) > window * 0.85);
  const r = await compact(items, { contextWindow: window, summarize: s.summarize });
  assert.ok(r.compacted);
  // Starting at the second call of round two would fit too, but that would split the round.
  assert.deepEqual(r.keptItems.map((i) => i.id), [items[4].id, items[5].id]);
  assert.ok(r.tokensAfter <= window / 2, `${r.tokensAfter} tokens kept`);
  assert.match(s.prompts[0], /User: do a/);
  // A smaller window moves the cut on to the next round start that fits: the final reply.
  const tiny = await compact(items, { contextWindow: 300, summarize: recorder("ok").summarize });
  assert.ok(tiny.compacted);
  assert.deepEqual(tiny.keptItems.map((i) => i.id), [items[5].id]);
});

test("history longer than one summarizer request is summarized in order, in parts, without dropping any of it", async () => {
  const items = frozen(["a", "b", "c", "d", "e", "f"].flatMap((id) => turn(id, `MARK-${id} ${"y".repeat(200)}`)));
  const prompts: string[] = [];
  const r = await compact(items, { contextWindow: 400, summarize: async (p) => (prompts.push(p), `part ${prompts.length}`) });
  assert.ok(r.compacted);
  assert.ok(prompts.length >= 2, `${prompts.length} parts`);
  const first = ["a", "b", "c", "d"].map((id) => {
    const hits = prompts.flatMap((p, i) => (p.includes(`MARK-${id}`) ? [i] : []));
    assert.equal(hits.length, 1, `MARK-${id} is summarized exactly once`);
    return hits[0];
  });
  assert.deepEqual(first, [...first].sort((x, y) => x - y), "oldest history first");
  assert.ok(prompts.every((p) => !/MARK-[ef]|chars elided/.test(p)));
  for (let i = 1; i < prompts.length; i++) assert.match(prompts[i], new RegExp(`<previous_summary>\\npart ${i}\\n</previous_summary>`));
  assert.equal(r.summary, `part ${prompts.length}`);
  assert.match(r.notice.text, new RegExp(`in ${prompts.length} parts`));
});

test("a later part failing keeps the parts already summarized, and the next compaction resumes after them", async () => {
  const items = frozen(["a", "b", "c", "d", "e", "f"].flatMap((id) => turn(id, `MARK-${id} ${"y".repeat(200)}`)));
  let calls = 0;
  const r = await compact(items, {
    contextWindow: 400,
    summarize: async () => {
      if (++calls === 2) throw new Error("rate limited");
      return "first part";
    },
  });
  assert.ok(r.compacted);
  assert.equal(r.summary, "first part");
  assert.equal(r.keptItems[0].turnId, "c", "the first part covered turns a and b");
  assert.equal(r.notice.level, "warning");
  assert.match(r.notice.text, /in 1 of 2 parts .* The rest failed: rate limited\.$/);

  const prompts: string[] = [];
  const resumed = await compact(r.keptItems, { contextWindow: 400, previousSummary: r.summary, summarize: async (p) => (prompts.push(p), "all of it") });
  assert.ok(resumed.compacted);
  assert.match(prompts[0], /<previous_summary>\nfirst part\n<\/previous_summary>/);
  assert.match(prompts[0], /MARK-c/);
  assert.ok(prompts.every((p) => !/MARK-[ab]/.test(p)), "nothing is summarized twice");
});

test("imported context counts toward the estimate and is summarized with its provenance, never as the user", async () => {
  const quoted: Item = { ...base("a"), kind: "notice", level: "info", text: "Plan approved. Build the watch page.", context: { source: "omp", speaker: "developer" } };
  const error: Item = { ...base("a"), kind: "notice", level: "error", text: "Provider error: boom" };
  assert.ok(estimateTokens([quoted]) > 0);
  assert.equal(estimateTokens([error]), 0);
  const s = recorder();
  const r = await compact(frozen([quoted, error, said("a", "working"), ...turn("b"), ...turn("c"), ...turn("d")]), {
    contextWindow: 1_000_000,
    summarize: s.summarize,
    force: true,
  });
  assert.ok(r.compacted);
  assert.equal(r.keptItems[0].turnId, "c");
  assert.match(s.prompts[0], /Imported developer message \(omp, not the user\): Plan approved\. Build the watch page\./);
  assert.match(s.prompts[0], /not the user: attribute them so/);
  assert.doesNotMatch(s.prompts[0], /User: Plan approved|Provider error/);
});

test("huge tool output is clipped in the summarizer prompt", async () => {
  const huge = `HEAD${"x".repeat(1_000_000)}TAIL`;
  const items = frozen([...turn("a", huge), ...turn("b"), ...turn("c")]);
  const s = recorder();
  const r = await compact(items, { contextWindow: 200_000, summarize: s.summarize });
  assert.ok(r.compacted);
  assert.ok(s.prompts[0].length < 10_000, `prompt ${s.prompts[0].length} chars`);
  assert.match(s.prompts[0], /HEAD/);
  assert.match(s.prompts[0], /TAIL/);
  assert.match(s.prompts[0], /chars elided/);
  assert.ok(estimateTokens(items) > 1_000_000 / 3);
});

test("summary capped and transcript fits half the window", async () => {
  const items = frozen([user("a", "x".repeat(4_000)), said("a", "done"), ...turn("b"), ...turn("c"), ...turn("d")]);
  const s = recorder("y".repeat(10_000));
  const r = await compact(items, { contextWindow: 1_000, summarize: s.summarize, maxSummaryChars: 50 });
  assert.ok(r.compacted);
  assert.equal(r.summary.length, 50);
  assert.ok(r.summary.endsWith("…"));
  const transcript = /<transcript>\n([\s\S]*)\n<\/transcript>/.exec(s.prompts[0])![1];
  assert.ok(transcript.length <= 1_500, `transcript ${transcript.length} chars`);
});

test("provider failure leaves the transcript intact and reports a warning", async () => {
  const items = frozen([...turn("a"), ...turn("b"), ...turn("c")]);
  const snapshot = structuredClone(items);
  const r = await compact(items, {
    contextWindow: 100,
    summarize: async () => {
      throw new Error("rate limited");
    },
  });
  assert.deepEqual(r, {
    compacted: false,
    reason: "failed",
    notice: { level: "warning", text: "Compaction failed: rate limited. Transcript left unchanged." },
  });
  assert.deepEqual(items, snapshot);
  const empty = await compact(items, { contextWindow: 100, summarize: async () => "  " });
  assert.equal(empty.compacted, false);
  assert.equal(!empty.compacted && empty.reason, "failed");
});

test("manual compaction ignores the threshold and folds in the previous summary", async () => {
  const items = frozen([...turn("a"), ...turn("b"), ...turn("c")]);
  const s = recorder("merged");
  const r = await compact(items, { contextWindow: 1_000_000, summarize: s.summarize, force: true, previousSummary: "earlier work" });
  assert.ok(r.compacted);
  assert.equal(r.summary, "merged");
  assert.match(s.prompts[0], /<previous_summary>\nearlier work\n<\/previous_summary>/);
});

test("overhead tokens count toward the threshold", async () => {
  const items = frozen([...turn("a"), ...turn("b"), ...turn("c")]);
  const window = Math.ceil(estimateTokens(items) / 0.85) + 10;
  const s = recorder();
  assert.equal((await compact(items, { contextWindow: window, summarize: s.summarize })).compacted, false);
  assert.equal((await compact(items, { contextWindow: window, summarize: s.summarize, overheadTokens: 50 })).compacted, true);
});

test("compaction carries approved scope and unanswered owner questions", async () => {
  const s = recorder();
  const items: Item[] = [
    user("a", "implement this local change; do not publish"),
    { ...base("a"), kind: "plan_proposal", title: "local fix", text: "change and verify the parser", decision: "approved" },
    { ...base("a"), kind: "question_request", requestId: "q", question: "Which deployment?", options: ["a", "b"], answer: null },
    said("a", "local implementation remains authorized"),
    ...turn("b"), ...turn("c"),
  ];
  const result = await compact(items, { contextWindow: null, force: true, summarize: s.summarize });
  assert.equal(result.compacted, true);
  assert.match(s.prompts[0], /Plan \[approved\] local fix: change and verify the parser/);
  assert.match(s.prompts[0], /Owner answer: unanswered; do not assume an answer/);
  assert.match(s.prompts[0], /do not publish/);
  assert.match(s.prompts[0], /Preserve what the owner authorized and its exact scope/);
});

for (const extraTokens of [0, 1]) {
  test(`a summary with ${extraTokens ? "more" : "equal"} tokens cannot replace the transcript`, async () => {
    const older = turn("a");
    const previousSummary = "previous work";
    const items = frozen([...older, ...turn("b"), ...turn("c")]);
    const snapshot = structuredClone(items);
    const replacementTokens = estimateTokens(older, previousSummary) + extraTokens;
    const r = await compact(items, {
      contextWindow: null, force: true, previousSummary,
      summarize: async () => "x".repeat((replacementTokens - 8) * 3),
    });
    assert.equal(r.compacted, false);
    assert.equal(!r.compacted && r.reason, "failed");
    assert.match(r.notice!.text, /did not reduce context/);
    assert.deepEqual(items, snapshot);
  });
}

test("an expanding later part is discarded while useful earlier progress is retained", async () => {
  const items = frozen(["a", "b", "c", "d", "e", "f"].flatMap((id) => turn(id, `MARK-${id} ${"y".repeat(200)}`)));
  let calls = 0;
  const r = await compact(items, {
    contextWindow: 400,
    summarize: async () => ++calls === 1 ? "first part" : "x".repeat(2_000),
  });
  assert.ok(r.compacted);
  assert.equal(calls, 2);
  assert.equal(r.summary, "first part");
  assert.equal(r.keptItems[0].turnId, "c");
  assert.ok(r.tokensAfter < r.tokensBefore);
  assert.equal(r.notice.level, "warning");
  assert.match(r.notice.text, /did not reduce context/);
});

test("forced recovery rejects a smaller summary when the immutable tail leaves too little headroom", async () => {
  const items = frozen([...turn("a", "x".repeat(3_000)), user("b", "y".repeat(2_400))]);
  const snapshot = structuredClone(items);
  const r = await compact(items, { contextWindow: 1_000, force: true, summarize: recorder().summarize });
  assert.equal(r.compacted, false);
  assert.equal(!r.compacted && r.reason, "failed");
  assert.match(r.notice!.text, /insufficient retry headroom/);
  assert.deepEqual(items, snapshot);
});

test("forced recovery counts overhead and summary in its headroom budget", async () => {
  const items = frozen([...turn("a", "x".repeat(3_000)), user("b", "next")]);
  const options = { contextWindow: 1_000, force: true, summarize: recorder("summary").summarize };
  const fits = await compact(items, { ...options, overheadTokens: 600 });
  assert.ok(fits.compacted);
  assert.ok(fits.tokensAfter <= 680);
  const fails = await compact(items, { ...options, overheadTokens: 680 });
  assert.equal(fails.compacted, false);
  assert.match(fails.notice!.text, /insufficient retry headroom/);
});

test("forced recovery keeps a partial summary only when it provides retry headroom", async () => {
  const items = frozen(["a", "b", "c", "d", "e", "f"].flatMap((id) => turn(id, `MARK-${id} ${"y".repeat(200)}`)));
  let calls = 0;
  const r = await compact(items, {
    contextWindow: 400, force: true,
    summarize: async () => {
      if (++calls === 2) throw new Error("rate limited");
      return "first part";
    },
  });
  assert.equal(calls, 2);
  assert.equal(r.compacted, false);
  assert.match(r.notice!.text, /insufficient retry headroom.*rate limited/);

  // The first large part leaves a small enough tail; failure of its final part is safe to retain.
  const safeItems = frozen([user("a", "x".repeat(3_000)), said("a", "done"), ...turn("b"), ...turn("c")]);
  calls = 0;
  const safe = await compact(safeItems, {
    contextWindow: 1_000, force: true,
    summarize: async () => {
      if (++calls === 2) throw new Error("rate limited");
      return "first part";
    },
  });
  assert.equal(calls, 2);
  assert.ok(safe.compacted);
  assert.equal(safe.throughItemId, safeItems[0].id);
  assert.equal(safe.keptItems[0].id, safeItems[1].id);
  assert.ok(safe.tokensAfter <= 680);
  assert.equal(safe.notice.level, "warning");
});

test("explicit recovery with an unknown window fails without calling the summarizer", async () => {
  const s = recorder();
  const r = await compact(frozen([...turn("a"), ...turn("b"), ...turn("c")]), {
    contextWindow: null, force: true, requireHeadroom: true, summarize: s.summarize,
  });
  assert.equal(r.compacted, false);
  assert.equal(!r.compacted && r.reason, "failed");
  assert.equal(s.prompts.length, 0);
  assert.match(r.notice!.text, /cannot establish retry headroom/);
});

test("reserve-based trigger matches OMP: window less max(15%, 16384), 15% only when the fixed reserve is impossible", async () => {
  const { reserveTokens, triggerTokens } = await import("../compaction.js");
  const table: [number, number][] = [[16_000, 13_600], [32_000, 15_616], [64_000, 47_616], [128_000, 108_800], [200_000, 170_000], [1_000_000, 850_000]];
  for (const [window, trigger] of table) assert.equal(triggerTokens(window), trigger, `window ${window}`);
  assert.equal(reserveTokens(32_000), 16_384);
  assert.equal(reserveTokens(100), 15);
});

test("summary output cap is 80% of the reserve, at most 16384 tokens", async () => {
  const { summaryMaxTokens } = await import("../compaction.js");
  assert.equal(summaryMaxTokens(32_000), 13_107);
  assert.equal(summaryMaxTokens(200_000), 16_384);
  assert.equal(summaryMaxTokens(1_000), 120);
  assert.equal(summaryMaxTokens(null), 13_107);
});

test("a 64k window compacts at the reserve trigger, earlier than 85%", async () => {
  // ~50k estimated tokens: over 64k - 16384 = 47616, under 85% (54400).
  const items = frozen([...turn("a", "x".repeat(150_000)), ...turn("b"), ...turn("c")]);
  const s = recorder();
  assert.equal((await compact(items, { contextWindow: 64_000, summarize: s.summarize })).compacted, true);
  assert.equal((await compact(items, { contextWindow: 64_000, threshold: 0.85, summarize: recorder().summarize })).compacted, false);
});

test("provider-reported usage above the estimate triggers compaction; the notice keeps the local estimate", async () => {
  const items = frozen([...turn("a"), ...turn("b"), ...turn("c")]);
  const estimate = estimateTokens(items);
  const s = recorder();
  assert.equal((await compact(items, { contextWindow: 1_000_000, summarize: s.summarize, usageFloor: { reported: 900_000, estimated: estimate } })).compacted, true);
  // A provider count below the estimate never lowers it.
  const low = await compact(items, { contextWindow: 100, summarize: recorder().summarize, usageFloor: { reported: 1, estimated: 10_000 } });
  assert.equal(low.compacted, true);
  assert.ok(low.compacted && low.tokensBefore === estimate);
  assert.equal((await compact(items, { contextWindow: 1_000_000, summarize: recorder().summarize, usageFloor: { reported: 10, estimated: estimate } })).compacted, false);
});

test("the summarizer prompt says it has no tools and must answer in plain text", async () => {
  const s = recorder();
  await compact(frozen([...turn("a"), ...turn("b"), ...turn("c")]), { contextWindow: null, force: true, summarize: s.summarize });
  assert.match(s.prompts[0], /This request has no tools\. Do not call or request any tool[^\n]*plain text only/);
});

// ---------- Request character limits (Codex refuses turn input over 1 048 576 characters) ----------

const LIMIT = 1 << 20;
/** Unicode scalar values, as Codex counts them. */
const scalars = (s: string) => [...s].length;
/** Non-ASCII, astral and escape-prone text (`&`, `<` would grow if any adapter quoted the prompt). */
const DENSE = "é&<😀漢字 ";
/** One old turn whose user text and reply each render whole, just under the 4 000-character field cap (~7 250 per turn). */
const bigTurn = (k: number): Item[] => [user(`t${k}`, `MARK-${k}-U ${DENSE.repeat(450)}`), said(`t${k}`, `MARK-${k}-A ${DENSE.repeat(450)}`)];
const transcriptOf = (p: string) => /<transcript>\n([\s\S]*)\n<\/transcript>/.exec(p)![1];

test("a summarizer request over a million characters is split to the provider's character limit, covering every item once", async () => {
  // 149 old turns quote ~1 080 000 UTF-16 units, past the limit, while half of an 872k window allows 1 308 000.
  const old = Array.from({ length: 149 }, (_, k) => bigTurn(k)).flat();
  const items = frozen([...old, ...turn("y"), ...turn("z")]);
  const previousSummary = `PRIOR ${DENSE.repeat(1_100)}`.slice(0, 8_000);
  const overhead = 2_400;
  const prompts: string[] = [];
  const r = await compact(items, {
    contextWindow: 872_000, force: true, previousSummary, maxRequestChars: LIMIT, requestOverheadChars: overhead,
    summarize: async (p) => (prompts.push(p), `summary ${prompts.length} ${DENSE.repeat(100)}`),
  });
  assert.ok(r.compacted, JSON.stringify(r));
  assert.ok(prompts.length >= 2, `${prompts.length} parts`);
  const transcripts = prompts.map(transcriptOf);
  assert.ok(transcripts.reduce((n, t) => n + t.length, 0) > LIMIT, "the old transcript alone exceeds the limit");
  for (const p of prompts) {
    // UTF-16 length bounds the scalar count Codex enforces; the system message is budgeted on top.
    assert.ok(p.length + overhead <= LIMIT, `request ${p.length + overhead} > ${LIMIT}`);
    assert.ok(scalars(p) < p.length, "astral characters count once for Codex, twice here");
    assert.doesNotMatch(p, /chars elided/, "no entry is clipped to fit a part");
  }
  assert.match(prompts[0], /<previous_summary>\nPRIOR /);
  for (let i = 1; i < prompts.length; i++) assert.match(prompts[i], new RegExp(`<previous_summary>\\nsummary ${i} `));
  // Every old entry is read exactly once, oldest first, and nothing unread is left behind the boundary.
  let lastPart = -1;
  for (let k = 0; k < 149; k++)
    for (const side of ["U", "A"]) {
      const hits = prompts.flatMap((p, i) => (p.includes(`MARK-${k}-${side} `) ? [i] : []));
      assert.equal(hits.length, 1, `MARK-${k}-${side}`);
      assert.ok(hits[0] >= lastPart);
      lastPart = hits[0];
    }
  assert.deepEqual(r.keptItems.map((i) => i.turnId), ["y", "y", "y", "y", "z", "z", "z", "z"]);
  assert.equal(r.throughItemId, old.at(-1)!.id);
  assert.match(r.notice.text, new RegExp(`in ${prompts.length} parts`));
});

test("without a reported limit the window still bounds parts; a too-large refusal splits the same items smaller", async () => {
  // 175 old turns: ~1 270 000 UTF-16 units and ~1 110 000 scalars, one window-sized part that Codex would refuse.
  const old = Array.from({ length: 175 }, (_, k) => bigTurn(k)).flat();
  const items = frozen([...old, ...turn("y"), ...turn("z")]);
  const accepted: string[] = [];
  let refused = 0;
  const r = await compact(items, {
    contextWindow: 872_000, force: true,
    summarize: async (p) => {
      if (scalars(p) > LIMIT) {
        refused++;
        throw new SummaryRequestTooLargeError(`Input exceeds the maximum length of ${LIMIT} characters (this request quotes ${scalars(p)}).`);
      }
      accepted.push(p);
      return `summary ${accepted.length}`;
    },
  });
  assert.ok(r.compacted, JSON.stringify(r));
  assert.equal(refused, 1, "only the first, oversized request was refused");
  assert.ok(accepted.length >= 2);
  assert.ok(accepted.every((p) => scalars(p) <= LIMIT));
  for (let k = 0; k < 175; k++) assert.equal(accepted.filter((p) => p.includes(`MARK-${k}-U `)).length, 1, `MARK-${k}-U`);
  assert.equal(r.throughItemId, old.at(-1)!.id);
  assert.equal(r.notice.level, "info");
});

test("refusals that never end stop after a bounded number of requests with the provider's error, transcript unchanged", async () => {
  const items = frozen([...Array.from({ length: 40 }, (_, k) => bigTurn(k)).flat(), ...turn("y"), ...turn("z")]);
  const snapshot = structuredClone(items);
  let calls = 0;
  const r = await compact(items, {
    contextWindow: 872_000, force: true,
    summarize: async () => {
      calls++;
      throw new SummaryRequestTooLargeError("Input exceeds the maximum length of 1048576 characters (this request quotes 1079645).");
    },
  });
  assert.equal(r.compacted, false);
  assert.ok(calls <= 9, `${calls} requests`);
  assert.equal(r.notice?.text, "Compaction failed: Input exceeds the maximum length of 1048576 characters (this request quotes 1079645). Transcript left unchanged.");
  assert.deepEqual(items, snapshot);
});

test("one result larger than the whole request limit goes in one part, clipped with a visible marker, and is not retried", async () => {
  const huge = `HEAD${"&<😀".repeat(1_000_000)}TAIL`;
  const items = frozen([...turn("a", huge), ...turn("b"), ...turn("c")]);
  const prompts: string[] = [];
  // Room for the instructions plus a little over MIN_PART_CHARS of transcript.
  const probe = recorder();
  await compact(items, { contextWindow: 200_000, force: true, summarize: probe.summarize });
  const instructions = probe.prompts[0].length - transcriptOf(probe.prompts[0]).length;
  const limit = instructions + MIN_PART_CHARS + 500;
  const r = await compact(items, { contextWindow: 200_000, force: true, maxRequestChars: limit, summarize: async (p) => (prompts.push(p), "ok") });
  assert.ok(r.compacted, JSON.stringify(r));
  assert.ok(prompts.every((p) => p.length <= limit), prompts.map((p) => p.length).join());
  const all = prompts.join("\n");
  assert.match(all, /HEAD/);
  assert.match(all, /TAIL/);
  assert.match(all, /chars elided/);
  assert.equal(r.keptItems[0].turnId, "b", "the whole first turn is covered");
});

test("a character limit with no room for the transcript fails before any request", async () => {
  const s = recorder();
  const r = await compact(frozen([...turn("a"), ...turn("b"), ...turn("c")]), { contextWindow: 200_000, force: true, maxRequestChars: 500, summarize: s.summarize });
  assert.equal(r.compacted, false);
  assert.match(r.notice!.text, /^Compaction failed: the provider's 500-character request limit leaves 0 characters for the transcript\. Transcript left unchanged\.$/);
  assert.equal(s.prompts.length, 0);
});

test("a later part failing under a character limit keeps finished parts, resumes at a round boundary, and reports the rest", async () => {
  const old = Array.from({ length: 30 }, (_, k) => bigTurn(k)).flat();
  const items = frozen([...old, ...turn("y"), ...turn("z")]);
  let calls = 0;
  const r = await compact(items, {
    contextWindow: 872_000, force: true, maxRequestChars: 50_000,
    summarize: async () => {
      if (++calls === 3) throw new Error("rate limited");
      return `part ${calls}`;
    },
  });
  assert.ok(r.compacted);
  assert.equal(r.summary, "part 2");
  assert.equal(r.keptItems[0].kind, "user_message", "parts end before an owner turn, not inside one");
  assert.match(r.notice.text, /in 2 of \d+ parts .* The rest failed: rate limited\.$/);
  const resumed: string[] = [];
  const next = await compact(r.keptItems, { contextWindow: 872_000, force: true, maxRequestChars: 50_000, previousSummary: r.summary, summarize: async (p) => (resumed.push(p), "rest") });
  assert.ok(next.compacted);
  const k = Number(/^MARK-(\d+)-U /.exec((r.keptItems[0] as Extract<Item, { kind: "user_message" }>).text)![1]);
  assert.ok(transcriptOf(resumed[0]).startsWith(`User: MARK-${k}-U `), "resumes at the first unread turn");
  assert.ok(resumed.every((p) => !p.includes(`MARK-${k - 1}-A `)), "nothing finished is summarized twice");
  assert.match(resumed[0], /<previous_summary>\npart 2\n<\/previous_summary>/);
});

test("keepRecentTokens keeps the newest work whole: a kept tail by size cuts later than the user turns would", async () => {
  // Five turns of ~1,000 tokens each (3,000 chars at 3 chars/token). Asking for a 1,500-token kept tail summarizes the
  // fourth turn too, where the default "keep the last two user turns" rule stops at the third.
  const big = (id: string) => turn(id, "x".repeat(3000));
  const items = frozen([...big("a"), ...big("b"), ...big("c"), ...big("d"), ...big("e")]);
  const countTurns = (p: string) => (p.match(/do [a-e]/g) ?? []).length;
  const tight = recorder("SUMMARY");
  const loose = recorder("SUMMARY");
  const opts = { contextWindow: 100_000, threshold: 0.05, summarize: tight.summarize };
  const a = await compact(items, { ...opts, keepRecentTokens: 0 });
  const b = await compact(items, { ...opts, summarize: loose.summarize, keepRecentTokens: 1500 });
  assert.equal(a.compacted, true);
  assert.equal(b.compacted, true);
  assert.ok(b.compactedCount > a.compactedCount, `kept tail summarized ${b.compactedCount} items, default kept ${a.compactedCount}`);
  assert.ok(countTurns(loose.prompts[0]) > countTurns(tight.prompts[0]), `${countTurns(loose.prompts[0])} vs ${countTurns(tight.prompts[0])} turns`);
});

test("a chat over the trigger on system prompt and tools alone is not compacted; one with real history is", async () => {
  const s = recorder("SUMMARY");
  const fresh = await compact(frozen([...turn("a")]), { contextWindow: 65_536, threshold: 0.5, overheadTokens: 41_000, keepRecentTokens: 0, keepUserTurns: 0, summarize: s.summarize });
  assert.deepEqual([fresh.compacted, s.prompts.length], [false, 0]);
  const long = frozen([...turn("a", "x".repeat(15_000)), ...turn("b", "x".repeat(15_000)), ...turn("c", "x".repeat(15_000))]);
  const full = await compact(long, { contextWindow: 65_536, threshold: 0.5, overheadTokens: 41_000, keepRecentTokens: 0, summarize: s.summarize });
  assert.equal(full.compacted, true);
  const forced = await compact(frozen([...turn("a"), ...turn("b"), ...turn("c")]), { contextWindow: 65_536, force: true, requireHeadroom: false, keepRecentTokens: 0, keepUserTurns: 1, summarize: s.summarize });
  assert.equal(forced.compacted, true, "the owner's /compact is never refused for size");
});

test("a kept tail larger than the history leaves nothing to summarize instead of cutting mid-message", async () => {
  const items = frozen([...turn("a"), ...turn("b")]);
  const s = recorder();
  const r = await compact(items, { contextWindow: 100_000, keepRecentTokens: 200_000, maxSummaryChars: 200, summarize: s.summarize });
  assert.equal(r.compacted, false);
  assert.equal(s.prompts.length, 0);
});
