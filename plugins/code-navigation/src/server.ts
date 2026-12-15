import { homedir } from "node:os";
import { join } from "node:path";
import { credentialPaths, definePlugin, PathGuard } from "@apollo/plugin-sdk";
import { navigate } from "./navigate.js";
import { projectTasks } from "./project-tasks.js";
import { repoMap } from "./repo-map.js";
import { Registry } from "./servers.js";
import { readConfig } from "./settings.js";
import { tool } from "./util.js";

// Nothing starts here: language servers start on the first lsp call that needs one and stop when idle.
let config = readConfig({});
let guard = new PathGuard(credentialPaths(process.env.APOLLO_HOME || join(homedir(), ".apollo")));
let registry = new Registry({ idleMs: config.idleMs, maxServers: config.maxServers });

definePlugin({
  activate(ctx) {
    config = readConfig(ctx.settings);
    registry = new Registry({ idleMs: config.idleMs, maxServers: config.maxServers });
    if (typeof ctx.settings.homeDir === "string" && ctx.settings.homeDir) guard = new PathGuard(credentialPaths(ctx.settings.homeDir));
  },
  tools: {
    lsp: tool((input, ctx) => navigate(input, ctx, config, registry, guard)),
    repo_map: tool((input, ctx) => repoMap(input, ctx, guard)),
    project_tasks: tool((input, ctx) => projectTasks(input, ctx)),
  },
});
