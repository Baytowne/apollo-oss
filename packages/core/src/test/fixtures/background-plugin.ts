import { definePlugin, type BackgroundTaskInput } from "@apollo/plugin-sdk";
definePlugin({ rpc: {
  ensure: async (_p, ctx) => ctx.threads.ensure("home", { title: "Home" }),
  start: async (p, ctx) => {
    const { home, input } = p as { home: string; input: BackgroundTaskInput };
    return ctx.threads.background(home, input);
  },
  list: async (p, ctx) => ctx.threads.backgroundJobs((p as { home: string }).home),
  cancel: async (p, ctx) => {
    const { home, id } = p as { home: string; id: string };
    return ctx.threads.cancelBackground(home, id);
  },
} });
