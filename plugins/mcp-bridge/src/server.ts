import { join } from "node:path";
import { definePlugin } from "@apollo/plugin-sdk";
import { McpBridge, mcpCall, mcpList, parseServiceTokenRules, readConfigFile, resolveConfigPath, resolveHome, rpcList } from "./mcp.js";
import { McpConfigReloader, rpcReload } from "./reload.js";

let bridge: McpBridge;
let reloader: McpConfigReloader;

definePlugin({
  activate(ctx) {
    const home = resolveHome(ctx.settings.homeDir);
    const path = resolveConfigPath(ctx.settings.configPath, process.env, home);
    const file = readConfigFile(path);
    if (file.error) ctx.log("error", file.error);
    const ruleErrors: string[] = [];
    const serviceTokens = parseServiceTokenRules(ctx.settings.serviceTokens, ruleErrors);
    for (const e of ruleErrors) ctx.log("error", e);
    bridge = new McpBridge(file.servers, ctx.secrets, {
      defaultTimeoutMs: ctx.settings.timeoutMs as number | undefined,
      log: ctx.log,
      serviceTokens,
      secretsDir: join(home, "secrets", "mcp-bridge"),
    });
    // Edits to the config apply live (no plugin restart): watched, debounced and diffed by server name.
    reloader = new McpConfigReloader(bridge, path, file.error, { log: ctx.log }).start();
  },
  tools: {
    mcp_list: (input, ctx) => mcpList(bridge, input, ctx.signal),
    mcp_call: (input, ctx) => mcpCall(bridge, input, ctx.signal),
  },
  rpc: {
    list: (params) => rpcList(bridge, reloader.config, params),
    // Re-reads the config file now instead of waiting for the watcher; returns the same shape as list.
    reload: (params) => rpcReload(bridge, reloader, params),
    // Owner sign-in for servers whose config has auth.type "oauth"; each returns ProviderAuthState.
    "oauth/status": (params) => bridge.oauth("status", params),
    "oauth/start": (params) => bridge.oauth("start", params),
    "oauth/code": (params) => bridge.oauth("code", params),
    "oauth/cancel": (params) => bridge.oauth("cancel", params),
    "oauth/logout": (params) => bridge.oauth("logout", params),
  },
});
