import { definePlugin } from "@apollo/plugin-sdk";
import { TerminalSessions } from "./terminal.js";

const sessions = new TerminalSessions();
process.once("exit", () => sessions.dispose());
const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected object");
  return value as Record<string, unknown>;
};

definePlugin({
  rpc: {
    open: async (params) => {
      const p = object(params), c = object(p.connection);
      if (typeof c.id !== "string" || typeof c.name !== "string" || typeof c.kind !== "string") throw new Error("invalid connection");
      return sessions.open({ id: c.id, kind: c.kind, name: c.name, settings: object(c.settings) }, p.cols, p.rows, p.cwd);
    },
    read: async (params) => { const p = object(params); return sessions.read(p.token, p.after); },
    input: async (params) => { const p = object(params); return sessions.input(p.token, p.data); },
    resize: async (params) => { const p = object(params); return sessions.resize(p.token, p.cols, p.rows); },
    close: async (params) => sessions.close(object(params).token),
  },
});
