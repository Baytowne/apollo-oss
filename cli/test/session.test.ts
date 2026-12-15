// Event reduction and transcript state, driven by a scripted fake core over a real WebSocket.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { logger } from "@oh-my-pi/pi-utils";
import type { Item, ToolCallItem } from "../src/protocol.ts";
import { BayIdSignIn, memoryStore } from "../src/auth.ts";
import { Session } from "../src/session.ts";
import { FakeCore, until } from "./fake-core.ts";

logger.setTransports({ file: false });

let core: FakeCore;
let s: Session;

beforeEach(async () => {
  core = new FakeCore().start();
  s = new Session({ url: core.url, token: core.token, coreLabel: "test", remote: false, cwd: "C:/work/demo", stateDir: null, maxAttempts: 0 });
  await s.start();
});

afterEach(() => {
  s.close();
  core.stop();
});

const itemKinds = () => s.entries().flatMap((e) => (e.kind === "item" ? [e.item().kind] : []));
const lastItem = (kind: Item["kind"]) => s.entries().flatMap((e) => (e.kind === "item" && e.item().kind === kind ? [e.item()] : [])).at(-1);

test("a prompt creates a chat in the cwd and streams the reply into one entry", async () => {
  await s.send("hi there");
  await until(() => !s.busy() && lastItem("assistant_message")?.kind === "assistant_message" && (lastItem("assistant_message") as { complete: boolean }).complete, 3000, "reply");
  const create = core.calls.find((c) => c.method === "thread/create")!;
  expect(create.params).toMatchObject({ connectionId: "conn-local", projectRoot: "C:/work/demo", terminal_v1: true });
  expect(itemKinds()).toEqual(["user_message", "assistant_message"]);
  expect((lastItem("assistant_message") as { text: string }).text).toBe("Hello from the fake core.");
  expect(s.entries().every((e) => e.final())).toBe(true);
  expect(s.branch()).toBe("dev");
});

test("tool status deltas, approvals and questions fold into the view and its cards", async () => {
  let decision: string | undefined;
  let answer: unknown;
  core.script = async (c, thread, turn) => {
    const tool = c.item<ToolCallItem>(thread, turn, { kind: "tool_call", toolCallId: "t1", name: "bash", title: "Run tests", tier: "exec", status: "pending", input: { command: "bun test" }, content: [], locations: [], output: null, error: null, startedAt: new Date().toISOString(), endedAt: null });
    c.emit({ type: "item/delta", threadId: thread.id, itemId: tool.id, delta: { type: "tool_status", status: "in_progress" } }, thread.id);
    decision = await c.approval(thread, turn, { title: "Run bun test", content: [{ type: "terminal", command: "bun test", output: "", exitCode: null }] });
    c.emit({ type: "item/delta", threadId: thread.id, itemId: tool.id, delta: { type: "tool_content", content: { type: "terminal", command: "bun test", output: "3 pass\n", exitCode: 0 } } }, thread.id);
    c.complete(thread, { ...tool, status: "completed", content: [{ type: "terminal", command: "bun test", output: "3 pass\n", exitCode: 0 }], endedAt: new Date().toISOString() });
    answer = await c.question(thread, turn, { question: "Ship it?", options: ["yes", "no"] });
    c.endTurn(thread, turn, "completed");
  };
  await s.send("run the tests");
  await until(() => s.pendingApproval() !== null, 3000, "approval");
  expect((lastItem("tool_call") as ToolCallItem).status).toBe("in_progress");
  expect(s.pendingApproval()!.title).toBe("Run bun test");
  await s.resolveApproval("allow_session");
  await until(() => s.pendingQuestion() !== null, 3000, "question");
  expect(decision).toBe("allow_session");
  expect(s.pendingApproval()).toBeNull();
  const tool = lastItem("tool_call") as ToolCallItem;
  expect(tool.status).toBe("completed");
  expect(tool.content).toEqual([{ type: "terminal", command: "bun test", output: "3 pass\n", exitCode: 0 }]);
  const approvalEntry = lastItem("approval_request");
  expect(approvalEntry && approvalEntry.kind === "approval_request" && approvalEntry.decision).toBe("allow_session");
  await s.answerQuestion("yes");
  await until(() => !s.busy(), 3000, "turn end");
  expect(answer).toEqual({ answer: "yes", answers: undefined });
  const q = lastItem("question_request");
  expect(q && q.kind === "question_request" && q.answer).toBe("yes");
  expect(s.pendingQuestion()).toBeNull();
});

test("resume loads a chat another client made, and live events after the snapshot keep folding", async () => {
  const other = core.addThread({ title: "From the phone", projectRoot: "C:/work/demo", projectLabel: "demo" });
  const turn = core.startTurn(other);
  core.item(other, turn, { kind: "user_message", text: "earlier question" });
  core.item(other, turn, { kind: "assistant_message", text: "earlier answer", complete: true });
  core.endTurn(other, turn, "completed");
  await until(() => s.threadList().some((t) => t.id === other.id), 3000, "thread list");
  expect(s.latestForCwd()?.id).toBe(other.id);
  expect(s.findThread(other.id.slice(0, 8))?.id).toBe(other.id);
  await s.openThread(other.id);
  expect(itemKinds()).toEqual(["user_message", "assistant_message"]);
  const t2 = core.startTurn(core.threads.get(other.id)!);
  core.item(core.threads.get(other.id)!, t2, { kind: "notice", level: "warning", text: "live after snapshot" });
  await until(() => itemKinds().includes("notice"), 3000, "live notice");
  expect(s.busy()).toBe(true);
});

test("steer while busy, queue a follow-up, abort", async () => {
  core.script = async () => {};
  await s.send("long job");
  await until(() => s.busy(), 3000, "busy");
  await s.send("also do X");
  expect(core.calls.some((c) => c.method === "thread/steer" && c.params.text === "also do X")).toBe(true);
  expect(await s.abort()).toBe(true);
  await until(() => !s.busy(), 3000, "aborted");
  expect(core.turns.get(s.thread()!.id)!.at(-1)!.status).toBe("aborted");
});

test("model, effort and plan changes go through thread/update", async () => {
  await s.ensureThread("x");
  await s.cycleEffort();
  expect(s.currentThinking()).toBe("low");
  await s.setModel("openrouter/kimi");
  expect(s.currentModel()).toBe("openrouter/kimi");
  expect(s.currentThinking()).toBe("low");
  await s.setEffort("medium");
  expect(s.entries().some((e) => e.kind === "local" && e.text.includes("not offered"))).toBe(true);
  await s.togglePlan();
  expect(s.currentMode()).toBe("plan");
  await s.cycleRoleModel(1);
  expect(s.currentModel()).toBe("claude/opus");
});

test("a release build's account sign-in never rides in the local core's hello; sign-out tells the token hand-over", async () => {
  const store = memoryStore();
  const issuer = "https://issuer.invalid";
  store.data.set(issuer, { idToken: "account-id-token", accessToken: "account-access", refreshToken: null, expiresAt: Date.now() + 3_600_000, issuer, clientId: "apollo-cli", subject: "u1", name: "Owner" });
  const account = new BayIdSignIn({ config: { name: "Bay ID", issuer, clientId: "apollo-cli", scope: "openid" }, store });
  let changes = 0;
  const local = new Session({ url: core.url, token: core.token, coreLabel: "test", remote: false, cwd: "C:/work/demo", stateDir: null, maxAttempts: 0, auth: account, accountOnly: true, onAccountChange: () => changes++ });
  try {
    await local.start();
    expect(local.account()).toBe("Owner");
    expect(await account.accessSession()).toMatchObject({ token: "account-access" });
    await local.logout();
    expect(changes).toBe(1);
    expect(local.account()).toBeNull();
    expect(core.hellos.map((h) => h.token)).not.toContain("account-id-token");
    expect(core.hellos.every((h) => h.token === core.token)).toBe(true);
  } finally {
    local.close();
  }
  // With no core token either, hello goes without one rather than with the account's.
  const bare = new Session({ url: core.url, token: null, coreLabel: "test", remote: false, cwd: "C:/work/demo", stateDir: null, maxAttempts: 0, auth: account, accountOnly: true });
  store.data.set(issuer, { idToken: "account-id-token", accessToken: "a", refreshToken: null, expiresAt: Date.now() + 3_600_000, issuer, clientId: "apollo-cli", subject: "u1", name: "Owner" });
  await bare.start().catch(() => {});
  bare.close();
  expect(core.hellos.map((h) => h.token)).not.toContain("account-id-token");
});

// A long-lived core holds hundreds of thousands of events: replaying them all before the first answer made every
// connect time out (2026-12-02). A client that has folded nothing subscribes from the head.
test("a first connect subscribes from the head of the core's log, not from the beginning", async () => {
  s.close();
  for (let i = 0; i < 40; i++) core.emit({ type: "thread/deleted", threadId: `old-${i}` } as never, `old-${i}`);
  const head = core.seq;
  expect(head).toBeGreaterThanOrEqual(40);
  s = new Session({ url: core.url, token: core.token, coreLabel: "test", remote: false, cwd: "C:/work/demo", stateDir: null, maxAttempts: 0 });
  await s.start();
  expect(core.calls.filter((c) => c.method === "subscribe").at(-1)!.params).toEqual({ after: head });
  expect(s.store.lastSeq).toBe(head);
  await s.send("hi there");
  await until(() => !s.busy() && s.store.lastSeq > head, 3000, "events after the head still arrive");
});

// The owner's report (2026-12-02): chats made here landed in the Apollo app's chat list on their own.
test("a chat started here is a terminal chat until /send puts it in the app", async () => {
  await s.send("hi there");
  await until(() => !s.busy() && s.thread() !== null, 3000, "reply");
  expect(s.terminalOnly()).toBe(true);
  await s.sendToApp();
  await until(() => !s.terminalOnly(), 3000, "sent");
  expect(core.calls.findLast((c) => c.method === "thread/update")!.params).toEqual({ threadId: s.thread()!.id, terminal_v1: false });
});
