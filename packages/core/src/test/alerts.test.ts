import assert from "node:assert/strict";
import { test } from "node:test";
import { TurnAlerts } from "../alerts.js";

function kv() { const m = new Map<string, string>(); return { getKv: (k: string) => m.get(k) ?? null, setKv: (k: string, v: string) => void m.set(k, v) }; }

test("one completion alert per owner interaction, to the device it came from; system turns after it stay silent", () => {
  const store = kv();
  const a = new TurnAlerts(store);
  assert.equal(a.settled("t", "completed", false), undefined, "nothing the owner asked for: no alert");
  a.arm("t", "desktop");
  assert.equal(a.settled("t", "completed", true), undefined, "a background command is still running: wait for its result turn");
  assert.equal(a.settled("t", "completed", false), "desktop");
  assert.equal(a.settled("t", "completed", false), undefined, "a late job result turn does not alert again");
  a.arm("t", "ios");
  assert.equal(new TurnAlerts(store).settled("t", "error", false), "phone", "survives a core restart; failures alert");
  a.arm("t", "ios");
  assert.equal(a.settled("t", "aborted", false), undefined, "the owner's own Stop never alerts");
  assert.equal(a.settled("t", "completed", false), undefined);
});

test("questions and approvals always alert: to the last device used, or both when none is known", () => {
  const a = new TurnAlerts(kv());
  assert.equal(a.request("t"), "both");
  a.arm("t", "web");
  assert.equal(a.request("t"), "desktop");
  a.settled("t", "completed", false);
  assert.equal(a.request("t"), "desktop", "still routed after the completion alert went out");
  a.arm("t", "ios");
  assert.equal(a.request("t"), "phone");
});
