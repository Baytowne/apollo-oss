import assert from "node:assert/strict";
import { test } from "node:test";
import { onRescueOrigin, rescueUrlFor, unreachablePage } from "../rescue.js";

test("the rescue page sits beside the core: its tailnet host on 8444, or loopback 7346 on the Mac itself", () => {
  assert.equal(rescueUrlFor("wss://studio-mac.tailnet.example.com:8443/rpc"), "https://studio-mac.tailnet.example.com:8444/");
  assert.equal(rescueUrlFor("ws://127.0.0.1:7345/rpc"), "http://127.0.0.1:7346/");
  for (const none of ["ws://192.0.2.5:7345/rpc", "ws://[::1]:7345/rpc", "not a url", "", null, undefined]) assert.equal(rescueUrlFor(none), null, String(none));
});

test("only the rescue page's own origin loads in its window; anything else goes to the browser", () => {
  const r = "https://mac.tailnet.example.com:8444/";
  assert.equal(onRescueOrigin("https://mac.tailnet.example.com:8444/restart?x=1", r), true);
  assert.equal(onRescueOrigin("https://mac.tailnet.example.com:8443/", r), false, "the core itself is not the rescue page");
  assert.equal(onRescueOrigin("http://mac.tailnet.example.com:8444/", r), false);
  assert.equal(onRescueOrigin("https://evil.example:8444/", r), false);
  assert.equal(onRescueOrigin("https://mac.tailnet.example.com:8444/", null), false);
  assert.equal(onRescueOrigin("garbage", r), false);
});

test("the unreachable page escapes the reason and links back to the rescue page", () => {
  const html = unreachablePage("https://mac.tailnet.example.com:8444/", `<script>x</script> ERR_NAME_NOT_RESOLVED`);
  assert.ok(!html.includes("<script>"));
  assert.match(html, /href="https:\/\/mac\.tailnet\.example\.com:8444\/"/);
});
