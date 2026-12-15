import { definePlugin, type ToolHandler } from "@apollo/plugin-sdk";
import { createImageTool, imageOptions, verifyModel } from "./image.js";

// No provider configured, or an API provider that is unconfigured or unreachable ⇒ activation throws with the setup
// instructions, the plugin is marked error and image_generate is never offered. "chatgpt" (chosen explicitly) is
// checked per call by codex-agent, which reports a missing sign-in itself; without that plugin each call says so.
let imageGenerate: ToolHandler | null = null;

definePlugin({
  async activate(ctx) {
    const opts = imageOptions(ctx.settings, ctx.secrets);
    if (opts.provider === "chatgpt") ctx.log("info", "image-generate using the ChatGPT sign-in through codex-agent");
    else {
      await verifyModel(opts);
      ctx.log("info", `image-generate using ${opts.model} at ${opts.baseUrl}`);
    }
    imageGenerate = createImageTool(opts, fetch, ctx.plugins);
  },
  tools: { image_generate: (input, ctx) => imageGenerate!(input, ctx) },
});
