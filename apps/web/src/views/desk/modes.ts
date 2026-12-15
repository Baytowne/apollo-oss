import type { Autonomy, Thread, ThreadMode } from "@apollo/protocol";

/**
 * The one permission picker (SPEC "Permission mode"): it replaces the separate access level and plan toggle. Each mode
 * sets both of the thread's fields in one `thread/update`; Plan leaves the access level as it was, so leaving Plan
 * goes back to the same access.
 */
export type PermissionMode = "ask" | "edits" | "plan" | "auto" | "full";

export interface PermissionModeInfo {
  id: PermissionMode;
  label: string;
  /** The chip's word. */
  short: string;
  /** One line under the label in the menu. */
  detail: string;
  /** Today's longer description, kept as the item's tooltip and second line where it adds something. */
  more?: string;
  mode: ThreadMode;
  /** null: unchanged (Plan). */
  autonomy: Autonomy | null;
}

/** Menu order, and the order Shift+Tab cycles through. */
export const PERMISSION_MODES: readonly PermissionModeInfo[] = [
  { id: "ask", label: "Ask before edits", short: "Ask", detail: "Edits and commands wait for your OK.", mode: "normal", autonomy: "off" },
  { id: "edits", label: "Accept edits", short: "Accept edits", detail: "File edits run. Commands still ask.", mode: "normal", autonomy: "low" },
  {
    id: "plan", label: "Plan mode", short: "Plan", detail: "Read-only. Apollo looks around, then proposes a plan to approve.",
    mode: "plan", autonomy: null,
  },
  { id: "auto", label: "Auto", short: "Auto", detail: "Edits and ordinary commands run. Risky ones ask.", mode: "normal", autonomy: "medium" },
  {
    id: "full", label: "Full access", short: "Full access", detail: "Everything runs except the steps you protect in Settings.",
    more: "Apollo still asks before deleting a drive, a system folder or your home folder, and before the steps you set in Settings → Permissions (commits, force pushes, publishing). Hard-blocked commands never run.",
    mode: "normal", autonomy: "high",
  },
];

const BY_AUTONOMY: Record<Autonomy, PermissionMode> = { off: "ask", low: "edits", medium: "auto", high: "full" };

/** The mode a thread is in: Plan whenever its mode is plan, otherwise what its access level allows. */
export function permissionModeOf(t: Pick<Thread, "mode" | "autonomy">): PermissionMode {
  return t.mode === "plan" ? "plan" : BY_AUTONOMY[t.autonomy] ?? "auto";
}

export function permissionInfo(id: PermissionMode): PermissionModeInfo {
  return PERMISSION_MODES.find((m) => m.id === id)!;
}

/**
 * The single `thread/update` patch for a mode. Orchestrate is a way of working, not a permission: picking an access
 * mode keeps it, picking Plan replaces it (as /plan does today).
 */
export function permissionPatch(id: PermissionMode, current?: Pick<Thread, "mode">): { mode: ThreadMode; autonomy?: Autonomy } {
  const m = permissionInfo(id);
  if (m.autonomy === null) return { mode: m.mode };
  return { mode: current?.mode === "orchestrate" ? "orchestrate" : m.mode, autonomy: m.autonomy };
}

/** Shift+Tab: the next mode in menu order, wrapping. */
export function nextPermissionMode(id: PermissionMode): PermissionMode {
  const i = PERMISSION_MODES.findIndex((m) => m.id === id);
  return PERMISSION_MODES[(i + 1) % PERMISSION_MODES.length]!.id;
}
