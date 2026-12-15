// Stdio MCP stub process. `--crash <text>` writes text to stderr and exits before initializing.
// With STUB_MARKER set, `slow` writes `<marker>.started` when it begins and `<marker>` once cancelled.
import { writeFileSync } from "node:fs";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { stubServer } from "./stub.js";

if (process.argv[2] === "--crash") {
  process.stderr.write(`boom ${process.argv[3] ?? ""}\n`, () => process.exit(3));
} else {
  const marker = process.env.STUB_MARKER;
  const server = stubServer({
    onStart: () => marker && writeFileSync(`${marker}.started`, ""),
    onCancel: () => marker && writeFileSync(marker, "cancelled"),
  });
  await server.connect(new StdioServerTransport());
}
