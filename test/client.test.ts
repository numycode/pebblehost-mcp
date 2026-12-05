// Runs the client against a fake PebbleHost panel and a fake Wings console websocket.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createHash } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import { readFileSync } from "node:fs";
import { entryKind, loadConfig, ownCommandLines, PebbleHostClient } from "../src/pebblehost.js";
import { fetchAllowed, PluginUpdater, SOURCE_HOSTS, versionFromVersionCommand, versionsFromLog } from "../src/plugin-updater.js";
import { createMcpServer } from "../src/server.js";

const UUID = "5f1680e2-5833-4826-9028-ff14ce38812a";
const KEY = "test-key";
const TOKEN = "jwt-token";

let panelUrl = "";
let running = true;
// When set, the console prints nothing for commands, as when output only reaches the log file.
let silent = false;
// Folders the fake panel lists in plugins/.
const pluginDirs: string[] = [];
// Raw entries the fake panel lists in other folders, by directory query.
const listings = new Map<string, Array<{ name: string } & Record<string, unknown>>>();
const commands: string[] = [];
const sockets = new Set<(line: string) => void>();
const wsOrigins: string[] = [];
const files = new Map<string, string>();
const writes: Array<{ contentType: string }> = [];
const calls: Array<{ method: string; path: string; body?: any }> = [];
const uploads: Array<{ directory: string | null; name: string; content: string }> = [];
// A small file system for binary files and folders, used by the plugin updater tests.
const binFiles = new Map<string, Buffer>();
const dirs = new Set<string>();
// Extra attributes merged into a listed entry, by path (such as an unconfirmed is_symlink).
const attrOverride = new Map<string, Record<string, unknown>>();
// The attributes PebbleHost's files/list really sends for a folder and a jar in plugins/ (sanitized:
// only name, modified, mode, size, and mime, with no is_file or is_symlink).
const [REAL_DIR, REAL_JAR] = JSON.parse(readFileSync(new URL("../../test/fixtures/pebblehost-files-list.json", import.meta.url), "utf8")) as Array<Record<string, unknown>>;
// "pebblehost" lists folders and files in that real shape; "legacy" with is_file and is_symlink false.
let panelShape = "legacy" as "legacy" | "pebblehost";
// Console lines printed for a command instead of "ran COMMAND".
const consoleReplies = new Map<string, string[]>();
const powers: string[] = [];
let onPower: ((signal: string) => void) | undefined;
let uploadMode = "ok" as "ok" | "fail" | "corrupt";
// Failure hooks: uploads of these names fail; renames from a matching path fail before moving, or
// move and then report an error (as a timeout after the panel acted would); power requests fail.
const failUploads = new Set<string>();
let renameFails: ((from: string) => boolean) | undefined;
let renameErrorsAfter: ((from: string) => boolean) | undefined;
// Renames from a matching path report success without moving, as Wings does for a missing source.
let renameNoop: ((from: string) => boolean) | undefined;
let powerFails = false;
const norm = (p: string) => p.replace(/^\/+|\/+$/g, "");
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const backups = [
  { id: 11, uuid: "aaaaaaaa-0000-0000-0000-000000000011", name: "old", is_exported: false },
  { id: 12, uuid: "bbbbbbbb-0000-0000-0000-000000000012", name: "new", is_exported: true },
];

const http = createServer(async (req, res) => {
  const json = (status: number, body?: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const url0 = new URL(req.url ?? "", panelUrl);
  // The signed upload URL is authorized by its token, not the API key.
  if (url0.pathname === "/upload" && url0.searchParams.get("token") === "signed") {
    const form = await new Response(Buffer.from(await body(req, true)), {
      headers: { "Content-Type": req.headers["content-type"] ?? "" },
    }).formData();
    const file = form.get("files") as File;
    if (uploadMode === "fail" || failUploads.has(file.name)) return json(500, { errors: [{ code: "UploadFailed", status: "500", detail: "disk full" }] });
    uploads.push({ directory: url0.searchParams.get("directory"), name: file.name, content: await file.text() });
    const bytes = Buffer.from(await file.arrayBuffer());
    const path = [norm(url0.searchParams.get("directory") ?? ""), file.name].filter(Boolean).join("/");
    binFiles.set(path, uploadMode === "corrupt" ? Buffer.concat([bytes, Buffer.from("x")]) : bytes);
    return json(200);
  }
  // The signed download link from files/download.
  if (url0.pathname === "/dl") {
    const bytes = binFiles.get(url0.searchParams.get("path") ?? "");
    if (!bytes) return json(404);
    res.writeHead(200, { "Content-Type": "application/java-archive" });
    return res.end(bytes);
  }
  if (req.headers.authorization !== `Bearer ${KEY}`) return json(401, { errors: [{ code: "AuthenticationException", status: "401", detail: "Unauthenticated." }] });
  if (req.url === "/api/client/servers/5f1680e2/websocket") {
    // Like PebbleHost's spec example: a %s placeholder instead of the UUID.
    return json(200, { data: { token: TOKEN, socket: `${panelUrl.replace("http", "ws")}/api/servers/%s/ws` } });
  }
  const url = new URL(req.url ?? "", panelUrl);
  if (url.pathname === "/api/client/servers/5f1680e2/files/contents") {
    const file = files.get(url.searchParams.get("file") ?? "");
    if (file === undefined) return json(404, { errors: [{ code: "NotFoundHttpException", status: "404", detail: "File not found." }] });
    res.writeHead(200, { "Content-Type": "text/plain" });
    return res.end(file);
  }
  if (url.pathname === "/api/client/servers/5f1680e2/files/write" && req.method === "POST") {
    writes.push({ contentType: req.headers["content-type"] ?? "" });
    const written = url.searchParams.get("file") ?? "";
    files.set(written, await body(req));
    // Recovery markers are listed like the jars next to them.
    if (written.startsWith("old-jars/plugins/")) binFiles.set(written, Buffer.from(files.get(written)!));
    return json(204);
  }
  const rest = url.pathname.replace("/api/client/servers/5f1680e2/", "");
  if (rest === "files/list") {
    const directory = url.searchParams.get("directory") ?? "";
    if (listings.has(directory)) return json(200, { object: "list", data: listings.get(directory)!.map((attributes) => ({ attributes })) });
    const dir = norm(directory);
    const entries: Array<Record<string, unknown>> = [
      ...[...dirs].filter((d) => parentOf(d) === dir).map((d) => ({ ...(panelShape === "pebblehost" ? REAL_DIR : { is_file: false, is_symlink: false, size: 0 }), name: baseName(d), ...attrOverride.get(d) })),
      ...[...binFiles].filter(([p]) => parentOf(p) === dir).map(([p, b]) => ({ ...(panelShape === "pebblehost" ? REAL_JAR : { is_file: true, is_symlink: false }), name: baseName(p), size: b.length, ...attrOverride.get(p) })),
    ];
    const legacy = (directory === "plugins" ? pluginDirs : []).filter((name) => !entries.some((e) => e.name === name));
    entries.push(...legacy.map((name) => ({ name, is_file: false, size: 0 })));
    return json(200, { object: "list", data: entries.map((attributes) => ({ attributes })) });
  }
  if (rest === "files/download") {
    return json(200, { object: "signed_url", attributes: { url: `${panelUrl}/dl?path=${encodeURIComponent(norm(url.searchParams.get("file_path") ?? ""))}` } });
  }
  if (rest === "power" && req.method === "POST") {
    const { signal } = JSON.parse(await body(req));
    if (powerFails) return json(500, { errors: [{ code: "DaemonError", status: "500", detail: "node unreachable" }] });
    powers.push(signal);
    onPower?.(signal);
    return json(204);
  }
  if (["files/upload", "files/compress", "files/extract", "files/pull", "files/rename", "files/create-folder"].includes(rest) || rest.startsWith("backups") || rest.startsWith("schedules")) {
    const raw = req.method === "GET" ? "" : await body(req);
    calls.push({ method: req.method ?? "", path: rest, body: raw ? JSON.parse(raw) : undefined });
    if (rest === "files/create-folder") dirs.add([norm(calls.at(-1)!.body.root), calls.at(-1)!.body.name].filter(Boolean).join("/"));
    if (rest === "files/rename") {
      for (const { from, to } of calls.at(-1)!.body.files) {
        if (renameNoop?.(from)) continue;
        if (renameFails?.(from)) return json(500, { errors: [{ code: "RenameFailed", status: "500", detail: "rename failed" }] });
        // Like Wings: a rename never replaces an existing file.
        if (binFiles.has(to)) return json(400, { errors: [{ code: "FileExists", status: "400", detail: "exists" }] });
        if (binFiles.has(from)) {
          binFiles.set(to, binFiles.get(from)!);
          binFiles.delete(from);
        }
        if (renameErrorsAfter?.(from)) return json(504, { errors: [{ code: "GatewayTimeout", status: "504", detail: "timed out" }] });
      }
    }
    if (rest === "files/upload") return json(200, { object: "signed_url", attributes: { url: `${panelUrl}/upload?token=signed` } });
    if (rest === "backups" && req.method === "GET") return json(200, { object: "list", data: backups.map((attributes) => ({ object: "backup", attributes })) });
    if (rest === "schedules" && req.method === "POST") return json(200, { attributes: { id: 78, name: "x" } });
    if (rest.endsWith("/download")) return json(200, { attributes: { url: "https://dl.example/backup.tar.gz" } });
    return json(204);
  }
  if (req.url === "/api/client/servers/5f1680e2") return json(200, { attributes: { identifier: "5f1680e2", uuid: UUID, name: "test" } });
  if (req.url === "/api/client/servers/5f1680e2/command" && req.method === "POST") {
    if (!running) return json(400, { errors: [{ code: "ServerOfflineException", status: "400", detail: "Server is offline." }] });
    const { command } = JSON.parse(await body(req));
    commands.push(command);
    // The game answers on the console, after the request returns.
    // Silent: the output only reaches logs/latest.log, as the fallback expects.
    const reply = consoleReplies.get(command);
    if (reply) setTimeout(() => sockets.forEach((send) => reply.forEach(send)), 50);
    else if (silent) files.set("logs/latest.log", `${files.get("logs/latest.log") ?? ""}[12:00:02 INFO]: ran ${command}\n`);
    else setTimeout(() => sockets.forEach((send) => send(`\u001b[32m[12:00:01 INFO]: ran ${command}\u001b[0m`)), 50);
    return json(204);
  }
  json(404, { errors: [{ code: "NotFound", status: "404", detail: req.url }] });
});

const wss = new WebSocketServer({ server: http, path: `/api/servers/${UUID}/ws` });
wss.on("connection", (ws, req) => {
  wsOrigins.push(req.headers.origin ?? "");
  let authed = false;
  const send = (event: string, args: string[] = []) => ws.send(JSON.stringify({ event, args }));
  const output = (line: string) => send("console output", [line]);
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    if (msg.event === "auth") {
      if (msg.args[0] !== TOKEN) return send("jwt error", ["bad token"]);
      authed = true;
      send("auth success");
      send("status", [running ? "running" : "offline"]);
      sockets.add(output);
      ws.on("close", () => sockets.delete(output));
    } else if (msg.event === "send logs" && authed && running) {
      for (let i = 1; i <= 5; i++) output(`\u001b[33m[11:59:5${i} INFO]: history ${i}\u001b[0m\r`);
    }
  });
});

function body(req: IncomingMessage): Promise<string>;
function body(req: IncomingMessage, binary: true): Promise<Buffer>;
function body(req: IncomingMessage, binary = false): Promise<string | Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(binary ? Buffer.concat(chunks) : Buffer.concat(chunks).toString()));
  });
}

let client: PebbleHostClient;
before(async () => {
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  panelUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  client = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false });
});
after(() => {
  wss.close();
  http.close();
});

test("reads recent console history, cleaned and limited to the newest lines", async () => {
  running = true;
  const capture = await client.captureConsole("5f1680e2", { history: true, waitMs: 300, maxLines: 3 });
  assert.equal(capture.state, "running");
  assert.deepEqual(capture.lines, ["[11:59:53 INFO]: history 3", "[11:59:54 INFO]: history 4", "[11:59:55 INFO]: history 5"]);
  assert.equal(wsOrigins.at(-1), panelUrl);
});

test("a command's output is captured without replaying history", async () => {
  running = true;
  const capture = await client.captureConsole("5f1680e2", { command: "list", history: false, waitMs: 300, maxLines: 100 });
  assert.deepEqual(commands, ["list"]);
  assert.deepEqual(capture.lines, ["[12:00:01 INFO]: ran list"]);
});

test("a command to an offline server fails with the panel's reason", async () => {
  running = false;
  await assert.rejects(
    client.captureConsole("5f1680e2", { command: "list", history: false, waitMs: 300, maxLines: 100 }),
    /HTTP 400 ServerOfflineException: Server is offline\./,
  );
});

test("edit_file replaces one exact match and writes the file back as raw text", async () => {
  files.set("server.properties", "motd=Old $ server\nmax-players=20\npvp=true\n");
  const count = await client.editFile("5f1680e2", "server.properties", "max-players=20", "max-players=$&50");
  assert.equal(count, 1);
  assert.equal(files.get("server.properties"), "motd=Old $ server\nmax-players=$&50\npvp=true\n");
  assert.match(writes.at(-1)!.contentType, /^text\/plain/);
});

test("edit_file writes nothing when the text is missing or ambiguous", async () => {
  const original = "a: true\nb: true\n";
  files.set("config.yml", original);
  const before = writes.length;
  await assert.rejects(client.editFile("5f1680e2", "config.yml", "c: true", "c: false"), /not found/);
  await assert.rejects(client.editFile("5f1680e2", "config.yml", ": true", ": false"), /appears 2 times/);
  assert.equal(writes.length, before);
  assert.equal(files.get("config.yml"), original);

  assert.equal(await client.editFile("5f1680e2", "config.yml", ": true", ": false", true), 2);
  assert.equal(files.get("config.yml"), "a: false\nb: false\n");
});

test("reading a binary file fails instead of returning garbage", async () => {
  files.set("plugins/x.jar", "PK\u0003\u0004\u0000\u0000");
  await assert.rejects(client.readFile("5f1680e2", "plugins/x.jar"), /binary file/);
});

test("tools are limited to the configured server unless all servers are allowed", () => {
  assert.equal(client.resolveServer(), "5f1680e2");
  assert.equal(client.resolveServer(UUID), "5f1680e2");
  assert.throws(() => client.resolveServer("9e306344"), /limited to server 5f1680e2/);
  assert.throws(() => client.resolveServer("9e306344-84ae-4a40-82cf-4229633d952b"), /limited/);

  const open = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: true });
  assert.equal(open.resolveServer("9e306344"), "9e306344");
  const unset = new PebbleHostClient({ apiKey: KEY, panelUrl, allowAllServers: false });
  assert.throws(() => unset.resolveServer("5f1680e2"), /PEBBLEHOST_SERVER_ID is not set/);
});

test("a local file uploads as multipart to the signed URL, into the requested folder", async () => {
  const jars = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false, allowJarsAndArchives: true });
  await jars.uploadFile("5f1680e2", "LuckPerms.jar", new TextEncoder().encode("jar-bytes"), "plugins");
  assert.deepEqual(uploads.at(-1), { directory: "/plugins", name: "LuckPerms.jar", content: "jar-bytes" });
});

test("archives are created relative to their own folder", async () => {
  calls.length = 0;
  const archives = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false, allowJarsAndArchives: true });
  await archives.compressFiles("5f1680e2", ["world", "/server.properties"]);
  assert.deepEqual(calls.map((c) => c.body), [{ root: "/", files: ["world", "server.properties"] }]);
  await assert.rejects(client.compressFiles("5f1680e2", ["plugins/a.jar", "config/b.yml"]), /same folder/);
});

test("backup links export first, and restore/delete target the backup's UUID", async () => {
  calls.length = 0;
  assert.equal(await client.backupDownloadUrl("5f1680e2", "11"), null);
  assert.equal(await client.backupDownloadUrl("5f1680e2", backups[1].uuid), "https://dl.example/backup.tar.gz");
  await client.restoreBackup("5f1680e2", "12");
  await client.deleteBackup("5f1680e2", "11");
  await assert.rejects(client.deleteBackup("5f1680e2", "99"), /No backup 99/);
  assert.deepEqual(
    calls.filter((c) => c.method !== "GET" || c.path !== "backups").map((c) => `${c.method} ${c.path}`),
    [
      `POST backups/${backups[0].uuid}/export`,
      `GET backups/${backups[1].uuid}/download`,
      `POST backups/${backups[1].uuid}/restore`,
      `DELETE backups/${backups[0].uuid}`,
    ],
  );
});

test("a new schedule gets its steps in order", async () => {
  calls.length = 0;
  const step = { time_offset: 0, continue_on_failure: false };
  await client.createSchedule(
    "5f1680e2",
    { name: "Daily restart", is_active: true, minute: "0", hour: "4", day_of_month: "*", month: "*", day_of_week: "*" },
    [
      { ...step, action: "command", payload: "say Restarting" },
      { ...step, action: "power", payload: "restart", time_offset: 60 },
    ],
  );
  assert.deepEqual(
    calls.slice(1).map((c) => [c.path, c.body.sequence_id, c.body.payload, c.body.time_offset]),
    [
      ["schedules/78/tasks", 1, "say Restarting", 0],
      ["schedules/78/tasks", 2, "restart", 60],
    ],
  );
});

test("paths with .. segments and downloads from private addresses never reach the panel", async () => {
  calls.length = 0;
  const writesBefore = writes.length;
  await assert.rejects(client.readFile("5f1680e2", "../../etc/passwd"), /"\.\." segments/);
  await assert.rejects(client.writeFile("5f1680e2", "plugins/../../x", "x"), /"\.\." segments/);
  await assert.rejects(client.renameFile("5f1680e2", "..\\pack.yml", "pack.yml"), /"\.\." segments/);
  await assert.rejects(client.deleteFiles("5f1680e2", ["ok.txt", "a/.."], false), /"\.\." segments/);
  for (const url of [
    "http://127.0.0.1:8080/",
    "http://2130706433/",
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:8.8.8.8]/",
    "http://[64:ff9b::a9fe:a9fe]/",
    "http://[64:ff9b:1::a00:1]/",
    "http://[2002:c0a8:101::1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.168.1.1/",
    "http://[fd00::1]/",
    "http://localhost/",
    "http://metadata.google.internal/",
    "file:///etc/passwd",
  ]) {
    await assert.rejects(client.pullFile("5f1680e2", url, "plugins", "config.yml"), /only public|Only http/, url);
  }
  await assert.rejects(client.pullFile("5f1680e2", "https://example.com/a.jar", "plugins", "../a.jar"), /plain file name/);
  assert.equal(calls.length, 0);
  assert.equal(writes.length, writesBefore);

  await client.pullFile("5f1680e2", "https://example.com/a.yml", "plugins", "a.yml");
  assert.equal(calls.at(-1)?.body.url, "https://example.com/a.yml");
  await client.pullFile("5f1680e2", "http://[2606:4700::1111]/a.yml", "plugins", "a.yml");
  assert.equal(calls.at(-1)?.body.url, "http://[2606:4700::1111]/a.yml", "public IPv6 is allowed");
});

test("file changes that could grant ranks or op are refused before reaching the panel", async () => {
  calls.length = 0;
  const writesBefore = writes.length;
  await assert.rejects(client.writeFile("5f1680e2", "ops.json", "[]"), /Refused/);
  await assert.rejects(client.editFile("5f1680e2", "plugins/LuckPerms/config.yml", "a", "b"), /Refused/);
  await assert.rejects(client.writeFile("5f1680e2", "world/datapacks/x/pack.mcmeta", "{}"), /Refused/);
  await assert.rejects(client.writeFile("5f1680e2", "bukkit.yml", "x"), /Refused/);
  await assert.rejects(client.renameFile("5f1680e2", "notes.json", "ops.json"), /Refused/);
  await assert.rejects(client.renameFile("5f1680e2", "plugins/LuckPerms", "plugins/LP"), /Refused/);
  await assert.rejects(client.deleteFiles("5f1680e2", ["plugins/x.jar", "ops.json"], false), /Refused/);
  await assert.rejects(client.restoreFiles("5f1680e2", ["permissions.yml"]), /Refused/);
  await assert.rejects(client.createFolder("5f1680e2", "world/datapacks"), /Refused/);
  await assert.rejects(client.pullFile("5f1680e2", "https://example.com/ops.json", "/", "ops.json"), /Refused/);
  await assert.rejects(client.pullFile("5f1680e2", "https://example.com/x.yml", "plugins/LuckPerms", "x.yml"), /Refused/);
  await assert.rejects(client.uploadFile("5f1680e2", "ops.json", new Uint8Array(1), "/"), /Refused/);
  await assert.rejects(
    client.createSchedule(
      "5f1680e2",
      { name: "x", is_active: true, minute: "0", hour: "4", day_of_month: "*", month: "*", day_of_week: "*" },
      [{ action: "command", payload: "lp user Steve parent set admin", time_offset: 0, continue_on_failure: false }],
    ),
    /Refused/,
  );
  assert.equal(calls.length, 0);
  assert.equal(writes.length, writesBefore);
});

test("no tool can send a raw console command, and the lp_* tools send only the commands they build", async () => {
  running = true;
  silent = false;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(client).connect(serverSide);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(clientSide);
  const names = (await mcp.listTools()).tools.map((t) => t.name);
  for (const gone of ["extract_archive", "velocity_logs", "velocity_restart"]) assert.ok(!names.includes(gone), gone);

  commands.length = 0;
  const set = await mcp.callTool({
    name: "lp_group_permission_set",
    arguments: { group: "builder", node: "worldedit.wand", value: true, world: "world_nether" },
  });
  assert.equal(set.isError, undefined);
  assert.match((set.content as Array<{ text: string }>)[0].text, /ran lp group builder permission set worldedit\.wand true world=world_nether/);

  for (const args of [
    { group: "builder", node: "group.admin", value: true },
    { group: "builder", node: "luckperms.user.parent.set", value: true },
    { group: "builder info; op Steve", node: "x.y", value: true },
    { group: "builder", node: "x.y", value: true, world: "w server=lobby" },
  ]) {
    const refused = await mcp.callTool({ name: "lp_group_permission_set", arguments: args });
    assert.equal(refused.isError, true, JSON.stringify(args));
  }
  assert.deepEqual(commands, ["lp group builder permission set worldedit.wand true world=world_nether"]);

  // With no console output, the end of logs/latest.log is returned instead.
  silent = true;
  files.set("logs/latest.log", "old line\n[11:00:00 INFO]: ran list\n");
  const check = await mcp.callTool({ name: "lp_group_permission_check", arguments: { group: "builder", node: "worldedit.wand" } });
  assert.equal(
    (check.content as Array<{ text: string }>)[0].text,
    "> lp group builder permission check worldedit.wand\nNo console output came back; from logs/latest.log:\n[12:00:02 INFO]: ran lp group builder permission check worldedit.wand",
    "only the lines the log gained while the command ran",
  );
  silent = false;
  await mcp.close();
});

test("no file tool creates archives or executable code, and plugins/ takes only config files", async () => {
  calls.length = 0;
  const writesBefore = writes.length;
  const refusedNames = [
    "x.jar", "X.JAR", "x.jar.", "x.jar ", "x.Jar...", "x.zip", "x.tar", "x.tar.gz", "x.tgz", "x.tar.XZ.", "x.txz", "x.tar.bz2",
    "x.tbz2", "x.tar.zst", "x.gz", "x.xz", "x.bz2", "x.zst", "x.7z", "x.rar", "x.war", "x.ear", "x.sh", "x.bash", "x.py",
    "x.js", "x.mjs", "x.cjs", "x.bat", "x.cmd", "x.ps1", "x.exe", "x.so", "x.class", ".sh", "x.jar.yml", "x%2Ejar",
    "x.jar%2E", "x%252Ejar",
  ];
  for (const name of refusedNames) {
    for (const dir of ["", "world/", "plugins/"]) {
      await assert.rejects(client.writeFile("5f1680e2", `${dir}${name}`, "x"), /Refused/, `${dir}${name}`);
    }
    await assert.rejects(client.editFile("5f1680e2", name, "a", "b"), /Refused/, name);
    await assert.rejects(client.renameFile("5f1680e2", "notes.txt", `scripts/${name}`), /Refused/, name);
    await assert.rejects(client.restoreFiles("5f1680e2", [name]), /Refused/, name);
    await assert.rejects(client.pullFile("5f1680e2", "https://example.com/f", "/", name), /Refused/, name);
    await assert.rejects(client.uploadFile("5f1680e2", name, new Uint8Array(1), "uploads"), /Refused/, name);
    await assert.rejects(client.createFolder("5f1680e2", `world/${name}`), /Refused/, name);
  }
  // NUL and other control characters, raw or percent-encoded, are refused outright.
  await assert.rejects(client.writeFile("5f1680e2", "x.jar%00.yml", "x"), /control characters/);
  await assert.rejects(client.renameFile("5f1680e2", "a.yml", "plugins/x.jar\n.yml"), /control characters/);

  // In plugins/, only config files; the plugins folder itself can't be replaced.
  for (const path of ["plugins/notes.txt", "plugins/Foo/data", "plugins/Foo/script.sk", "plugins/x.yml.bak", "plugins/Foo/x.dat"]) {
    await assert.rejects(client.writeFile("5f1680e2", path, "x"), /only config files/, path);
  }
  await assert.rejects(client.renameFile("5f1680e2", "jars", "plugins"), /plugins folder itself/);
  await assert.rejects(client.renameFile("5f1680e2", "jars", "plugins/Foo"), /only config files/);
  await assert.rejects(client.restoreFiles("5f1680e2", ["plugins/Foo"]), /only config files/);

  // Without the opt-in, plugin jars and archives are refused; compress_files is off.
  await assert.rejects(client.pullFile("5f1680e2", "https://example.com/v.jar", "plugins", "ViaVersion.jar"), /Refused/);
  await assert.rejects(client.uploadFile("5f1680e2", "ViaVersion.jar", new Uint8Array(1), "plugins"), /Refused/);
  await assert.rejects(client.compressFiles("5f1680e2", ["world"]), /PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES/);
  assert.equal(calls.length, 0);
  assert.equal(writes.length, writesBefore);

  // Config files and ordinary files still work.
  for (const path of ["plugins/Essentials/config.yml", "plugins/x.YAML", "plugins/a/b.json", "plugins/p.properties", "plugins/c.conf", "plugins/d.toml", "notes.txt", "world/readme.md"]) {
    await client.writeFile("5f1680e2", path, "ok");
    assert.equal(files.get(path), "ok", path);
  }
});

test("with PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES, only NAME.jar directly in plugins/ and archives outside plugins/ are allowed", async () => {
  const jars = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false, allowJarsAndArchives: true });
  calls.length = 0;
  await jars.pullFile("5f1680e2", "https://example.com/v.jar", "plugins", "ViaVersion.jar");
  assert.equal(calls.at(-1)?.body.filename, "ViaVersion.jar");
  for (const [dir, name] of [["plugins/update", "x.jar"], ["/", "x.jar"], ["plugins", "x.tar.jar"], ["plugins", "x.jar.zip"], ["plugins", "x.zip"], ["plugins", "x.sh"]]) {
    await assert.rejects(jars.pullFile("5f1680e2", "https://example.com/f", dir, name), /Refused/, `${dir}/${name}`);
  }
  await assert.rejects(jars.writeFile("5f1680e2", "plugins/x.jar", "x"), /Refused/, "write_file never writes jars");
  await assert.rejects(jars.renameFile("5f1680e2", "x.yml", "plugins/x.jar"), /Refused/, "move_file never makes jars");
  for (const paths of [["plugins/Foo"], ["world/datapacks/x"], ["plugins/LuckPerms/config.yml"]]) {
    await assert.rejects(jars.compressFiles("5f1680e2", paths), /Refused/, paths[0]);
  }
});

test("compress_files and jar uploads appear only with the opt-in, marked DESTRUCTIVE", async () => {
  const toolsFor = async (c: PebbleHostClient) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(c).connect(serverSide);
    const mcp = new Client({ name: "test", version: "0" });
    await mcp.connect(clientSide);
    const { tools } = await mcp.listTools();
    await mcp.close();
    return new Map(tools.map((t) => [t.name, t]));
  };
  const off = await toolsFor(client);
  assert.ok(!off.has("compress_files"));
  assert.doesNotMatch(off.get("upload_file_from_url")!.description!, /plugin jar/);
  const on = await toolsFor(new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false, allowJarsAndArchives: true }));
  assert.match(on.get("upload_file_from_url")!.description!, /plugin jar/);
  for (const name of ["compress_files", "upload_file_from_url", "upload_local_file", "lp_group_permission_set", "lp_group_permission_unset", "restore_backup", "install_server_version"]) {
    const tool = on.get(name)!;
    assert.match(tool.description!, /^DESTRUCTIVE:/, name);
    assert.equal(tool.annotations?.destructiveHint, true, name);
  }
  assert.match(on.get("restore_backup")!.description!, /old ops .*LuckPerms/);
});

test("secret files are never read or changed, and secret values are redacted from file and console text", async () => {
  calls.length = 0;
  const writesBefore = writes.length;
  for (const path of [
    "eagler_forwarding.secret",
    "/Eagler_Forwarding.SECRET.",
    "plugins/EaglercraftXServer/secret.yml",
    "secrets/notes.txt",
    "plugins/LuckPerms/luckperms-h2.mv.db",
    "world/data.sqlite",
    "x.h2",
    "plugins/LuckPerms/config.yml",
    "plugins/AuthMe/config.yml",
    "plugins/BungeeGuard/token.yml",
    "plugins/bungeeguard/other.txt",
    "eagler_forwarding%2Esecret",
  ]) {
    await assert.rejects(client.readFile("5f1680e2", path), /may hold secrets/, path);
    await assert.rejects(client.fileDownloadUrl("5f1680e2", path), /may hold secrets/, path);
    await assert.rejects(client.renameFile("5f1680e2", path, "copy.txt"), /Refused/, path);
    await assert.rejects(client.writeFile("5f1680e2", path, "x"), /Refused/, path);
    await assert.rejects(client.editFile("5f1680e2", path, "a", "b"), /Refused/, path);
    await assert.rejects(client.restoreFiles("5f1680e2", [path]), /Refused/, path);
  }
  await assert.rejects(client.renameFile("5f1680e2", "notes.txt", "my.secret.txt"), /may hold secrets/);
  await assert.rejects(client.pullFile("5f1680e2", "https://example.com/f", "/", "a.secret"), /may hold secrets/);
  await assert.rejects(client.uploadFile("5f1680e2", "token.secret", new Uint8Array(1), "/"), /may hold secrets/);
  const archives = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false, allowJarsAndArchives: true });
  await assert.rejects(archives.compressFiles("5f1680e2", ["eagler_forwarding.secret", "world"]), /may hold secrets/);
  assert.equal(calls.length, 0);
  assert.equal(writes.length, writesBefore);

  const real = "motd=Hi\nmanagement-server-secret=s3cr3t-value\nrcon.password = hunter2\nmax-players=20\n";
  files.set("server.properties", real);
  const shown = await client.readFile("5f1680e2", "server.properties");
  assert.equal(shown, "motd=Hi\nmanagement-server-secret=[redacted]\nrcon.password = [redacted]\nmax-players=20\n");

  // edit_file matches against the redacted text, so guessing a value always reads "not found".
  await assert.rejects(client.editFile("5f1680e2", "server.properties", "secret=s3cr3t-value", "secret=x"), /not found/);
  await assert.rejects(client.editFile("5f1680e2", "server.properties", "secret=s3", "secret=x"), /not found/);
  // Editing another line keeps the real hidden values.
  await client.editFile("5f1680e2", "server.properties", "max-players=20", "max-players=50");
  assert.equal(files.get("server.properties"), real.replace("max-players=20", "max-players=50"));
  // Changing a redacted line, or adding [redacted] somewhere new, is refused.
  await assert.rejects(client.editFile("5f1680e2", "server.properties", "secret=[redacted]", "secret=[redacted]2"), /Refused/);
  await assert.rejects(client.editFile("5f1680e2", "server.properties", "motd=Hi", "motd=[redacted]"), /Refused/);
  // Setting a new value the model knows is allowed.
  await client.editFile("5f1680e2", "server.properties", "rcon.password = [redacted]", "rcon.password = newpass");
  assert.match(files.get("server.properties")!, /rcon\.password = newpass\n/);
  assert.match(files.get("server.properties")!, /management-server-secret=s3cr3t-value\n/);

  // write_file of read-back content restores the hidden values; a placeholder alone never lands.
  const read = await client.readFile("5f1680e2", "server.properties");
  await client.writeFile("5f1680e2", "server.properties", read.replace("motd=Hi", "motd=Hello"));
  assert.match(files.get("server.properties")!, /^motd=Hello\nmanagement-server-secret=s3cr3t-value\n/);
  await assert.rejects(client.writeFile("5f1680e2", "server.properties", "management-server-secret=[redacted]x\n"), /Refused/);
  await assert.rejects(client.writeFile("5f1680e2", "new.properties", "api-key=[redacted]\n"), /Refused/);
  assert.ok(!files.has("new.properties"));

  // Console output is redacted too.
  running = true;
  silent = false;
  const capture = await client.captureConsole("5f1680e2", { command: "say token: abc123", history: false, waitMs: 300, maxLines: 10 });
  assert.deepEqual(capture.lines, ["[12:00:01 INFO]: ran say token: [redacted]"]);
});

test("console tools run one at a time per server, and each returns only its own command's output", async () => {
  running = true;
  silent = false;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(client).connect(serverSide);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(clientSide);
  const out = (r: Awaited<ReturnType<typeof mcp.callTool>>) => (r.content as Array<{ text: string }>)[0].text;

  commands.length = 0;
  const [groups, players] = await Promise.all([
    mcp.callTool({ name: "lp_list_groups", arguments: {} }),
    mcp.callTool({ name: "list_players", arguments: {} }),
  ]);
  assert.equal(out(groups), "> lp listgroups\n[12:00:01 INFO]: ran lp listgroups");
  assert.equal(out(players), "[12:00:01 INFO]: ran list");
  assert.deepEqual(commands, ["lp listgroups", "list"]);

  // A failed command releases the lock: the next one runs.
  running = false;
  const failed = await mcp.callTool({ name: "list_players", arguments: {} });
  assert.equal(failed.isError, true);
  running = true;
  assert.equal(out(await mcp.callTool({ name: "list_players", arguments: {} })), "[12:00:01 INFO]: ran list");

  // The log fallback, run twice at once, also keeps each command's lines apart.
  silent = true;
  files.set("logs/latest.log", "");
  const [a, b] = await Promise.all([
    mcp.callTool({ name: "lp_group_info", arguments: { group: "builder" } }),
    mcp.callTool({ name: "lp_group_info", arguments: { group: "default" } }),
  ]);
  assert.match(out(a), /from logs\/latest\.log:\n\[12:00:02 INFO\]: ran lp group builder info$/);
  assert.match(out(b), /from logs\/latest\.log:\n\[12:00:02 INFO\]: ran lp group default info$/);
  silent = false;
  await mcp.close();
});

test("the console lock queues per server and releases on errors", async () => {
  const order: string[] = [];
  const slow = (name: string, ms: number, fail = false) => async () => {
    order.push(`${name} start`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${name} end`);
    if (fail) throw new Error(`${name} failed`);
    return name;
  };
  const results = await Promise.allSettled([
    client.withConsoleLock("5f1680e2", slow("a", 30, true)),
    client.withConsoleLock(UUID, slow("b", 10)),
    client.withConsoleLock("9e306344", slow("other", 5)),
  ]);
  assert.deepEqual(results.map((r) => r.status), ["rejected", "fulfilled", "fulfilled"]);
  // a and b share a queue (identifier and UUID name the same server); another server doesn't wait.
  assert.ok(order.indexOf("b start") > order.indexOf("a end"));
  assert.ok(order.indexOf("other start") < order.indexOf("a end"));
});

test("a command's output starts after its own echo and stops at another command's echo", () => {
  assert.deepEqual(ownCommandLines(["x", "> lp listgroups", "Groups: default", "> list", "There are 0 players"], "lp listgroups"), ["Groups: default"]);
  assert.deepEqual(ownCommandLines(["Groups: default", "[12:00:00 INFO]: Steve issued server command: /spawn", "Teleporting"], "lp listgroups"), ["Groups: default"]);
  assert.deepEqual(ownCommandLines(["a", "b"], "list"), ["a", "b"]);
  assert.deepEqual(ownCommandLines(["[12:00:00 INFO]: <Steve> > hi", "b"], "list"), ["[12:00:00 INFO]: <Steve> > hi", "b"]);
});

test("send_command runs one checked command and returns its own redacted output", async () => {
  running = true;
  silent = false;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(client).connect(serverSide);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(clientSide);
  const tool = (await mcp.listTools()).tools.find((t) => t.name === "send_command")!;
  assert.match(tool.description!, /^DESTRUCTIVE:/);
  assert.equal(tool.annotations?.destructiveHint, true);
  const out = (r: Awaited<ReturnType<typeof mcp.callTool>>) => (r.content as Array<{ text: string }>)[0].text;

  commands.length = 0;
  const ok = await mcp.callTool({ name: "send_command", arguments: { command: "/viaversion list", wait_seconds: 1 } });
  assert.equal(out(ok), "> viaversion list\n[12:00:01 INFO]: ran viaversion list");
  const secret = await mcp.callTool({ name: "send_command", arguments: { command: "say token: abc123", wait_seconds: 1 } });
  assert.equal(out(secret), "> say token: abc123\n[12:00:01 INFO]: ran say token: [redacted]");
  assert.deepEqual(commands, ["viaversion list", "say token: abc123"]);

  for (const command of ["", "  /  ", "say a\nop Steve", "say a\r", "op Steve", "/deop Steve", "minecraft:op Steve", "stop", "restart", "reload confirm", "rl", "ban-ip 1.2.3.4", "pardon-ip 1.2.3.4", "WHITELIST OFF", "lp user Steve permission set *", "luckperms:lp user Steve parent set admin", "authme password Steve x", "authme unregister Steve", "execute run op Steve", "promote Steve"]) {
    const refused = await mcp.callTool({ name: "send_command", arguments: { command, wait_seconds: 1 } });
    assert.equal(refused.isError, true, JSON.stringify(command));
  }
  assert.equal(commands.length, 2, "refused commands never reach the panel");
  await mcp.close();
});

test("move_file moves a plain NAME.jar between plugins/ and plugins/disabled/ or old-jars-1.17.1/, and nothing else", async () => {
  calls.length = 0;
  pluginDirs.length = 0;
  await client.renameFile("5f1680e2", "plugins/ViaVersion-5.0.3.jar", "plugins/disabled/ViaVersion-5.0.3.jar");
  assert.deepEqual(calls.map((c) => [c.path, c.body]), [
    ["files/create-folder", { root: "/plugins", name: "disabled" }],
    ["files/rename", { root: "/", files: [{ from: "plugins/ViaVersion-5.0.3.jar", to: "plugins/disabled/ViaVersion-5.0.3.jar" }] }],
  ]);
  pluginDirs.push("disabled");
  calls.length = 0;
  await client.renameFile("5f1680e2", "plugins/Geyser.jar", "plugins/disabled/Geyser.jar");
  await client.renameFile("5f1680e2", "plugins/disabled/Geyser.jar", "plugins/Geyser.jar");
  await client.renameFile("5f1680e2", "plugins/Old.jar", "old-jars-1.17.1/Old.jar");
  await client.renameFile("5f1680e2", "/old-jars-1.17.1/Old.jar", "plugins/Old.jar");
  assert.deepEqual(calls.map((c) => c.path), ["files/rename", "files/rename", "files/rename", "files/rename"], "no folder created when it exists");

  calls.length = 0;
  for (const [from, to] of [
    ["plugins/A.jar", "plugins/disabled/B.jar"],
    ["plugins/x.zip.jar", "plugins/disabled/x.zip.jar"],
    ["plugins/x.jar.jar", "plugins/disabled/x.jar.jar"],
    ["plugins/X.JAR", "plugins/disabled/X.JAR"],
    ["plugins/x.jar.", "plugins/disabled/x.jar."],
    ["plugins/x%2Ejar", "plugins/disabled/x%2Ejar"],
    ["plugins/sub/x.jar", "plugins/disabled/x.jar"],
    ["world/x.jar", "plugins/x.jar"],
    ["plugins/x.jar", "plugins/disabled/sub/x.jar"],
    ["plugins/disabled/x.jar", "old-jars-1.17.1/x.jar"],
    ["plugins/x.jar", "x.jar"],
    ["plugins/x.zip", "plugins/disabled/x.zip"],
    ["plugins/x.jar", "plugins/disabled/x.yml"],
    ["plugins/x.yml", "plugins/disabled/x.jar"],
    ["plugins/disabled/../x.jar", "plugins/x.jar"],
    ["plugins\\x.jar", "plugins\\disabled\\x.jar"],
  ]) {
    await assert.rejects(client.renameFile("5f1680e2", from, to), /Refused|Invalid path/, `${from} -> ${to}`);
  }
  // plugins/disabled/ still takes only config files, and jars are never written or uploaded there.
  await assert.rejects(client.writeFile("5f1680e2", "plugins/disabled/notes.txt", "x"), /only config files/);
  await assert.rejects(client.renameFile("5f1680e2", "notes.txt", "plugins/disabled/notes.txt"), /only config files/);
  await assert.rejects(client.writeFile("5f1680e2", "plugins/disabled/x.jar", "x"), /Refused/);
  await assert.rejects(client.uploadFile("5f1680e2", "x.jar", new Uint8Array(1), "plugins/disabled"), /Refused/);
  assert.equal(calls.length, 0);
  await client.writeFile("5f1680e2", "plugins/disabled/x.yml", "ok");
});

test("move_file archives a root paper-*.jar without overwriting or following symlinks", async () => {
  const jar = "paper-1.21.4-232.jar";
  const move = (to: string, from = jar) => client.renameFile("5f1680e2", from, to);
  try {
    calls.length = 0;
    listings.set("/", [{ name: jar, is_file: true, is_symlink: false }, { name: "old-jars-1.17.1", is_file: false, is_symlink: false }]);
    await move(`old-jars/${jar}`);
    assert.deepEqual(calls.map((c) => [c.path, c.body]), [
      ["files/create-folder", { root: "/", name: "old-jars" }],
      ["files/rename", { root: "/", files: [{ from: jar, to: `old-jars/${jar}` }] }],
    ]);

    calls.length = 0;
    listings.set("/", [{ name: jar, is_file: true, is_symlink: false }, { name: "old-jars", is_file: false, is_symlink: false }, { name: "old-jars-1.17.1", is_file: false, is_symlink: false }]);
    listings.set("old-jars", [{ name: "paper-1.20.jar", is_file: true }]);
    listings.set("old-jars-1.17.1", []);
    await move(`old-jars/${jar}`);
    await move(`old-jars-1.17.1/${jar}`);
    assert.deepEqual(calls.map((c) => c.path), ["files/rename", "files/rename"], "no folder created when it exists");

    calls.length = 0;
    listings.set("old-jars", [{ name: jar, is_file: true }]);
    await assert.rejects(move(`old-jars/${jar}`), /already exists/);
    listings.set("old-jars", [{ name: jar, is_file: false }]);
    await assert.rejects(move(`old-jars/${jar}`), /already exists/);
    listings.set("old-jars", []);
    listings.set("/", [{ name: jar, is_file: true, is_symlink: true }, { name: "old-jars", is_file: false, is_symlink: false }]);
    await assert.rejects(move(`old-jars/${jar}`), /not a regular file/);
    listings.set("/", [{ name: jar, is_file: true, is_symlink: false }, { name: "old-jars", is_file: false, is_symlink: true }]);
    await assert.rejects(move(`old-jars/${jar}`), /not a regular folder/);
    // Fails closed: only is_symlink exactly false passes, for the jar and for the folder; true or "true" is a symlink.
    for (const is_symlink of [undefined, null, "false", 0, true, "true", 1]) {
      const unconfirmed = is_symlink !== true && is_symlink !== "true";
      const entry = is_symlink === undefined ? {} : { is_symlink };
      listings.set("/", [{ name: jar, is_file: true, ...entry }, { name: "old-jars", is_file: false, is_symlink: false }]);
      await assert.rejects(move(`old-jars/${jar}`), unconfirmed ? /symlink status could not be confirmed/ : /not a regular file/, `jar ${String(is_symlink)}`);
      listings.set("/", [{ name: jar, is_file: true, is_symlink: false }, { name: "old-jars", is_file: false, ...entry }]);
      await assert.rejects(move(`old-jars/${jar}`), unconfirmed ? /symlink status could not be confirmed/ : /not a regular folder/, `folder ${String(is_symlink)}`);
    }
    listings.set("/", [{ name: jar, is_file: true, is_symlink: false }, { name: "old-jars", is_file: true, is_symlink: false }]);
    await assert.rejects(move(`old-jars/${jar}`), /not a regular folder/);
    listings.set("/", [{ name: jar, is_file: true, is_symlink: false }]);
    await assert.rejects(move(`old-jars-1.17.1/${jar}`), /does not exist/);
    listings.set("/", [{ name: jar, is_file: false, is_symlink: false }, { name: "old-jars", is_file: false, is_symlink: false }]);
    await assert.rejects(move(`old-jars/${jar}`), /not a regular file/);
    listings.set("/", [{ name: "old-jars", is_file: false, is_symlink: false }]);
    await assert.rejects(move(`old-jars/${jar}`), /not a regular file/);
    for (const [from, to] of [
      [jar, `old-jars/paper-1.21.5.jar`],
      [jar, `plugins/${jar}`],
      [`old-jars/${jar}`, jar],
      ["server.jar", "old-jars/server.jar"],
      [jar, `old-jars/../${jar}`],
    ]) {
      await assert.rejects(move(to, from), /Refused|Invalid path/, `${from} -> ${to}`);
    }
    assert.equal(calls.length, 0, "refused moves never reach the panel");
  } finally {
    listings.clear();
  }
});

test("the typed meta tools build prefix and suffix commands, and the writes are DESTRUCTIVE", async () => {
  running = true;
  silent = false;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createMcpServer(client).connect(serverSide);
  const mcp = new Client({ name: "test", version: "0" });
  await mcp.connect(clientSide);
  const tools = new Map((await mcp.listTools()).tools.map((t) => [t.name, t]));
  for (const name of ["lp_group_meta_set", "lp_group_meta_unset"]) {
    assert.match(tools.get(name)!.description!, /^DESTRUCTIVE:/, name);
    assert.equal(tools.get(name)!.annotations?.destructiveHint, true, name);
  }
  assert.equal(tools.get("lp_group_meta_info")!.annotations?.readOnlyHint, true);
  commands.length = 0;
  await mcp.callTool({ name: "lp_group_meta_set", arguments: { group: "builder", kind: "prefix", priority: 100, value: "&a[Builder] " } });
  await mcp.callTool({ name: "lp_group_meta_unset", arguments: { group: "builder", kind: "suffix", priority: 5 } });
  await mcp.callTool({ name: "lp_group_meta_info", arguments: { group: "builder" } });
  const bad = await mcp.callTool({ name: "lp_group_meta_set", arguments: { group: "builder", kind: "prefix", priority: 1, value: 'x" world=y' } });
  assert.equal(bad.isError, true);
  assert.deepEqual(commands, ['lp group builder meta setprefix 100 "&a[Builder] "', "lp group builder meta removesuffix 5", "lp group builder meta info"]);
  await mcp.close();
});

// Plugin updater, against the fake panel above and fake plugin sources.

const NOW = Date.parse("2026-12-04T12:00:00.000Z");
const STAMP = "2026-12-04T12-00-00-000Z";
const OLD = "2026-11-01T00:00:00Z";
const MC = "26.3";
const LP_VERSIONS = "https://api.modrinth.com/v2/project/Vebnzrzj/version";

/** A jar: a zip with deflated entries, such as { "plugin.yml": "name: X\nversion: 1.0\n" }. */
function zipOf(entries: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const raw = Buffer.from(text);
    const data = deflateRawSync(raw);
    const n = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(n.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(n.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, n, data);
    central.push(entry, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const pluginJar = (name: string, version: string, extra = "") => zipOf({ "plugin.yml": `name: ${name}\nversion: ${version}\nmain: x.Main\n${extra}`, "x/Main.class": "code" });
const sha = (type: string, b: Buffer) => createHash(type).update(b).digest("hex");

function lpVersion(v: string, bytes: Buffer, o: { type?: string; date?: string; loaders?: string[]; games?: string[]; hash?: string | null; url?: string } = {}) {
  const filename = `LuckPerms-Bukkit-${v}.jar`;
  return {
    version_number: v,
    version_type: o.type ?? "release",
    date_published: o.date ?? OLD,
    loaders: o.loaders ?? ["bukkit", "paper"],
    game_versions: o.games ?? [MC],
    files: [{ url: o.url ?? `https://cdn.modrinth.com/data/Vebnzrzj/${filename}`, filename, primary: true, hashes: o.hash === null ? {} : { sha512: o.hash ?? sha("sha512", bytes) } }],
  };
}

/** Fake plugin sources: each URL maps to a response; any other URL fails the test. */
function sources(routes: Record<string, () => Response>) {
  const fetched: string[] = [];
  const fetch = async (url: string) => {
    fetched.push(url);
    const route = routes[url];
    if (!route) throw new Error(`unexpected fetch of ${url}`);
    return route();
  };
  return { fetch, fetched };
}
const jsonOf = (v: unknown) => () => new Response(JSON.stringify(v));
const bytesOf = (b: Buffer) => () => new Response(new Uint8Array(b));
const redirectTo = (location: string) => () => new Response(null, { status: 302, headers: { location } });

const updaterFor = (fetch: (url: string) => Promise<Response>, c = client) =>
  new PluginUpdater(c, { minAgeHours: 72, fetch, now: () => NOW, restartTimeoutMs: 3000, pollMs: 20, consoleWaitMs: 300 });

/** An empty server with plugins/ and a live console reporting Minecraft 26.3 and no players. */
function resetServer(installed: Record<string, Buffer> = {}) {
  binFiles.clear();
  dirs.clear();
  attrOverride.clear();
  panelShape = "legacy";
  listings.clear();
  calls.length = 0;
  powers.length = 0;
  onPower = undefined;
  uploadMode = "ok";
  failUploads.clear();
  client.pluginRecoveriesFor("5f1680e2").clear();
  renameFails = undefined;
  renameErrorsAfter = undefined;
  renameNoop = undefined;
  powerFails = false;
  running = true;
  silent = false;
  dirs.add("plugins");
  files.delete("version_history.json");
  files.delete(".paper/version_history.json");
  files.set("logs/latest.log", "[11:00:00 INFO]: Done (5.0s)! For help, type \"help\"\n");
  consoleReplies.clear();
  consoleReplies.set("version", [`[12:00:01 INFO]: This server is running Paper version ${MC}-12-main@abc (MC: ${MC}) (Implementing API version ${MC}-R0.1-SNAPSHOT)`]);
  consoleReplies.set("list", ["[12:00:01 INFO]: There are 0 of a max of 20 players online: "]);
  for (const [jar, bytes] of Object.entries(installed)) binFiles.set(`plugins/${jar}`, bytes);
}

const LP_OLD = pluginJar("LuckPerms", "5.5.10");
const LP_NEW = pluginJar("LuckPerms", "5.5.70");
const lpRoutes = (versions: unknown[], extra: Record<string, () => Response> = {}) => ({
  [LP_VERSIONS]: jsonOf(versions),
  "https://cdn.modrinth.com/data/Vebnzrzj/LuckPerms-Bukkit-5.5.70.jar": bytesOf(LP_NEW),
  ...extra,
});

test("the plugin updater tools register only with PEBBLEHOST_ENABLE_PLUGIN_UPDATER, which loosens no file guard", async () => {
  const toolsFor = async (c: PebbleHostClient) => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createMcpServer(c).connect(serverSide);
    const mcp = new Client({ name: "test", version: "0" });
    await mcp.connect(clientSide);
    const { tools } = await mcp.listTools();
    await mcp.close();
    return new Map(tools.map((t) => [t.name, t]));
  };
  const off = await toolsFor(client);
  assert.ok(!off.has("plugin_updates_check") && !off.has("plugin_update"));
  const updaterClient = new PebbleHostClient(loadConfig({ PEBBLEHOST_API_KEY: KEY, PEBBLEHOST_PANEL_URL: panelUrl, PEBBLEHOST_SERVER_ID: "5f1680e2", PEBBLEHOST_ENABLE_PLUGIN_UPDATER: "true" }));
  const on = await toolsFor(updaterClient);
  assert.equal(on.get("plugin_updates_check")!.annotations?.readOnlyHint, true);
  assert.match(on.get("plugin_update")!.description!, /^DESTRUCTIVE:/);
  assert.equal(on.get("plugin_update")!.annotations?.destructiveHint, true);
  assert.ok(!on.has("compress_files"), "the updater flag does not turn on PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES");

  assert.equal(loadConfig({ PEBBLEHOST_API_KEY: KEY }).enablePluginUpdater, false);
  assert.equal(updaterClient.pluginMinAgeHours, 72);
  assert.equal(loadConfig({ PEBBLEHOST_API_KEY: KEY, PEBBLEHOST_ENABLE_PLUGIN_UPDATER: "true", PEBBLEHOST_PLUGIN_MIN_AGE_HOURS: "24" }).pluginMinAgeHours, 24);
  assert.throws(() => loadConfig({ PEBBLEHOST_API_KEY: KEY, PEBBLEHOST_ENABLE_PLUGIN_UPDATER: "true", PEBBLEHOST_PLUGIN_MIN_AGE_HOURS: "-1" }), /MIN_AGE_HOURS/);
  assert.equal(loadConfig({ PEBBLEHOST_API_KEY: KEY, PEBBLEHOST_PLUGIN_MIN_AGE_HOURS: "-1" }).pluginMinAgeHours, undefined, "ignored with the updater off");

  // upload_file_from_url and upload_local_file still refuse plugin jars with the updater on.
  calls.length = 0;
  await assert.rejects(updaterClient.pullFile("5f1680e2", "https://cdn.modrinth.com/x.jar", "plugins", "LuckPerms.jar"), /Refused/);
  await assert.rejects(updaterClient.uploadFile("5f1680e2", "LuckPerms.jar", new Uint8Array(1), "plugins"), /Refused/);
  assert.equal(calls.length, 0);
});

test("the updater only touches registry jars, and no file tool can write into old-jars/plugins/", async () => {
  resetServer({ "LuckPerms.jar": LP_OLD });
  const { fetch, fetched } = sources({});
  const updater = updaterFor(fetch);
  await assert.rejects(updater.update("5f1680e2", ["AuctionHousePlugin.jar"], false), /not in the plugin source registry/);
  await assert.rejects(updater.update("5f1680e2", ["plugins/LuckPerms.jar"], false), /not in the plugin source registry/);
  await assert.rejects(updater.update("5f1680e2", ["LuckPerms.jar", "LuckPerms.jar"], false), /named twice/);
  await assert.rejects(client.updaterMove("5f1680e2", "plugins/Evil.jar", `old-jars/plugins/Evil.jar.${STAMP}`), /Refused/);
  await assert.rejects(client.updaterMove("5f1680e2", "plugins/LuckPerms.jar", "old-jars/plugins/LuckPerms.jar"), /Refused/);
  await assert.rejects(client.updaterMove("5f1680e2", "plugins/LuckPerms.jar", `plugins/disabled/LuckPerms.jar.${STAMP}`), /Refused/);
  await assert.rejects(client.updaterUploadJar("5f1680e2", "Evil.jar", new Uint8Array(1)), /not in the plugin source registry/);
  const writesBefore = writes.length;
  for (const p of [`old-jars/plugins/Evil.jar.needs-owner.${STAMP}`, `old-jars/plugins/LuckPerms.jar.needs-owner.x`, `plugins/LuckPerms.jar.needs-owner.${STAMP}`, "ops.json"]) {
    await assert.rejects(client.updaterWriteMarker("5f1680e2", p, "x"), /only writes recovery markers/, p);
  }
  assert.equal(writes.length, writesBefore, "refused markers never reach the panel");
  await assert.rejects(client.updaterDownload("5f1680e2", "ops.json", 10), /Refused/);
  await assert.rejects(client.updaterReadText("5f1680e2", "ops.json" as "logs/latest.log"), /Refused/);
  assert.equal(calls.length, 0);
  assert.deepEqual(fetched, []);

  // File tools: nothing in old-jars/plugins/ (or the old-jars folder itself) is created, changed, moved, deleted, or restored.
  const archived = `old-jars/plugins/LuckPerms.jar.${STAMP}`;
  for (const p of ["old-jars/plugins/notes.yml", "OLD-JARS/Plugins/x.txt", "old-jars%2Fplugins/x.txt", "old-jars/plugins./x.txt"]) {
    await assert.rejects(client.writeFile("5f1680e2", p, "x"), /Refused/, p);
  }
  await assert.rejects(client.renameFile("5f1680e2", archived, "plugins/LuckPerms.jar"), /Refused/);
  await assert.rejects(client.renameFile("5f1680e2", "plugins/LuckPerms.jar", "old-jars/plugins/LuckPerms.jar"), /Refused/);
  await assert.rejects(client.renameFile("5f1680e2", "notes.txt", "old-jars/plugins/notes.txt"), /Refused/);
  await assert.rejects(client.renameFile("5f1680e2", "old-jars", "jars"), /Refused/);
  await assert.rejects(client.renameFile("5f1680e2", "jars", "old-jars"), /Refused/);
  await assert.rejects(client.deleteFiles("5f1680e2", [archived], false), /Refused/);
  await assert.rejects(client.deleteFiles("5f1680e2", ["old-jars"], true), /Refused/);
  await assert.rejects(client.restoreFiles("5f1680e2", [archived]), /Refused/);
  await assert.rejects(client.createFolder("5f1680e2", "old-jars/plugins"), /Refused/);
  await assert.rejects(client.pullFile("5f1680e2", "https://example.com/a.yml", "old-jars/plugins", "a.yml"), /Refused/);
  await assert.rejects(client.uploadFile("5f1680e2", "a.yml", new Uint8Array(1), "old-jars/plugins"), /Refused/);
  const archives = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false, allowJarsAndArchives: true });
  await assert.rejects(archives.compressFiles("5f1680e2", ["old-jars/plugins/x"]), /Refused/);
  await assert.rejects(archives.pullFile("5f1680e2", "https://example.com/a.jar", "old-jars/plugins", "a.jar"), /Refused/);
  assert.equal(calls.length, 0);
  // Other old-jars/ paths are unchanged: a text file outside old-jars/plugins/ still works.
  await client.writeFile("5f1680e2", "old-jars/README.txt", "ok");
});

test("source downloads stay on the source's https hosts, redirects included, within the size cap", async () => {
  const hosts = SOURCE_HOSTS.modrinth;
  const { fetch, fetched } = sources({
    "https://cdn.modrinth.com/a.jar": redirectTo("https://evil.example/a.jar"),
    "https://cdn.modrinth.com/b.jar": redirectTo("https://release-assets.githubusercontent.com/b.jar"),
    "https://cdn.modrinth.com/c.jar": redirectTo("http://cdn.modrinth.com/c.jar"),
    "https://cdn.modrinth.com/d.jar": redirectTo("/data/d.jar"),
    "https://cdn.modrinth.com/data/d.jar": bytesOf(Buffer.from("ok")),
    "https://cdn.modrinth.com/big.jar": () => new Response(new Uint8Array(11)),
    "https://cdn.modrinth.com/loop.jar": redirectTo("https://cdn.modrinth.com/loop.jar"),
  });
  await assert.rejects(fetchAllowed(fetch, "https://evil.example/a.jar", hosts, 10), /not an allowed host/);
  await assert.rejects(fetchAllowed(fetch, "http://cdn.modrinth.com/a.jar", hosts, 10), /not https/);
  await assert.rejects(fetchAllowed(fetch, "https://cdn.modrinth.com:8443/a.jar", hosts, 10), /port/);
  await assert.rejects(fetchAllowed(fetch, "https://user@cdn.modrinth.com/a.jar", hosts, 10), /credentials/);
  await assert.rejects(fetchAllowed(fetch, "https://cdn.modrinth.com/a.jar", hosts, 10), /evil\.example is not an allowed host/);
  await assert.rejects(fetchAllowed(fetch, "https://cdn.modrinth.com/b.jar", hosts, 10), /not an allowed host/, "another source's host");
  await assert.rejects(fetchAllowed(fetch, "https://cdn.modrinth.com/c.jar", hosts, 10), /not https/);
  await assert.rejects(fetchAllowed(fetch, "https://cdn.modrinth.com/big.jar", hosts, 10), /larger than/);
  await assert.rejects(fetchAllowed(fetch, "https://cdn.modrinth.com/loop.jar", hosts, 10), /redirects/);
  assert.equal(Buffer.from(await fetchAllowed(fetch, "https://cdn.modrinth.com/d.jar", hosts, 10)).toString(), "ok");
  assert.ok(!fetched.some((u) => !u.startsWith("https://cdn.modrinth.com/")), "nothing off the allowlist was requested");
});

test("plugin_updates_check skips pre-release, young, incompatible, unhashed, off-host, and older builds and reports a major update", async () => {
  resetServer({ "LuckPerms.jar": LP_OLD });
  const good = pluginJar("LuckPerms", "5.5.60");
  const { fetch } = sources(lpRoutes([
    lpVersion("6.0.0", good),
    lpVersion("5.5.80", good, { type: "beta" }),
    lpVersion("5.5.79", good, { date: "2026-12-04T11:00:00Z" }),
    lpVersion("5.5.78", good, { games: ["26.2"] }),
    lpVersion("5.5.77", good, { loaders: ["fabric"] }),
    lpVersion("5.5.76", good, { hash: null }),
    lpVersion("5.5.75", good, { url: "https://evil.example/LuckPerms-Bukkit-5.5.75.jar" }),
    lpVersion("5.5.74-SNAPSHOT", good),
    // The primary file doesn't match the registry pattern; a matching secondary file is never picked instead.
    { ...lpVersion("5.5.73", good), files: [
      { url: "https://cdn.modrinth.com/data/Vebnzrzj/LuckPerms-Fabric-5.5.73.jar", filename: "LuckPerms-Fabric-5.5.73.jar", primary: true, hashes: { sha512: sha("sha512", good) } },
      { url: "https://cdn.modrinth.com/data/Vebnzrzj/LuckPerms-Bukkit-5.5.73.jar", filename: "LuckPerms-Bukkit-5.5.73.jar", primary: false, hashes: { sha512: sha("sha512", good) } },
    ] },
    lpVersion("5.5.70", LP_NEW),
    lpVersion("5.5.60", good),
    lpVersion("5.5.5", good, { type: "beta" }),
  ]));
  const report = await updaterFor(fetch).check("5f1680e2");
  assert.equal(report.minecraft_version, MC);
  const lp = report.plugins.find((p) => p.jar === "LuckPerms.jar")!;
  assert.equal(lp.installed_version, "5.5.10");
  assert.deepEqual(lp.candidate, { version: "5.5.70", published: OLD, hash_type: "sha512", compatibility: `declared for Minecraft ${MC}`, file: "LuckPerms-Bukkit-5.5.70.jar" });
  assert.equal(lp.major_update?.version, "6.0.0");
  const skipped = lp.skipped!.join("\n");
  for (const re of [/5\.5\.80: pre-release/, /5\.5\.79: published .* less than 72 hours/, /5\.5\.78: not declared for Minecraft 26\.3/, /5\.5\.77: not for Paper/, /5\.5\.76: no published sha512/, /5\.5\.75: Refused: evil\.example is not an allowed host/, /5\.5\.74-SNAPSHOT: pre-release/, /5\.5\.73: primary file LuckPerms-Fabric-5\.5\.73\.jar does not match/]) {
    assert.match(skipped, re);
  }
  assert.doesNotMatch(skipped, /5\.5\.5:|5\.5\.60|5\.5\.70/, "older and accepted builds are not listed as skipped");
  assert.match(report.plugins.find((p) => p.jar === "TAB.jar")!.error!, /not installed/);
});

test("the Minecraft version comes from the live server, and the updater refuses without it", async () => {
  resetServer({ "LuckPerms.jar": LP_OLD });
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  const updater = updaterFor(fetch);
  // Without a version line on the console, Paper's version_history.json is used.
  consoleReplies.delete("version");
  files.set("version_history.json", JSON.stringify({ currentVersion: `${MC}-12-main@abc (MC: ${MC})` }));
  assert.equal(await updater.minecraftVersion("5f1680e2"), MC);
  files.delete("version_history.json");
  await assert.rejects(updater.check("5f1680e2"), /Minecraft version could not be determined/);
  await assert.rejects(updater.update("5f1680e2", ["LuckPerms.jar"], false), /Minecraft version could not be determined/);
  resetServer({ "LuckPerms.jar": LP_OLD });
  files.set("version_history.json", JSON.stringify({ currentVersion: "x (MC: 26.2)" }));
  await assert.rejects(updater.check("5f1680e2"), /version is unclear \(the version command says 26\.3, version_history\.json says 26\.2\)/);
  assert.equal(calls.filter((c) => c.path === "files/rename").length, 0);
});

test("plugin_update refuses a bad hash, missing hash, wrong name, missing dependency, major change, and an off-host redirect, changing nothing", async () => {
  const unchanged = () => {
    assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
    assert.ok(![...binFiles.keys()].some((p) => p.startsWith("old-jars")));
    assert.equal(uploads.filter((u) => u.directory === "/plugins").length, uploadsBefore);
  };
  const uploadsBefore = uploads.filter((u) => u.directory === "/plugins").length;
  const run = async (versions: unknown[], extra: Record<string, () => Response> = {}) => {
    resetServer({ "LuckPerms.jar": LP_OLD });
    const { fetch } = sources(lpRoutes(versions, extra));
    const { results } = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
    unchanged();
    assert.deepEqual(powers, []);
    return results[0];
  };
  const url = "https://cdn.modrinth.com/data/Vebnzrzj/LuckPerms-Bukkit-5.5.70.jar";

  assert.match((await run([lpVersion("5.5.70", LP_NEW, { hash: sha("sha512", LP_OLD) })])).reason!, /does not match its published sha512/);
  const noHash = await run([lpVersion("5.5.70", LP_NEW, { hash: null })]);
  assert.equal(noHash.status, "no update");
  assert.match(noHash.skipped!.join(), /no published sha512/);
  const wrongName = pluginJar("LuckPermz", "5.5.70");
  assert.match((await run([lpVersion("5.5.70", wrongName)], { [url]: bytesOf(wrongName) })).reason!, /plugin name is "LuckPermz", not "LuckPerms"/);
  const notZip = Buffer.from("not a jar");
  assert.match((await run([lpVersion("5.5.70", notZip)], { [url]: bytesOf(notZip) })).reason!, /not a valid plugin jar: not a valid zip/);
  const noYml = zipOf({ "x/Main.class": "code" });
  assert.match((await run([lpVersion("5.5.70", noYml)], { [url]: bytesOf(noYml) })).reason!, /no plugin\.yml or paper-plugin\.yml/);
  const needsVault = pluginJar("LuckPerms", "5.5.70", "depend: [Vault]\n");
  assert.match((await run([lpVersion("5.5.70", needsVault)], { [url]: bytesOf(needsVault) })).reason!, /requires Vault, which is not installed/);
  const paperNeedsVault = zipOf({ "paper-plugin.yml": "name: LuckPerms\nversion: 5.5.70\ndependencies:\n  server:\n    Vault:\n      required: true\n    Other:\n      required: false\n" });
  assert.match((await run([lpVersion("5.5.70", paperNeedsVault)], { [url]: bytesOf(paperNeedsVault) })).reason!, /requires Vault/);
  assert.match((await run([lpVersion("6.0.0", LP_NEW)])).reason!, /only a major version change \(5\.5\.10 to 6\.0\.0\).*owner/);
  // The source says 5.5.70, but the jar inside says 6.0.0.
  const sneaky = pluginJar("LuckPerms", "6.0.0");
  assert.match((await run([lpVersion("5.5.70", sneaky)], { [url]: bytesOf(sneaky) })).reason!, /major version change; plugin_update never does those/);
  // The old jar provides a name another plugin may depend on; the new one drops it.
  resetServer({ "LuckPerms.jar": pluginJar("LuckPerms", "5.5.10", "provides: [LuckPermsAPI]\n") });
  {
    const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
    const r = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
    assert.match(r.reason!, /no longer provides LuckPermsAPI/);
    assert.ok(![...binFiles.keys()].some((p) => p.startsWith("old-jars")));
    assert.deepEqual(powers, []);
  }
  const older = pluginJar("LuckPerms", "5.5.1");
  assert.match((await run([lpVersion("5.5.70", older)], { [url]: bytesOf(older) })).reason!, /not newer than 5\.5\.10/);
  assert.match((await run([lpVersion("5.5.70", LP_NEW)], { [url]: redirectTo("https://evil.example/lp.jar") })).reason!, /evil\.example is not an allowed host/);

  // GitHub: an asset without a published digest is never a candidate.
  resetServer({ "BungeeGuard.jar": pluginJar("BungeeGuard", "1.4-SNAPSHOT") });
  const { fetch } = sources({
    "https://api.github.com/repos/lucko/BungeeGuard/releases?per_page=20": jsonOf([
      { tag_name: "v1.5.0", published_at: OLD, assets: [{ name: "BungeeGuard.jar", digest: null, browser_download_url: "https://github.com/lucko/BungeeGuard/releases/download/v1.5.0/BungeeGuard.jar" }] },
      { tag_name: "v1.6.0", prerelease: true, published_at: OLD, assets: [] },
    ]),
  });
  const gh = (await updaterFor(fetch).update("5f1680e2", ["BungeeGuard.jar"], false)).results[0];
  assert.equal(gh.status, "no update");
  assert.match(gh.skipped!.join("\n"), /v1\.5\.0: no published sha256 digest/);
  assert.match(gh.skipped!.join("\n"), /v1\.6\.0: pre-release/);
});

test("plugin_update archives the old jar, uploads the new one under the same name, verifies it, and never overwrites an archive", async () => {
  resetServer({ "LuckPerms.jar": LP_OLD });
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  const result = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false);
  assert.deepEqual(result.results[0], {
    jar: "LuckPerms.jar",
    plugin: "LuckPerms",
    source: "Modrinth project Vebnzrzj",
    status: "staged",
    old_version: "5.5.10",
    new_version: "5.5.70",
    hash_checked: "sha512 matched the published hash",
    upload_verified: "the jar downloaded again from plugins/ has the new jar's sha256",
    archive_path: `old-jars/plugins/LuckPerms.jar.${STAMP}`,
    reason: undefined,
    load_result: "staged: loads at the next restart",
  });
  assert.match(result.restart, /restart was false/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_NEW);
  assert.deepEqual(binFiles.get(`old-jars/plugins/LuckPerms.jar.${STAMP}`), LP_OLD);
  assert.deepEqual([...binFiles.keys()].filter((p) => p.startsWith("plugins/")), ["plugins/LuckPerms.jar"], "never two copies");
  assert.ok(dirs.has("old-jars") && dirs.has("old-jars/plugins"));
  assert.deepEqual(powers, []);

  // An existing archive name is refused, not overwritten.
  resetServer({ "LuckPerms.jar": LP_OLD });
  binFiles.set(`old-jars/plugins/LuckPerms.jar.${STAMP}`, Buffer.from("earlier"));
  dirs.add("old-jars").add("old-jars/plugins");
  assert.match((await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0].reason!, /already exists, and archives are never overwritten/);
  assert.deepEqual(binFiles.get(`old-jars/plugins/LuckPerms.jar.${STAMP}`), Buffer.from("earlier"));
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);

  // Symlink status fails closed for the jar and for each archive folder.
  for (const path of ["plugins/LuckPerms.jar", "old-jars", "old-jars/plugins"]) {
    for (const is_symlink of [undefined, true, "false"]) {
      resetServer({ "LuckPerms.jar": LP_OLD });
      dirs.add("old-jars").add("old-jars/plugins");
      attrOverride.set(path, { is_symlink });
      const r = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0];
      assert.equal(r.status, "refused", `${path} ${String(is_symlink)}`);
      assert.match(r.reason!, /symlink status could not be confirmed/);
      assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
    }
  }
});

test("plugin_update moves the old jar back when the upload fails or does not verify", async () => {
  resetServer({ "LuckPerms.jar": LP_OLD });
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  uploadMode = "fail";
  const failed = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(failed.status, "failed");
  assert.match(failed.reason!, /Uploading the new jar failed .*The old jar was moved back to plugins\/LuckPerms\.jar\./);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
  assert.ok(!binFiles.has(`old-jars/plugins/LuckPerms.jar.${STAMP}`));
  assert.deepEqual(powers, []);

  resetServer({ "LuckPerms.jar": LP_OLD });
  uploadMode = "corrupt";
  const corrupt = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(corrupt.status, "failed");
  assert.match(corrupt.reason!, /did not match the new jar's hash.*old jar was moved back.*new one to old-jars\/plugins\/LuckPerms\.jar\.failed\./);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
  const failedCopy = [...binFiles.keys()].find((p) => p.startsWith("old-jars/plugins/LuckPerms.jar.failed."));
  assert.ok(failedCopy, "the bad upload is kept, not deleted");
  assert.deepEqual(powers, []);
});

test("plugin_update restarts only with 0 players online", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  for (const [reply, expect] of [
    ["[12:00:01 INFO]: There are 2 of a max of 20 players online: a, b", /2 player\(s\) online/],
    ["[12:00:01 INFO]: something else", /could not confirm that no players are online/],
  ] as const) {
    resetServer({ "LuckPerms.jar": LP_OLD });
    consoleReplies.set("list", [reply]);
    const result = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
    assert.match(result.restart, expect);
    assert.equal(result.results[0].status, "staged");
    assert.equal(result.results[0].load_result, "staged: loads at the next restart");
    assert.deepEqual(powers, []);
    assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_NEW);
  }
});

test("after a restart, a plugin that fails to enable is rolled back and the server restarts once more", async () => {
  const VB_OLD = pluginJar("ViaBackwards", "5.12.0", "depend: [ViaVersion]\n");
  const VB_NEW = pluginJar("ViaBackwards", "5.12.3", "depend: [ViaVersion]\n");
  resetServer({ "LuckPerms.jar": LP_OLD, "ViaBackwards.jar": VB_OLD, "ViaVersion.jar": pluginJar("ViaVersion", "5.12.3") });
  const vbUrl = "https://hangarcdn.papermc.io/plugins/ViaVersion/ViaBackwards/versions/5.12.3/PAPER/ViaBackwards-5.12.3.jar";
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], {
    "https://hangar.papermc.io/api/v1/projects/ViaVersion/ViaBackwards/versions?limit=25&offset=0&platform=PAPER&channel=Release": jsonOf({
      result: [
        { name: "5.12.4-SNAPSHOT", createdAt: OLD, channel: { name: "Snapshot" }, downloads: {}, platformDependencies: { PAPER: [MC] } },
        { name: "5.12.3", createdAt: OLD, channel: { name: "Release" }, downloads: { PAPER: { fileInfo: { name: "ViaBackwards-5.12.3.jar", sha256Hash: sha("sha256", VB_NEW) }, downloadUrl: vbUrl } }, platformDependencies: { PAPER: [MC] } },
      ],
    }),
    [vbUrl]: bytesOf(VB_NEW),
  }));
  const boots = [
    "[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70\n[12:01:01 ERROR]: Error occurred while enabling ViaBackwards v5.12.3 (Is it up to date?)\n[12:01:02 INFO]: Done (3.2s)! For help, type \"help\"\n",
    "[12:02:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70\n[12:02:01 INFO]: [ViaBackwards] Enabling ViaBackwards v5.12.0\n[12:02:02 INFO]: Done (3.0s)! For help, type \"help\"\n",
  ];
  onPower = () => files.set("logs/latest.log", boots[powers.length - 1]);
  const result = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar", "ViaBackwards.jar"], true);
  const [lp, vb] = result.results;
  assert.deepEqual(powers, ["restart", "restart"]);
  assert.equal(lp.status, "enabled");
  assert.equal(lp.load_result, "enabled v5.5.70, with no load or enable errors in logs/latest.log | Enabled again after the rollback restart.");
  assert.equal(vb.status, "rolled back");
  assert.equal(vb.hash_checked, "sha256 matched the published hash");
  assert.match(vb.load_result!, /^failed: no "Enabling ViaBackwards v5\.12\.3" line.*\[12:01:01 ERROR\]: Error occurred while enabling ViaBackwards v5\.12\.3.*old version enabled again/);
  assert.deepEqual(binFiles.get("plugins/ViaBackwards.jar"), VB_OLD);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_NEW);
  const failedCopy = [...binFiles.keys()].find((p) => p.startsWith("old-jars/plugins/ViaBackwards.jar.failed."));
  assert.deepEqual(binFiles.get(failedCopy!), VB_NEW);
  assert.match(result.restart, /rolled back, and the server was restarted once more/);

  // A missing enable line also counts as a failure; with players online after it, no second restart.
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => {
    files.set("logs/latest.log", "[12:03:00 INFO]: Done (3.0s)! For help, type \"help\"\n");
    consoleReplies.set("list", ["[12:03:01 INFO]: There are 1 of a max of 20 players online: a"]);
  };
  const second = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
  assert.deepEqual(powers, ["restart"]);
  assert.equal(second.results[0].status, "rolled back");
  assert.match(second.results[0].load_result!, /no "Enabling LuckPerms v5\.5\.70" line.*loads at the next restart/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
});

// Exact lines from a live Paper 26.2 build 135 server, which has no version_history.json.
const PAPER_262_VERSION = "[12:00:01 INFO]: This server is running Paper version 26.2-135-ver/26.2@e4d6dfd (2026-10-25T11:18:00Z) (Implementing API version 26.2.build.135-stable)";
const PAPER_262_LOG = [
  "[11:58:00] [ServerMain/INFO]: [bootstrap] Loading Paper 26.2-135-ver/26.2@e4d6dfd (2026-10-25T11:18:00Z) for Minecraft 26.2",
  "[11:58:02] [Server thread/INFO]: Starting minecraft server version 26.2",
  "[11:58:09] [Server thread/INFO]: Done (7.1s)! For help, type \"help\"",
  "",
].join("\n");

test("the Minecraft version is read from Paper 26.x's version line and latest.log, without version_history.json", async () => {
  // The parsers: 26.x's API version form, the older forms, and only the server's own lines.
  assert.equal(versionFromVersionCommand([PAPER_262_VERSION]), "26.2");
  assert.equal(versionFromVersionCommand(["[12:00:01 INFO]: This server is running Paper version 1.21.4-232-ver/1.21.4@abc (MC: 1.21.4) (Implementing API version 1.21.4-R0.1-SNAPSHOT)"]), "1.21.4");
  assert.equal(versionFromVersionCommand(["[12:00:01 INFO]: This server is running Paper version git-Paper-1 (Implementing API version 1.20.4-R0.1-SNAPSHOT)"]), "1.20.4");
  assert.equal(versionFromVersionCommand(["[12:00:01 INFO]: [SomePlugin] Hooked into server (MC: 1.8.8)", "[12:00:01 INFO]: Checking version, please wait..."]), undefined);
  assert.deepEqual(versionsFromLog(PAPER_262_LOG), ["26.2"]);
  assert.deepEqual(versionsFromLog("[12:00:00 INFO]: Starting minecraft server version 1.21.4\n"), ["1.21.4"]);
  assert.deepEqual(versionsFromLog("[12:00:00] [Server thread/INFO]: [Evil] Starting minecraft server version 1.8.8\n[12:00:01] [Server thread/INFO]: [Evil] running (MC: 1.8.8)\n"), [], "plugin lines don't count");
  assert.deepEqual(versionsFromLog("[12:00:00] [Server thread/INFO]: Starting minecraft server version 26.2\n[13:00:00] [Server thread/INFO]: Starting minecraft server version 26.3\n"), ["26.2", "26.3"]);
  // A plugin quoting the version line, after its own tag or mid-line, never supplies the version.
  assert.equal(versionFromVersionCommand(["[12:00:01 INFO]: [Evil] This server is running Paper version 1.8.8-1 (MC: 1.8.8)"]), undefined);
  assert.equal(versionFromVersionCommand(["[12:00:01 INFO]: <Steve> This server is running Paper version 1.8.8-1 (MC: 1.8.8)"]), undefined);

  const mvJar = pluginJar("Multiverse-Core", "5.8.0");
  const { fetch } = sources({ "https://api.modrinth.com/v2/project/3wmN97b8/version": jsonOf([]) });
  const updater = updaterFor(fetch);

  // Console and log agree, no version_history.json: both tools work, and the check shows the version from plugin.yml, not the file name.
  resetServer({ "multiverse-core-5.8.1.jar": mvJar });
  consoleReplies.set("version", [PAPER_262_VERSION]);
  files.set("logs/latest.log", PAPER_262_LOG);
  assert.ok(!files.has("version_history.json"));
  const report = await updater.check("5f1680e2");
  assert.equal(report.minecraft_version, "26.2");
  const mv = report.plugins.find((p) => p.jar === "multiverse-core-5.8.1.jar")!;
  assert.equal(mv.installed_version, "5.8.0");
  assert.equal((await updater.update("5f1680e2", ["multiverse-core-5.8.1.jar"], false)).minecraft_version, "26.2");

  // The log alone is enough (the console printed nothing it recognizes); so is the console alone.
  consoleReplies.set("version", ["[12:00:01 INFO]: Checking version, please wait..."]);
  assert.equal(await updater.minecraftVersion("5f1680e2"), "26.2");
  consoleReplies.set("version", [PAPER_262_VERSION]);
  files.set("logs/latest.log", "[12:00:00] [Server thread/INFO]: Done (5.0s)!\n");
  assert.equal(await updater.minecraftVersion("5f1680e2"), "26.2");

  // Newer Paper keeps version_history.json in .paper/; it counts as a source too.
  files.set(".paper/version_history.json", JSON.stringify({ currentVersion: "26.2-135-ver/26.2@e4d6dfd (MC: 26.2)" }));
  consoleReplies.set("version", ["[12:00:01 INFO]: Checking version, please wait..."]);
  assert.equal(await updater.minecraftVersion("5f1680e2"), "26.2");
  files.set(".paper/version_history.json", JSON.stringify({ currentVersion: "x (MC: 26.1.2)" }));
  consoleReplies.set("version", [PAPER_262_VERSION]);
  await assert.rejects(updater.minecraftVersion("5f1680e2"), /unclear \(the version command says 26\.2, \.paper\/version_history\.json says 26\.1\.2\)/);
  files.delete(".paper/version_history.json");

  // Two different startup versions in the log refuse, even when the console names one of them.
  files.set("logs/latest.log", `${PAPER_262_LOG}[13:00:00] [Server thread/INFO]: Starting minecraft server version 26.3\n`);
  await assert.rejects(updater.minecraftVersion("5f1680e2"), /unclear \(the version command says 26\.2, logs\/latest\.log says 26\.2, logs\/latest\.log says 26\.3\)/);

  // Disagreeing sources refuse, and so does nothing at all.
  files.set("logs/latest.log", PAPER_262_LOG.replace("server version 26.2", "server version 26.1.2"));
  await assert.rejects(updater.check("5f1680e2"), /unclear \(the version command says 26\.2, logs\/latest\.log says 26\.1\.2\)/);
  consoleReplies.set("version", ["[12:00:01 INFO]: [SomePlugin] Hooked into server (MC: 26.2)"]);
  files.set("logs/latest.log", "[12:00:00] [Server thread/INFO]: [SomePlugin] ready (MC: 26.2)\n");
  await assert.rejects(updater.check("5f1680e2"), /could not be determined/);
  await assert.rejects(updater.update("5f1680e2", ["multiverse-core-5.8.1.jar"], false), /could not be determined/);
  assert.equal(calls.filter((c) => c.path === "files/rename").length, 0);
});

const MV_OLD = pluginJar("Multiverse-Core", "5.8.1");
const MV_NEW = pluginJar("Multiverse-Core", "5.8.2");
const MV_URL = "https://cdn.modrinth.com/data/3wmN97b8/multiverse-core-5.8.2.jar";
const mvRoutes = {
  "https://api.modrinth.com/v2/project/3wmN97b8/version": jsonOf([
    { version_number: "5.8.2", version_type: "release", date_published: OLD, loaders: ["paper"], game_versions: [MC], files: [{ url: MV_URL, filename: "multiverse-core-5.8.2.jar", primary: true, hashes: { sha512: sha("sha512", MV_NEW) } }] },
  ]),
  [MV_URL]: bytesOf(MV_NEW),
};
const MV_JAR = "multiverse-core-5.8.1.jar";
const boot = (...lines: string[]) => [...lines, "[12:05:00 INFO]: Done (3.0s)! For help, type \"help\"", ""].join("\n");

test("plugin_update finds a jar after a move that reported an error, and never restarts while one may be missing", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], mvRoutes));
  const isArchive = (from: string) => from.startsWith("old-jars/plugins/LuckPerms.jar.");

  // The upload fails and moving the old jar back fails too: the other jar is staged, but nothing restarts.
  resetServer({ "LuckPerms.jar": LP_OLD, [MV_JAR]: MV_OLD });
  failUploads.add("LuckPerms.jar");
  renameFails = isArchive;
  const blocked = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar", MV_JAR], true);
  const [lp, mv] = blocked.results;
  assert.equal(lp.status, "failed");
  assert.equal(lp.needs_owner, true);
  assert.match(lp.reason!, /MOVING THE OLD JAR BACK FAILED/);
  assert.equal(mv.status, "staged");
  assert.match(blocked.restart, /Not restarted: LuckPerms\.jar may not be in plugins\//);
  assert.deepEqual(powers, []);

  // The archive move reports an error after the panel moved the jar: it is moved back, and nothing else changes.
  resetServer({ "LuckPerms.jar": LP_OLD });
  renameErrorsAfter = (from) => from === "plugins/LuckPerms.jar";
  const moved = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0];
  assert.equal(moved.status, "failed");
  assert.equal(moved.needs_owner, undefined);
  assert.match(moved.reason!, /The panel had moved it anyway, so it was moved back to plugins\/LuckPerms\.jar/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
  assert.ok(![...binFiles.keys()].some((p) => p.startsWith("old-jars/plugins/")));

  // The same error when the jar never moved: it is left in place.
  resetServer({ "LuckPerms.jar": LP_OLD });
  renameFails = (from) => from === "plugins/LuckPerms.jar";
  const stayed = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0];
  assert.match(stayed.reason!, /plugins\/LuckPerms\.jar is still in place; nothing was changed/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);

  // Moved anyway, and moving it back fails: the owner must check, so no restart even with another jar staged.
  resetServer({ "LuckPerms.jar": LP_OLD, [MV_JAR]: MV_OLD });
  renameErrorsAfter = (from) => from === "plugins/LuckPerms.jar";
  renameFails = isArchive;
  const stuck = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar", MV_JAR], true);
  assert.equal(stuck.results[0].needs_owner, true);
  assert.match(stuck.results[0].reason!, /MOVING IT BACK FAILED/);
  assert.equal(stuck.results[1].status, "staged");
  assert.deepEqual(powers, []);
});

test("plugin_update restarts only with a log baseline, keeps results when the restart request fails, and matches enable versions exactly", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], mvRoutes));

  // Without a readable log first, a new boot can't be told from the last one: no restart.
  resetServer({ "LuckPerms.jar": LP_OLD });
  files.delete("logs/latest.log");
  const noLog = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
  assert.match(noLog.restart, /Not restarted: logs\/latest\.log could not be read first/);
  assert.equal(noLog.results[0].status, "staged");
  assert.deepEqual(powers, []);

  // A failed restart request still returns every result with its archive path.
  resetServer({ "LuckPerms.jar": LP_OLD });
  powerFails = true;
  const noPower = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
  assert.match(noPower.restart, /The restart request failed .*node unreachable.*nothing was rolled back/);
  assert.equal(noPower.results[0].status, "staged");
  assert.equal(noPower.results[0].archive_path, `old-jars/plugins/LuckPerms.jar.${STAMP}`);
  assert.match(noPower.results[0].load_result!, /^unknown: the restart request failed/);

  // "v5.5.701" is not 5.5.70: rolled back, and the old version is checked after the second boot.
  resetServer({ "LuckPerms.jar": LP_OLD });
  const boots = [boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.701"), boot("[12:02:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.10")];
  onPower = () => files.set("logs/latest.log", boots[powers.length - 1]);
  const exact = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.deepEqual(powers, ["restart", "restart"]);
  assert.equal(exact.status, "rolled back");
  assert.match(exact.load_result!, /no "Enabling LuckPerms v5\.5\.70" line.*old version enabled again/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
});

test("after the rollback restart, updates kept from the first boot are checked again", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], mvRoutes));
  const first = boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70", "[12:01:01 ERROR]: Error occurred while enabling Multiverse-Core v5.8.2");

  // LuckPerms enabled on the first boot but not on the second: reported, not rolled back (no third restart).
  resetServer({ "LuckPerms.jar": LP_OLD, [MV_JAR]: MV_OLD });
  const boots = [first, boot("[12:02:00 INFO]: [Multiverse-Core] Enabling Multiverse-Core v5.8.1")];
  onPower = () => files.set("logs/latest.log", boots[powers.length - 1]);
  const result = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar", MV_JAR], true);
  const [lp, mv] = result.results;
  assert.deepEqual(powers, ["restart", "restart"]);
  assert.equal(mv.status, "rolled back");
  assert.match(mv.load_result!, /old version enabled again/);
  assert.equal(lp.status, "failed");
  assert.match(lp.load_result!, /^enabled v5\.5\.70.*After the rollback restart: failed: no "Enabling LuckPerms v5\.5\.70" line/);
  assert.match(lp.reason!, /third restart/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_NEW);

  // The second boot never finishes: the kept update is unconfirmed, not still "enabled".
  resetServer({ "LuckPerms.jar": LP_OLD, [MV_JAR]: MV_OLD });
  onPower = () => files.set("logs/latest.log", powers.length === 1 ? first : "[12:02:00 INFO]: Loading libraries...\n");
  const slow = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar", MV_JAR], true);
  assert.equal(slow.results[0].status, "unconfirmed");
  assert.match(slow.results[0].load_result!, /Not confirmed after the rollback restart: the server did not print "Done"/);
  assert.match(slow.results[1].load_result!, /old jar is back, but its load was not confirmed/);
  assert.match(slow.restart, /did not print "Done"/);
});

test("a jar left out of plugins/ by an earlier call blocks later restarts and dependency checks", async () => {
  const MVI_OLD = pluginJar("Multiverse-Inventories", "5.3.5", "depend: [Multiverse-Core]\n");
  const MVI_NEW = pluginJar("Multiverse-Inventories", "5.3.6", "depend: [Multiverse-Core]\n");
  const MVI_URL = "https://cdn.modrinth.com/data/qvdtDX3s/multiverse-inventories-5.3.6.jar";
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], {
    ...mvRoutes,
    "https://api.modrinth.com/v2/project/qvdtDX3s/version": jsonOf([
      { version_number: "5.3.6", version_type: "release", date_published: OLD, loaders: ["paper"], game_versions: [MC], files: [{ url: MVI_URL, filename: "multiverse-inventories-5.3.6.jar", primary: true, hashes: { sha512: sha("sha512", MVI_NEW) } }] },
    ]),
    [MVI_URL]: bytesOf(MVI_NEW),
  }));

  // Multiverse-Core can't be moved back, so Multiverse-Inventories, which needs it, is refused in the same batch.
  resetServer({ [MV_JAR]: MV_OLD, "multiverse-inventories-5.3.6.jar": MVI_OLD });
  failUploads.add(MV_JAR);
  renameFails = (from) => from.startsWith(`old-jars/plugins/${MV_JAR}.`);
  const batch = (await updaterFor(fetch).update("5f1680e2", [MV_JAR, "multiverse-inventories-5.3.6.jar"], false)).results;
  assert.equal(batch[0].needs_owner, true);
  assert.match(batch[1].reason!, /requires Multiverse-Core, which is not installed/);

  // A later call for another plugin still won't restart while the earlier jar is only in the archive,
  // even without this process's record of it (as after an MCP restart) or a marker (as if writing it
  // had failed): the missing jar on the server itself shows it.
  client.pluginRecoveriesFor("5f1680e2").clear();
  for (const p of [...binFiles.keys()]) if (p.includes(".needs-owner.")) binFiles.delete(p);
  renameFails = undefined;
  failUploads.clear();
  binFiles.set("plugins/LuckPerms.jar", LP_OLD);
  const later = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
  assert.equal(later.results[0].status, "staged");
  assert.match(later.restart, /plugins\/multiverse-core-5\.8\.1\.jar is missing while an archived copy is in old-jars\/plugins\//);
  assert.deepEqual(powers, []);
});

test("restoring the old jar finishes when a move reports an error after the panel made it", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  // The bad upload's move to .failed errors after moving (the first move from plugins/ is the archive move).
  resetServer({ "LuckPerms.jar": LP_OLD });
  uploadMode = "corrupt";
  let movesFromPlugins = 0;
  renameErrorsAfter = (from) => from === "plugins/LuckPerms.jar" && ++movesFromPlugins === 2;
  const r = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0];
  assert.equal(r.needs_owner, undefined);
  assert.match(r.reason!, /old jar was moved back to plugins\/LuckPerms\.jar, and the new one to old-jars\/plugins\/LuckPerms\.jar\.failed\./);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);

  // The move back itself errors after moving: confirmed in plugins/, so no owner check is needed.
  resetServer({ "LuckPerms.jar": LP_OLD });
  failUploads.add("LuckPerms.jar");
  renameErrorsAfter = (from) => from === `old-jars/plugins/LuckPerms.jar.${STAMP}`;
  const back = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0];
  assert.equal(back.needs_owner, undefined);
  assert.match(back.reason!, /reported an error but had moved it/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
});

test("an error a plugin logs after enabling is reported but does not roll it back", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => files.set("logs/latest.log", boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70", "[12:01:05 ERROR]: [LuckPerms] Sync task failed: timeout"));
  const r = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.deepEqual(powers, ["restart"]);
  assert.equal(r.status, "enabled");
  assert.match(r.load_result!, /errors after enabling, not rolled back: \[12:01:05 ERROR\]: \[LuckPerms\] Sync task failed/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_NEW);

  // An own ERROR before the enable line still fails it.
  resetServer({ "LuckPerms.jar": LP_OLD });
  const boots = [boot("[12:01:00 ERROR]: [LuckPerms] Could not read config", "[12:01:01 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70"), boot("[12:02:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.10")];
  onPower = () => files.set("logs/latest.log", boots[powers.length - 1]);
  assert.equal((await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0].status, "rolled back");
});

test("a bad upload that can't leave plugins/ blocks later restarts until its archive is dealt with", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], mvRoutes));
  resetServer({ "LuckPerms.jar": LP_OLD, [MV_JAR]: MV_OLD });
  uploadMode = "corrupt";
  // The first move from plugins/ archives the old jar; the second (the bad upload to .failed) fails.
  let movesFromPlugins = 0;
  renameFails = (from) => from === "plugins/LuckPerms.jar" && ++movesFromPlugins === 2;
  const first = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], false)).results[0];
  assert.equal(first.needs_owner, true);
  const archive = first.archive_path!;
  assert.ok(binFiles.has("plugins/LuckPerms.jar") && binFiles.has(archive), "the bad jar is in plugins/ and the old one archived");

  const marker = first.recovery_marker!;
  assert.match(marker, /^old-jars\/plugins\/LuckPerms\.jar\.needs-owner\./);
  assert.match(files.get(marker)!, /could not finish recovering LuckPerms\.jar.*\n.*Old jar archive: old-jars\/plugins\/LuckPerms\.jar\./);

  // Another session in this process won't restart.
  uploadMode = "ok";
  renameFails = undefined;
  const later = await updaterFor(fetch).update("5f1680e2", [MV_JAR], true);
  assert.equal(later.results[0].status, "staged");
  assert.match(later.restart, /an earlier update needs the owner \(old-jars\/plugins\/LuckPerms\.jar\.needs-owner\./);
  assert.deepEqual(powers, []);

  // Nor does a fresh client (a new MCP process with no memory of it): the marker on the server blocks it.
  const fresh = new PebbleHostClient({ apiKey: KEY, panelUrl, serverId: "5f1680e2", allowAllServers: false });
  binFiles.set(`plugins/${MV_JAR}`, MV_OLD);
  for (const p of [...binFiles.keys()]) if (p.startsWith(`old-jars/plugins/${MV_JAR}.`)) binFiles.delete(p);
  const freshTry = await updaterFor(fetch, fresh).update("5f1680e2", [MV_JAR], true);
  assert.match(freshTry.restart, /needs the owner \(old-jars\/plugins\/LuckPerms\.jar\.needs-owner\./);
  assert.deepEqual(powers, []);

  // The marker alone keeps blocking even after the jars are put right; deleting it allows restarts.
  binFiles.set("plugins/LuckPerms.jar", binFiles.get(archive)!);
  binFiles.delete(archive);
  binFiles.set(`plugins/${MV_JAR}`, MV_OLD);
  for (const p of [...binFiles.keys()]) if (p.startsWith(`old-jars/plugins/${MV_JAR}.`)) binFiles.delete(p);
  assert.match((await updaterFor(fetch, fresh).update("5f1680e2", [MV_JAR], true)).restart, /needs the owner/);
  binFiles.delete(marker);
  assert.deepEqual(powers, []);

  // Once the owner has put the old jar back and deleted the marker, restarts are allowed again.
  binFiles.set(`plugins/${MV_JAR}`, MV_OLD);
  // Each test updater uses the same clock, so clear the earlier Multiverse archive's name.
  for (const p of [...binFiles.keys()]) if (p.startsWith(`old-jars/plugins/${MV_JAR}.`)) binFiles.delete(p);
  onPower = () => files.set("logs/latest.log", boot("[12:06:00 INFO]: [Multiverse-Core] Enabling Multiverse-Core v5.8.2"));
  const after = await updaterFor(fetch).update("5f1680e2", [MV_JAR], true);
  assert.deepEqual(powers, ["restart"]);
  assert.equal(after.results[0].status, "enabled");
});

test("enable checks use the full plugin name and its last lifecycle line, and only real jars and markers count", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)], mvRoutes));

  // Another plugin whose name starts with LuckPerms failing doesn't roll LuckPerms back.
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => files.set("logs/latest.log", boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70", "[12:01:01 ERROR]: Error occurred while enabling LuckPerms-Addon v1.0 (Is it up to date?)"));
  const addon = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(addon.status, "enabled");
  assert.deepEqual(powers, ["restart"]);

  // A plugin that disables itself after its enable line has failed.
  resetServer({ "LuckPerms.jar": LP_OLD });
  const boots = [
    boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70", "[12:01:02 INFO]: [LuckPerms] Disabling LuckPerms v5.5.70"),
    boot("[12:02:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.10"),
  ];
  onPower = () => files.set("logs/latest.log", boots[powers.length - 1]);
  const disabled = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(disabled.status, "rolled back");
  assert.match(disabled.load_result!, /^failed: LuckPerms disabled itself during startup/);

  // A folder named like an archived jar doesn't count as installed, so restarts stay blocked.
  const oldArchive = "old-jars/plugins/LuckPerms.jar.2026-01-01T00-00-00-000Z";
  resetServer({ [MV_JAR]: MV_OLD });
  dirs.add("old-jars").add("old-jars/plugins").add("plugins/LuckPerms.jar");
  binFiles.set(oldArchive, LP_OLD);
  const folder = await updaterFor(fetch).update("5f1680e2", [MV_JAR], true);
  assert.match(folder.restart, /plugins\/LuckPerms\.jar is missing while an archived copy is in old-jars\/plugins\//);
  assert.deepEqual(powers, []);

  // So does a jar whose file type the panel doesn't confirm.
  resetServer({ [MV_JAR]: MV_OLD, "LuckPerms.jar": LP_OLD });
  dirs.add("old-jars").add("old-jars/plugins");
  binFiles.set(oldArchive, LP_OLD);
  attrOverride.set("plugins/LuckPerms.jar", { is_file: undefined });
  const unconfirmed = await updaterFor(fetch).update("5f1680e2", [MV_JAR], true);
  assert.match(unconfirmed.restart, /plugins\/LuckPerms\.jar is missing while an archived copy is in old-jars\/plugins\//);
  assert.deepEqual(powers, []);

  // A real jar clears that, and a file that only looks like a marker never blocks.
  resetServer({ [MV_JAR]: MV_OLD, "LuckPerms.jar": LP_OLD });
  dirs.add("old-jars").add("old-jars/plugins");
  binFiles.set(oldArchive, LP_OLD);
  binFiles.set("old-jars/plugins/notes.needs-owner.txt", Buffer.from("owner notes"));
  onPower = () => files.set("logs/latest.log", boot("[12:06:00 INFO]: [Multiverse-Core] Enabling Multiverse-Core v5.8.2"));
  const ok = await updaterFor(fetch).update("5f1680e2", [MV_JAR], true);
  assert.deepEqual(powers, ["restart"]);
  assert.equal(ok.results[0].status, "enabled");
});

test("only a plugin's own lifecycle lines count, and errors after its first enable never roll it back", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));

  // Another plugin's text naming LuckPerms' disable line doesn't mark it disabled.
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => files.set("logs/latest.log", boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70", "[12:01:01 INFO]: [OtherPlugin] Skipping: Disabling LuckPerms v5.5.70", "[12:01:02 INFO]: [OtherPlugin] Disabling LuckPerms v5.5.70"));
  assert.equal((await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0].status, "enabled");
  assert.deepEqual(powers, ["restart"]);

  // Enable, background ERROR, disable, re-enable: enabled, with the error reported.
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => files.set("logs/latest.log", boot(
    "[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70",
    "[12:01:01 ERROR]: [LuckPerms] Sync task failed",
    "[12:01:02 INFO]: [LuckPerms] Disabling LuckPerms v5.5.70",
    "[12:01:03 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70",
  ));
  const r = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(r.status, "enabled");
  assert.match(r.load_result!, /errors after enabling, not rolled back: .*Sync task failed/);
  assert.deepEqual(powers, ["restart"]);

  // A plugin.yml prefix is the tag Paper uses on its lines.
  const LP_PREFIXED = pluginJar("LuckPerms", "5.5.70", "prefix: LP\n");
  const prefixed = sources(lpRoutes([lpVersion("5.5.70", LP_PREFIXED)], { "https://cdn.modrinth.com/data/Vebnzrzj/LuckPerms-Bukkit-5.5.70.jar": bytesOf(LP_PREFIXED) }));
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => files.set("logs/latest.log", boot("[12:01:00 INFO]: [LP] Enabling LuckPerms v5.5.70"));
  assert.equal((await updaterFor(prefixed.fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0].status, "enabled");
});

test("plugin_update checks every move the panel accepts, and reads only the server's own list reply", async () => {
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));

  // The archive move is accepted but nothing moved: nothing is uploaded over the old jar.
  resetServer({ "LuckPerms.jar": LP_OLD });
  const uploadsBefore = uploads.length;
  renameNoop = (from) => from === "plugins/LuckPerms.jar";
  const noop = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(noop.status, "failed");
  assert.equal(noop.needs_owner, undefined);
  assert.match(noop.reason!, /accepted moving the old jar .* but plugins\/LuckPerms\.jar is still there .*nothing was uploaded/);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
  assert.equal(uploads.length, uploadsBefore, "nothing was uploaded");
  assert.deepEqual(powers, []);

  // The archive disappeared before the rollback: the accepted move back is not taken as success.
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => {
    files.set("logs/latest.log", boot("[12:01:00 ERROR]: Error occurred while enabling LuckPerms v5.5.70 (Is it up to date?)"));
    binFiles.delete(`old-jars/plugins/LuckPerms.jar.${STAMP}`);
  };
  const gone = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(gone.status, "failed");
  assert.equal(gone.needs_owner, true);
  assert.match(gone.reason!, /MOVING THE OLD JAR BACK FAILED \(the panel reported success/);
  assert.deepEqual(powers, ["restart"], "no rollback restart with the jar missing");

  // A chat line repeating the list reply doesn't count; disagreeing replies mean unknown.
  resetServer({ "LuckPerms.jar": LP_OLD });
  consoleReplies.set("list", ["[12:00:01 INFO]: <Steve> There are 0 of a max of 20 players online", "[12:00:01 INFO]: There are 1 of a max of 20 players online: Steve"]);
  const chat = await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true);
  assert.match(chat.restart, /1 player\(s\) online/);
  assert.deepEqual(powers, []);

  // A fatal-looking chat line after Done doesn't roll the plugin back.
  resetServer({ "LuckPerms.jar": LP_OLD });
  onPower = () => files.set("logs/latest.log", `${boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70")}[12:05:01 INFO]: <Steve> Error occurred while enabling LuckPerms v\n`);
  assert.equal((await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0].status, "enabled");
});

test("entryKind confirms a file or folder only from fields that say so, and any symlink signal refuses", () => {
  // The real PebbleHost shape: mode is a Go os.FileMode (ModeDir is 1 << 31), with no is_file or is_symlink.
  assert.equal(entryKind(REAL_DIR as { name: string }), "directory");
  assert.equal(entryKind(REAL_JAR as { name: string }), "file");
  const kind = (attrs: Record<string, unknown>) => entryKind({ name: "x", ...attrs });
  const file = { mode: REAL_JAR.mode, mime: REAL_JAR.mime };
  const dir = { mode: REAL_DIR.mode, mime: REAL_DIR.mime };
  const SYMLINK = 2 ** 27;
  // A symlink to a file or a folder, by every signal together and each alone.
  for (const [attrs, label] of [
    [{ mode: SYMLINK + 0o777, mime: "inode/symlink" }, "symlink mode and mime"],
    [{ mode: SYMLINK + 0o777 }, "symlink mode alone"],
    [{ mode: SYMLINK + 0o777, mime: "application/java-archive" }, "symlink mode with a file's mime"],
    [{ mode: SYMLINK + 0o755, mime: "inode/directory" }, "symlink to a folder"],
    [{ mode: 2 ** 31 + SYMLINK + 0o755, mime: "inode/directory" }, "symlink and folder bits"],
    [{ ...file, mime: "inode/symlink" }, "symlink mime with a file's mode"],
    [{ ...dir, mimetype: "inode/symlink" }, "symlink mimetype with a folder's mode"],
    [{ mime: "inode/symlink" }, "symlink mime alone"],
    [{ ...file, is_symlink: true }, "is_symlink true"],
    [{ ...dir, is_symlink: "true" }, "is_symlink \"true\""],
    [{ mode: SYMLINK + 0o777, is_file: true, is_symlink: false }, "is_symlink false contradicted by mode"],
  ] as const) {
    assert.equal(kind(attrs), "symlink", label);
  }
  // Missing, malformed, or other file types: never confirmed.
  const unconfirmed: Array<[Record<string, unknown>, string]> = [
    [{ mime: "application/java-archive", size: 1 }, "no mode"],
    [{ mime: "inode/directory" }, "folder mime without a mode"],
    [{}, "no fields"],
    ...["420", "-rw-r--r--", -1, 420.5, 2 ** 32, Number.NaN, Infinity, true, null].map((mode): [Record<string, unknown>, string] => [{ mode, mime: "application/java-archive" }, `mode ${String(mode)}`]),
    [{ mode: 2 ** 24 + 0o755 }, "socket"],
    [{ mode: 2 ** 25 + 0o644 }, "named pipe"],
    [{ mode: 2 ** 26 + 0o644 }, "device"],
    [{ mode: 2 ** 26 + 2 ** 21 + 0o644 }, "character device"],
    [{ mode: 2 ** 19 + 0o644 }, "irregular"],
    [{ mode: 0o644, mime: "inode/directory" }, "file mode with a folder's mime"],
    [{ mode: REAL_DIR.mode, mime: "application/java-archive" }, "folder mode with a file's mime"],
    [{ ...file, mime: 7 }, "non-string mime"],
    [{ ...file, is_symlink: "false" }, "is_symlink \"false\""],
    [{ ...file, is_symlink: 0 }, "is_symlink 0"],
    [{ ...file, is_file: false }, "file mode with is_file false"],
    [{ ...file, is_file: "false" }, "file mode with is_file \"false\""],
    [{ ...dir, is_file: "true" }, "folder mode with is_file \"true\""],
    [{ ...file, is_file: null }, "file mode with is_file null"],
    [{ is_file: "true", is_symlink: false }, "is_file \"true\" without a mode"],
    [{ mode: "420", is_file: true, is_symlink: false }, "is_symlink false with a garbage mode"],
    [{ mode: null, is_file: true, is_symlink: false }, "is_symlink false with a null mode"],
    [{ is_file: true }, "is_file alone"],
    [{ is_symlink: false }, "is_symlink false without a type"],
  ];
  for (const [attrs, label] of unconfirmed) assert.equal(kind(attrs), undefined, label);
  // is_symlink exactly false still confirms, if a panel sends it with is_file.
  assert.equal(kind({ is_file: true, is_symlink: false }), "file");
  assert.equal(kind({ is_file: false, is_symlink: false }), "directory");
  assert.equal(kind({ ...file, is_symlink: false }), "file");
});

test("move_file archives a root paper-*.jar listed in PebbleHost's real shape, and refuses symlinks and unknown types there", async () => {
  const jar = "paper-1.21.4-232.jar";
  const move = () => client.renameFile("5f1680e2", jar, `old-jars/${jar}`);
  const realJar = { ...REAL_JAR, name: jar };
  const realDir = { ...REAL_DIR, name: "old-jars" };
  try {
    calls.length = 0;
    listings.set("/", [realJar, realDir]);
    listings.set("old-jars", []);
    await move();
    assert.deepEqual(calls.map((c) => c.path), ["files/rename"]);
    calls.length = 0;
    listings.set("/", [{ ...realJar, mode: 2 ** 27 + 0o777, mime: "inode/symlink" }, realDir]);
    await assert.rejects(move(), /not a regular file/);
    listings.set("/", [realJar, { ...realDir, mode: 2 ** 27 + 0o777, mime: "inode/symlink" }]);
    await assert.rejects(move(), /not a regular folder/);
    listings.set("/", [{ ...realJar, mode: undefined }, realDir]);
    await assert.rejects(move(), /symlink status could not be confirmed/);
    listings.set("/", [realJar, { ...realDir, mode: "drwxr-xr-x" }]);
    await assert.rejects(move(), /symlink status could not be confirmed/);
    listings.set("/", [{ ...realJar, mode: 2 ** 24 + 0o644 }, realDir]);
    await assert.rejects(move(), /symlink status could not be confirmed/);
    assert.equal(calls.length, 0);
  } finally {
    listings.clear();
  }
});

test("with PebbleHost's real listing shape, plugin_updates_check reads the jars and plugin_update archives and restarts", async () => {
  resetServer({ "LuckPerms.jar": LP_OLD });
  panelShape = "pebblehost";
  const { fetch } = sources(lpRoutes([lpVersion("5.5.70", LP_NEW)]));
  const lp = (await updaterFor(fetch).check("5f1680e2")).plugins.find((p) => p.jar === "LuckPerms.jar")!;
  assert.equal(lp.error, undefined);
  assert.equal(lp.installed_version, "5.5.10");
  assert.equal(lp.candidate?.version, "5.5.70");

  onPower = () => files.set("logs/latest.log", boot("[12:01:00 INFO]: [LuckPerms] Enabling LuckPerms v5.5.70"));
  const r = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
  assert.equal(r.status, "enabled");
  assert.equal(r.archive_path, `old-jars/plugins/LuckPerms.jar.${STAMP}`);
  assert.deepEqual(binFiles.get(`old-jars/plugins/LuckPerms.jar.${STAMP}`), LP_OLD);
  assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_NEW);
  assert.deepEqual(powers, ["restart"]);

  // A symlinked jar or archive folder in the same shape is still refused, and nothing moves.
  for (const [path, attrs] of [
    ["plugins/LuckPerms.jar", { mode: 2 ** 27 + 0o777, mime: "inode/symlink" }],
    ["plugins/LuckPerms.jar", { mode: 2 ** 27 + 0o777 }],
    ["plugins/LuckPerms.jar", { mode: undefined }],
    ["old-jars", { mode: 2 ** 27 + 0o777, mime: "inode/symlink" }],
    ["old-jars/plugins", { mime: "inode/symlink" }],
  ] as const) {
    resetServer({ "LuckPerms.jar": LP_OLD });
    panelShape = "pebblehost";
    dirs.add("old-jars").add("old-jars/plugins");
    attrOverride.set(path, attrs);
    if (path === "plugins/LuckPerms.jar") {
      const checked = (await updaterFor(fetch).check("5f1680e2")).plugins.find((p) => p.jar === "LuckPerms.jar")!;
      assert.match(checked.error!, /not a regular file, or its symlink status could not be confirmed/, `${path} ${JSON.stringify(attrs)}`);
    }
    const refused = (await updaterFor(fetch).update("5f1680e2", ["LuckPerms.jar"], true)).results[0];
    assert.equal(refused.status, "refused", `${path} ${JSON.stringify(attrs)}`);
    assert.match(refused.reason!, /symlink status could not be confirmed/);
    assert.deepEqual(binFiles.get("plugins/LuckPerms.jar"), LP_OLD);
    assert.ok(![...binFiles.keys()].some((p) => p.startsWith("old-jars/")));
    assert.deepEqual(powers, []);
  }
});
