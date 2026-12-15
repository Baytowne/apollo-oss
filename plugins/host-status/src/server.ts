import { definePlugin } from "@apollo/plugin-sdk";
import { pickServices, readHostStatus } from "./status.js";

definePlugin({
  rpc: {
    read: async (params, ctx, runner) => {
      if (!runner) throw new Error("host status requires a connection runner");
      if (!params || typeof params !== "object" || Array.isArray(params)) throw new Error("invalid host status request");
      const p = params as Record<string, unknown>;
      if (p.shell !== "sh" && p.shell !== "powershell" && p.shell !== "cmd") throw new Error("invalid host shell");
      const status = await readHostStatus(runner, p.shell, typeof ctx.settings.ollamaUrl === "string" ? ctx.settings.ollamaUrl : undefined);
      return { ...status, services: pickServices(status.services, ctx.settings.services) };
    },
  },
});
