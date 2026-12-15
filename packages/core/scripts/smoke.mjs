// G3: bin starts on a temp home, /health answers, hello returns protocolVersion 1.
import { connect, deadline, fail, repoPluginIds, startCore } from "./harness.mjs";

deadline(60_000);
const core = await startCore({ plugins: { paths: [], disabled: repoPluginIds() } });
try {
  const res = await fetch(`${core.httpBase}/health`);
  const health = await res.json();
  if (res.status !== 200 || health.ok !== true || !Number.isInteger(health.seq)) fail(`bad /health: ${res.status} ${JSON.stringify(health)}`);

  const client = await connect(core.url);
  const info = await client.call("hello", { protocolVersion: 1 });
  if (info.protocolVersion !== 1) fail(`hello returned protocolVersion ${info.protocolVersion}`);
  const { connections } = await client.call("connections/list");
  if (connections.length !== 1 || connections[0].kind !== "local") fail(`expected one default local connection, got ${JSON.stringify(connections)}`);
  const unknown = await client.call("no/such").then(
    () => null,
    (e) => e.rpc,
  );
  if (unknown?.code !== -32601) fail(`unknown method returned ${JSON.stringify(unknown)}`);
  client.close();
  console.log("SMOKE_OK");
} finally {
  await core.stop();
}
