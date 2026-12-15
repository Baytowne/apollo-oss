import { definePlugin } from "@apollo/plugin-sdk";
import { createHindsightClient, createHindsightMemory } from "./hindsight.js";
import { hindsightUsage } from "./usage.js";

definePlugin({
  memory: (ctx) => createHindsightMemory(ctx.settings, ctx.secrets, fetch),
  rpc: {
    /** `{ since: ISO | null }` ⇒ Hindsight's own model requests since then, for the core's usage ledger. */
    "usage/requests": async (params, ctx) => {
      const since = typeof (params as { since?: unknown } | null)?.since === "string" ? (params as { since: string }).since : null;
      return hindsightUsage(createHindsightClient(ctx.settings, ctx.secrets, fetch), since);
    },
  },
});
