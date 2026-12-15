// Builds the on-device dictation helper (native/apollo-dictation.swift) into dist/native/apollo-dictation with swiftc.
// Mac only and never fatal: elsewhere, or without Xcode's command-line tools, the core reports dictation unavailable.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const source = join(root, "native", "apollo-dictation.swift");
const out = join(root, "dist", "native", "apollo-dictation");

if (process.platform !== "darwin") {
  console.log("dictation helper: skipped (not macOS)");
} else if (existsSync(out) && statSync(out).mtimeMs >= statSync(source).mtimeMs) {
  console.log("dictation helper: up to date");
} else {
  mkdirSync(dirname(out), { recursive: true });
  try {
    execFileSync("/usr/bin/xcrun", ["swiftc", "-O", "-parse-as-library", source, "-o", out], { stdio: ["ignore", "inherit", "inherit"] });
    console.log(`dictation helper: built ${out}`);
  } catch (e) {
    console.log(`dictation helper: not built (${e instanceof Error ? e.message.split("\n")[0] : e}); dictation will report itself unavailable`);
  }
}
