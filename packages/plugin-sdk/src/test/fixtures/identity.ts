// Echoes the connection identity a tool call received across the real IPC wire (`ToolContext.connection`).
import { definePlugin } from "../../plugin.js";

definePlugin({
  tools: {
    async who(_input, ctx) {
      return { output: JSON.stringify({ connection: ctx.connection ?? null, keys: ctx.connection ? Object.keys(ctx.connection).sort() : [] }) };
    },
  },
});
