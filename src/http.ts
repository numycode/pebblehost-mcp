// Streamable HTTP transport with a single-owner OAuth 2.1 authorization server, for claude.ai custom connectors.
//
// Claude signs in with one pre-configured confidential OAuth client (MCP_OAUTH_CLIENT_ID and
// MCP_OAUTH_CLIENT_SECRET, entered in claude.ai as "Use your own OAuth client"). There is no
// dynamic client registration. The authorization page asks for the owner password
// (MCP_OWNER_PASSWORD) before it issues a code. Tokens are HMAC-signed and stateless, so they
// survive restarts; changing the client secret or the owner password revokes all of them.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  AccessDeniedError,
  InvalidGrantError,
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
import express, { type NextFunction, type Request, type Response } from "express";
import { rateLimit } from "express-rate-limit";
import type { PebbleHostClient } from "./pebblehost.js";
import { createMcpServer } from "./server.js";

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
  if (problems.length || !publicUrl) throw new Error(`HTTP transport is not configured:\n- ${problems.join("\n- ")}`);

  return {
    publicUrl,
    mcpUrl: new URL("/mcp", publicUrl),
    host: env.HOST?.trim() || "127.0.0.1",
    port: Number(env.PORT) || 3000,
    clientId,
    clientSecret,
    ownerPassword,
  };
}

const b64url = (data: Buffer | string) => Buffer.from(data).toString("base64url");
const sha256 = (value: string) => createHash("sha256").update(value).digest();
/** Constant-time string comparison. */
const safeEqual = (a: string, b: string) => timingSafeEqual(sha256(a), sha256(b));

type Signed =
  | { typ: "access"; cid: string; res: string; scp: string[]; exp: number }
  | { typ: "refresh"; cid: string; res: string; scp: string[]; exp: number }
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

export class OwnerOAuthProvider implements OAuthServerProvider {
  private readonly key: Buffer;
  private readonly client: OAuthClientInformationFull;
  private readonly codes = new Map<string, PendingCode>();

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

  private issueTokens(scopes: string[]): OAuthTokens {
    const base = { cid: this.config.clientId, res: this.config.mcpUrl.href, scp: scopes } as const;
    return {
      access_token: this.sign({ typ: "access", ...base, exp: now() + ACCESS_TOKEN_SECONDS }),
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_SECONDS,
      refresh_token: this.sign({ typ: "refresh", ...base, exp: now() + REFRESH_TOKEN_SECONDS }),
      ...(scopes.length ? { scope: scopes.join(" ") } : {}),
    };
  }

  /** Shows the owner sign-in page. The SDK has already checked the client, redirect URI, and PKCE method. */
  async authorize(_client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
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
    res.status(200).type("html").send(loginPage(login, new URL(params.redirectUri).host));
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
      res.status(401).type("html").send(loginPage(login!, back.host, "Wrong password."));
      return;
    }
    const code = randomBytes(32).toString("base64url");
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
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const entry = this.pendingCode(code);
    this.codes.delete(code); // Codes are single-use.
    if (redirectUri !== undefined && redirectUri !== entry.redirectUri) {
      throw new InvalidGrantError("redirect_uri does not match the authorization request.");
    }
    this.checkResource(resource);
    return this.issueTokens(entry.scopes);
  }

  async exchangeRefreshToken(
    _client: OAuthClientInformationFull,
    refreshToken: string,
    _scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const payload = this.verify(refreshToken, "refresh");
    if (!payload || payload.cid !== this.config.clientId) throw new InvalidGrantError("Invalid or expired refresh token.");
    this.checkResource(resource);
    return this.issueTokens(payload.scp);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const payload = this.verify(token, "access");
    if (!payload || payload.cid !== this.config.clientId) throw new InvalidTokenError("Invalid or expired access token.");
    return { token, clientId: payload.cid, scopes: payload.scp, expiresAt: payload.exp, resource: new URL(payload.res) };
  }
}

/**
 * The SDK's token endpoint reads client credentials only from the form body (client_secret_post).
 * This also accepts them as HTTP Basic auth (client_secret_basic), the OAuth default.
 */
function basicClientAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (header?.toLowerCase().startsWith("basic ") && req.body && !req.body.client_secret) {
    const decoded = Buffer.from(header.slice(6), "base64").toString();
    const colon = decoded.indexOf(":");
    if (colon > 0) {
      req.body.client_id ??= decodeURIComponent(decoded.slice(0, colon));
      req.body.client_secret = decodeURIComponent(decoded.slice(colon + 1));
    }
  }
  next();
}

export function createHttpApp(config: HttpConfig, client: PebbleHostClient): express.Express {
  const app = express();
  app.disable("x-powered-by");
  // cloudflared runs on the same machine or the Docker network, so trust its X-Forwarded-For for rate limiting.
  app.set("trust proxy", "loopback, uniquelocal");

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
  app.use("/token", express.urlencoded({ extended: false }), basicClientAuth);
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
    rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false }),
    express.urlencoded({ extended: false }),
    (req, res) => provider.approve(req, res),
  );

  app.get("/healthz", (_req, res) => {
    res.type("text").send("ok");
  });

  const auth = requireBearerAuth({
    verifier: provider,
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
    const server = createMcpServer(client);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });

  return app;
}

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function loginPage(login: string, redirectHost: string, error?: string): string {
  return `<!doctype html>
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
</form></main></body></html>`;
}
