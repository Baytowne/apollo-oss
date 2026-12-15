// Finding the Apollo to talk to without being told: the desktop app's own choice on this computer.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UnreachableError } from "../src/cli.ts";
import { desktopRemoteCore, desktopSettingsPath, hostLabel } from "../src/core.ts";
import { reachesThisComputer } from "../src/session.ts";
import { plainSymbols } from "../src/ui/theme.ts";

test("plain apollo uses the desktop app's Apollo only when that is another computer", () => {
  const dir = mkdtempSync(join(tmpdir(), "apollo-cli-desktop-"));
  const file = join(dir, "settings.json");
  const with_ = (coreUrl: unknown) => { writeFileSync(file, JSON.stringify({ bounds: { width: 1, height: 1 }, coreUrl })); return desktopRemoteCore(file); };
  try {
    expect(with_("wss://mac-mini.example.net:8443/rpc")).toBe("wss://mac-mini.example.net:8443/rpc");
    expect(with_("ws://203.0.113.20:7345/rpc")).toBe("ws://203.0.113.20:7345/rpc");
    // A desktop running its own engine here, the Canary loopback alias, junk and no desktop app: local mode.
    for (const local of ["ws://127.0.0.1:7345/rpc", "ws://127.0.0.2:7346/rpc", "ws://localhost:7345/rpc", "ws://[::1]:7345/rpc", "", 7, "https://example.net"]) expect(with_(local)).toBeNull();
    writeFileSync(file, "{ not json");
    expect(desktopRemoteCore(file)).toBeNull();
    expect(desktopRemoteCore(join(dir, "missing.json"))).toBeNull();
    expect(desktopRemoteCore(null)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  expect(desktopSettingsPath({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32")).toBe(join("C:\\Users\\a\\AppData\\Roaming", "@apollo", "desktop", "settings.json"));
  expect(desktopSettingsPath({}, "win32")).toBeNull();
});

test("another computer is named by its short name, and not answering is its own error", () => {
  expect(hostLabel("wss://mac-mini.example.net:8443/rpc")).toBe("mac-mini");
  expect(hostLabel("mac-mini.example.net:8443")).toBe("mac-mini");
  expect(hostLabel("ws://203.0.113.20:7345/rpc")).toBe("203.0.113.20");
  const e = new UnreachableError("wss://mac-mini.example.net:8443/rpc", "timed out");
  expect(e.message).toBe("Can't reach Apollo on mac-mini (timed out)");
  expect(new UnreachableError("wss://mac-mini.example.net:8443/rpc", "cannot reach wss://mac-mini.example.net:8443/rpc").message).toBe("Can't reach Apollo on mac-mini (no answer)");
});

// A chat on another computer's Apollo works in this folder through a saved connection back to this computer. One
// saved by tailnet address was not recognised (matched by name only), and the chat silently lost its project.
test("a saved connection is this computer by host name, label or one of its own addresses", () => {
  const own = new Set(["203.0.113.58", "fe80::1"]);
  const conn = (name: string, host: unknown) => ({ name, settings: { host, user: "dev" } });
  expect(reachesThisComputer(conn("Windows PC", "203.0.113.58"), "DESK", own)).toBe(true);
  expect(reachesThisComputer(conn("Windows PC", "desk.example.net"), "DESK", own)).toBe(true);
  expect(reachesThisComputer(conn("desk", "some-alias"), "DESK", own)).toBe(true);
  expect(reachesThisComputer(conn("Sandbox", "203.0.113.9"), "DESK", own)).toBe(false);
  expect(reachesThisComputer(conn("Sandbox", undefined), "DESK", own)).toBe(false);
});

test("Apollo's themes draw no colour emoji", () => {
  const plain = plainSymbols();
  for (const [key, glyph] of Object.entries(plain)) expect(`${key} ${/\p{Extended_Pictographic}|\uFE0F/u.test(glyph)}`).toBe(`${key} false`);
  expect(Object.keys(plain).length).toBeGreaterThan(100);
  expect(plain["icon.folder"]).toBe("");
});
