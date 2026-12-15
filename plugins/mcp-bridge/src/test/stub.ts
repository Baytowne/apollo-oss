// Minimal MCP server shared by the stdio and HTTP stubs, plus an OAuth-protected HTTP stub.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

export const SLOW_MAX_MS = 5_000;

export interface StubHooks {
  onStart?(): void;
  onCancel?(): void;
}

export function stubServer(hooks: StubHooks = {}): Server {
  const server = new Server({ name: "stub", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      { name: "echo", description: "Echo text back.\nSecond line.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
      { name: "slow", description: "Waits until cancelled.", inputSchema: { type: "object" } },
      { name: "env", description: "Reports selected environment variables.", inputSchema: { type: "object" } },
      { name: "fail", description: "Returns a tool error.", inputSchema: { type: "object" } },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    switch (req.params.name) {
      case "echo":
        return { content: [{ type: "text", text: `echo:${String(req.params.arguments?.text)}` }] };
      case "slow": {
        // Fallback end so an uncancelled stateless HTTP handler cannot hang its server forever.
        const { promise, resolve } = Promise.withResolvers<void>();
        const timer = setTimeout(resolve, SLOW_MAX_MS);
        timer.unref();
        extra.signal.addEventListener("abort", () => (clearTimeout(timer), hooks.onCancel?.(), resolve()), { once: true });
        hooks.onStart?.();
        await promise;
        return { content: [{ type: "text", text: "slow done" }] };
      }
      case "env":
        return { content: [{ type: "text", text: JSON.stringify({ marker: process.env.STUB_MARKER ?? null, leak: process.env.MCP_BRIDGE_LEAK ?? null }) }] };
      default:
        return { content: [{ type: "text", text: "tool failed" }], isError: true };
    }
  });
  return server;
}

// ---------- OAuth stub: authorization server (token endpoint) plus an MCP resource that checks its bearers ----------

export const STUB_SCOPE = "mcp:read mcp:write";

export interface OAuthStubOptions {
  /** `expires_in` of issued access tokens. */
  ttlSeconds?: number;
  clientId?: string;
}

/**
 * `/token` accepts only form-encoded authorization_code (PKCE-checked) and refresh_token grants, as the Anthropic-hosted
 * MCP token proxy it was modeled on does; `/mcp` serves the stub MCP tools to a live access token and otherwise answers
 * 401 with a scope challenge, echoing the Authorization header it got (to prove the bridge redacts it).
 */
export async function oauthStub(opts: OAuthStubOptions = {}) {
  const ttl = opts.ttlSeconds ?? 3600;
  const clientId = opts.clientId ?? "stub-client";
  const codes = new Map<string, { challenge: string; redirectUri: string; resource: string | null }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const tokenBodies: Record<string, string>[] = [];
  const tokenContentTypes: string[] = [];
  const bearers: string[] = [];
  let issued = 0;
  let rejectAll = false;
  const http = createServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/token") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      tokenContentTypes.push(String(req.headers["content-type"]));
      const json = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.headers["content-type"] !== "application/x-www-form-urlencoded") return json(400, { error: "invalid_request", error_description: "grant_type is required" });
      const body = Object.fromEntries(new URLSearchParams(raw));
      tokenBodies.push(body);
      if (body.client_id !== clientId) return json(400, { error: "invalid_client", error_description: "this proxy only serves registered first-party OAuth clients" });
      // Holds the response open so concurrent refreshes overlap.
      await new Promise((r) => setTimeout(r, 50));
      const mint = () => {
        issued += 1;
        const pair = { access_token: `at-${issued}-${"x".repeat(12)}`, refresh_token: `rt-${issued}-${"y".repeat(12)}`, expires_in: ttl, token_type: "Bearer", scope: STUB_SCOPE };
        access.add(pair.access_token);
        refresh.add(pair.refresh_token);
        return pair;
      };
      if (body.grant_type === "authorization_code") {
        const c = codes.get(body.code);
        // Echoes the code to prove the bridge scrubs it from errors.
        if (!c) return json(400, { error: "invalid_grant", error_description: `Invalid 'code' in request: ${body.code}` });
        codes.delete(body.code);
        const challenge = createHash("sha256").update(body.code_verifier ?? "").digest("base64url");
        if (challenge !== c.challenge || body.redirect_uri !== c.redirectUri || (body.resource ?? null) !== c.resource) return json(400, { error: "invalid_grant", error_description: "PKCE or redirect mismatch" });
        return json(200, mint());
      }
      if (body.grant_type === "refresh_token") {
        if (!refresh.delete(body.refresh_token)) return json(400, { error: "invalid_grant", error_description: "Refresh token expired" });
        return json(200, mint());
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (path === "/mcp") {
      const header = req.headers.authorization ?? "";
      const bearer = header.replace(/^Bearer /, "");
      bearers.push(bearer);
      if (rejectAll || !access.has(bearer)) {
        res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${base}/prm", scope="${STUB_SCOPE}"` }).end(`unauthorized: ${header}`);
        return;
      }
      if (req.method !== "POST") return void res.writeHead(405).end();
      const server = stubServer();
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
      return;
    }
    res.writeHead(404).end();
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  return {
    base,
    mcpUrl: `${base}/mcp`,
    tokenUrl: `${base}/token`,
    authorizeUrl: `${base}/authorize`,
    redirectUri: `${base}/callback`,
    clientId,
    tokenBodies,
    tokenContentTypes,
    bearers,
    /** Plays the provider's sign-in page: checks the link and returns what its code page shows (`code#state`). */
    approve(link: string): string {
      const p = new URL(link).searchParams;
      if (p.get("response_type") !== "code" || p.get("code_challenge_method") !== "S256" || p.get("client_id") !== clientId) throw new Error("bad authorize request");
      const code = `code-${codes.size + 1}-${"z".repeat(12)}`;
      codes.set(code, { challenge: p.get("code_challenge")!, redirectUri: p.get("redirect_uri")!, resource: p.get("resource") });
      return `${code}#${p.get("state")}`;
    },
    /** The server stops honouring this access token (its next use gets a 401). */
    revoke: (token: string) => access.delete(token),
    /** Every refresh token now gets invalid_grant. */
    expireRefreshTokens: () => refresh.clear(),
    rejectEverything: (v: boolean) => {
      rejectAll = v;
    },
    close: () => {
      http.closeAllConnections();
      return new Promise<void>((r) => http.close(() => r()));
    },
  };
}
