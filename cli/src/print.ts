// Print mode: send one prompt, stream the reply text to stdout, exit with the turn's outcome.
import type { ApolloEvent, Thread } from "./protocol.ts";
import { errorText, type Session } from "./session.ts";

export const EXIT = { ok: 0, failed: 1, usage: 2, blocked: 3, interrupted: 130 } as const;

interface Writer { write(s: string): unknown }

export async function runPrint(s: Session, prompt: string, out: Writer = process.stdout, err: Writer = process.stderr): Promise<number> {
  if (!s.currentModel() && s.models().length === 0) {
    const hint = s.opts.accountOnly && !s.account() ? "apollo login brings in the models shared with your account, or add a provider in Apollo's Settings" : "add a provider in Apollo's Settings";
    err.write(`apollo: Apollo offers no models yet: ${hint}\n`);
    return EXIT.failed;
  }
  let thread: Thread;
  try {
    thread = await s.ensureThread(prompt);
  } catch (e) {
    err.write(`apollo: could not create a chat: ${errorText(e)}\n`);
    return EXIT.failed;
  }
  const written = new Map<string, number>();
  let turnId: string | null = null;
  const early: ApolloEvent[] = [];
  let blocked = false;
  let wroteAny = false;
  let lastChar = "\n";
  const emit = (text: string) => {
    if (!text) return;
    out.write(text);
    wroteAny = true;
    lastChar = text.at(-1)!;
  };

  const { promise: done, resolve: finish } = Promise.withResolvers<number>();

  const handle = (e: ApolloEvent) => {
    switch (e.type) {
      case "item/started":
      case "item/completed": {
        const item = e.item;
        if (item.threadId !== thread.id || item.turnId !== turnId || item.kind !== "assistant_message") return;
        const seen = written.get(item.id);
        if (seen === undefined && wroteAny && lastChar !== "\n") emit("\n\n");
        emit(item.text.slice(seen ?? 0));
        written.set(item.id, item.text.length);
        return;
      }
      case "item/delta": {
        if (e.threadId !== thread.id || e.delta.type !== "text" || !written.has(e.itemId)) return;
        emit(e.delta.text);
        written.set(e.itemId, written.get(e.itemId)! + e.delta.text.length);
        return;
      }
      case "approval/requested": {
        if (e.request.threadId !== thread.id || blocked) return;
        blocked = true;
        err.write(`apollo: refused "${e.request.title}": this chat's access level needs your approval for it, and print mode cannot ask. Run apollo interactively, or raise the chat's access level.\n`);
        void s.rpc.call("approval/resolve", { threadId: thread.id, requestId: e.request.requestId, decision: "deny", reason: "print mode cannot ask for approval" })
          .then(() => s.rpc.call("thread/abort", { threadId: thread.id }))
          .catch(() => {});
        return;
      }
      case "question/requested": {
        if (e.request.threadId !== thread.id || blocked) return;
        blocked = true;
        err.write(`apollo: the agent asked "${e.request.question}" and print mode cannot answer. Run apollo interactively.\n`);
        void s.rpc.call("thread/abort", { threadId: thread.id }).catch(() => {});
        return;
      }
      case "turn/ended": {
        if (e.turn.threadId !== thread.id || e.turn.id !== turnId) return;
        if (wroteAny && lastChar !== "\n") emit("\n");
        if (blocked) return finish(EXIT.blocked);
        if (e.turn.status === "completed") return finish(EXIT.ok);
        if (e.turn.status === "aborted") return finish(EXIT.interrupted);
        err.write(`apollo: the turn failed${e.turn.error ? `: ${e.turn.error}` : ""}\n`);
        return finish(EXIT.failed);
      }
    }
  };

  const unsubscribe = s.store.subscribe((e) => {
    if (!e) return;
    if (turnId === null) early.push(e);
    else handle(e);
  });
  const onSigint = () => {
    void s.rpc.call("thread/abort", { threadId: thread.id }).catch(() => {});
    finish(EXIT.interrupted);
  };
  process.once("SIGINT", onSigint);
  try {
    const r = await s.rpc.call("thread/prompt", { threadId: thread.id, text: prompt });
    turnId = r.turnId;
    for (const e of early.splice(0)) handle(e);
    return await done;
  } catch (e) {
    err.write(`apollo: ${errorText(e)}\n`);
    return EXIT.failed;
  } finally {
    unsubscribe();
    process.off("SIGINT", onSigint);
  }
}
