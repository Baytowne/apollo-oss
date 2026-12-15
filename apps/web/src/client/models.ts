import { RpcError, type Call, type Result } from "./rpc";
import type { Store } from "./store";

const latestSeq = new WeakMap<Store, number>();

function nextSeq(store: Store): number {
  const seq = (latestSeq.get(store) ?? 0) + 1;
  latestSeq.set(store, seq);
  return seq;
}

/** True when the core returned JSON-RPC method-not-found (an older core without `models/refresh`). */
export function isUnknownMethodError(e: unknown): boolean {
  if (e instanceof RpcError && (e.code === -32601 || e.rpcCode === "not_found")) return true;
  return e instanceof Error && /\b(method not found|unknown (rpc|method)|unrecognized method)\b/i.test(e.message);
}

/**
 * Reads the model catalog (`models/list`) and updates the store unless a newer load/refresh superseded it.
 * `pending`: asked only when the answer is empty; true means models may still be on their way (an account is signed
 * in and its shared models follow the sign-in token), so the store keeps saying "not loaded yet" instead of
 * "no provider": the window then waits rather than offering "Connect a provider" (`retryWhileEmpty` settles it).
 */
export async function loadModelsCatalog(call: Call, store: Store, pending?: () => Promise<boolean>): Promise<Result<"models/list"> | null> {
  const seq = nextSeq(store);
  const res = await call("models/list", {});
  const waiting = res.models.length === 0 && pending ? await pending().catch(() => false) : false;
  if (latestSeq.get(store) !== seq) return null;
  store.patch({ models: res.models, defaultModel: res.default, modelsLoaded: !waiting });
  return res;
}

const emptyRetry = new WeakMap<Store, ReturnType<typeof setTimeout>>();

/**
 * A signed-in account whose shared models have not arrived would sit on "Connect a provider" for good, since the
 * catalog is read once per connection: the sign-in token can reach the core after the window connects, and the relay
 * may not answer at launch. While the catalog is empty and `signedIn` says an account is signed in, this scans again
 * every `everyMs` (at most `tries` times); it stops at the first model. Calling it again restarts it.
 */
export function retryWhileEmpty(call: Call, store: Store, signedIn: () => Promise<boolean>, opts: { everyMs?: number; tries?: number } = {}): void {
  clearTimeout(emptyRetry.get(store));
  let left = opts.tries ?? 60;
  const tick = async () => {
    if (store.getState().models.length > 0 || left-- <= 0) return;
    try {
      if (await signedIn()) await refreshModelsCatalog(call, store);
    } catch {
      // Not connected, or the scan failed: the next tick asks again.
    }
    if (store.getState().models.length === 0 && left > 0) emptyRetry.set(store, setTimeout(() => void tick(), opts.everyMs ?? 5000));
  };
  emptyRetry.set(store, setTimeout(() => void tick(), opts.everyMs ?? 5000));
}

/**
 * Forces a fresh provider scan (`models/refresh`), falling back to `models/list` when the RPC is unknown.
 * Callers never block opening or interacting with pickers on this; the store updates in place when it resolves.
 */
export async function refreshModelsCatalog(call: Call, store: Store): Promise<Result<"models/list"> | null> {
  const seq = nextSeq(store);
  let res: Result<"models/list">;
  try {
    res = await (call as (method: string, params: Record<string, never>) => Promise<Result<"models/list">>)("models/refresh", {});
  } catch (e) {
    if (!isUnknownMethodError(e)) throw e;
    res = await call("models/list", {});
  }
  if (latestSeq.get(store) !== seq) return null;
  store.patch({ models: res.models, defaultModel: res.default, modelsLoaded: true });
  return res;
}
