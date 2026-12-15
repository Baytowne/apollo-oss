#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
// Keep the original build order, expanding plugins here because Windows cmd does not expand globs.
const plugins = readdirSync(join(root, "plugins"))
  .sort()
  .filter((name) => existsSync(join(root, "plugins", name, "tsconfig.json")))
  .map((name) => `plugins/${name}`);
const projects = ["packages/protocol", "packages/plugin-sdk", "packages/core", ...plugins, "apps/web", "apps/desktop"];
const result = spawnSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-b", ...projects, ...process.argv.slice(2)], {
  cwd: root,
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
