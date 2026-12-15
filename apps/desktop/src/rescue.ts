// The rescue page (infra/apollo/rescue) answers while the core is frozen or down. The desktop opens it in its own window,
// not the browser. Same rule as apps/web/src/client/rescue.ts and the iPhone's RescueLink; keep the three in step.
export const RESCUE_PORT = 8444;
export const RESCUE_LOCAL_PORT = 7346;

/** The rescue page for this core URL, or null when there is none (a remote core reached without TLS). */
export function rescueUrlFor(coreUrl: string | null | undefined): string | null {
  if (!coreUrl) return null;
  let u: URL;
  try {
    u = new URL(coreUrl);
  } catch {
    return null;
  }
  if (u.protocol === "wss:" || u.protocol === "https:") return `https://${u.hostname}:${RESCUE_PORT}/`;
  if ((u.protocol === "ws:" || u.protocol === "http:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return `http://127.0.0.1:${RESCUE_LOCAL_PORT}/`;
  return null;
}

/** `url` is on the rescue page's own origin, so it may load in the rescue window. */
export function onRescueOrigin(url: string, rescue: string | null): boolean {
  if (!rescue) return false;
  try {
    return new URL(url).origin === new URL(rescue).origin;
  } catch {
    return false;
  }
}

/** Shown in the rescue window when the page can't be reached; its link retries. */
export function unreachablePage(rescue: string, reason: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html><meta charset="utf-8"><title>Apollo Rescue</title><body style="background:#171717;color:#eee;font:15px system-ui,sans-serif;padding:32px;max-width:640px">` +
    `<h2 style="margin-top:0">The rescue page isn't answering</h2><p>${esc(reason)}</p>` +
    `<p>It runs on the Mac apart from the core. Check that Tailscale is connected on this computer and that the Mac is on.</p>` +
    `<p><a style="color:#b9b3ff" href="${esc(rescue)}">Try again</a></p>`;
}
