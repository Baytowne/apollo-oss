import { definePlugin, type ToolHandler } from "@apollo/plugin-sdk";
import { Browser, browserOptions, createBrowserTools } from "./browser.js";
import { createFetchTool } from "./fetch.js";
import { createSearchTool, searchOptions } from "./search.js";

// Browser availability is checked when used, so an optional missing browser cannot break a clean install.
let settings: Record<string, unknown> = {};
let tools: Record<string, ToolHandler> | null = null;
const call = (name: string): ToolHandler => async (input, ctx) => {
  if (!tools) {
    try {
      const browser = new Browser(browserOptions(settings));
      tools = createBrowserTools(browser);
    } catch (e) {
      return { output: (e as Error).message, isError: true };
    }
  }
  return tools[name]!(input, ctx);
};

// web_search and web_fetch need no browser: fast, read-only HTTP access.
const webSearch: ToolHandler = (input, ctx) => createSearchTool(searchOptions(settings))(input, ctx);
const webFetch: ToolHandler = createFetchTool();

definePlugin({
  activate(ctx) { settings = ctx.settings; },
  tools: { ...Object.fromEntries(["browser_open", "browser_extract", "browser_click", "browser_screenshot"].map((n) => [n, call(n)])), web_search: webSearch, web_fetch: webFetch },
});
