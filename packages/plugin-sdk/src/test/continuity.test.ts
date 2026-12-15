import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { changedSections, continuityFields, historyReason, sectionDigests, shortDigest } from "../continuity.js";
import type { ProviderMessage } from "../types.js";

const digest = (ms: ProviderMessage[]) => createHash("sha256").update(JSON.stringify(ms)).digest("hex");
const u = (content: string): ProviderMessage => ({ role: "user", content });
const a = (content: string, ids: string[] = []): ProviderMessage => ({ role: "assistant", content, ...(ids.length ? { toolCalls: ids.map((id) => ({ id, name: "bash", arguments: "{}" })) } : {}) });
const t = (id: string): ProviderMessage => ({ role: "tool", toolCallId: id, content: "out" });
const startOf = (rest: ProviderMessage[]) => { let s = rest.length; while (s > 0 && rest[s - 1].role === "user") s--; return s; };
/** What a session records after a request with these messages. */
const markOf = (rest: ProviderMessage[]) => { const s = startOf(rest); return { count: rest.length, prefix: digest(rest), held: s, heldPrefix: digest(rest.slice(0, s)) }; };

const H = [u("build it"), a("ok", ["c1"]), t("c1"), a("done?")];
const NOTE1 = u("Unfinished work remains (1/2 reminder).");
const NOTE2 = u("[budget notice] wrap up");

test("anchored notes extend the session's history; re-appended notes are diagnosed as moved", () => {
  const n = [...H, NOTE1];
  const mark = markOf(n);
  // Core contract: the note stays where it was sent, later work follows it, a new note is the only prompt.
  const anchored = [...H, NOTE1, a("working", ["c2"]), t("c2"), NOTE2];
  assert.equal(historyReason(anchored, startOf(anchored), mark, digest), null);
  // Old core: every note re-appended after the later work.
  const appended = [...H, a("working", ["c2"]), t("c2"), NOTE1, NOTE2];
  assert.equal(historyReason(appended, startOf(appended), mark, digest), "note_moved");
  const appendedOnly = [...H, a("working", ["c2"]), t("c2"), NOTE1];
  assert.equal(historyReason(appendedOnly, startOf(appendedOnly), mark, digest), "note_moved");
});

test("real divergence is never mistaken for a moved note or a continuation", () => {
  const mark = markOf([...H, NOTE1]);
  const edited = [u("build it differently"), ...H.slice(1), NOTE1, a("working"), NOTE2];
  assert.equal(historyReason(edited, startOf(edited), mark, digest), "history_changed");
  // The moved prompt differs from what was sent: not the same note.
  const otherNote = [...H, a("working"), u("Unfinished work remains (2/2 reminder).")];
  assert.equal(historyReason(otherNote, startOf(otherNote), mark, digest), "history_changed");
  const compacted = [u("<conversation_summary>x</conversation_summary>"), a("resumed"), NOTE2];
  assert.equal(historyReason(compacted, startOf(compacted), mark, digest), "history_shorter");
  assert.equal(historyReason([NOTE2], 0, mark, digest), "no_prior_history");
  const noPrompt = [...H, NOTE1, a("x")];
  assert.equal(historyReason(noPrompt, noPrompt.length, mark, digest), "no_new_prompt");
  // Sessions saved before held/heldPrefix existed: plain history_changed.
  assert.equal(historyReason([...H, a("working"), NOTE1, NOTE2], 5, { count: mark.count, prefix: mark.prefix }, digest), "history_changed");
});

test("section digests name what changed, never its text", () => {
  const sys = (device: string) => `You are Apollo.\n<device_context>\nViewing: ${device}\n</device_context>\n<apollo_harness>\nLayout\n</apollo_harness>\n<skills>\n- a\n</skills>`;
  const before = sectionDigests(sys("desktop"));
  const after = sectionDigests(sys("iPhone"));
  assert.deepEqual(Object.keys(before), ["preamble", "device_context", "apollo_harness", "skills"]);
  assert.deepEqual(changedSections(before, after), ["device_context"]);
  assert.deepEqual(changedSections(undefined, after), ["unknown"]);
  assert.ok(!JSON.stringify(after).includes("iPhone"));
  // Tags inside a section are content, not new sections.
  assert.deepEqual(Object.keys(sectionDigests("<a>\n<b>\n</b>\n</a>\ntail")), ["a", "untagged"]);
});

test("log fields carry codes and short digests only", () => {
  const line = continuityFields({ reason: "instructions_changed", system: shortDigest("secret system text"), tools: "f".repeat(64), count: 9, prefix: "0".repeat(64), sections: ["device_context"] });
  assert.equal(line, `reason=instructions_changed sys=${shortDigest("secret system text")} tools=ffffffffffff hist=000000000000/9 sections=device_context`);
  assert.ok(!line.includes("secret"));
});
