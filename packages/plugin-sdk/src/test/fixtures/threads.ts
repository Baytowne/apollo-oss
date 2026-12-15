// Test plugin for ctx.threads: each rpc drives one call so the test sees the real plugin IPC path.
import { definePlugin } from "../../plugin.js";
import type { ThreadApproval, ThreadApprovalDecision, ThreadApprovalResolved, ThreadReply } from "../../types.js";

let activateError: string | null = null;
const replies: Record<string, ThreadReply[]> = {};
const offs = new Map<string, () => void>();
const approvals: Record<string, (ThreadApproval | ThreadApprovalResolved)[]> = {};
const approvalOffs = new Map<string, () => void>();
type P = { threadId: string; key: string; title: string; pinned?: boolean; text: string; source: string; requestId: string; decision: ThreadApprovalDecision };

definePlugin({
  async activate(ctx) {
    // Refused: the core is not ready while plugins activate.
    await ctx.threads.ensure("early", { title: "Early" }).catch((e: Error) => (activateError = e.message));
  },
  rpc: {
    activate_error: async () => activateError,
    ensure: async (p, ctx) => {
      const { key, title, pinned } = p as P;
      return ctx.threads.ensure(key, { title, ...(pinned !== undefined && { pinned }) });
    },
    prompt: async (p, ctx) => {
      const { threadId, text, source } = p as P;
      return ctx.threads.prompt(threadId, { text, source });
    },
    watch: async (p, ctx) => {
      const { threadId } = p as P;
      const off = ctx.threads.onReply(threadId, (r) => (replies[threadId] ??= []).push(r));
      offs.set(threadId, off);
      await off.ready;
      return null;
    },
    unwatch: async (p) => {
      const { threadId } = p as P;
      offs.get(threadId)?.();
      offs.delete(threadId);
      return null;
    },
    replies: async (p) => replies[(p as P).threadId] ?? [],
    watchApprovals: async (p, ctx) => {
      const { threadId } = p as P;
      const log = (e: ThreadApproval | ThreadApprovalResolved) => (approvals[threadId] ??= []).push(e);
      const off = ctx.threads.onApproval(threadId, log, log);
      approvalOffs.set(threadId, off);
      await off.ready;
      return null;
    },
    unwatchApprovals: async (p) => {
      approvalOffs.get((p as P).threadId)?.();
      approvalOffs.delete((p as P).threadId);
      return null;
    },
    approvals: async (p) => approvals[(p as P).threadId] ?? [],
    resolveApproval: async (p, ctx) => {
      const { threadId, requestId, decision } = p as P;
      await ctx.threads.resolveApproval(threadId, requestId, decision);
      return null;
    },
  },
});
