/**
 * One Git job at a time per worktree. Preview, apply, undo, cleanup and the checkpoint snapshots all rebuild private
 * index files in the worktree's git dir (`apollo-child.index`, `apollo-checkpoint*.index`); two at once on the same
 * worktree fail on Git's `<index>.lock` ("File exists"). Callers queue on the worktree's absolute git dir instead.
 * In-process only: one plugin instance serves the whole core. Other processes are still guarded by Git's own lockfiles
 * and the apply ref lock.
 */
const tails = new Map<string, Promise<unknown>>();

const keyOf = (gitDir: string) => gitDir.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

export function serialWorktree<T>(gitDir: string, fn: () => Promise<T>): Promise<T> {
  const key = keyOf(gitDir);
  const before = tails.get(key) ?? Promise.resolve();
  const run = before.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  tails.set(key, tail);
  void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}
