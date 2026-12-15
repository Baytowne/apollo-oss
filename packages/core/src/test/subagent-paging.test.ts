import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_TOOL_OUTPUT } from "../store.js";
import { pageSubagents, parseSubagentQuery, SUBAGENT_LIST_LIMIT, SUBAGENT_LIST_MAX, SUBAGENT_PAGE_BUDGET, subagentCounts, type SubagentPage, type SubagentQuery, type SubagentRow } from "../subagents.js";

const at = (i: number) => new Date(Date.UTC(2026, 9, 24, 0, 0, i)).toISOString();
const row = (i: number, active = false, lastTurnStatus: SubagentRow["lastTurnStatus"] = "completed"): SubagentRow => ({ id: `c${String(i).padStart(3, "0")}`, createdAt: at(i), active, lastTurnStatus });
const query = (q: Record<string, unknown>) => { const parsed = parseSubagentQuery(q); assert.ok(typeof parsed !== "string", String(parsed)); return parsed as SubagentQuery; };
const ids = <T extends { id: string }>(entries: T[]) => entries.map(e => e.id);

test("defaults to the current page of active children; invalid input is rejected", () => {
  assert.deepEqual(parseSubagentQuery({}), { filter: "active", limit: SUBAGENT_LIST_LIMIT, cursor: null });
  for (const bad of [{ status: "done" }, { limit: 0 }, { limit: SUBAGENT_LIST_MAX + 1 }, { limit: 2.5 }, { cursor: "x" }, { cursor: "~id" }, { cursor: `${at(1)}~` }, { cursor: 5 }])
    assert.equal(typeof parseSubagentQuery(bad), "string", JSON.stringify(bad));
  const rows = [row(1), row(2, true), row(3, false, "error"), row(4, true)];
  assert.deepEqual(ids(pageSubagents(rows, query({}), r => r).entries), ["c004", "c002"]);
  assert.deepEqual(ids(pageSubagents(rows, query({ status: "error" }), r => r).entries), ["c003"]);
  assert.deepEqual(subagentCounts(rows), { total: 4, active: 2, finished: 2, error: 1 });
});

test("keyset pages are newest first, stable when new children appear, and cover every child exactly once", () => {
  const rows = Array.from({ length: 23 }, (_, i) => row(i));
  const seen: string[] = [];
  let cursor: string | null = null;
  let live = [...rows];
  for (let page = 0; page < 10; page++) {
    const result: SubagentPage<SubagentRow> = pageSubagents(live, query({ status: "all", limit: 5, ...(cursor ? { cursor } : {}) }), r => r);
    seen.push(...ids(result.entries));
    // A child created between page reads never shifts or repeats the remaining pages.
    live = [...live, row(100 + page)];
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  assert.deepEqual(seen, rows.map(r => r.id).reverse());
});

test("a page stops at the byte budget with a cursor instead of truncating, even for large entries", () => {
  const rows = Array.from({ length: 46 }, (_, i) => row(i));
  type Entry = { threadId: string; task: string };
  const render = (r: SubagentRow): Entry => ({ threadId: r.id, task: "t".repeat(4000) });
  const seen: string[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 50; page++) {
    const result: SubagentPage<Entry> = pageSubagents(rows, query({ status: "all", limit: SUBAGENT_LIST_MAX, ...(cursor ? { cursor } : {}) }), render);
    const size = JSON.stringify({ children: result.entries, nextCursor: result.nextCursor }).length;
    assert.ok(size <= SUBAGENT_PAGE_BUDGET + 1024 && size < MAX_TOOL_OUTPUT, `page ${page} is ${size} bytes`);
    assert.ok(result.entries.length > 0);
    seen.push(...result.entries.map(e => e.threadId));
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  assert.equal(new Set(seen).size, 46);
  assert.deepEqual(seen, rows.map(r => r.id).reverse());
});
