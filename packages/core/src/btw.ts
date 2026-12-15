import type { Provider, ProviderMessage } from "@apollo/plugin-sdk";

/** A side question gets one provider request; it never waits on the chat's run. */
export const BTW_TIMEOUT_MS = 60_000;

/** The side question as the model sees it, framed like OMP's prompts/system/btw-user.md (MIT, © 2025 Mario Zechner). */
export function btwUserMessage(question: string): string {
  return `<btw>
Ephemeral side question for current interactive session.
Answer briefly, directly; use conversation context already provided.
NEVER use tools.
NEVER ask follow-up questions.
Question:
${question}
</btw>`;
}

/**
 * `thread/btw`: one request with the chat's system prompt and model-facing history plus the framed question, no
 * tools offered. The caller writes nothing to the event log; the answer goes back to the asker only.
 */
export async function askBtw(
  provider: Provider,
  opts: { model: string; system: string; history: ProviderMessage[]; question: string; cacheKey?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  const ms = opts.timeoutMs ?? BTW_TIMEOUT_MS;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error(`timed out after ${ms} ms`)), ms);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout.signal]) : timeout.signal;
  // A provider that ignores the signal still cannot hold the answer past the deadline.
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  signal.addEventListener("abort", onAbort, { once: true });
  stopped.catch(() => undefined);
  const messages: ProviderMessage[] = [{ role: "system", content: opts.system }, ...opts.history, { role: "user", content: btwUserMessage(opts.question) }];
  const iter = provider.stream({ model: opts.model, messages, tools: [], signal, ...(opts.cacheKey ? { cacheKey: opts.cacheKey } : {}) })[Symbol.asyncIterator]();
  let text = "";
  try {
    if (signal.aborted) onAbort();
    for (;;) {
      const r = await Promise.race([iter.next(), stopped]);
      if (r.done) break;
      if (r.value.type === "text") text += r.value.text;
      else if (r.value.type === "error") throw new Error(r.value.message);
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    void iter.return?.()?.catch(() => undefined);
  }
  const answer = text.trim();
  if (!answer) throw new Error("the model gave no answer");
  return answer;
}
