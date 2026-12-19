// Streamable HTTP transport with a single-owner OAuth 2.1 authorization server, for claude.ai custom connectors.
//
// Claude signs in with one pre-configured confidential OAuth client (MCP_OAUTH_CLIENT_ID and
// MCP_OAUTH_CLIENT_SECRET, entered in claude.ai as "Use your own OAuth client"). There is no
// dynamic client registration. The authorization page asks for the owner password
// (MCP_OWNER_PASSWORD) before it issues a code. Tokens are HMAC-signed, so they survive restarts;
// changing the client secret or the owner password revokes all of them. Refresh tokens rotate: each
// works once, and reusing one revokes every token descended from the same sign-in. That reuse
// record is kept in memory, so it does not survive a restart.
//
// Optionally, MCP_SERVICE_TOKEN is a long random secret that /mcp also accepts as a Bearer token, for
// an MCP client that can't do this sign-in, such as an agent whose OAuth callback URL changes on every
// attempt. It skips the owner password, so treat it like the PebbleHost API key.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  AccessDeniedError,
  InvalidGrantError,
  InvalidRequestError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { isIP } from "node:net";
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { PebbleHostClient } from "./pebblehost.js";
import { createMcpServer } from "./server.js";
import type { VpsConfig } from "./vps.js";

/** The redirect URI of claude.ai, Claude Desktop, and Claude mobile. */
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";
// Claude Code uses a loopback redirect on a random port; the SDK matches these with any port.
const LOOPBACK_CALLBACKS = ["http://localhost/callback", "http://127.0.0.1/callback"];

const ACCESS_TOKEN_SECONDS = 60 * 60;
const REFRESH_TOKEN_SECONDS = 30 * 24 * 60 * 60;
const CODE_SECONDS = 5 * 60;
const LOGIN_PAGE_SECONDS = 10 * 60;

export interface HttpConfig {
  /** Public HTTPS origin the connector is reached at, such as https://mcp.example.com. */
  publicUrl: URL;
  /** The MCP endpoint, publicUrl + /mcp. This is the URL entered in claude.ai. */
  mcpUrl: URL;
  host: string;
  port: number;
  clientId: string;
  clientSecret: string;
  ownerPassword: string;
  /** Proxies whose X-Forwarded-For is trusted (MCP_TRUST_PROXY): IPs, CIDR ranges, or "loopback". */
  trustProxy: string[];
  /** Static Bearer token /mcp also accepts (MCP_SERVICE_TOKEN), or undefined when unset. */
  serviceToken?: string;
}

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  const problems: string[] = [];
  const required = (name: string, minLength = 1) => {
    const value = env[name]?.trim() ?? "";
    if (value.length < minLength) {
      problems.push(minLength > 1 ? `${name} must be at least ${minLength} characters.` : `${name} is not set.`);
    }
    return value;
  };
  const rawUrl = required("MCP_PUBLIC_URL");
  const clientId = required("MCP_OAUTH_CLIENT_ID");
  const clientSecret = required("MCP_OAUTH_CLIENT_SECRET", 32);
  const ownerPassword = required("MCP_OWNER_PASSWORD", 12);

  let publicUrl: URL | undefined;
  if (rawUrl) {
    try {
      publicUrl = new URL(rawUrl);
      const local = ["localhost", "127.0.0.1"].includes(publicUrl.hostname);
      if (publicUrl.protocol !== "https:" && !local) problems.push("MCP_PUBLIC_URL must use https://.");
      if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash) {
        problems.push("MCP_PUBLIC_URL must be an origin without a path, such as https://mcp.example.com.");
      }
    } catch {
      problems.push("MCP_PUBLIC_URL is not a valid URL.");
    }
  }
  const serviceToken = env.MCP_SERVICE_TOKEN?.trim() || undefined;
  if (serviceToken !== undefined) {
    if (serviceToken.length < 32) problems.push("MCP_SERVICE_TOKEN must be at least 32 characters.");
    // The SDK's bearer parser splits the Authorization header on spaces, so such a token could never match.
    else if (/\s/.test(serviceToken)) problems.push("MCP_SERVICE_TOKEN must not contain whitespace.");
    else if (serviceToken === clientSecret || serviceToken === ownerPassword) {
      problems.push("MCP_SERVICE_TOKEN must differ from MCP_OAUTH_CLIENT_SECRET and MCP_OWNER_PASSWORD.");
    }
  }
  const trustProxy = (env.MCP_TRUST_PROXY ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  for (const entry of trustProxy) {
    const [address, prefix, extra] = entry.split("/");
    const family = isIP(address);
    const bits = family === 4 ? 32 : 128;
    const validPrefix = prefix === undefined || (/^\d+$/.test(prefix) && Number(prefix) <= bits);
    if (entry !== "loopback" && (!family || !validPrefix || extra !== undefined)) {
      problems.push(`MCP_TRUST_PROXY entry "${entry}" must be an IP address, a CIDR range, or "loopback".`);
    }
  }
  if (problems.length || !publicUrl) throw new Error(`HTTP transport is not configured:\n- ${problems.join("\n- ")}`);

  return {
    publicUrl,
    mcpUrl: new URL("/mcp", publicUrl),
    host: env.HOST?.trim() || "127.0.0.1",
    port: Number(env.PORT) || 3000,
    clientId,
    clientSecret,
    ownerPassword,
    trustProxy,
    serviceToken,
  };
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest();
/** Constant-time string comparison. */
const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

// fam identifies one sign-in: every access and refresh token rotated from the same authorization code.
type Signed =
  | { typ: "access"; cid: string; res: string; scp: string[]; fam: string; exp: number }
  | { typ: "refresh"; cid: string; res: string; scp: string[]; fam: string; jti: string; exp: number }
  | {
      typ: "login";
      redirectUri: string;
      codeChallenge: string;
      state?: string;
      scp: string[];
      res: string;
      exp: number;
    };

interface PendingCode {
  challenge: string;
  redirectUri: string;
  resource: string;
  scopes: string[];
  expiresAt: number;
}

const now = () => Math.floor(Date.now() / 1000);
const randomId = () => randomBytes(32).toString("base64url");
// RFC 7636: 43 to 128 characters from the unreserved set.
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
// An S256 code_challenge is base64url without padding; allow the verifier's length range.
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/;

/** Deletes the entries of a map of expiry times (seconds) that have passed. */
function prune<K>(map: Map<K, { expiresAt: number }>) {
  const t = now();
  for (const [key, value] of map) if (value.expiresAt < t) map.delete(key);
}

export class OwnerOAuthProvider implements OAuthServerProvider {
  private readonly key: Buffer;
  private readonly client: OAuthClientInformationFull;
  private readonly codes = new Map<string, PendingCode>();
  /** Refresh tokens already exchanged, by jti. */
  private readonly usedRefreshTokens = new Map<string, { expiresAt: number }>();
  /** Sign-ins whose tokens are revoked because one of their refresh tokens was reused. */
  private readonly revokedFamilies = new Map<string, { expiresAt: number }>();
  /** The token endpoint passes the code_verifier here, so a code is spent even when the verifier is wrong. */
  readonly skipLocalPkceValidation = true;

  constructor(private readonly config: HttpConfig) {
    this.key = createHmac("sha256", config.clientSecret).update(`pebblehost-mcp tokens\0${config.ownerPassword}`).digest();
    this.client = {
      client_id: config.clientId,
      client_secret: config.clientSecret,
      client_name: "Claude",
      redirect_uris: [CLAUDE_CALLBACK, ...LOOPBACK_CALLBACKS],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "client_secret_post",
    };
  }

  get clientsStore() {
    // No registerClient: dynamic client registration is disabled.
    return {
      getClient: async (id: string) => (safeEqual(id, this.config.clientId) ? this.client : undefined),
    };
  }

  sign(payload: Signed): string {
    const body = b64url(JSON.stringify(payload));
    return `${body}.${b64url(createHmac("sha256", this.key).update(body).digest())}`;
  }

  /** Returns the payload of a token this server signed, if it has the expected type and has not expired. */
  verify<T extends Signed["typ"]>(token: string, typ: T): Extract<Signed, { typ: T }> | undefined {
    const [body, sig] = token.split(".");
    if (!body || !sig) return undefined;
    const expected = createHmac("sha256", this.key).update(body).digest();
    const given = Buffer.from(sig, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
    try {
      const payload = JSON.parse(Buffer.from(body, "base64url").toString()) as Signed;
      return payload.typ === typ && payload.exp > now() ? (payload as Extract<Signed, { typ: T }>) : undefined;
    } catch {
      return undefined;
    }
  }

  private checkResource(resource?: URL) {
    if (resource && resource.href.replace(/\/$/, "") !== this.config.mcpUrl.href) {
      throw new InvalidTargetError(`This server only issues tokens for ${this.config.mcpUrl.href}.`);
    }
  }

  private issueTokens(scopes: string[], fam: string): OAuthTokens {
    const base = { cid: this.config.clientId, res: this.config.mcpUrl.href, scp: scopes, fam } as const;
    return {
      access_token: this.sign({ typ: "access", ...base, exp: now() + ACCESS_TOKEN_SECONDS }),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: this.sign({ typ: "refresh", ...base, jti: randomId(), exp: now() + REFRESH_TOKEN_SECONDS }),
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    };
  }

  /** Shows the owner sign-in page. The SDK has already checked the client, redirect URI, and PKCE method. */
  async authorize(_client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    if (!CODE_CHALLENGE.test(params.codeChallenge)) {
      throw new InvalidRequestError("code_challenge must be 43 to 128 base64url characters.");
    }
    this.checkResource(params.resource);
    const login = this.sign({
      typ: "login",
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      scp: params.scopes ?? [],
      res: this.config.mcpUrl.href,
      exp: now() + LOGIN_PAGE_SECONDS,
    });
    sendLoginPage(res, 200, login, new URL(params.redirectUri).host);
  }

  /** Handles the sign-in form: checks the owner password and redirects back to Claude with a code. */
  approve(req: Request, res: Response) {
    res.setHeader("Cache-Control", "no-store");
    const { login, password, action } = (req.body ?? {}) as Record<string, string | undefined>;
    const request = login ? this.verify(login, "login") : undefined;
    if (!request) {
      res.status(400).type("text").send("This sign-in page has expired. Start connecting again from Claude.");
      return;
    }
    const back = new URL(request.redirectUri);
    if (request.state) back.searchParams.set("state", request.state);
    if (action === "deny") {
      const error = new AccessDeniedError("The owner denied access.");
      back.searchParams.set("error", error.errorCode);
      back.searchParams.set("error_description", error.message);
      res.redirect(302, back.href);
      return;
    }
    if (!password || !safeEqual(password, this.config.ownerPassword)) {
      sendLoginPage(res, 401, login!, back.host, "Wrong password.");
      return;
    }
    const code = randomId();
    prune(this.codes);
    this.codes.set(code, {
      challenge: request.codeChallenge,
      redirectUri: request.redirectUri,
      resource: request.res,
      scopes: request.scp,
      expiresAt: now() + CODE_SECONDS,
    });
    back.searchParams.set("code", code);
    res.redirect(302, back.href);
  }

  private pendingCode(code: string): PendingCode {
    const entry = this.codes.get(code);
    if (!entry || entry.expiresAt < now()) {
      this.codes.delete(code);
      throw new InvalidGrantError("Invalid or expired authorization code.");
    }
    return entry;
  }

  async challengeForAuthorizationCode(_client: OAuthClientInformationFull, code: string): Promise<string> {
    return this.pendingCode(code).challenge;
  }

  async exchangeAuthorizationCode(
    _client: OAuthClientInformationFull,
    code: string,
    codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const entry = this.pendingCode(code);
    this.codes.delete(code); // Codes are single-use, including after a failed attempt.
    const computed = codeVerifier && CODE_VERIFIER.test(codeVerifier) ? b64url(sha256(codeVerifier)) : "";
    if (!computed || !safeEqual(computed, entry.challenge)) {
      throw new InvalidGrantError("code_verifier does not match the challenge.");
    }
    if (redirectUri !== undefined && redirectUri !== entry.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request.");
    }
    this.checkResource(resource);
    return this.issueTokens(entry.scopes, randomId());
  }

  async exchangeRefreshToken(
    _client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const payload = this.verify(refreshToken, "refresh");
    if (!payload || payload.cid !== this.config.clientId || this.revokedFamilies.has(payload.fam)) {
      throw new InvalidGrantError("Invalid or expired refresh token.");
    }
    if (this.usedRefreshTokens.has(payload.jti)) {
      // A refresh token was used twice, so it may have been stolen: revoke the whole sign-in.
      this.revokedFamilies.set(payload.fam, { expiresAt: now() + REFRESH_TOKEN_SECONDS });
      throw new InvalidGrantError("Invalid or expired refresh token.");
    }
    this.checkResource(resource);
    prune(this.usedRefreshTokens);
    prune(this.revokedFamilies);
    this.usedRefreshTokens.set(payload.jti, { expiresAt: payload.exp });
    return this.issueTokens(payload.scp, payload.fam);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const payload = this.verify(token, "access");
    if (!payload || payload.cid !== this.config.clientId || this.revokedFamilies.has(payload.fam)) {
      throw new InvalidTokenError("Invalid or expired access token.");
    }
    return { token, clientId: payload.cid, scopes: payload.scp, expiresAt: payload.exp, resource: new URL(payload.res) };
  }
}

/** Decodes application/x-www-form-urlencoded text ("+" is a space), or returns undefined if malformed. */
function formDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

/**
 * Prepares client authentication for the SDK's token endpoint, which reads credentials only from
 * the form body (client_secret_post). This also accepts them as HTTP Basic auth
 * (client_secret_basic), the OAuth default. The SDK compares secrets with !==, so this compares
 * them in constant time first and blanks a wrong one, which the SDK then rejects as invalid_client.
 */
function clientAuth(clientId: string, clientSecret: string) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const body = (req.body ??= {}) as Record<string, unknown>;
    const header = req.headers.authorization;
    if (header?.toLowerCase().startsWith("basic ") && !body.client_secret) {
      const decoded = Buffer.from(header.slice(6), "base64").toString();
      const colon = decoded.indexOf(":");
      if (colon > 0) {
        // RFC 6749 section 2.3.1 form-urlencodes both before Basic encoding. Some clients send them
        // unencoded, so a value that matches exactly as sent is accepted too.
        const [rawId, rawSecret] = [decoded.slice(0, colon), decoded.slice(colon + 1)];
        const id = formDecode(rawId);
        const secret = formDecode(rawSecret);
        body.client_id ??= safeEqual(rawId, clientId) ? rawId : (id ?? rawId);
        body.client_secret =
          (secret !== undefined && safeEqual(secret, clientSecret)) || safeEqual(rawSecret, clientSecret) ? clientSecret : "";
      }
    }
    if (typeof body.client_secret === "string" && !safeEqual(body.client_secret, clientSecret)) body.client_secret = "";
    next();
  };
}

export function createHttpApp(config: HttpConfig, client: PebbleHostClient, vps?: VpsConfig): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // Rate limits key on req.ip. X-Forwarded-For is honored only from the proxies in MCP_TRUST_PROXY
  // (cloudflared); otherwise anyone could pick their own address with the header.
  app.set("trust proxy", config.trustProxy.length ? config.trustProxy : false);

  const provider = new OwnerOAuthProvider(config);
  const metadata = {
    ...createOAuthMetadata({ provider, issuerUrl: config.publicUrl }),
    // Only confidential-client authentication: Claude must present the client secret.
    token_endpoint_auth_methods_supported: ["client_secret_post", "client_secret_basic"],
  };
  // Registered before the SDK router so this metadata wins over the SDK's default.
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json(metadata);
  });
  app.use("/token", express.urlencoded({ extended: false }), clientAuth(config.clientId, config.clientSecret));
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      resourceServerUrl: config.mcpUrl,
      resourceName: "PebbleHost MCP",
    }),
  );

  app.post(
    "/oauth/approve",
    // Only failed sign-ins count toward either limit.
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false }),
    // Also cap failed sign-ins from all addresses together, so many IPs can't guess in parallel.
    // During an attack this can lock the owner out for up to an hour.
    rateLimit({
      windowMs: 60 * 60 * 1000,
      limit: 30,
      keyGenerator: () => "all",
      skipSuccessfulRequests: true,
      standardHeaders: true,
      legacyHeaders: false,
    }),
    express.urlencoded({ extended: false }),
    (req, res) => provider.approve(req, res),
  );

  app.get("/healthz", (_req, res) => {
    res.type("text").send("ok");
  });

  // Accepts the service token, when one is configured, before checking for an OAuth access token.
  const verifier = {
    verifyAccessToken: async (token: string): Promise<AuthInfo> => {
      if (config.serviceToken && safeEqual(token, config.serviceToken)) {
        return { token, clientId: "service-token", scopes: [], expiresAt: now() + 60, resource: config.mcpUrl };
      }
      return provider.verifyAccessToken(token);
    },
  };
  const auth = requireBearerAuth({
    verifier,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.mcpUrl),
    expectedResource: config.mcpUrl,
  });
  app.all("/mcp", auth, express.json({ limit: "8mb" }), async (req, res) => {
    if (req.method !== "POST") {
      // Stateless server: no standalone SSE stream (GET) or sessions (DELETE).
      res.status(405).set("Allow", "POST").json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      });
      return;
    }
    // A fresh server and transport per request keeps no state between requests or restarts.
    // No local file access: the container's files include /proc/self/environ, which holds every secret.
    const server = createMcpServer(client, { localFiles: false, vps });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  app.use(errorHandler);

  return app;
}

/**
 * Answers with a generic error; Express's default handler shows stack traces unless NODE_ENV=production.
 * A 500 logs only the error's name and message: errors can carry request headers (with tokens) or config.
 */
export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  const e = (err ?? {}) as { status?: unknown; name?: unknown; message?: unknown };
  const status = typeof e.status === "number" && e.status >= 400 && e.status < 500 ? e.status : 500;
  if (status === 500) {
    console.error(`Internal error: ${String(e.name ?? "Error")}: ${String(e.message ?? "")}`.slice(0, 500));
  }
  res.status(status).json({ error: status === 500 ? "Internal server error." : "Bad request." });
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function sendLoginPage(res: Response, status: number, login: string, redirectHost: string, error?: string) {
  res
    .status(status)
    .set({
      "Cache-Control": "no-store",
      // No framing, so the page can't be clickjacked; no scripts or outside resources.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
    })
    .type("html")
    .send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer"><title>Connect PebbleHost MCP</title>
<style>
body{font:16px/1.5 system-ui,sans-serif;background:#f4f4f5;color:#18181b;display:grid;place-items:center;min-height:100vh;margin:0}
main{background:#fff;padding:2rem;border-radius:12px;box-shadow:0 1px 3px #0002;max-width:24rem;width:100%}
h1{font-size:1.25rem;margin:0 0 .5rem}input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;margin:.25rem 0 1rem;border:1px solid #d4d4d8;border-radius:6px}
.row{display:flex;gap:.5rem}button{flex:1;padding:.6rem;font-size:1rem;border-radius:6px;border:1px solid #d4d4d8;background:#fff;cursor:pointer}
button[value=approve]{background:#18181b;color:#fff;border-color:#18181b}.error{color:#b91c1c}.host{font-weight:600}
</style></head><body><main>
<h1>Connect PebbleHost MCP</h1>
<p>An app at <span class="host">${escapeHtml(redirectHost)}</span> wants to control your Minecraft server through this connector. Approve only if you started this from Claude.</p>
${error ? `<p class="error">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/approve">
<input type="hidden" name="login" value="${escapeHtml(login)}">
<label for="password">Owner password</label>
<input id="password" name="password" type="password" autocomplete="current-password" autofocus>
<div class="row"><button name="action" value="approve">Approve</button><button name="action" value="deny">Deny</button></div>
</form></main></body></html>`);
}
