// Each model source (the LiteLLM proxy, every custom API) answers within its own deadline, kept under the core's
// 10 s per-provider listing limit: a source that hangs is left out of this listing instead of taking the others with it.
export const SOURCE_DEADLINE_MS = 7_000;

/** `work`'s result, or `fallback` once `ms` pass first (or when `work` rejects). */
export function within<T>(work: Promise<T>, fallback: T, ms = SOURCE_DEADLINE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([work.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}
