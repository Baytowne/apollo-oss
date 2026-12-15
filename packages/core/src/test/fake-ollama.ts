// A fake Ollama server on a random localhost port: /api/tags, /api/show, /api/ps and streaming /api/chat.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeModel {
  name: string;
  digest: string;
  size: number;
  family?: string;
  parameterSize?: string;
  quantization?: string;
  capabilities: string[];
  numCtx?: number;
  template?: string;
  arch?: Record<string, unknown>;
}

export interface FakeOllama {
  url: string;
  models: FakeModel[];
  ps: Record<string, unknown>[];
  /** Lines (objects are JSON-encoded) the next /api/chat answers with; a number pauses that many ms. */
  chat: (unknown | number)[][];
  chatBodies: Record<string, any>[];
  showCalls: string[];
  /** The User-Agent of every request, in order. */
  agents: (string | undefined)[];
  /** Set when a /api/chat client went away before the reply finished. */
  aborted: boolean;
  close(): Promise<void>;
}

async function body(req: IncomingMessage): Promise<any> {
  let s = "";
  for await (const c of req) s += c;
  return s ? JSON.parse(s) : {};
}

export async function fakeOllama(models: FakeModel[]): Promise<FakeOllama> {
  const state: Omit<FakeOllama, "url" | "close"> = { models, ps: [], chat: [], chatBodies: [], showCalls: [], agents: [], aborted: false };
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    state.agents.push(req.headers["user-agent"]);
    const json = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
    if (req.url === "/api/tags") {
      return json(200, { models: state.models.map((m) => ({ name: m.name, model: m.name, size: m.size, digest: m.digest, details: { family: m.family ?? "test", parameter_size: m.parameterSize ?? "8B", quantization_level: m.quantization ?? "Q4_K_M" } })) });
    }
    if (req.url === "/api/ps") return json(200, { models: state.ps });
    if (req.url === "/api/show") {
      const { model } = await body(req);
      state.showCalls.push(model);
      const m = state.models.find((x) => x.name === model);
      if (!m) return json(404, { error: `model '${model}' not found` });
      const arch = m.arch ?? {};
      return json(200, {
        capabilities: m.capabilities,
        ...(m.template ? { template: m.template } : {}),
        parameters: m.numCtx ? `num_ctx                        ${m.numCtx}\ntemperature                    1` : "temperature 1",
        model_info: { "general.architecture": "test", ...Object.fromEntries(Object.entries(arch).map(([k, v]) => [`test.${k}`, v])) },
      });
    }
    if (req.url === "/api/chat") {
      const b = await body(req);
      state.chatBodies.push(b);
      if (!state.models.some((m) => m.name === b.model)) return json(404, { error: `model '${b.model}' not found` });
      const script = state.chat.shift() ?? [];
      res.writeHead(200, { "content-type": "application/x-ndjson" });
      res.on("close", () => { if (!res.writableFinished) state.aborted = true; });
      for (const line of script) {
        if (typeof line === "number") await new Promise((r) => setTimeout(r, line));
        else if (!res.destroyed) res.write(`${JSON.stringify(line)}\n`);
      }
      return res.end();
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return Object.assign(state, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  }) as FakeOllama;
}

/** A localhost URL nothing listens on. */
export async function closedUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return `http://127.0.0.1:${port}`;
}
