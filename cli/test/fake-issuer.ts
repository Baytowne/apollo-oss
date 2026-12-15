// A local OIDC issuer for sign-in tests: discovery, JWKS, an authorization endpoint that answers like a signed-in
// browser (302 to the redirect), a token endpoint with PKCE and refresh rotation, and revocation. ES256 via jose.
import { createHash, randomBytes } from "node:crypto";
import type { Server } from "bun";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT, createLocalJWKSet, type JWK } from "jose";

const rand = () => randomBytes(16).toString("base64url");

interface Code { clientId: string; redirectUri: string; challenge: string; nonce: string }

export class FakeIssuer {
  server!: Server<unknown>;
  clientId = "apollo-cli";
  /** Audience the id_tokens carry (a test sets another client's id). */
  audience = "apollo-cli";
  /** Seconds each id_token and access token lives. */
  ttl = 3600;
  /** Sends back a different state than the one asked for. */
  tamperState = false;
  subject = "owner";
  name = "Alex";
  readonly authorizeRequests: URLSearchParams[] = [];
  readonly tokenRequests: URLSearchParams[] = [];
  readonly revoked: Array<{ token: string; hint: string | null }> = [];
  readonly issuedIdTokens: string[] = [];
  readonly issuedSecrets: string[] = [];
  private codes = new Map<string, Code>();
  private refreshTokens = new Set<string>();
  private keys!: { privateKey: CryptoKey; jwk: JWK };

  get issuer(): string {
    return `http://127.0.0.1:${this.server.port}/oidc`;
  }

  async start(): Promise<this> {
    const { privateKey, publicKey } = await generateKeyPair("ES256");
    this.keys = { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" } };
    this.server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => this.handle(req) });
    return this;
  }

  stop(): void {
    this.server.stop(true);
  }

  /** Verifies a token the way a core's bay-id-auth does: this issuer's key, ES256, the given audiences. */
  async verify(token: string, audience: string[]): Promise<boolean> {
    try {
      await jwtVerify(token, createLocalJWKSet({ keys: [this.keys.jwk] }), { issuer: this.issuer, audience, algorithms: ["ES256"] });
      return true;
    } catch {
      return false;
    }
  }

  private async idToken(nonce: string | null): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ name: this.name, role: "owner", ...(nonce ? { nonce } : {}) })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuer(this.issuer)
      .setSubject(this.subject)
      .setAudience(this.audience)
      .setIssuedAt(now)
      .setExpirationTime(now + this.ttl)
      .sign(this.keys.privateKey);
    this.issuedIdTokens.push(token);
    return token;
  }

  private async tokens(nonce: string | null) {
    const access = rand();
    const refresh = rand();
    this.refreshTokens.add(refresh);
    this.issuedSecrets.push(access, refresh);
    return Response.json({ id_token: await this.idToken(nonce), access_token: access, refresh_token: refresh, expires_in: this.ttl, token_type: "Bearer" });
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const base = this.issuer;
    switch (url.pathname) {
      case "/oidc/.well-known/openid-configuration":
        return Response.json({
          issuer: base,
          authorization_endpoint: `${base}/auth`,
          token_endpoint: `${base}/token`,
          revocation_endpoint: `${base}/token/revocation`,
          jwks_uri: `${base}/jwks`,
          code_challenge_methods_supported: ["S256"],
        });
      case "/oidc/jwks":
        return Response.json({ keys: [this.keys.jwk] });
      case "/oidc/auth": {
        const q = url.searchParams;
        this.authorizeRequests.push(q);
        const redirect = q.get("redirect_uri") ?? "";
        const loopback = /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirect);
        if (q.get("client_id") !== this.clientId || !loopback) return new Response("bad redirect_uri", { status: 400 });
        if (q.get("code_challenge_method") !== "S256" || !q.get("code_challenge")) return Response.redirect(`${redirect}?error=invalid_request&state=${q.get("state")}`, 302);
        const code = rand();
        this.issuedSecrets.push(code);
        this.codes.set(code, { clientId: q.get("client_id")!, redirectUri: redirect, challenge: q.get("code_challenge")!, nonce: q.get("nonce") ?? "" });
        const state = this.tamperState ? "not-the-state" : q.get("state")!;
        return Response.redirect(`${redirect}?${new URLSearchParams({ code, state, iss: base })}`, 302);
      }
      case "/oidc/token": {
        const form = new URLSearchParams(await req.text());
        this.tokenRequests.push(form);
        if (form.get("client_id") !== this.clientId) return Response.json({ error: "invalid_client" }, { status: 401 });
        if (form.get("grant_type") === "authorization_code") {
          const code = this.codes.get(form.get("code") ?? "");
          this.codes.delete(form.get("code") ?? "");
          const verifier = form.get("code_verifier") ?? "";
          if (!code || code.redirectUri !== form.get("redirect_uri") || createHash("sha256").update(verifier).digest("base64url") !== code.challenge) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return this.tokens(code.nonce);
        }
        if (form.get("grant_type") === "refresh_token") {
          const old = form.get("refresh_token") ?? "";
          if (!this.refreshTokens.delete(old)) return Response.json({ error: "invalid_grant" }, { status: 400 });
          return this.tokens(null);
        }
        return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
      }
      case "/oidc/token/revocation": {
        const form = new URLSearchParams(await req.text());
        const token = form.get("token") ?? "";
        this.refreshTokens.delete(token);
        this.revoked.push({ token, hint: form.get("token_type_hint") });
        return new Response(null, { status: 200 });
      }
      default:
        return new Response("not found", { status: 404 });
    }
  }
}

/** Plays the system browser: follows the issuer's redirect to the CLI's loopback callback. */
export async function browser(url: string): Promise<void> {
  const res = await fetch(url, { redirect: "manual" });
  const location = res.headers.get("location");
  if (!location) throw new Error(`the issuer answered ${res.status} without a redirect`);
  await fetch(location);
}
