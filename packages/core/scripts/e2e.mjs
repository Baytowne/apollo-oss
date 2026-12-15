// G4: fake provider plugin → tool_call(bash echo) needs approval at autonomy low → allow_once →
// turn completes; events/replay after 0 reproduces exactly the live stream.
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, deadline, fail, repoPluginIds, startCore, tempDir } from "./harness.mjs";

deadline(90_000);

const pluginDir = tempDir("apollo-fake-plugin-");
const projectRoot = tempDir("apollo-e2e-project-");
writeFileSync(
  join(pluginDir, "apollo.plugin.json"),
  JSON.stringify({
    id: "fake-e2e",
    version: "0.1.0",
    protocolVersion: 1,
    server: "server.mjs",
    permissions: ["shell"],
    contributes: {
      providers: ["fake"],
      tools: [
        {
          name: "bash",
          description: "Run a shell command.",
          tier: "exec",
          inputSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
        },
      ],
    },
  }),
);
// The temp dir has no node_modules, so import the SDK by the URL it resolves to from here.
const sdkUrl = import.meta.resolve("@apollo/plugin-sdk");
writeFileSync(
  join(pluginDir, "server.mjs"),
  `import { definePlugin } from ${JSON.stringify(sdkUrl)};
let streams = 0;
definePlugin({
  provider: () => ({
    listModels: async () => [{ id: "fake/test", provider: "fake", contextWindow: null }],
    async *stream() {
      if (streams++ === 0) {
        yield { type: "tool_call", id: "call-1", name: "bash", arguments: JSON.stringify({ command: "echo hi" }) };
        yield { type: "done", finishReason: "tool_calls", usage: null };
      } else {
        yield { type: "text", text: "done" };
        yield { type: "done", finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0 } };
      }
    },
  }),
  tools: {
    bash: async (input, ctx) => {
      const r = await ctx.runner.exec(input.command, { cwd: ctx.projectRoot ?? undefined });
      const content = { type: "terminal", command: input.command, output: r.stdout + r.stderr, exitCode: r.exitCode };
      ctx.progress(content);
      return { output: r.stdout + r.stderr, content: [content], isError: r.exitCode !== 0 };
    },
  },
});
`,
);

// "low" (Ask before commands) so the plain `echo` below needs approval; the fresh-install default is "medium".
const core = await startCore({ defaultAutonomy: "low", plugins: { paths: [pluginDir], disabled: repoPluginIds() } });
try {
  const client = await connect(core.url);
  const info = await client.call("hello", { protocolVersion: 1 });
  const fake = info.plugins.find((p) => p.id === "fake-e2e");
  if (fake?.state !== "active") fail(`fake plugin not active: ${JSON.stringify(info.plugins)}`);

  const { connections } = await client.call("connections/list");
  const local = connections.find((c) => c.kind === "local") ?? fail("no local connection");
  const { thread } = await client.call("thread/create", { connectionId: local.id, projectRoot, model: "fake/test" });
  if (thread.autonomy !== "low" || thread.projectLabel !== null) fail(`unexpected thread ${JSON.stringify(thread)}`);
  await client.call("subscribe", { after: 0 });

  const { turnId } = await client.call("thread/prompt", { threadId: thread.id, text: "say hi" });
  const requested = await client.waitFor((e) => e.event.type === "approval/requested");
  const request = requested.event.request;
  if (request.toolName !== "bash" || request.content[0]?.command !== "echo hi") fail(`bad approval request ${JSON.stringify(request)}`);
  await client.call("approval/resolve", { threadId: thread.id, requestId: request.requestId, decision: "allow_once" });

  const ended = await client.waitFor((e) => e.event.type === "turn/ended");
  if (ended.event.turn.id !== turnId || ended.event.turn.status !== "completed") fail(`turn ended ${JSON.stringify(ended.event.turn)}`);
  const tool = client.events.find((e) => e.event.type === "item/completed" && e.event.item.kind === "tool_call")?.event.item;
  if (tool?.status !== "completed") fail(`tool call not completed: ${JSON.stringify(tool)}`);
  if (!tool.content.some((c) => c.type === "terminal" && c.output.includes("hi"))) fail(`terminal content lacks "hi": ${JSON.stringify(tool.content)}`);
  const reply = client.events.find((e) => e.event.type === "item/completed" && e.event.item.kind === "assistant_message")?.event.item;
  if (reply?.text !== "done") fail(`assistant reply ${JSON.stringify(reply)}`);
  await client.waitFor((e) => e.event.type === "thread/updated" && e.event.thread.status === "idle" && e.seq > ended.seq);

  // Responses follow every event appended before them on the same socket, so the live stream is complete up to the replay head.
  const replayed = [];
  for (let after = 0; ; ) {
    const page = await client.call("events/replay", { after, limit: 7 });
    replayed.push(...page.events);
    after = page.nextAfter;
    if (page.done) break;
  }
  // A completed item's streaming snippets are pruned from the log (its completion holds the final state), so the
  // replay is the live stream without them; anything else must match exactly.
  const completed = new Set(replayed.filter((e) => e.event.type === "item/completed").map((e) => e.event.item.id));
  const live = client.events.filter((e) => e.seq <= replayed.at(-1).seq && !(e.event.type === "item/delta" && completed.has(e.event.itemId)));
  if (replayed.some((e) => e.event.type === "item/delta" && completed.has(e.event.itemId))) fail(`replay kept snippets of a completed item: ${JSON.stringify(replayed)}`);
  if (JSON.stringify(live) !== JSON.stringify(replayed)) fail(`replay differs from live stream:\nlive=${JSON.stringify(live)}\nreplay=${JSON.stringify(replayed)}`);

  const snap = await client.call("thread/get", { threadId: thread.id });
  if (snap.thread.status !== "idle" || snap.pendingApprovals.length !== 0) fail(`bad snapshot ${JSON.stringify(snap.thread)}`);
  client.close();
  console.log("E2E_OK");
} finally {
  await core.stop();
  rmSync(pluginDir, { recursive: true, force: true });
  rmSync(projectRoot, { recursive: true, force: true });
}
