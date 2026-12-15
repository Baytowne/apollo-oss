/** The package's one object guard: a plain, non-array object whose fields are still `unknown`. */
export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
