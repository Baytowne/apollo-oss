import type { AlertTarget, ClientApp_v1, ThreadId } from "@apollo/protocol";
import type { Store } from "./store.js";

type State = { app: "ios" | "other"; armed: boolean };
const key = (threadId: ThreadId) => `alerts_v1:${threadId}`;

/**
 * Which device hears about a chat, and when. The owner's last interaction with a chat (a message, steer, queued
 * message, or an answered question or approval) names its device and arms one completion alert. That alert goes out
 * once, when the work is really done (agents finished, no background command still running), only to that device:
 * the phone when they last touched the chat there, the desktop/web app otherwise. Turns the system starts on its own
 * afterwards (late job results, resumes) do not alert again. Questions and approvals always alert, since the agent is
 * blocked on the owner. Persisted, so a core restart mid-work still delivers the alert.
 */
export class TurnAlerts {
  constructor(private store: Pick<Store, "getKv" | "setKv">) {}

  private get(threadId: ThreadId): State | null {
    try { return JSON.parse(this.store.getKv(key(threadId)) ?? "null") as State | null; } catch { return null; }
  }
  private set(threadId: ThreadId, s: State): void { this.store.setKv(key(threadId), JSON.stringify(s)); }
  private route(s: State): AlertTarget { return s.app === "ios" ? "phone" : "desktop"; }

  /** The owner interacted with `threadId` from a client of this kind. */
  arm(threadId: ThreadId, app: ClientApp_v1 | undefined): void {
    this.set(threadId, { app: app === "ios" ? "ios" : "other", armed: true });
  }

  /**
   * The thread's run settled. Returns where to alert, or undefined for no alert. `waiting`: a background command it
   * started is still running, so its result will start another turn; the alert waits for that one.
   */
  settled(threadId: ThreadId, status: "completed" | "aborted" | "error", waiting: boolean): AlertTarget | undefined {
    const s = this.get(threadId);
    if (!s?.armed) return undefined;
    if (waiting && status === "completed") return undefined;
    this.set(threadId, { ...s, armed: false });
    // The owner pressed Stop themselves: nothing to tell them.
    return status === "aborted" ? undefined : this.route(s);
  }

  /** An approval or question is waiting: to the device last used for this chat, or both when none is known. */
  request(threadId: ThreadId): AlertTarget {
    const s = this.get(threadId);
    return s ? this.route(s) : "both";
  }
}
