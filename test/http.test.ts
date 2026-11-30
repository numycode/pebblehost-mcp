// Runs the Streamable HTTP transport and its OAuth flow end to end, with tools calling a fake PebbleHost panel.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CLAUDE_CALLBACK, createHttpApp, loadHttpConfig } from "../src/http.js";
import { PebbleHostClient } from "../src/pebblehost.js";

const PANEL_KEY = "fake-panel-key";
const CLIENT_ID = "claude-connector";
const CLIENT_SECRET = "s".repeat(40);
const PASSWORD = "correct horse battery";

const panel = createServer((req, res) => {
  if (req.headers.authorization !== `Bearer ${PANEL_KEY}`) return void res.writeHead(401).end();
  if (req.url === "/api/client/servers/abcd1234/files/contents?file=server.properties") {
    return void res.writeHead(200, { "Content-Type": "text/plain" }).end("motd=KetchupNet\n");
  }
  res.writeHead(404).end();
});
const mcp: Server = createServer();
let base = "";

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)),
  );

before(async () => {
  const panelUrl = await listen(panel);
  base = await listen(mcp);
  const config = loadHttpConfig({
    MCP_PUBLIC_URL: base,
    MCP_OAUTH_CLIENT_ID: CLIENT_ID,
    MCP_OAUTH_CLIENT_SECRET: CLIENT_SECRET,
    MCP_OWNER_PASSWORD: PASSWORD,
  });
  const client = new PebbleHostClient({ apiKey: PANEL_KEY, panelUrl, serverId: "abcd1234", allowAllServers: false });
  mcp.on("request", createHttpApp(config, client));
});
after(() => {
  mcp.close();
  panel.close();
});

const verifier = "v".repeat(64);
const challenge = createHash("sha256").update(verifier).digest("base64url");

function authorizeUrl(redirectUri = CLAUDE_CALLBACK) {
  const url = new URL("/authorize", base);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: `${base}/mcp`,
  }).toString();
  return url;
}

async function signIn(password: string) {
  const page = await (await fetch(authorizeUrl())).text();
  const login = /name="login" value="([^"]+)"/.exec(page)![1];
  return fetch(new URL("/oauth/approve", base), {
    method: "POST",
    redirect: "manual",
    body: new URLSearchParams({ login, password, action: "approve" }),
  });
}

const token = (body: Record<string, string>, basicAuth = true) =>
  fetch(new URL("/token", base), {
    method: "POST",
    headers: basicAuth
      ? { Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64")}` }
      : {},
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
  const badVerifier = await token({ ...exchange, code_verifier: "x".repeat(64) });
  assert.equal((await badVerifier.json()).error, "invalid_grant");

  const tokens = await (await token(exchange)).json();
  assert.equal(tokens.token_type, "Bearer");
  assert.ok(tokens.access_token && tokens.refresh_token);

  const reused = await token(exchange);
  assert.equal((await reused.json()).error, "invalid_grant");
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
  assert.equal(tools.length, 32);
  const result = await client.callTool({ name: "read_file", arguments: { path: "server.properties" } });
  assert.deepEqual(result.content, [{ type: "text", text: "motd=KetchupNet\n" }]);
  await client.close();
});
