import type { ToolContext, ToolHandler, ToolResult } from "@apollo/plugin-sdk";

type Input = Record<string, unknown>;

/** Wraps a handler: non-object input and thrown errors become `isError` results for the model. */
export function tool(fn: (input: Input, ctx: ToolContext) => Promise<ToolResult>): ToolHandler {
  return async (input, ctx) => {
    try {
      if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("input must be an object");
      return await fn(input as Input, ctx);
    } catch (err) {
      return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  };
}

export function str(input: Input, key: string): string;
export function str(input: Input, key: string, optional: true): string | undefined;
export function str(input: Input, key: string, optional = false): string | undefined {
  const v = input[key];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string") throw new Error(`${key} must be a string`);
  return v;
}

export function int(input: Input, key: string): number | undefined {
  const v = input[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${key} must be a positive integer`);
  return v;
}

const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|[\\/]|~(?:[\\/]|$))/;

/** Resolve a path against the project root; absolute POSIX, Windows drive/UNC and `~` paths pass through. */
export function resolvePath(path: string, projectRoot: string | null): string {
  if (ABSOLUTE.test(path) || projectRoot === null) return path;
  const rel = path.replace(/^(?:\.[\\/])+/, "");
  if (rel === "" || rel === ".") return projectRoot;
  const sep = projectRoot.includes("\\") && !projectRoot.includes("/") ? "\\" : "/";
  return projectRoot.replace(/[\\/]+$/, "") + sep + rel;
}

/** Moved to the SDK so command job previews check images the same way. */
export { sniffImage } from "@apollo/plugin-sdk";
