// Which Apollo this is: the stable app, or Apollo Canary, which installs beside it on Windows and shares nothing.
import { join } from "node:path";

export type ProductId = "stable" | "canary";

export interface ProductInfo {
  id: ProductId;
  /** The window title, application menu label and notification identity. */
  name: string;
  /** The userData folder's name under `<appData>/@apollo`; separate profiles also give each product its own settings,
   * window bounds, encrypted secrets, single-instance lock and sign-in. */
  profile: string;
  /** The core home's folder name under the user's home, when `APOLLO_HOME` names none. */
  homeDir: string;
  /** The bundled core's port when its config names none; a distinct port keeps both cores runnable at once. */
  port: number;
  /** Windows AppUserModelID: notifications and taskbar grouping stay per product. */
  aumid: string;
  /** Whether this product takes the machine's apollo:// links (one product per machine may). */
  protocol: boolean;
}

const STABLE: ProductInfo = {
  id: "stable",
  name: "Apollo",
  profile: "desktop",
  homeDir: ".apollo",
  port: 7345,
  aumid: "dev.apollo.desktop",
  protocol: true,
};

const CANARY: ProductInfo = {
  id: "canary",
  name: "Apollo Canary",
  profile: "canary",
  homeDir: ".apollo-canary",
  port: 7346,
  aumid: "dev.apollo.desktop.canary",
  protocol: false,
};

/**
 * Every source checkout and the stable package name themselves `@apollo/desktop` or `Apollo`; the Canary package names
 * itself `Apollo Canary`, and `APOLLO_PRODUCT=canary` selects it in development.
 */
export function productFrom(appName: string, env: NodeJS.ProcessEnv = process.env): ProductInfo {
  return /canary/i.test(env.APOLLO_PRODUCT ?? appName) ? CANARY : STABLE;
}

/** This product's settings folder: `--user-data-dir` still overrides it in main. */
export function profileDir(appData: string, product: ProductInfo): string {
  return join(appData, "@apollo", product.profile);
}

/** The core URL a profile uses until it names another: this product's own port, never the other product's. */
export function coreUrlOn(port: number): string {
  return `ws://127.0.0.1:${port}/rpc`;
}
