// config_get and config_set against a fake panel file API, using AuthMe's default config with fake secrets.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CONFIG_POLICIES, verifyChange } from "../src/config-policy.js";
import { isConfigSecretKey, isProtectedPath, isSecretKey, isSecretPath } from "../src/guard.js";
import { loadConfig, PebbleHostClient } from "../src/pebblehost.js";
import { createMcpServer } from "../src/server.js";

// Compiled to dist/test/, so the fixture is two folders up in the source tree.
const FIXTURE = readFileSync(new URL("../../test/fixtures/authme-config.yml", import.meta.url), "utf8");
const AUTHME = "plugins/AuthMe/config.yml";
const FAKE_SECRETS = [
  "TEST-LICENSE-DO-NOT-USE",
  "TEST-CLIENT-ID-DO-NOT-USE",
  "test-user-do-not-use",
  "TEST-DB-PASSWORD-DO-NOT-USE",
  "test-account@example.invalid",
  "TEST-MAIL-PASSWORD-DO-NOT-USE",
  "test-address@example.invalid",
  "TEST-OAUTH-TOKEN-DO-NOT-USE",
  "TEST-PROXY-SECRET-DO-NOT-USE",
];
const KEY = "test-key";
const ID = "5f1680e2";

const files = new Map<string, string>();
// Every request the fake panel got, in order.
const requests: Array<{ method: string; action: string; file: string }> = [];
// Writes to paths starting with one of these fail with HTTP 500.
const failWrites: string[] = [];
// Called before a file is served, with how many times that path has been read.
let onRead: ((file: string, count: number) => void) | undefined;
// Lets a test change what a write stores.
let onWrite: ((file: string, content: string) => string) | undefined;
const reads = new Map<string, number>();

const http = createServer(async (req, res) => {
  const json = (status: number, body?: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, {});
  const url = new URL(req.url ?? "", "http://x");
  const action = url.pathname.replace(`/api/client/servers/${ID}/files/`, "");
  const file = url.searchParams.get("file") ?? url.searchParams.get("file_path") ?? "";
  requests.push({ method: req.method ?? "", action, file });
  if (action === "contents") {
    const count = (reads.get(file) ?? 0) + 1;
    reads.set(file, count);
    onRead?.(file, count);
    const content = files.get(file);
    if (content === undefined) return json(404, { errors: [{ code: "NotFound", detail: "File not found." }] });
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end(content);
  }
  if (action === "write") {
    if (failWrites.some((p) => file.startsWith(p))) return json(500, { errors: [{ code: "Error", detail: "disk full" }] });
    const content = await body(req);
    files.set(file, onWrite ? onWrite(file, content) : content);
    return json(204);
  }
  json(204);
});

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString()));
  });
}

let client: PebbleHostClient;
let panelUrl = "";
before(async () => {
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  panelUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  client = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: ID, allowAllServers: false });
});
after(() => http.close());
beforeEach(() => {
  files.clear();
  files.set(AUTHME, FIXTURE);
  requests.length = 0;
  failWrites.length = 0;
  reads.clear();
  onRead = undefined;
  onWrite = undefined;
});

const writes = () => requests.filter((r) => r.method === "POST" && r.action === "write");
const snapshots = () => [...files.keys()].filter((f) => f.startsWith("mcp-config-snapshots/"));

async function connect(c = client) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(c).connect(serverSide);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(clientSide);
  return mcp;
}
const out = (r: unknown) => ((r as { content: Array<{ text: string }> }).content)[0].text;

test("the old secret-key rule misses AuthMe's licenseKey; the config rule catches it and the other secret names", () => {
  assert.equal(isSecretKey("licenseKey"), false, "the line redaction rule does not see licenseKey");
  for (const key of ["licenseKey", "clientId", "client_id", "client-id", "mySQLUsername", "user_name", "mailAccount", "mailAddress", "mail-address", "mySQLPassword", "proxySharedSecret", "emailOauth2Token", "apiKey", "LICENCE", "totpKey"]) {
    assert.ok(isConfigSecretKey(key), key);
  }
  for (const key of ["enabled", "timeout", "maxRegPerIp", "serverName", "allowCommands", "keyboard", "monkeys", "useAutoPurge"]) {
    assert.ok(!isConfigSecretKey(key), key);
  }
});

test("config_get returns the config with every secret masked and never returns a raw secret", async () => {
  const mcp = await connect();
  const whole = out(await mcp.callTool({ name: "config_get", arguments: { path: AUTHME } }));
  for (const secret of FAKE_SECRETS) assert.ok(!whole.includes(secret), secret);
  // Quoted, since a bare [redacted] would be a YAML list.
  for (const key of ["licenseKey", "clientId", "mySQLUsername", "mySQLPassword", "mailAccount", "mailPassword", "mailAddress", "proxySharedSecret", "emailOauth2Token"]) {
    assert.match(whole, new RegExp(`\\n *${key}: "\\[redacted\\]"\\n`), key);
  }
  assert.ok(!whole.includes("# The MaxMind"), "comments are left out");
  assert.match(whole, /serverName: Your Minecraft Server/);

  // A section, read case-insensitively by path, comes from the real file name.
  const geo = out(await mcp.callTool({ name: "config_get", arguments: { path: "PLUGINS/authme/CONFIG.YML", key: "Protection.geoIpDatabase" } }));
  assert.match(geo, /^# plugins\/AuthMe\/config\.yml at Protection\.geoIpDatabase/);
  assert.match(geo, /enabled: true\n/);
  assert.match(geo, /licenseKey: "\[redacted\]"/);
  assert.ok(!FAKE_SECRETS.some((s) => geo.includes(s)));
  // Asking for a secret directly still gets the mask.
  const one = out(await mcp.callTool({ name: "config_get", arguments: { path: AUTHME, key: "Protection.geoIpDatabase.licenseKey" } }));
  assert.ok(!one.includes("TEST-LICENSE"), one);
  assert.match(one, /\[redacted\]/);
  const missing = await mcp.callTool({ name: "config_get", arguments: { path: AUTHME, key: "settings.nope" } });
  assert.equal(missing.isError, true);
  assert.equal(writes().length, 0);
  await mcp.close();
});

test("config_set changes allowed values in place, keeps every other byte, snapshots first, and returns old and new values", async () => {
  const mcp = await connect();
  const cases: Array<[string, string, string, string]> = [
    ["settings.sessions.enabled", "true", "        enabled: false\n        # After how many minutes should a session expire?", "        enabled: true\n        # After how many minutes should a session expire?"],
    ["settings.restrictions.maxRegPerIp", "3", "        maxRegPerIp: 1\n", "        maxRegPerIp: 3\n"],
    ["settings.serverName", JSON.stringify("Lobby: it's #1"), "    serverName: Your Minecraft Server\n", "    serverName: 'Lobby: it''s #1'\n"],
    ["settings.unrestrictions.UnrestrictedName", JSON.stringify(["npc1", "npc 2"]), "        UnrestrictedName: []\n", "        UnrestrictedName: [npc1, npc 2]\n"],
    ["settings.restrictions.allowCommands", JSON.stringify(["/login", "/register", "yes"]), "        allowCommands: \n        - /login\n        - /log\n        - /l\n        - /register\n        - /reg\n        - /email\n        - /captcha\n        - /2fa\n        - /totp\n", "        allowCommands: \n        - /login\n        - /register\n        - 'yes'\n"],
    ["Security.captcha.maxLoginTry", "7", "        maxLoginTry: 5\n", "        maxLoginTry: 7\n"],
    ["GroupOptions.registeredPlayerGroup", JSON.stringify("NotLogged"), "    registeredPlayerGroup: ''\n", "    registeredPlayerGroup: 'NotLogged'\n"],
  ];
  for (const [key, value, before, afterText] of cases) {
    files.set(AUTHME, FIXTURE);
    requests.length = 0;
    for (const s of snapshots()) files.delete(s);
    assert.equal(FIXTURE.split(before).length, 2, `the fixture has ${JSON.stringify(before)} once`);
    const result = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value } });
    assert.equal(result.isError, undefined, `${key}: ${out(result)}`);
    assert.equal(files.get(AUTHME), FIXTURE.replace(before, afterText), key);
    const reply = JSON.parse(out(result));
    assert.deepEqual(reply.new_value, JSON.parse(value), key);
    assert.equal(reply.path, AUTHME);
    assert.match(reply.snapshot, /^mcp-config-snapshots\/plugins__AuthMe__config\.yml\.\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z\.yml$/);
    assert.match(reply.note, /authme reload/);
    // The snapshot is written first, holds the exact original, and the config is written once after it.
    const w = writes();
    assert.deepEqual(w.map((r) => r.file), [reply.snapshot, AUTHME], key);
    assert.equal(files.get(reply.snapshot), FIXTURE);
    const order = requests.map((r) => `${r.action} ${r.file}`);
    assert.ok(order.indexOf(`contents ${reply.snapshot}`) > order.indexOf(`write ${reply.snapshot}`), "the snapshot is read back");
    assert.ok(order.indexOf(`write ${AUTHME}`) > order.indexOf(`contents ${reply.snapshot}`), "before the config is written");
    assert.equal(order.at(-1), `contents ${AUTHME}`, "and the result is read back");
  }

  // Undo is another config_set with the old value, back to the identical file.
  files.set(AUTHME, FIXTURE);
  const set = JSON.parse(out(await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key: "settings.sessions.enabled", value: "true" } })));
  assert.equal(set.old_value, false);
  await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key: "settings.sessions.enabled", value: JSON.stringify(set.old_value) } });
  assert.equal(files.get(AUTHME), FIXTURE);
  await mcp.close();
});

test("config_set refuses secrets, passwordHash, keys outside the allowlist, new keys, sections, wrong types, and unsafe strings", async () => {
  const mcp = await connect();
  const refused: Array<[string, string, RegExp]> = [
    ["Protection.geoIpDatabase.licenseKey", JSON.stringify("x"), /secret/],
    ["Protection.geoIpDatabase.clientId", JSON.stringify("x"), /secret/],
    ["DataSource.mySQLPassword", JSON.stringify("x"), /secret/],
    ["DataSource.mySQLUsername", JSON.stringify("x"), /secret/],
    ["Email.mailPassword", JSON.stringify("x"), /secret/],
    ["Email.mailAccount", JSON.stringify("x"), /secret/],
    ["Email.mailAddress", JSON.stringify("x"), /secret/],
    ["Hooks.proxySharedSecret", JSON.stringify("x"), /secret/],
    ["settings.security.passwordHash", JSON.stringify("MD5"), /Refused/],
    ["settings.security.legacyHashes", JSON.stringify(["MD5"]), /not writable/],
    ["DataSource.backend", JSON.stringify("MYSQL"), /not writable/],
    ["Email.mailPort", "25", /not writable/],
    ["Hooks.useEssentialsMotd", "true", /not writable/],
    ["ExternalBoardOptions.bCryptLog2Round", "4", /not writable/],
    ["BackupSystem.ActivateBackup", "true", /not writable/],
    ["SETTINGS.sessions.enabled", "true", /not writable/],
    ["settings.sessions.brandNew", "true", /does not exist/],
    ["Purge.newSection.x", "1", /does not exist/],
    ["settings.sessions", JSON.stringify({ enabled: true }), /section/],
    ["settings.sessions.enabled", JSON.stringify("true"), /boolean/],
    ["settings.sessions.enabled", "1", /boolean/],
    ["settings.restrictions.maxRegPerIp", "1.5", /whole number/],
    ["settings.restrictions.maxRegPerIp", JSON.stringify("3"), /whole number/],
    ["settings.serverName", "5", /string/],
    ["settings.serverName", JSON.stringify(["a"]), /string/],
    ["settings.serverName", "null", /string/],
    ["settings.serverName", JSON.stringify("two\nlines"), /one line/],
    ["settings.serverName", JSON.stringify("tab\there"), /control characters/],
    ["settings.serverName", JSON.stringify("bell\u0007"), /control characters/],
    ["settings.serverName", JSON.stringify("sep\u2028x"), /one line/],
    ["settings.serverName", JSON.stringify("x".repeat(501)), /at most 500/],
    ["settings.restrictions.allowCommands", JSON.stringify("/login"), /array/],
    ["settings.restrictions.allowCommands", JSON.stringify(["/login", 5]), /each item/],
    ["settings.restrictions.allowCommands", JSON.stringify(["/login\n- /op"]), /one line/],
    ["settings.restrictions.allowCommands", JSON.stringify([["/login"]]), /each item/],
    ["settings.restrictions.allowCommands.0", JSON.stringify("/x"), /does not exist/],
    ["settings..enabled", "true", /Invalid key/],
    ["settings.sessions.enabled ", "true", /Invalid key/],
  ];
  for (const [key, value, error] of refused) {
    const result = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value } });
    assert.equal(result.isError, true, `${key}=${value} was not refused`);
    assert.match(out(result), error, `${key}=${value}: ${out(result)}`);
    for (const secret of FAKE_SECRETS) assert.ok(!out(result).includes(secret), `${key} leaked ${secret}`);
  }
  const bad = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key: "settings.serverName", value: "not json" } });
  assert.match(out(bad), /must be JSON/);
  assert.equal(writes().length, 0, "nothing was written");
  assert.equal(files.get(AUTHME), FIXTURE);
  await mcp.close();
});

test("the six name-rule exemptions are shown and writable only while they hold a boolean or whole number", async () => {
  const policy = CONFIG_POLICIES[0];
  const exempt: Array<[string, unknown, unknown, string]> = [
    ["settings.restrictions.kickOnWrongPassword", true, false, "        kickOnWrongPassword: true\n"],
    ["settings.restrictions.displayOtherAccounts", true, false, "        displayOtherAccounts: true\n"],
    ["settings.registration.dialog.showForgotPasswordButton", true, false, "            showForgotPasswordButton: true\n"],
    ["settings.security.minPasswordLength", 5, 8, "        minPasswordLength: 5\n"],
    ["settings.security.passwordMaxLength", 30, 64, "        passwordMaxLength: 30\n"],
    ["Security.recoveryCode.passwordChangeTimeout", 2, 10, "        passwordChangeTimeout: 2\n"],
  ];
  assert.deepEqual([...policy.nameRuleExemptions].sort(), exempt.map(([k]) => k).sort(), "exactly these six");
  for (const k of policy.nameRuleExemptions) {
    assert.ok(!policy.secrets.includes(k) && !policy.notWritable.includes(k), k);
    assert.ok(isConfigSecretKey(k.split(".").at(-1)!), `${k} needs the exemption`);
  }
  const mcp = await connect();
  for (const [key, old, next, line] of exempt) {
    files.set(AUTHME, FIXTURE);
    assert.equal(FIXTURE.split(line).length, 2, line);
    const shown = out(await mcp.callTool({ name: "config_get", arguments: { path: AUTHME, key } }));
    assert.match(shown, new RegExp(`\\n${String(old)}\\n$`), `${key} shown: ${shown}`);
    const whole = out(await mcp.callTool({ name: "config_get", arguments: { path: AUTHME } }));
    assert.ok(whole.includes(`${key.split(".").at(-1)}: ${old}\n`), `${key} unmasked in the whole file`);

    // A type change is refused.
    const wrong = typeof old === "boolean" ? JSON.stringify("yes") : "true";
    const bad = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value: wrong } });
    assert.equal(bad.isError, true, `${key}=${wrong}`);
    assert.doesNotMatch(out(bad), /secret/, key);
    if (typeof old === "number") {
      const half = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value: "2.5" } });
      assert.match(out(half), /whole number/, key);
    }
    assert.equal(files.get(AUTHME), FIXTURE);

    const set = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value: JSON.stringify(next) } });
    assert.equal(set.isError, undefined, `${key}: ${out(set)}`);
    assert.equal(files.get(AUTHME), FIXTURE.replace(line, line.replace(String(old), String(next))), key);
    assert.deepEqual(JSON.parse(out(set)).old_value, old);

    // With a string, a list, null, or a float in the file, the same path is secret again.
    for (const other of ["'hunter2-old'", "[a, b]", "", "5.0"]) {
      const content = FIXTURE.replace(line, line.replace(` ${String(old)}\n`, other ? ` ${other}\n` : "\n"));
      assert.notEqual(content, FIXTURE);
      files.set(AUTHME, content);
      const got = out(await mcp.callTool({ name: "config_get", arguments: { path: AUTHME, key } }));
      assert.match(got, /\[redacted\]/, `${key} with ${other}`);
      assert.ok(!got.includes("hunter2-old"));
      const refused = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value: JSON.stringify(next) } });
      assert.match(out(refused), /may hold a secret/, `${key} with ${other}`);
      assert.equal(files.get(AUTHME), content);
    }
  }

  // Children of an exempt path, other password-named settings, and explicit secrets stay blocked.
  files.set(AUTHME, FIXTURE);
  const stillRefused: Array<[string, string]> = [
    ["settings.restrictions.allowedPasswordCharacters", JSON.stringify("[a-z]*")],
    ["settings.security.unsafePasswords", JSON.stringify(["x"])],
    ["settings.security.passwordHash", JSON.stringify("BCRYPT")],
    ["settings.security.minPasswordLength.x", "1"],
    ["SETTINGS.security.minPasswordLength", "8"],
    ["Protection.geoIpDatabase.licenseKey", JSON.stringify("x")],
    ["Protection.geoIpDatabase.clientId", JSON.stringify("x")],
    ["DataSource.mySQLPassword", JSON.stringify("x")],
    ["Email.mailPassword", JSON.stringify("x")],
    ["Hooks.proxySharedSecret", JSON.stringify("x")],
  ];
  for (const [key, value] of stillRefused) {
    const r = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key, value } });
    assert.equal(r.isError, true, key);
  }
  const whole = out(await mcp.callTool({ name: "config_get", arguments: { path: AUTHME } }));
  for (const k of ["allowedPasswordCharacters", "unsafePasswords", "passwordHash", "licenseKey", "clientId", "mySQLPassword", "mailPassword", "proxySharedSecret"]) {
    assert.match(whole, new RegExp(`\\n *${k}: "\\[redacted\\]"\\n`), k);
  }
  for (const secret of FAKE_SECRETS) assert.ok(!whole.includes(secret), secret);
  assert.equal(files.get(AUTHME), FIXTURE);
  assert.equal(writes().filter((w) => w.file === AUTHME).length, 6, "only the six allowed writes");
  await mcp.close();
});

test("both config tools refuse files with aliases, anchors, duplicate keys, tags, or several documents", async () => {
  const variants: Array<[string, string]> = [
    ["anchor and alias", FIXTURE.replace("        maxRegPerIp: 1\n", "        maxRegPerIp: &n 1\n        maxLoginPerIp: *n\n")],
    ["anchor alone", FIXTURE.replace("        maxRegPerIp: 1\n", "        maxRegPerIp: &n 1\n")],
    ["alias to a secret", `${FIXTURE}Copy:\n    key: *s\n`.replace("    proxySharedSecret: TEST", "    proxySharedSecret: &s TEST")],
    ["duplicate key", `${FIXTURE}Purge:\n    useAutoPurge: true\n`],
    ["duplicate nested key", FIXTURE.replace("        maxRegPerIp: 1\n", "        maxRegPerIp: 1\n        maxRegPerIp: 2\n")],
    ["explicit tag", FIXTURE.replace("        maxRegPerIp: 1\n", "        maxRegPerIp: !!str 1\n")],
    ["custom tag", FIXTURE.replace("        maxRegPerIp: 1\n", "        maxRegPerIp: !custom 1\n")],
    ["merge key", FIXTURE.replace("    serverName: Your Minecraft Server\n", "    serverName: Your Minecraft Server\n    <<: {maxRegPerIp: 9}\n")],
    ["two documents", `${FIXTURE}---\nother: 1\n`],
  ];
  const mcp = await connect();
  for (const [name, content] of variants) {
    files.set(AUTHME, content);
    const set = await mcp.callTool({ name: "config_set", arguments: { path: AUTHME, key: "settings.sessions.enabled", value: "true" } });
    assert.equal(set.isError, true, `${name}: config_set`);
    assert.match(out(set), /Refused/, name);
    const get = await mcp.callTool({ name: "config_get", arguments: { path: AUTHME } });
    assert.equal(get.isError, true, `${name}: config_get`);
    for (const secret of FAKE_SECRETS) assert.ok(!out(get).includes(secret) && !out(set).includes(secret), `${name} leaked ${secret}`);
    assert.equal(files.get(AUTHME), content, name);
  }
  assert.equal(writes().length, 0);
  await mcp.close();
});

test("the re-parse check refuses new text that changes anything besides the target, secrets included", () => {
  const policy = CONFIG_POLICIES[0];
  const key = ["settings", "sessions", "enabled"];
  const target = FIXTURE.replace("        enabled: false\n        # After", "        enabled: true\n        # After");
  verifyChange(policy, FIXTURE, target, key, true);
  assert.throws(() => verifyChange(policy, FIXTURE, target, key, false), /would not hold the new value/);
  assert.throws(() => verifyChange(policy, FIXTURE, target.replace("TEST-LICENSE-DO-NOT-USE", "OTHER"), key, true), /also change other values/);
  assert.throws(() => verifyChange(policy, FIXTURE, target.replace("    serverName: Your", "    extra: 1\n    serverName: Your"), key, true), /also change other values/);
  assert.throws(() => verifyChange(policy, FIXTURE, target.replace("        - /totp\n", ""), key, true), /also change other values/);
  assert.throws(() => verifyChange(policy, FIXTURE, target.replace("settings:", "settings: ["), key, true), /would not parse cleanly/);
});

test("config_get leaves out comments, so a secret written in one never comes back", async () => {
  files.set(AUTHME, FIXTURE.replace("    mySQLPassword: ", "    # mySQLPassword: OLD-TEST-PASSWORD-DO-NOT-USE\n    mySQLPassword: "));
  const mcp = await connect();
  for (const key of [undefined, "DataSource"]) {
    const got = out(await mcp.callTool({ name: "config_get", arguments: key ? { path: AUTHME, key } : { path: AUTHME } }));
    assert.ok(!got.includes("OLD-TEST-PASSWORD"), String(key));
    assert.ok(!got.split("\n").slice(1).some((l) => /^\s*#/.test(l)), `no comment lines (${key})`);
    assert.match(got, /mySQLPassword: "\[redacted\]"/);
  }
  await mcp.close();
});

test("a whole number set on a decimal setting is written with .0, so the setting stays decimal and undo works", async () => {
  const decimal = FIXTURE.replace("        maxLoginTry: 5\n", "        maxLoginTry: 2.5\n").replace("        UnrestrictedName: []\n", "        UnrestrictedName: [1.5, 2.5]\n");
  files.set(AUTHME, decimal);
  const set = await client.configSet(ID, AUTHME, "Security.captcha.maxLoginTry", 3);
  assert.equal(set.old_value, 2.5);
  assert.equal(files.get(AUTHME), decimal.replace("maxLoginTry: 2.5", "maxLoginTry: 3.0"));
  await client.configSet(ID, AUTHME, "Security.captcha.maxLoginTry", 2.5);
  assert.equal(files.get(AUTHME), decimal, "undo with the old value restores the file");

  await client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", [3, 4.5]);
  assert.equal(files.get(AUTHME), decimal.replace("[1.5, 2.5]", "[3.0, 4.5]"));
  await client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", [1.5, 2.5]);
  assert.equal(files.get(AUTHME), decimal);

  // An empty list takes its type from all the new items: a decimal anywhere makes it decimal.
  await client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", []);
  await client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", [3, 4.5]);
  assert.match(files.get(AUTHME)!, /UnrestrictedName: \[3\.0, 4\.5\]\n/);
  await client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", []);
  await assert.rejects(client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", [3, "x"]), /each item/);
  await client.configSet(ID, AUTHME, "settings.unrestrictions.UnrestrictedName", [1.5, 2.5]);
  assert.equal(files.get(AUTHME), decimal);

  // Whole-number settings still take and write plain whole numbers.
  await client.configSet(ID, AUTHME, "settings.restrictions.maxRegPerIp", 3);
  assert.match(files.get(AUTHME)!, /\n        maxRegPerIp: 3\n/);
});

test("config_set refuses list rewrites that would drop a comment inside the list", async () => {
  const variants = [
    FIXTURE.replace("        - /log\n", "        # keep me\n        - /log\n"),
    FIXTURE.replace("        - /log\n", "        - /log # keep me\n"),
    FIXTURE.replace("        UnrestrictedName: []\n", "        UnrestrictedName: [a, # keep me\n          b]\n"),
  ];
  for (const [i, content] of variants.entries()) {
    files.set(AUTHME, content);
    const key = i < 2 ? "settings.restrictions.allowCommands" : "settings.unrestrictions.UnrestrictedName";
    await assert.rejects(client.configSet(ID, AUTHME, key, ["/login"]), /comment/, String(i));
    assert.equal(files.get(AUTHME), content);
  }
  assert.equal(writes().length, 0);
});

test("parallel config_set calls run one at a time, so neither change is lost", async () => {
  const [a, b] = await Promise.all([
    client.configSet(ID, AUTHME, "settings.sessions.enabled", true),
    client.configSet(ID, AUTHME, "settings.restrictions.maxRegPerIp", 3),
  ]);
  const expected = FIXTURE.replace("        enabled: false\n        # After", "        enabled: true\n        # After").replace("        maxRegPerIp: 1\n", "        maxRegPerIp: 3\n");
  assert.equal(files.get(AUTHME), expected);
  assert.notEqual(a.snapshot, b.snapshot, "each call keeps its own snapshot");
  assert.equal(files.get(a.snapshot), FIXTURE, "the first snapshot still holds the original");
});

test("config_set refuses when the file changed before the write, and aborts when the snapshot fails", async () => {
  // Someone edits the file after config_set parsed it: the re-read right before the write sees it.
  const edited = FIXTURE.replace("        maxRegPerIp: 1\n", "        maxRegPerIp: 2\n");
  onRead = (file, count) => {
    if (file === AUTHME && count === 2) files.set(AUTHME, edited);
  };
  await assert.rejects(client.configSet(ID, AUTHME, "settings.sessions.enabled", true), /changed while config_set was working/);
  assert.equal(files.get(AUTHME), edited, "the other edit is kept");
  assert.deepEqual(writes().map((r) => r.file), [snapshots()[0]], "only the snapshot was written");

  // The snapshot write fails: nothing else is written.
  onRead = undefined;
  files.set(AUTHME, FIXTURE);
  requests.length = 0;
  failWrites.push("mcp-config-snapshots/");
  await assert.rejects(client.configSet(ID, AUTHME, "settings.sessions.enabled", true), /saving the snapshot .* failed .* was not changed/);
  assert.equal(files.get(AUTHME), FIXTURE);
  assert.ok(writes().every((r) => r.file.startsWith("mcp-config-snapshots/")));

  // The snapshot reads back different from the original: aborted too.
  failWrites.length = 0;
  onWrite = (file, content) => (file.startsWith("mcp-config-snapshots/") ? content.slice(0, -10) : content);
  requests.length = 0;
  await assert.rejects(client.configSet(ID, AUTHME, "settings.sessions.enabled", true), /saving the snapshot .* failed/);
  assert.equal(files.get(AUTHME), FIXTURE);
  assert.ok(!writes().some((r) => r.file === AUTHME));

  // A write the panel stores differently is reported, pointing at the snapshot.
  onWrite = (file, content) => (file === AUTHME ? content.replace("maxRegPerIp: 1", "maxRegPerIp: 9") : content);
  await assert.rejects(client.configSet(ID, AUTHME, "settings.sessions.enabled", true), /reading it back did not show the expected result. The original is in mcp-config-snapshots\//);

  // The config write itself fails: the error says the file may have changed and names the snapshot.
  onWrite = undefined;
  failWrites.push(AUTHME);
  await assert.rejects(client.configSet(ID, AUTHME, "settings.sessions.enabled", true), /may or may not have been changed.*mcp-config-snapshots\//);
});

test("snapshots can't be read, downloaded, edited, written, moved, deleted, or restored by the file tools", async () => {
  const paths = [
    "mcp-config-snapshots",
    "mcp-config-snapshots/plugins__AuthMe__config.yml.2026-01-01T00-00-00-000Z.yml",
    "/MCP-Config-Snapshots/x.yml",
    "./mcp-config-snapshots./x.yml",
    "world/mcp-config-snapshots/x.txt",
  ];
  for (const path of paths) {
    assert.ok(isSecretPath(path), path);
    assert.ok(isProtectedPath(path), path);
    await assert.rejects(client.readFile(ID, path), /Refused/, path);
    await assert.rejects(client.fileDownloadUrl(ID, path), /Refused/, path);
    await assert.rejects(client.editFile(ID, path, "a", "b"), /Refused/, path);
    await assert.rejects(client.writeFile(ID, path, "x"), /Refused/, path);
    await assert.rejects(client.renameFile(ID, path, "copy.yml"), /Refused/, path);
    await assert.rejects(client.renameFile(ID, "notes.yml", path), /Refused/, path);
    await assert.rejects(client.deleteFiles(ID, [path], false), /Refused/, path);
    await assert.rejects(client.deleteFiles(ID, ["notes.yml", path], true), /Refused/, path);
    await assert.rejects(client.restoreFiles(ID, [path]), /Refused/, path);
    await assert.rejects(client.createFolder(ID, path), /Refused/, path);
  }
  assert.equal(requests.length, 0, "no request reached the panel");
});

test("files outside the registry, LuckPerms config included, are refused by both config tools and stay refused by the file tools", async () => {
  files.set("plugins/LuckPerms/config.yml", "server: global\nstorage-method: h2\n");
  files.set("plugins/Essentials/config.yml", "ops-name-color: '4'\n");
  const mcp = await connect();
  for (const path of ["plugins/LuckPerms/config.yml", "plugins/Essentials/config.yml", "plugins/AuthMe/messages.yml", "plugins/BungeeGuard/token.yml", "server.properties", "plugins/AuthMe/config.yml.bak", "plugins/AuthMe/../AuthMe/config.yml"]) {
    const get = await mcp.callTool({ name: "config_get", arguments: { path } });
    assert.equal(get.isError, true, path);
    const set = await mcp.callTool({ name: "config_set", arguments: { path, key: "server", value: JSON.stringify("x") } });
    assert.equal(set.isError, true, path);
  }
  for (const path of ["plugins/LuckPerms/config.yml", AUTHME]) {
    await assert.rejects(client.readFile(ID, path), /may hold secrets/, path);
    await assert.rejects(client.editFile(ID, path, "a", "b"), /Refused/, path);
    await assert.rejects(client.writeFile(ID, path, "x"), /Refused/, path);
  }
  assert.ok(!requests.some((r) => r.file.toLowerCase().includes("luckperms") || r.file.includes("Essentials")), "never read");
  assert.equal(writes().length, 0);
  await mcp.close();
});

test("PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS leaves out the five destructive tools; by default they are there", async () => {
  const five = ["delete_files", "restore_files", "restore_backup", "delete_backup", "kill_server"];
  const names = async (env: NodeJS.ProcessEnv) => {
    const mcp = await connect(new PebbleHostClient({ ...loadConfig({ PEBBLEHOST_API_KEY: KEY, PEBBLEHOST_SERVER_ID: ID, ...env }), panelUrl }));
    const list = (await mcp.listTools()).tools.map((t) => t.name);
    await mcp.close();
    return list;
  };
  const on = await names({});
  for (const name of [...five, "config_get", "config_set", "write_file"]) assert.ok(on.includes(name), name);
  const off = await names({ PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS: "true" });
  for (const name of five) assert.ok(!off.includes(name), name);
  assert.deepEqual(off.sort(), on.filter((n) => !five.includes(n)).sort(), "nothing else changes");
  assert.deepEqual(await names({ PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS: "no" }), on);
});
