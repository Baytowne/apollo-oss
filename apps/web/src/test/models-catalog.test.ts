import { expect, it, vi } from "vitest";
import type { ModelInfo } from "@apollo/protocol";
import { loadModelsCatalog, retryWhileEmpty } from "../client/models";
import type { Call } from "../client/rpc";
import { Store } from "../client/store";

// Reported: someone with shared models opened Apollo and it sat on "Connect a provider". The window read the catalog
// once, before the sign-in token had reached the core, and never again.
it("a signed-in account's empty catalog is 'not yet', and is read again until its shared models arrive", async () => {
  vi.useFakeTimers();
  try {
    const shared: ModelInfo = { id: "bayuniverse/x/model", provider: "bayuniverse", contextWindow: null };
    let ready = false;
    const calls: string[] = [];
    const call = (async (method: string) => {
      calls.push(method);
      return { models: ready ? [shared] : [], default: ready ? shared.id : null };
    }) as unknown as Call;
    const store = new Store();
    const signedIn = async () => true;

    await loadModelsCatalog(call, store, signedIn);
    expect(store.getState().modelsLoaded).toBe(false); // so the window does not offer "Connect a provider"
    retryWhileEmpty(call, store, signedIn, { everyMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getState().models).toEqual([]);
    ready = true; // the token reached the core
    await vi.advanceTimersByTimeAsync(1000);
    expect(store.getState().models).toEqual([shared]);
    const asked = calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls.length).toBe(asked); // it stops at the first model

    // Nobody signed in: an empty catalog is final, as before.
    const none = new Store();
    await loadModelsCatalog((async () => ({ models: [], default: null })) as unknown as Call, none, async () => false);
    expect(none.getState().modelsLoaded).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
