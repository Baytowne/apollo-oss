// Desk rewind over the real WebSocket: code and conversation, conversation only, code only, undo (in place and as a
// fork), refusals while running and when files changed, and a project that is not a Git repository.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { RewindPreview_v1, Thread } from "@apollo/protocol";
import { boot, repo, write } from "./desk-harness.js";

async function threeTurns(f: Awaited<ReturnType<typeof boot>>, root: string | null) {
  const thread: Thread = await f.thread(root);
  await f.turn(thread.id, "put a.txt a turn one");
  await f.turn(thread.id, "put a.txt a turn two");
  await f.turn(thread.id, "hello there");
  const users = f.userItems(thread.id);
  assert.equal(users.length, 3);
  return { thread, users };
}

test("rewind both puts files and conversation back to just before the message, keeps history, and undoes", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    const { thread, users } = await threeTurns(f, checkout);
    const before = f.store.snapshot(thread.id);
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn two\n");

    const preview: RewindPreview_v1 = await f.call("thread/rewind/preview", { threadId: thread.id, itemId: users[1]!.id });
    assert.equal(preview.text, "put a.txt a turn two");
    assert.equal(preview.turnsRemoved, 2);
    assert.ok(preview.code.available);
    if (preview.code.available) assert.deepEqual(preview.code.files, [{ path: "a.txt", status: "modified" }]);

    const r = await f.call("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode: "both" });
    assert.equal(r.text, "put a.txt a turn two", "the message comes back for the composer");
    assert.deepEqual(r.attachments, []);
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn one\n");
    assert.ok(r.code.backupTree);
    assert.equal(r.thread.lastRewind_v1.id, r.rewind.id);
    const after = f.store.snapshot(thread.id);
    assert.deepEqual(after.turns.map((t) => t.id), [before.turns[0]!.id], "only the first turn is left, under its own id");
    assert.deepEqual(after.items.map((i) => i.id), before.items.filter((i) => i.turnId === before.turns[0]!.id).map((i) => i.id));
    assert.equal(after.thread.status, "idle");

    // Undo in place: files and the whole conversation come back, same ids.
    const u = await f.call("thread/rewind/undo", { threadId: thread.id });
    assert.equal(u.rewind.undoneAt !== null, true);
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn two\n");
    const restored = f.store.snapshot(thread.id);
    assert.deepEqual(restored.turns.map((t) => t.id), before.turns.map((t) => t.id));
    assert.deepEqual(restored.items.map((i) => i.id), before.items.map((i) => i.id));
    assert.equal(restored.thread.lastRewind_v1, null);
    // The next message goes on as turn 4.
    await f.turn(thread.id, "after undo");
    assert.equal(f.store.snapshot(thread.id).turns.at(-1)!.index, 3);
    const list = await f.call("thread/rewind/list", { threadId: thread.id });
    assert.equal(list.rewinds.length, 1);
  } finally {
    await f.close();
  }
});

test("conversation-only leaves files, code-only leaves the conversation, and changed files refuse a code rewind", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    const { thread, users } = await threeTurns(f, checkout);
    const conv = await f.call("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode: "conversation" });
    assert.equal(conv.code, null);
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn two\n", "files stay");
    assert.equal(f.userItems(thread.id).length, 1);
    // The files were not touched, so the last snapshot still vouches for them: code can still go back right away.
    const still: RewindPreview_v1 = await f.call("thread/rewind/preview", { threadId: thread.id, itemId: users[0]!.id });
    assert.equal(still.code.available, true);
    await f.call("thread/rewind/undo", { threadId: thread.id });
    assert.equal(f.userItems(thread.id).length, 3);

    const code = await f.call("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode: "code" });
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn one\n");
    assert.equal(f.userItems(thread.id).length, 3, "the conversation stays");
    assert.deepEqual(code.code.restored, ["a.txt"]);

    // Someone edits a file after the rewind: undo refuses, changing nothing.
    write(join(checkout, "b.txt"), "b owner\n");
    const refused = await f.fails("thread/rewind/undo", { threadId: thread.id });
    assert.match(refused.message, /Files changed since the rewind \(b\.txt\)/);
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn one\n");
    write(join(checkout, "b.txt"), "b one\n");
    await f.call("thread/rewind/undo", { threadId: thread.id });
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn two\n");

    // Files changed since the last reply: a code rewind (alone or with the conversation) is refused, nothing moves.
    write(join(checkout, "b.txt"), "b owner\n");
    const preview: RewindPreview_v1 = await f.call("thread/rewind/preview", { threadId: thread.id, itemId: users[1]!.id });
    assert.equal(preview.code.available, false);
    for (const mode of ["both", "code"]) {
      const e = await f.fails("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode });
      assert.match(e.message, /Files changed since this session's last reply ended \(b\.txt\).*nothing was restored/);
    }
    assert.equal(f.userItems(thread.id).length, 3);
    assert.equal(readFileSync(join(checkout, "a.txt"), "utf8"), "a turn two\n");
    assert.equal(readFileSync(join(checkout, "b.txt"), "utf8"), "b owner\n");
  } finally {
    await f.close();
  }
});

test("rewind is refused while running and for steered messages; after a new message it is recovered as a fork", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    const { thread, users } = await threeTurns(f, checkout);
    await f.call("thread/prompt", { threadId: thread.id, text: "hang" });
    const busy = await f.fails("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode: "conversation" });
    assert.equal(busy.code, "session_busy");
    assert.match(busy.message, /working; stop it or wait/);
    // A message steered into the running reply has no point before it to go back to.
    const { itemId: steered } = await f.call("thread/steer", { threadId: thread.id, text: "also this" });
    f.gate.resolve();
    await f.agent.whenIdle(thread.id);
    await f.agent.turnEnds.settled(thread.id);
    assert.match((await f.fails("thread/rewind", { threadId: thread.id, itemId: steered, mode: "conversation" })).message, /sent into a running reply/);
    // Rewind, then a new message: in-place undo is refused, recovery as a fork works and leaves this session alone.
    await f.call("thread/rewind", { threadId: thread.id, itemId: users[2]!.id, mode: "conversation" });
    await f.turn(thread.id, "a different direction");
    assert.equal(f.store.requireThread(thread.id).lastRewind_v1, null);
    assert.match((await f.fails("thread/rewind/undo", { threadId: thread.id })).message, /Only the newest rewind can be undone in place/);
    const rec = await f.call("thread/rewind/undo", { threadId: thread.id, asFork: true });
    assert.equal(rec.thread.lineageKind, "fork");
    assert.equal(rec.thread.parentThreadId, thread.id);
    assert.equal(rec.rewind.recoveredAs, rec.thread.id);
    const recovered = f.userItems(rec.thread.id).map((i) => (i.kind === "user_message" ? i.text : ""));
    assert.deepEqual(recovered, ["put a.txt a turn one", "put a.txt a turn two", "hello there", "hang", "also this"]);
    assert.deepEqual(f.userItems(thread.id).map((i) => (i.kind === "user_message" ? i.text : "")), ["put a.txt a turn one", "put a.txt a turn two", "a different direction"]);
  } finally {
    await f.close();
  }
});

test("outside Git the conversation rewinds and code says plainly why it cannot", async () => {
  const f = await boot();
  try {
    const plain = join(f.root, "plain");
    write(join(plain, "x.txt"), "x\n");
    const thread: Thread = await f.thread(plain);
    await f.call("thread/prompt", { threadId: thread.id, text: "put a.txt one" });
    await f.agent.whenIdle(thread.id);
    await f.call("thread/prompt", { threadId: thread.id, text: "put a.txt two" });
    await f.agent.whenIdle(thread.id);
    const users = f.userItems(thread.id);
    const preview: RewindPreview_v1 = await f.call("thread/rewind/preview", { threadId: thread.id, itemId: users[1]!.id });
    assert.equal(preview.code.available, false);
    if (!preview.code.available) assert.match(preview.code.reason, /no code checkpoint from before this message/);
    assert.match((await f.fails("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode: "both" })).message, /no code checkpoint/);
    assert.equal(f.userItems(thread.id).length, 2, "a refused rewind changes nothing");
    const r = await f.call("thread/rewind", { threadId: thread.id, itemId: users[1]!.id, mode: "conversation" });
    assert.equal(r.text, "put a.txt two");
    assert.equal(f.userItems(thread.id).length, 1);
    assert.equal(readFileSync(join(plain, "a.txt"), "utf8"), "two\n");
    // A plain chat with no project rewinds its conversation too.
    const chat: Thread = await f.thread(null);
    await f.turn(chat.id, "first");
    await f.turn(chat.id, "second");
    const second = f.userItems(chat.id)[1]!;
    assert.match((await f.fails("thread/rewind", { threadId: chat.id, itemId: second.id, mode: "code" })).message, /no project folder/);
    await f.call("thread/rewind", { threadId: chat.id, itemId: second.id, mode: "conversation" });
    assert.deepEqual(f.userItems(chat.id).map((i) => (i.kind === "user_message" ? i.text : "")), ["first"]);
  } finally {
    await f.close();
  }
});
