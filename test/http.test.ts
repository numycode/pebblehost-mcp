// Runs the Streamable HTTP transport and its OAuth flow end to end, with tools calling a fake PebbleHost panel.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import express from "express";
import { CLAUDE_CALLBACK, createHttpApp, errorHandler, loadHttpConfig } from "../src/http.js";
import { PebbleHostClient } from "../src/pebblehost.js";

const PANEL_KEY = "fake-panel-key";
const CLIENT_ID = "claude-connector";
// Has characters that RFC 6749 Basic auth form-urlencodes: "+", "/", "=", ":", "%", and a space.
const CLIENT_SECRET = `${"s".repeat(32)}+/=: %a`;
const PASSWORD = "correct horse battery";
const SERVICE_TOKEN = "t".repeat(48);

const panel = createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${PANEL_KEY}`) return void res.writeHead(401).end();
  if (req.url === "/api/client/servers/abcd1234/files/contents?file=server.properties") {
    return void res.writeHead(200, { "Content-Type": "text/plain" }).end("motd=KetchupNet\n");
  }
  res.writeHead(404).end();
});
const mcp: Server = createServer();
let base = "";
let app: (base: string, env?: Record<string, string>) => ReturnType<typeof createHttpApp>;
// Everything the server logs while the tests run, checked for secrets at the end.
const logged: string[] = [];

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );

before(async () => {
  const panelUrl = await listen(panel);
  base = await listen(mcp);
  const client = new PebbleHostClient({ apiKey: PANEL_KEY, panelUrl, serverId: "abcd1234", allowAllServers: false });
  app = (url, env = {}) =>
    createHttpApp(
      loadHttpConfig({
        MCP_PUBLIC_URL: url,
        MCP_OAUTH_CLIENT_ID: CLIENT_ID,
        MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
        MCP_OWNER_PASSWORD: PASSWORD,
        ...env,
      }),
      client,
    );
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    console[method] = (...args: unknown[]) => void logged.push(args.map((a) => (a instanceof Error ? `${a.stack}` : typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  }
  mcp.on("request", app(base));
});
after(() => {
  mcp.close();
  panel.close();
});

const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function authorizeUrl(redirectUri = CLAUDE_CALLBACK, codeChallenge = challenge) {
  const url = new URL("/authorize", base);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${base}/mcp`,
  }).toString();
  return url;
}

async function signIn(password: string, headers: Record<string, string> = {}, origin = base) {
  const page = await (await fetch(authorizeUrl())).text();
  const login = /name="login" value="([^"]+)"/.exec(page)![1];
  return fetch(new URL("/oauth/approve", origin), {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams({ login, password, action: "approve" }),
  });
}

async function newCode() {
  return new URL((await signIn(PASSWORD)).headers.get("location")!).searchParams.get("code")!;
}

// application/x-www-form-urlencoded, as RFC 6749 section 2.3.1 requires inside Basic auth.
const formEncode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
const basic = (secret: string) => `Basic ${Buffer.from(`${formEncode(CLIENT_ID)}:${secret}`).toString("base64")}`;

const token = (body: Record<string, string>, basicAuth = true, authorization = basic(formEncode(CLIENT_SECRET))) =>
  fetch(new URL("/token", base), {
    method: "POST",
    headers: basicAuth ? { Authorization: authorization } : {},
    body: new URLSearchParams(body),
  });

test("the MCP endpoint rejects requests without a valid token and points Claude at the OAuth metadata", async () => {
  for (const headers of [{}, { Authorization: "Bearer forged.token" }] as Record<string, string>[]) {
    const res = await fetch(`${base}/mcp`, { method: "POST", headers, body: "{}" });
    assert.equal(res.status, 401);
    assert.match(
      res.headers.get("www-authenticate") ?? "",
      new RegExp(`resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`),
    );
  }

  const resource = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(resource.resource, `${base}/mcp`);
  assert.equal(resource.authorization_servers[0], `${base}/`);

  const server = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.equal(server.registration_endpoint, undefined, "no dynamic client registration");
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
  assert.ok(!server.token_endpoint_auth_methods_supported.includes("none"), "public clients are not accepted");
});

test("only the owner password and the configured client get a token, and a code works once", async () => {
  const other = await fetch(authorizeUrl("https://evil.example/callback"));
  assert.equal(other.status, 400, "unregistered redirect URIs are refused");

  const wrong = await signIn("not the password");
  assert.equal(wrong.status, 401);
  assert.equal(wrong.headers.get("location"), null);

  const ok = await signIn(PASSWORD);
  assert.equal(ok.status, 302);
  const location = new URL(ok.headers.get("location")!);
  assert.equal(`${location.origin}${location.pathname}`, CLAUDE_CALLBACK);
  assert.equal(location.searchParams.get("state"), "xyz");
  const code = location.searchParams.get("code")!;
  const exchange = { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK };

  const badSecret = await fetch(new URL("/token", base), {
    method: "POST",
    body: new URLSearchParams({ ...exchange, client_id: CLIENT_ID, client_secret: "wrong" }),
  });
  assert.equal((await badSecret.json()).error, "invalid_client");
  const malformedBasic = await fetch(new URL("/token", base), {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:%E0%A4%A`).toString("base64")}` },
    body: new URLSearchParams(exchange),
  });
  assert.equal(malformedBasic.status, 400);
  assert.equal((await malformedBasic.json()).error, "invalid_client");

  const tokens = await (await token(exchange)).json();
  assert.equal(tokens.token_type, "Bearer");
  assert.ok(tokens.access_token && tokens.refresh_token);

  const reused = await token(exchange);
  assert.equal((await reused.json()).error, "invalid_grant");

  // A wrong code_verifier spends the code, so the right one can't be tried after it.
  const guessed = { ...exchange, code: await newCode() };
  assert.equal((await (await token({ ...guessed, code_verifier: "x".repeat(64) })).json()).error, "invalid_grant");
  assert.equal((await (await token(guessed)).json()).error, "invalid_grant");
});

test("the sign-in page can't be framed and runs no scripts", async () => {
  const res = await fetch(authorizeUrl());
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-frame-options"), "DENY");
  assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
  assert.match(res.headers.get("content-security-policy") ?? "", /default-src 'none'/);
});

test("a refresh token works once, and reusing it revokes that sign-in's tokens", async () => {
  const exchange = { grant_type: "authorization_code", code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK };
  const first = await (await token({ ...exchange, code: await newCode() })).json();
  const other = await (await token({ ...exchange, code: await newCode() })).json();
  const second = await (await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).json();
  assert.ok(second.access_token);
  const call = (accessToken: string) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  assert.equal((await call(second.access_token)).status, 200);

  const replay = await token({ grant_type: "refresh_token", refresh_token: first.refresh_token });
  assert.equal((await replay.json()).error, "invalid_grant");
  assert.equal((await call(second.access_token)).status, 401, "the rotated access token is revoked");
  const afterReplay = await token({ grant_type: "refresh_token", refresh_token: second.refresh_token });
  assert.equal((await afterReplay.json()).error, "invalid_grant", "the rotated refresh token is revoked");

  assert.equal((await call(other.access_token)).status, 200, "another sign-in is unaffected");
  assert.ok((await (await token({ grant_type: "refresh_token", refresh_token: other.refresh_token })).json()).access_token);
});

test("an access token from the flow runs PebbleHost tools over Streamable HTTP, and refresh works", async () => {
  const location = new URL((await signIn(PASSWORD)).headers.get("location")!);
  const code = location.searchParams.get("code")!;
  // client_secret_post this time.
  const first = await (
    await token(
      { grant_type: "authorization_code", code, code_verifier: verifier, client_id: CLIENT_ID, client_secret: CLIENT_SECRET },
      false,
    )
  ).json();
  const refreshed = await (await token({ grant_type: "refresh_token", refresh_token: first.refresh_token })).json();
  assert.ok(refreshed.access_token);
  assert.equal((await (await token({ grant_type: "refresh_token", refresh_token: first.access_token })).json()).error, "invalid_grant", "an access token is not a refresh token");

  const tampered = refreshed.access_token.replace(/^./, (c: string) => (c === "e" ? "f" : "e"));
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${tampered}` } })).status, 401);

  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${refreshed.access_token}` } },
    }),
  );
  const { tools } = await client.listTools();
  assert.equal(tools.length, 40, "38 plus config_get and config_set");
  assert.ok(!tools.some((t) => t.name === "upload_local_file"), "remote clients can't read files on this machine");
  const result = await client.callTool({ name: "read_file", arguments: { path: "server.properties" } });
  assert.deepEqual(result.content, [{ type: "text", text: "motd=KetchupNet\n" }]);
  await client.close();
});

test("MCP_SERVICE_TOKEN must be long and differ from the other secrets", () => {
  const env = { MCP_PUBLIC_URL: "https://mcp.example.com", MCP_OAUTH_CLIENT_ID: CLIENT_ID, MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET, MCP_OWNER_PASSWORD: PASSWORD };
  assert.equal(loadHttpConfig(env).serviceToken, undefined);
  assert.equal(loadHttpConfig({ ...env, MCP_SERVICE_TOKEN: "  " }).serviceToken, undefined, "blank means unset");
  assert.equal(loadHttpConfig({ ...env, MCP_SERVICE_TOKEN: SERVICE_TOKEN }).serviceToken, SERVICE_TOKEN);
  assert.throws(() => loadHttpConfig({ ...env, MCP_SERVICE_TOKEN: "short" }), /at least 32/);
  assert.throws(() => loadHttpConfig({ ...env, MCP_SERVICE_TOKEN: `${"a".repeat(20)} ${"b".repeat(20)}` }), /whitespace/);
  assert.throws(() => loadHttpConfig({ ...env, MCP_OAUTH_CLIENT_SECRET: SERVICE_TOKEN, MCP_SERVICE_TOKEN: SERVICE_TOKEN }), /must differ/);
  assert.throws(() => loadHttpConfig({ ...env, MCP_OWNER_PASSWORD: SERVICE_TOKEN, MCP_SERVICE_TOKEN: SERVICE_TOKEN }), /must differ/);
});

test("a configured service token runs tools, and is refused when it's wrong or unset", async () => {
  const server = createServer();
  const origin = await listen(server);
  server.on("request", app(origin, { MCP_SERVICE_TOKEN: SERVICE_TOKEN }));
  try {
    const call = (origin_: string, bearer: string) =>
      fetch(`${origin_}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${bearer}` }, body: "{}" });
    assert.equal((await call(origin, `${SERVICE_TOKEN}x`)).status, 401, "a wrong token is refused");
    assert.equal((await call(base, SERVICE_TOKEN)).status, 401, "a server without MCP_SERVICE_TOKEN refuses it");

    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${SERVICE_TOKEN}` } },
      }),
    );
    const result = await client.callTool({ name: "read_file", arguments: { path: "server.properties" } });
    assert.deepEqual(result.content, [{ type: "text", text: "motd=KetchupNet\n" }]);
    await client.close();
  } finally {
    server.close();
  }
});

test("Basic client auth is form-urlencoded per RFC 6749, and an unencoded secret also works", async () => {
  const exchange = { grant_type: "authorization_code", code_verifier: verifier, redirect_uri: CLAUDE_CALLBACK };
  assert.match(formEncode(CLIENT_SECRET), /\+%25a$/, "the encoded secret has a space as +");
  for (const authorization of [basic(formEncode(CLIENT_SECRET)), basic(encodeURIComponent(CLIENT_SECRET)), basic(CLIENT_SECRET)]) {
    const res = await token({ ...exchange, code: await newCode() }, true, authorization);
    assert.ok((await res.json()).access_token, authorization);
  }
  // "+" left unencoded decodes to a space, so this secret is wrong both decoded and as sent.
  const wrong = await token({ ...exchange, code: "unused" }, true, basic(formEncode(CLIENT_SECRET).replace("%2B", "+")));
  assert.equal((await wrong.json()).error, "invalid_client");
});

test("/authorize refuses a code_challenge that is not 43 to 128 base64url characters", async () => {
  for (const bad of ["short", "a".repeat(42), "a".repeat(129), `${"a".repeat(42)}=`, `${"a".repeat(42)}+`, `${"a".repeat(42)}/`]) {
    const res = await fetch(authorizeUrl(CLAUDE_CALLBACK, bad), { redirect: "manual" });
    assert.equal(res.status, 302, bad);
    const location = new URL(res.headers.get("location")!);
    assert.equal(`${location.origin}${location.pathname}`, CLAUDE_CALLBACK);
    assert.equal(location.searchParams.get("error"), "invalid_request", bad);
    assert.equal(location.searchParams.get("state"), "xyz");
  }
  assert.equal((await fetch(authorizeUrl(CLAUDE_CALLBACK, "a".repeat(128)))).status, 200);
});

test("MCP_TRUST_PROXY accepts only IPs, CIDR ranges, and loopback", () => {
  const env = { MCP_PUBLIC_URL: "https://mcp.example.com", MCP_OAUTH_CLIENT_ID: CLIENT_ID, MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET, MCP_OWNER_PASSWORD: PASSWORD };
  assert.deepEqual(loadHttpConfig(env).trustProxy, []);
  assert.deepEqual(loadHttpConfig({ ...env, MCP_TRUST_PROXY: "172.30.0.2, 10.0.0.0/8,loopback,fd00::/8" }).trustProxy, [
    "172.30.0.2",
    "10.0.0.0/8",
    "loopback",
    "fd00::/8",
  ]);
  for (const bad of ["true", "1", "uniquelocal", "10.0.0.0/33", "cloudflared", "10.0.0.1/8/1"]) {
    assert.throws(() => loadHttpConfig({ ...env, MCP_TRUST_PROXY: bad }), /MCP_TRUST_PROXY/, bad);
  }
});

test("X-Forwarded-For is ignored unless MCP_TRUST_PROXY names the proxy", async () => {
  const server = createServer();
  const origin = await listen(server);
  server.on("request", app(origin));
  try {
    for (let i = 0; i < 10; i++) {
      assert.equal((await signIn("wrong password", { "X-Forwarded-For": `203.0.113.${i}` }, origin)).status, 401);
    }
    const res = await signIn(PASSWORD, { "X-Forwarded-For": "198.51.100.7" }, origin);
    assert.equal(res.status, 429, "a forged address doesn't get a fresh per-address limit");
  } finally {
    server.close();
  }
});

test("a 500 logs only the error's name and message, and answers generically", async () => {
  const errorApp = express();
  errorApp.get("/boom", () => {
    throw Object.assign(new TypeError("token store unavailable"), {
      headers: { authorization: `Bearer ${CLIENT_SECRET}` },
      config: { clientSecret: CLIENT_SECRET, ownerPassword: PASSWORD, apiKey: PANEL_KEY },
    });
  });
  errorApp.use(errorHandler);
  const server = createServer(errorApp);
  const origin = await listen(server);
  try {
    const before = logged.length;
    const res = await fetch(`${origin}/boom`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { error: "Internal server error." });
    assert.deepEqual(logged.slice(before), ["Internal error: TypeError: token store unavailable"]);
  } finally {
    server.close();
  }
});

test("failed sign-ins are capped across all addresses, not only per address", async () => {
  // A separate app, so its limit doesn't lock out the other tests. It trusts the test's
  // X-Forwarded-For, as it would cloudflared's, so each attempt comes from another address.
  const server = createServer();
  const origin = await listen(server);
  server.on("request", app(origin, { MCP_TRUST_PROXY: "127.0.0.1" }));
  try {
    for (let i = 0; i < 30; i++) {
      const res = await signIn("wrong password", { "X-Forwarded-For": `203.0.113.${i}` }, origin);
      assert.equal(res.status, 401);
    }
    const blocked = await signIn(PASSWORD, { "X-Forwarded-For": "198.51.100.7" }, origin);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("location"), null);
  } finally {
    server.close();
  }
});

test("no secret or token appears in anything the server logged", () => {
  const all = logged.join("\n");
  assert.ok(logged.length > 0, "the 500 test logged something");
  for (const secret of [CLIENT_SECRET, PASSWORD, PANEL_KEY, SERVICE_TOKEN, formEncode(CLIENT_SECRET)]) assert.ok(!all.includes(secret));
  assert.ok(!/Bearer|eyJ/.test(all), "no Authorization header or signed token");
});
