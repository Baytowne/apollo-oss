#!/usr/bin/env bun
// Entry: choose where pi-natives caches its add-on before any pi-tui module loads, then run the CLI.
// Its default is ~/.omp/natives, where it also prunes older versions: never omp's folder.
import { homedir } from "node:os";
import { join } from "node:path";

if (!process.env.PI_NATIVES_DIR) {
  const compiled = import.meta.url.includes("$bunfs") || import.meta.url.includes("~BUN") || import.meta.url.includes("%7EBUN");
  const appData = process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "Apollo", "cli") : join(homedir(), ".local", "share", "apollo-cli");
  // A compiled binary loads the add-on beside itself; from source it is staged into this checkout's node_modules.
  process.env.PI_NATIVES_DIR = compiled ? join(appData, "natives") : join(import.meta.dir, "..", "node_modules", ".cache", "pi-natives");
}

const { main } = await import("./cli.ts");
process.exitCode = await main(process.argv.slice(2));
