// Builds dist/apollo(.exe) with `bun build --compile` and puts pi-tui's native add-on beside it (the add-on loader looks
// next to the executable in compiled mode). `--version 1.2.3` stamps a release's version into the binary; without it
// the binary says the package version. scripts/package-cli.mjs (repo root) turns dist/ into the release archive.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { version: { type: "string" } } });
if (values.version !== undefined && !/^\d+\.\d+\.\d+$/.test(values.version)) throw new Error("--version must be major.minor.patch");

const root = resolve(import.meta.dir, "..");
const dist = join(root, "dist");
const platform = process.platform;
const arch = process.arch;
const tag = `${platform}-${arch}`;
const exe = platform === "win32" ? "apollo.exe" : "apollo";

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

const define = values.version ? ["--define", `APOLLO_CLI_VERSION=${JSON.stringify(values.version)}`] : [];
const build = Bun.spawnSync([process.execPath, "build", "--compile", "--minify-syntax", ...define, "--outfile", join(dist, exe), join(root, "src", "main.ts")], {
  cwd: root,
  stdout: "inherit",
  stderr: "inherit",
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const require = createRequire(join(root, "package.json"));
const leaf = dirname(require.resolve(`@oh-my-pi/pi-natives-${tag}/package.json`, { paths: [join(root, "node_modules", "@oh-my-pi", "pi-natives")] }));
const addonName = `pi_natives.${tag}.node`;
const addon = join(leaf, addonName);
if (!existsSync(addon)) throw new Error(`native add-on not found: ${addon}`);
copyFileSync(addon, join(dist, addonName));
copyFileSync(join(root, "THIRD-PARTY-NOTICES.md"), join(dist, "THIRD-PARTY-NOTICES.md"));

const sha256 = (path: string) => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
for (const name of [exe, addonName]) {
  const file = join(dist, name);
  console.log(`${name}  ${(statSync(file).size / 1_048_576).toFixed(1)} MB  ${sha256(file)}`);
}
