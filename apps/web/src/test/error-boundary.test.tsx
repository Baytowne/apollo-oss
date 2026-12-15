// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { ErrorBoundary } from "../views/ErrorBoundary";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; vi.restoreAllMocks(); });

let failures = 0;
function Flaky() {
  if (failures > 0) {
    failures--;
    throw new Error("state not ready");
  }
  return <p>drawn</p>;
}

async function mount() {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ErrorBoundary area="Chat view"><Flaky /></ErrorBoundary>));
  await act(async () => new Promise((r) => setTimeout(r, 0)));
  return host;
}

it("a render error that passes is drawn again on its own instead of blanking the window, and is logged", async () => {
  // React retries a failed render once by itself; the error "passes" once the boundary has caught and logged it.
  const logged = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    if (String(args[0]).startsWith("[apollo:crash]")) failures = 0;
  });
  failures = 50;
  const host = await mount();
  expect(host.textContent).toBe("drawn");
  expect(logged.mock.calls.some((c) => String(c[0]).startsWith("[apollo:crash] Chat view: Error: state not ready"))).toBe(true);
});

it("a render error that keeps happening shows what broke with Try again and Reload, never a blank window", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  failures = 50;
  const host = await mount();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Chat view: state not ready");
  expect([...host.querySelectorAll("button")].map((b) => b.textContent)).toEqual(["Try again", "Reload"]);
  failures = 0;
  await act(async () => host.querySelector("button")!.click());
  expect(host.textContent).toBe("drawn");
});
