import assert from "node:assert/strict";
import { test } from "node:test";
import { findDeepLink, parseDeepLink, parseNotifyRequest } from "../input.js";

test("deep links are validated and canonicalised", () => {
  assert.equal(parseDeepLink("apollo://thread/01HZX-abc_9"), "apollo://thread/01HZX-abc_9");
  assert.equal(parseDeepLink("APOLLO://thread/abc/"), "apollo://thread/abc");
  for (const bad of ["apollo://thread/", "apollo://thread/a/b", "apollo://thread/../etc", "apollo://evil/abc", "https://thread/abc", "apollo://thread/a?x=1", 42, null]) {
    assert.equal(parseDeepLink(bad), null, String(bad));
  }
  assert.equal(parseDeepLink(`apollo://thread/${"a".repeat(129)}`), null);
});

test("findDeepLink picks the link out of a second-instance argv", () => {
  assert.equal(findDeepLink(["C:\\Apollo\\apollo.exe", "--allow-file-access", "apollo://thread/t1"]), "apollo://thread/t1");
  assert.equal(findDeepLink(["electron", "."]), null);
});

test("notify payloads are checked and bounded", () => {
  assert.deepEqual(parseNotifyRequest({ title: "Approval needed", body: "bash: ls", threadId: "t1" }), {
    title: "Approval needed",
    body: "bash: ls",
    threadId: "t1",
  });
  const long = parseNotifyRequest({ title: "t".repeat(1000), body: "b".repeat(5000), threadId: "t1" });
  assert.equal(long.title.length, 256);
  assert.equal(long.body.length, 1024);
  for (const bad of [null, "x", { title: "a", body: "b" }, { title: 1, body: "b", threadId: "t" }, { title: "a", body: "b", threadId: "../x" }]) {
    assert.throws(() => parseNotifyRequest(bad), TypeError);
  }
});
