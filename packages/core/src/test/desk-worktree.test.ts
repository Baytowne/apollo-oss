// Desk session worktrees over the real WebSocket: create (carrying owner work, leaving secrets out), status, preview,
// apply, undo, remove/discard, and the guard that keeps delete from dropping unapplied work.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Thread, WorktreePreview_v1, WorktreeStatus_v1 } from "@apollo/protocol";
import { deleteRefusal } from "../session-worktree.js";
import { boot, git, repo, write } from "./desk-harness.js";

test("a session worktree carries the owner's work, applies back without a commit, undoes, and is removed only when nothing is lost", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    // Owner work in progress: a tracked edit, a new file and an untracked secret.
    write(join(checkout, "a.txt"), "a owner\n");
    write(join(checkout, "notes.txt"), "notes\n");
    write(join(checkout, ".env"), "TOKEN=x\n");
    const head = git(checkout, "rev-parse", "HEAD");

    const thread: Thread = await f.thread(checkout, { worktree_v1: true });
    const w = thread.worktree_v1!;
    assert.ok(w, "the session records its worktree");
    assert.match(w.branch, /^apollo\/session-[A-Za-z0-9]{1,8}-[a-z0-9]+$/);
    assert.equal(thread.projectRoot, w.worktree);
    assert.equal(w.checkoutRoot, checkout);
    assert.equal(w.baseHead, head);
    assert.equal(w.applied, null);
    assert.equal(w.carried, 2);
    assert.deepEqual(w.excluded, [{ path: ".env", reason: "secret" }]);
    assert.ok(w.worktree.startsWith(f.runnerHome), "worktrees live under the connection's home, outside the repository");
    assert.equal(readFileSync(join(w.worktree, "a.txt"), "utf8"), "a owner\n");
    assert.equal(readFileSync(join(w.worktree, "notes.txt"), "utf8"), "notes\n");
    assert.equal(existsSync(join(w.worktree, ".env")), false, "secret-looking untracked files stay behind");
    assert.equal(git(w.worktree, "branch", "--show-current"), w.branch);

    // A second worktree for the same session is refused.
    assert.match((await f.fails("thread/worktree/create", { threadId: thread.id })).message, /already works in its own worktree/);

    // The session works: its own turn edits b.txt in the worktree, not the checkout.
    await f.turn(thread.id, "put b.txt b session");
    assert.equal(readFileSync(join(w.worktree, "b.txt"), "utf8"), "b session\n");
    assert.equal(readFileSync(join(checkout, "b.txt"), "utf8"), "b one\n");

    // The clients open the Worktree block with status and preview at once: both answer, neither fails on Git's index lock.
    for (let i = 0; i < 3; i++) {
      const [s1, p1, s2] = await Promise.all([
        f.call("thread/worktree/status", { threadId: thread.id }),
        f.call("thread/worktree/preview", { threadId: thread.id }),
        f.call("thread/worktree/status", { threadId: thread.id }),
      ]) as [WorktreeStatus_v1, WorktreePreview_v1, WorktreeStatus_v1];
      assert.equal(s1.files, 1);
      assert.equal(s2.files, 1);
      assert.deepEqual(p1.files, [{ path: "b.txt", change: "modified", parent: "unchanged" }]);
    }

    let status: WorktreeStatus_v1 = await f.call("thread/worktree/status", { threadId: thread.id });
    assert.deepEqual({ files: status.files, modified: status.modified, unapplied: status.unapplied, state: status.state, conflicts: status.conflicts }, { files: 1, modified: 1, unapplied: true, state: "ready", conflicts: [] });

    // The owner changes the same file in the checkout: a conflict, and apply refuses, writing nothing.
    write(join(checkout, "b.txt"), "b owner\n");
    let preview: WorktreePreview_v1 = await f.call("thread/worktree/preview", { threadId: thread.id });
    assert.deepEqual(preview.conflicts, ["b.txt"]);
    assert.match(preview.blocked.join(" "), /changed b\.txt in the checkout since the session's worktree was made/);
    assert.match((await f.fails("thread/worktree/apply", { threadId: thread.id, resultTree: preview.resultTree })).message, /Not applied/);
    assert.equal(readFileSync(join(checkout, "b.txt"), "utf8"), "b owner\n");

    // Owner puts it back; apply writes the session's file into the checkout, with no commit, index or branch change.
    write(join(checkout, "b.txt"), "b one\n");
    preview = await f.call("thread/worktree/preview", { threadId: thread.id });
    assert.deepEqual(preview.blocked, []);
    assert.deepEqual(preview.files, [{ path: "b.txt", change: "modified", parent: "unchanged" }]);
    assert.match(preview.stat, /b\.txt/);
    const applied = await f.call("thread/worktree/apply", { threadId: thread.id, resultTree: preview.resultTree });
    assert.equal(applied.status, "applied");
    assert.deepEqual(applied.written, ["b.txt"]);
    assert.equal(readFileSync(join(checkout, "b.txt"), "utf8"), "b session\n");
    assert.equal(git(checkout, "rev-parse", "HEAD"), head, "nothing is committed");
    assert.equal(git(checkout, "diff", "--cached", "--name-only"), "", "the owner's index is untouched");
    assert.equal(applied.thread.worktree_v1.applied.resultTree, preview.resultTree);
    status = await f.call("thread/worktree/status", { threadId: thread.id });
    assert.equal(status.state, "applied");
    assert.equal(status.unapplied, false);

    // Undo puts the checkout back.
    const undone = await f.call("thread/worktree/undo", { threadId: thread.id });
    assert.deepEqual(undone.restored, ["b.txt"]);
    assert.equal(undone.thread.worktree_v1.applied, null);
    assert.equal(readFileSync(join(checkout, "b.txt"), "utf8"), "b one\n");

    // The session now holds unapplied work: delete is refused and the session stays, and removal needs discard.
    const del = await f.fails("thread/delete", { threadId: thread.id });
    // One message: what the worktree holds and what to do in the app, said once.
    assert.equal(del.message, "Not deleted: its worktree holds work that is not in your checkout yet: unapplied changes (M b.txt). In the session's Worktree block, choose Apply to checkout to keep the work, or Remove worktree to drop it (it stays recoverable as a Git ref), then delete the session.");
    assert.doesNotMatch(del.message, /discard: true|session menu first|Discard to drop/);
    assert.ok(f.store.getThread(thread.id));
    assert.ok(existsSync(w.worktree));
    assert.match((await f.fails("thread/worktree/remove", { threadId: thread.id })).message, /unapplied changes .*remove it with Discard/);
    const removed = await f.call("thread/worktree/remove", { threadId: thread.id, discard: true });
    assert.deepEqual(removed.keptRefs, [`refs/apollo/sessions/${w.id}/discarded`]);
    assert.ok(git(checkout, "rev-parse", `refs/apollo/sessions/${w.id}/discarded`), "discarded work stays recoverable as a ref");
    assert.equal(removed.thread.projectRoot, checkout);
    assert.equal(removed.thread.worktree_v1, null);
    assert.equal(existsSync(w.worktree), false);
    assert.equal(removed.branchDeleted, true);
    // The discarded tree still holds the session's file.
    assert.equal(git(checkout, "show", `refs/apollo/sessions/${w.id}/discarded:b.txt`), "b session");
  } finally {
    await f.close();
  }
});

test("a worktree made later from a project subfolder keeps the subfolder, reset keeps it, and a clean one goes with delete", async () => {
  const f = await boot();
  try {
    const checkout = repo(f.root);
    const thread = await f.thread(join(checkout, "sub"));
    const { thread: moved, worktree } = await f.call("thread/worktree/create", { threadId: thread.id });
    assert.equal(moved.projectRoot, `${worktree.worktree}/sub`);
    assert.equal(worktree.checkoutRoot, join(checkout, "sub"));
    assert.equal(readFileSync(join(moved.projectRoot, "s.txt"), "utf8"), "s one\n");
    // Moving a worktree session elsewhere is refused until the worktree is dealt with.
    assert.match((await f.fails("thread/update", { threadId: thread.id, projectRoot: checkout })).message, /works in its own worktree/);
    // /clear keeps the worktree and the folder.
    const { thread: cleared } = await f.call("thread/reset", { threadId: thread.id });
    assert.equal(cleared.worktree_v1.id, worktree.id);
    assert.equal(cleared.projectRoot, moved.projectRoot);
    // A fork does not take the worktree over.
    await f.turn(thread.id, "hello");
    const { thread: fork } = await f.call("thread/fork", { threadId: thread.id });
    assert.equal(fork.worktree_v1, undefined);
    // Nothing changed in it: delete removes the worktree and the branch, then the session.
    await f.call("thread/delete", { threadId: thread.id });
    assert.equal(f.store.getThread(thread.id), null);
    assert.equal(existsSync(worktree.worktree), false);
    assert.equal(git(checkout, "branch", "--list", worktree.branch), "");
  } finally {
    await f.close();
  }
});

test("worktree refusals are plain: no project, not a Git repository, no worktree, busy session", async () => {
  const f = await boot();
  try {
    const plain = await f.thread(null);
    assert.match((await f.fails("thread/worktree/create", { threadId: plain.id })).message, /no project folder/);
    const notGit = join(f.root, "plain");
    write(join(notGit, "x.txt"), "x");
    const before = (await f.call("thread/list")).threads.length;
    assert.match((await f.fails("thread/create", { connectionId: f.localId, projectRoot: notGit, worktree_v1: true })).message, /not in a Git repository/);
    assert.equal((await f.call("thread/list")).threads.length, before, "a failed worktree leaves no session behind");
    const t = await f.thread(notGit);
    assert.match((await f.fails("thread/worktree/status", { threadId: t.id })).message, /has no worktree/);
    const checkout = repo(f.root, "busy");
    const busy = await f.thread(checkout);
    await f.call("thread/prompt", { threadId: busy.id, text: "hang" });
    assert.equal((await f.fails("thread/worktree/create", { threadId: busy.id })).code, "session_busy");
  } finally {
    await f.close();
  }
});

test("a refused delete says once what the worktree holds and what to do in the app", () => {
  const secret = deleteRefusal("Refusing to remove session s1's worktree: it holds untracked secret-looking files that removal would delete (.env). Apply the work, or pass discard: true to drop it (tracked changes stay recoverable under refs/apollo/sessions/s1/discarded).");
  assert.equal(secret, "Not deleted: its worktree holds work that is not in your checkout yet: untracked secret-looking files that removal would delete (.env). In the session's Worktree block, choose Apply to checkout to keep the work, or Remove worktree to drop it (it stays recoverable as a Git ref), then delete the session.");
  const broken = deleteRefusal("Session s1 has an interrupted apply; undo it first.");
  assert.match(broken, /^Not deleted: Apollo could not check that removing its worktree loses nothing \(Session s1 has an interrupted apply; undo it first\)\. In the session's Worktree block/);
  for (const m of [secret, broken]) assert.equal(m.match(/Worktree block/g)?.length, 1);
});
