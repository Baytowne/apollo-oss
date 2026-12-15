// Test plugin for ctx.plugins: its `ask` rpc forwards one ctx.plugins.call so the test sees the real IPC path.
import { definePlugin } from "../../plugin.js";

definePlugin({
  rpc: {
    ask: async (p, ctx) => {
      const { pluginId, method, params } = p as { pluginId: string; method: string; params: unknown };
      return ctx.plugins.call(pluginId, method, params);
    },
  },
});
