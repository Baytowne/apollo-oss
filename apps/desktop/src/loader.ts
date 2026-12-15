// Stable entry point: the installed package.json "main". It picks which app bundle to run — the newest verified
// download under the updates root, else the copy the installer bundled — and requires that bundle's main.js.
// It must stay small and never need updating: Electron and Node builtins plus ./bundles.js only.
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { app } from "electron";
import { BUNDLED, markBad, planLaunch, prune, startTrial, updatesRoot, type LaunchPlan } from "./bundles.js";

// resources/app/apps/desktop/dist/loader.js → resources/app
const bundledDir = join(__dirname, "../../..");
const log = (message: string) => console.error(`[apollo:loader] ${message}`);
const devMode = process.env.APOLLO_WEB_DEV === "1" || process.env.APOLLO_NO_UPDATES === "1";

/** Restarts into the next candidate; the bad marker already written keeps this bundle from being picked again. */
function relaunch(reason: string): void {
  log(`falling back: ${reason}`);
  app.relaunch();
  app.exit(0);
}

let plan: LaunchPlan = { version: BUNDLED, dir: bundledDir, trial: false };
if (!devMode) {
  const root = updatesRoot(process.env, process.platform, app.getPath("appData"));
  try {
    plan = planLaunch(root, bundledDir);
    prune(root, [plan.version]);
  } catch (e) {
    log(`could not read ${root}: ${(e as Error).message}; using the bundled copy`);
    plan = { version: BUNDLED, dir: bundledDir, trial: false };
  }
  // The bundle's main process installs updates here and reports this version as current.
  process.env.APOLLO_UPDATES_DIR = root;
}
process.env.APOLLO_APP_VERSION = plan.version;

const trial = startTrial(plan, (reason) => relaunch(`${plan.version}: ${reason}`));
if (plan.trial) {
  const appUrl = pathToFileURL(join(plan.dir, "apps/web/dist")).href + "/";
  app.on("web-contents-created", (_event, contents) => {
    contents.on("did-finish-load", () => {
      if (contents.getURL().startsWith(appUrl) && trial.loaded()) log(`${plan.version} started; marked good`);
    });
    contents.on("did-fail-load", (_e, code, description, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) trial.failed(`the window failed to load (${description})`); // -3: aborted by a navigation
    });
    contents.on("render-process-gone", (_e, details) => trial.failed(`the window's renderer exited (${details.reason})`));
  });
}

try {
  require(join(plan.dir, "apps/desktop/dist/main.js"));
} catch (e) {
  if (plan.version === BUNDLED) throw e;
  markBad(plan.dir, `main.js failed to load: ${(e as Error).message}`);
  relaunch(`${plan.version} failed to load: ${(e as Error).message}`);
}
