import assert from "node:assert/strict";
import { test } from "node:test";
import { coreCall, TokenPush, type AccessSession } from "../token-push.js";

function harness(start: AccessSession | null) {
  let session = start;
  const sent: { token: string | null; expiresAt?: number }[] = [];
  const logs: string[] = [];
  let mode: "ok" | "down" | "remote" | "old" = "ok";
  const push = new TokenPush({
    session: async () => session,
    send: async (params) => {
      if (mode === "remote") return false;
      if (mode === "down") throw new Error("could not reach ws://127.0.0.1:7345/rpc");
      if (mode === "old") throw new Error("method not found: bayid/token/set");
      sent.push(params);
      return true;
    },
    log: (m) => logs.push(m),
  });
  return {
    push,
    sent,
    logs,
    set: (s: AccessSession | null) => (session = s),
    mode: (m: typeof mode) => (mode = m),
  };
}

test("sends the token once, again only when it changes (refresh, sign-out), and after the core restarts", async () => {
  const h = harness({ token: "at-1", expiresAt: 1000 });
  await h.push.push();
  await h.push.push();
  assert.deepEqual(h.sent, [{ token: "at-1", expiresAt: 1000 }]);
  h.set({ token: "at-2", expiresAt: 2000 });
  await h.push.push();
  h.set(null);
  await h.push.push();
  assert.deepEqual(h.sent.slice(1), [{ token: "at-2", expiresAt: 2000 }, { token: null }]);
  h.set({ token: "at-3", expiresAt: 3000 });
  await h.push.push();
  await h.push.reset();
  assert.deepEqual(h.sent.slice(3), [{ token: "at-3", expiresAt: 3000 }, { token: "at-3", expiresAt: 3000 }], "a restarted core gets it again");
});

test("a core that is down is retried on the next check, logged once and never with the token", async () => {
  const h = harness({ token: "at-secret-1", expiresAt: 1000 });
  h.mode("down");
  await h.push.push();
  await h.push.push();
  assert.equal(h.logs.length, 1);
  assert.match(h.logs[0]!, /could not hand the account sign-in to the local core/);
  h.mode("ok");
  await h.push.push();
  assert.deepEqual(h.sent, [{ token: "at-secret-1", expiresAt: 1000 }]);
  assert.ok(!h.logs.join("\n").includes("at-secret-1"));
});

test("a core that was just started gets the token within the quick retry, not at the next 15 s check", async () => {
  const sent: unknown[] = [];
  let listening = false;
  const push = new TokenPush({
    session: async () => ({ token: "at-1", expiresAt: 1000 }),
    send: async (params) => {
      if (!listening) throw new Error("could not reach ws://127.0.0.1:7345/rpc");
      sent.push(params);
      return true;
    },
    log: () => {},
    retryMs: 5,
  });
  await push.reset();
  assert.deepEqual(sent, []);
  listening = true;
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(sent, [{ token: "at-1", expiresAt: 1000 }]);
});

test("no local core (a remote core profile) sends nothing; an older core without the method is not retried", async () => {
  const h = harness({ token: "at-1", expiresAt: 1000 });
  h.mode("remote");
  await h.push.push();
  assert.deepEqual(h.sent, []);
  h.mode("old");
  await h.push.push();
  h.mode("ok");
  await h.push.push();
  assert.deepEqual(h.sent, [], "the old core said no; nothing more until the token changes");
  h.set({ token: "at-2", expiresAt: 2000 });
  await h.push.push();
  assert.deepEqual(h.sent, [{ token: "at-2", expiresAt: 2000 }]);
});

/** A WebSocket stand-in answering hello and one method like the core does. */
function fakeSocket(answer: (method: string, params: unknown) => { result?: unknown; error?: { message: string } }, frames: unknown[]) {
  return class extends EventTarget {
    constructor(readonly url: string) {
      super();
      setImmediate(() => this.dispatchEvent(new Event("open")));
    }
    send(data: string) {
      const m = JSON.parse(data) as { id: number; method: string; params: unknown };
      frames.push(m);
      const reply = m.method === "hello" ? { result: { serverVersion: "t" } } : answer(m.method, m.params);
      setImmediate(() => this.dispatchEvent(Object.assign(new Event("message"), { data: JSON.stringify({ jsonrpc: "2.0", id: m.id, ...reply }) })));
    }
    close() {
      this.dispatchEvent(new Event("close"));
    }
  } as unknown as new (url: string) => WebSocket;
}

test("coreCall: hello with the core's own token, then the method, then close; a core error rejects", async () => {
  const frames: unknown[] = [];
  const ok = fakeSocket(() => ({ result: { ok: true } }), frames);
  assert.deepEqual(await coreCall("ws://127.0.0.1:7345/rpc", "core-token", "bayid/token/set", { token: "at-1", expiresAt: 5 }, { WebSocket: ok }), { ok: true });
  assert.deepEqual(frames, [
    { jsonrpc: "2.0", id: 1, method: "hello", params: { protocolVersion: 1, token: "core-token" } },
    { jsonrpc: "2.0", id: 2, method: "bayid/token/set", params: { token: "at-1", expiresAt: 5 } },
  ]);
  const refused = fakeSocket(() => ({ error: { message: "owner authentication required" } }), []);
  await assert.rejects(coreCall("ws://127.0.0.1:7345/rpc", null, "bayid/token/set", { token: null }, { WebSocket: refused }), /owner authentication required/);
});
