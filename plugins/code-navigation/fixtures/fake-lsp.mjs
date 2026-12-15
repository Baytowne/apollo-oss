// Minimal stdio language server for code-navigation tests. Push-model diagnostics: a line containing BAD is an error.
// A references request on a document containing SLOW is never answered, to exercise cancellation. FAKE_LSP_LOG, when
// set, receives one line per notification/request method received.
import { appendFileSync } from "node:fs";

const docs = new Map();
let buf = Buffer.alloc(0);
const log = (s) => process.env.FAKE_LSP_LOG && appendFileSync(process.env.FAKE_LSP_LOG, `${s}\n`);
const send = (msg) => {
  const body = JSON.stringify({ jsonrpc: "2.0", ...msg });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
const publish = (uri) => {
  const { text, version } = docs.get(uri);
  const diagnostics = text.split("\n").flatMap((l, line) => {
    const at = l.indexOf("BAD");
    return at < 0 ? [] : [{ range: { start: { line, character: at }, end: { line, character: at + 3 } }, severity: 1, code: "F1", message: "BAD is not allowed" }];
  });
  // Published a little later, as real servers debounce.
  setTimeout(() => send({ method: "textDocument/publishDiagnostics", params: { uri, version, diagnostics } }), 20);
};

function handle(m) {
  log(m.method ?? `response:${m.id}`);
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { capabilities: { definitionProvider: true, referencesProvider: true, textDocumentSync: 1 }, serverInfo: { name: "fake-lsp", version: "1.0" } } });
    case "textDocument/didOpen":
      docs.set(m.params.textDocument.uri, { text: m.params.textDocument.text, version: m.params.textDocument.version });
      return publish(m.params.textDocument.uri);
    case "textDocument/didChange":
      docs.set(m.params.textDocument.uri, { text: m.params.contentChanges[0].text, version: m.params.textDocument.version });
      return publish(m.params.textDocument.uri);
    case "textDocument/definition":
      return send({ id: m.id, result: [{ targetUri: m.params.textDocument.uri, targetRange: { start: { line: 0, character: 0 } }, targetSelectionRange: { start: { line: 0, character: 4 } } }] });
    case "textDocument/references": {
      if (docs.get(m.params.textDocument.uri)?.text.includes("SLOW")) return;
      const { line, character } = m.params.position;
      return send({ id: m.id, result: [{ uri: m.params.textDocument.uri, range: { start: { line, character } } }] });
    }
    case "shutdown":
      return send({ id: m.id, result: null });
    case "exit":
      return process.exit(0);
    default:
      if (m.id !== undefined && m.method) send({ id: m.id, result: null });
  }
}

process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, end).toString())[1]);
    if (buf.length < end + 4 + len) return;
    const body = buf.subarray(end + 4, end + 4 + len).toString();
    buf = buf.subarray(end + 4 + len);
    handle(JSON.parse(body));
  }
});
process.stdin.on("end", () => process.exit(0));
