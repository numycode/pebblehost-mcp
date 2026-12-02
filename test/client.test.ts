// Runs the client against a fake PebbleHost panel and a fake Wings console websocket.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ownCommandLines, PebbleHostClient } from "../src/pebblehost.js";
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
const listings = new Map<string, Array<{ name: string; is_file: boolean; is_symlink?: unknown }>>();
const commands: string[] = [];
const sockets = new Set<(line: string) => void>();
const wsOrigins: string[] = [];
const files = new Map<string, string>();
const writes: Array<{ contentType: string }> = [];
const calls: Array<{ method: string; path: string; body?: any }> = [];
const uploads: Array<{ directory: string | null; name: string; content: string }> = [];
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
    uploads.push({ directory: url0.searchParams.get("directory"), name: file.name, content: await file.text() });
    return json(200);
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
    files.set(url.searchParams.get("file") ?? "", await body(req));
    return json(204);
  }
  const rest = url.pathname.replace("/api/client/servers/5f1680e2/", "");
  if (rest === "files/list") {
    const directory = url.searchParams.get("directory") ?? "";
    if (listings.has(directory)) return json(200, { object: "list", data: listings.get(directory)!.map((attributes) => ({ attributes })) });
    const dirs = directory === "plugins" ? pluginDirs : [];
    return json(200, { object: "list", data: dirs.map((name) => ({ attributes: { name, is_file: false, size: 0 } })) });
  }
  if (["files/upload", "files/compress", "files/extract", "files/pull", "files/rename", "files/create-folder"].includes(rest) || rest.startsWith("backups") || rest.startsWith("schedules")) {
    const raw = req.method === "GET" ? "" : await body(req);
    calls.push({ method: req.method ?? "", path: rest, body: raw ? JSON.parse(raw) : undefined });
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
    if (silent) files.set("logs/latest.log", `${files.get("logs/latest.log") ?? ""}[12:00:02 INFO]: ran ${command}\n`);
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
    // Fails closed: only is_symlink exactly false passes, for the jar and for the folder.
    for (const is_symlink of [undefined, null, "false", 0, true, "true", 1]) {
      const unconfirmed = is_symlink !== true;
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
