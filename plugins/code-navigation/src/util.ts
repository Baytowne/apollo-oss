import type { ToolContext, ToolHandler, ToolResult } from "@apollo/plugin-sdk";

export type Input = Record<string, unknown>;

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
  if (typeof v !== "string" || (!optional && !v)) throw new Error(`${key} must be a non-empty string`);
  return v;
}

export function int(input: Input, key: string): number | undefined {
  const v = input[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`${key} must be a positive integer`);
  return v;
}

export function bool(input: Input, key: string): boolean | undefined {
  const v = input[key];
  if (v === undefined) return undefined;
  if (typeof v !== "boolean") throw new Error(`${key} must be true or false`);
  return v;
}
