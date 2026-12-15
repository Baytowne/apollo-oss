import { join } from "node:path";
import { definePlugin, type ToolHandler } from "@apollo/plugin-sdk";
import { KeyStore, checkKey, homeOf } from "./credentials.js";
import { createFalTool, falOptions, verifyKey, type FalOptions } from "./image.js";
import { falVideoTool } from "./video.js";
import { readFalSpend } from "./spend.js";
import type { UsageReport } from "@apollo/protocol";

// Activates without a key so the owner can add one from Settings; until then the tool answers how to set it up.
let opts: FalOptions | null = null;
let generate: ToolHandler | null = null;
let generateVideo: ToolHandler | null = null;

definePlugin({
  activate(ctx) {
    const keys = new KeyStore(join(homeOf(ctx.settings), "secrets", "image-fal", "fal.key"), ctx.secrets.APOLLO_FAL_KEY, "fal");
    opts = falOptions(ctx.settings, keys);
    ctx.log("info", `image-fal using ${opts.model}`);
    generate = createFalTool(opts);
    generateVideo = falVideoTool({ keys, timeoutMs: typeof ctx.settings.videoTimeoutMs === "number" && Number.isInteger(ctx.settings.videoTimeoutMs) ? Math.min(7_200_000, Math.max(30_000, ctx.settings.videoTimeoutMs)) : 3_600_000 });
  },
  tools: {
    fal_image_generate: (input, ctx) => generate!(input, ctx),
    fal_video_generate: (input, ctx) => generateVideo!(input, ctx),
  },
  // `plugin/image-fal/auth/*` (owner-only): each answers ProviderAuthState; no RPC returns the key.
  rpc: {
    "auth/status": async () => opts!.keys.state(),
    "auth/key": async (params) => {
      const key = checkKey(typeof params === "object" && params !== null && "key" in params ? params.key : undefined);
      await verifyKey(opts!, key);
      opts!.keys.save(key);
      return opts!.keys.state();
    },
    "auth/logout": async () => {
      opts!.keys.clear();
      return opts!.keys.state();
    },
    // fal documents no balance read, so Usage lists the account as unsupported. A usage add-on may answer for it
    // (`contributes.usageFor`): the core then routes this call there instead.
    // What fal's own records say the key spent, by UTC day (owner-only, read by the core for Analytics). Never the key.
    "spend": async () => {
      const key = opts!.keys.key();
      if (!key) return { days: {}, fetchedAt: Date.now(), connected: false };
      return { ...(await readFalSpend(opts!.apiUrl, key)), connected: true };
    },
    "usage": async (): Promise<UsageReport> => ({ provider: "fal", account: null, plan: "pay-as-you-go", windows: [], resets: [], balance: null, fetchedAt: Date.now(), error: null, status: "unsupported" }),
  },
});
