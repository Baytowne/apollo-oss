// Test plugin for ctx.models: each rpc drives one call so the test sees the real plugin IPC path.
import { definePlugin, type ModelCompleteEvent, type ModelCompleteRequest } from "@apollo/plugin-sdk";

let activateError: string | null = null;

definePlugin({
  async activate(ctx) {
    // Refused: plugins activate before the core serves ctx.models.
    await ctx.models.list().catch((e: Error) => (activateError = e.message));
  },
  rpc: {
    activate_error: async () => activateError,
    list: async (_p, ctx) => ctx.models.list(),
    complete: async (p, ctx) => {
      const events: ModelCompleteEvent[] = [];
      for await (const e of ctx.models.complete(p as ModelCompleteRequest)) events.push(e);
      return events;
    },
    /** Aborts its own signal once the first text arrives, then reports what it saw and how the stream ended. */
    completeAbort: async (p, ctx) => {
      const ac = new AbortController();
      const events: ModelCompleteEvent[] = [];
      try {
        for await (const e of ctx.models.complete({ ...(p as ModelCompleteRequest), signal: ac.signal })) {
          events.push(e);
          if (e.type === "text") ac.abort();
        }
        return { events, ended: "normally" };
      } catch (e) {
        return { events, ended: (e as Error).name };
      }
    },
    /** Stops reading after the first text (a `break`), which must cancel the host's request too. */
    completeBreak: async (p, ctx) => {
      for await (const e of ctx.models.complete(p as ModelCompleteRequest)) if (e.type === "text") break;
      return null;
    },
  },
});
