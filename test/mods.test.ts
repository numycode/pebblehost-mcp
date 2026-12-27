// The Fabric mod updater against a fake panel whose "server" loads whatever jars are in mods/.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { compareModVersions, matches, readMod, resolveMods } from "../src/fabric.js";
import { ModUpdater, readFabricLog } from "../src/mod-updater.js";
import { newRisks, scanJar } from "../src/mod-scan.js";
import { onlinePlayers } from "../src/plugin-updater.js";
import { loadConfig, PebbleHostClient } from "../src/pebblehost.js";
import { createMcpServer } from "../src/server.js";
import { zipOf } from "./zip.js";

const NOW = Date.parse("2026-12-27T12:00:00Z");
const STAMP = "2026-12-27T12-00-00-000Z";
const DIR = `old-jars/mods/${STAMP}`;
const MC = "26.4";
const sha = (type: string, b: Buffer) => createHash(type).update(b).digest("hex");

const jar = (id: string, version: string, extra: Record<string, unknown> = {}, nested: Record<string, Buffer> = {}) =>
  zipOf({
    "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id, version, ...(Object.keys(nested).length ? { jars: Object.keys(nested).map((file) => ({ file })) } : {}), ...extra }),
    ...nested,
  });

const API_OLD = jar("fabric-api", "0.1.0");
const API_NEW = jar("fabric-api", "0.2.0");
const LIFE_OLD = jar("exchangelife", "1.2.0", { depends: { "fabric-api": "*", minecraft: ">=26.4", fabricloader: ">=0.20.0", java: ">=25" } });
const LIFE_NEW = jar("exchangelife", "1.3.0", { depends: { "fabric-api": "*", minecraft: ">=26.4" } });
const AIR = jar("quiet-air", "1.0.0");

// The fake panel

let files = new Map<string, Buffer>();
let dirs = new Set<string>();
let power = "running";
let powers: string[] = [];
let backups: Array<Record<string, unknown>> = [];
let players = 0;
let backupSucceeds = true;
let renames = 0;
/** What the next starts do; "ok" once the list is used up. */
let boots: Array<"ok" | "crash" | "hang" | "lose-mod" | "done-crash" | "chat"> = [];
/** Return true to make a rename request fail after moving only its first file. */
let breakRename: ((n: number) => boolean) | undefined;
/** How many of the next panel calls answer 429. */
let limited = 0;
let retryAfter = "0";
let onStop: (() => void) | undefined;
let panelUrl = "";

const put = (path: string, content: Buffer | string) => {
  files.set(path, Buffer.from(content));
  for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) dirs.add(path.slice(0, i));
};
const read = (path: string) => files.get(path)?.toString();
const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
const norm = (p: string) => p.replace(/^\/+|\/+$/g, "");

function start() {
  const boot = boots.shift() ?? "ok";
  const mods = [...files].filter(([p]) => parentOf(p) === "mods" && p.endsWith(".jar")).map(([, b]) => readMod(b));
  if (boot === "lose-mod") mods.pop();
  const lines = [`[12:00:00] [main/INFO]: Loading Minecraft ${MC} with Fabric Loader 0.20.1`];
  lines.push(`[12:00:00] [main/INFO]: Loading ${mods.length + 2} mods:`, "\t- java 25", `\t- minecraft ${MC}`, ...mods.map((m) => `\t- ${m.id} ${m.version}`));
  if (boot === "ok" || boot === "lose-mod" || boot === "done-crash" || boot === "chat") lines.push('[12:00:09] [Server thread/INFO]: Done (9.1s)! For help, type "help"');
  if (boot === "chat") for (const said of ["Encountered an unexpected exception", "---- Minecraft Crash Report ----", "[12:00:10] [main/ERROR]: Incompatible mods found!"]) lines.push(`[12:00:10] [Server thread/INFO]: <p> ${said}`);
  if (boot === "done-crash") lines.push("[12:00:10] [Server thread/ERROR]: Encountered an unexpected exception");
  if (boot === "crash") lines.push("[12:00:01] [main/ERROR]: Incompatible mods found!");
  power = boot === "crash" ? "offline" : boot === "hang" ? "starting" : "running";
  put("logs/latest.log", `${lines.join("\n")}\n${boot}-${powers.length}\n`);
}

const http = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req as IncomingMessage) chunks.push(c as Buffer);
  const body = Buffer.concat(chunks);
  const url = new URL(req.url ?? "", panelUrl);
  const json = (status: number, value?: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(value === undefined ? undefined : JSON.stringify(value));
  };
  const listOf = (items: unknown[]) => json(200, { data: items.map((attributes) => ({ attributes })) });
  if (url.pathname === "/dl") {
    const file = files.get(url.searchParams.get("path")!);
    if (!file) return json(404);
    res.writeHead(200);
    return res.end(file);
  }
  if (url.pathname === "/upload") {
    const form = await new Response(new Uint8Array(body), { headers: { "Content-Type": req.headers["content-type"]! } }).formData();
    const file = form.get("files") as File;
    put([norm(url.searchParams.get("directory")!), file.name].filter(Boolean).join("/"), Buffer.from(await file.arrayBuffer()));
    return json(200);
  }
  if (url.pathname === "/api/client/servers/5f1680e2/resources") return json(200, { attributes: { state: power, resources: {} } });
  if (limited > 0) {
    limited--;
    res.writeHead(429, { "Retry-After": retryAfter });
    return res.end();
  }
  const rest = url.pathname.replace("/api/client/servers/5f1680e2/", "");
  const q = (name: string) => norm(url.searchParams.get(name) ?? "");
  if (rest === "files/list") {
    const dir = q("directory");
    if (dir && !dirs.has(dir)) return json(404, { errors: [{ detail: "no such folder" }] });
    return listOf([
      ...[...dirs].filter((d) => parentOf(d) === dir).map((d) => ({ name: d.slice(d.lastIndexOf("/") + 1), is_file: false, is_symlink: false })),
      ...[...files.keys()].filter((p) => parentOf(p) === dir).map((p) => ({ name: p.slice(p.lastIndexOf("/") + 1), is_file: true, is_symlink: false })),
    ]);
  }
  if (rest === "files/contents") {
    const file = files.get(q("file"));
    if (!file) return json(404);
    res.writeHead(200);
    return res.end(file);
  }
  if (rest === "files/write") {
    put(q("file"), body);
    return json(204);
  }
  if (rest === "files/download") return json(200, { attributes: { url: `${panelUrl}/dl?path=${encodeURIComponent(q("file_path"))}` } });
  if (rest === "files/upload") return json(200, { attributes: { url: `${panelUrl}/upload` } });
  if (rest === "files/create-folder") {
    const { root, name } = JSON.parse(body.toString());
    dirs.add([norm(root), name].filter(Boolean).join("/"));
    return json(204);
  }
  if (rest === "files/rename") {
    const broken = breakRename?.(++renames);
    for (const [i, { from, to }] of (JSON.parse(body.toString()).files as Array<{ from: string; to: string }>).entries()) {
      if (broken && i > 0) return json(504, { errors: [{ detail: "timed out" }] });
      if (files.has(to)) return json(400, { errors: [{ detail: "exists" }] });
      const file = files.get(from);
      if (file) {
        put(to, file);
        files.delete(from);
      }
    }
    return broken ? json(504, { errors: [{ detail: "timed out" }] }) : json(204);
  }
  if (rest === "backups" && req.method === "GET") return listOf(backups);
  if (rest === "backups") {
    backups.push({ uuid: `b${backups.length}`, completed_at: "2026-12-27T12:00:00Z", is_successful: backupSucceeds });
    return json(204);
  }
  if (rest === "power") {
    const { signal } = JSON.parse(body.toString());
    powers.push(signal);
    if (signal === "start") start();
    else if (signal === "kill" || power !== "starting") {
      power = "offline";
      onStop?.();
    }
    return json(204);
  }
  json(404, { errors: [{ detail: req.url }] });
});

// Fake Modrinth and GitHub

interface Published {
  project: string;
  id: string;
  version: string;
  date: string;
  bytes: Buffer;
  channel?: string;
  games?: string[];
  hash?: string;
}
let modrinth: Published[] = [];
let releases: Array<{ tag: string; bytes: Buffer; prerelease?: boolean; digest?: string | null }> = [];

const asVersion = (v: Published) => ({
  id: v.id,
  project_id: v.project,
  version_number: v.version,
  version_type: v.channel ?? "release",
  date_published: v.date,
  changelog: `notes for ${v.version}`,
  loaders: ["fabric"],
  game_versions: v.games ?? [MC],
  files: [{ primary: true, filename: `${v.project}-${v.version}.jar`, url: `https://cdn.modrinth.com/${v.id}`, hashes: { sha512: v.hash ?? sha("sha512", v.bytes) } }],
});

const fetchFake = async (raw: string, init: RequestInit) => {
  const url = new URL(raw);
  if (url.pathname === "/v2/version_files") {
    const { hashes } = JSON.parse(String(init.body)) as { hashes: string[] };
    return Response.json(Object.fromEntries(modrinth.filter((v) => hashes.includes(sha("sha512", v.bytes))).map((v) => [sha("sha512", v.bytes), asVersion(v)])));
  }
  if (url.pathname === "/v2/projects") return Response.json([...new Set(modrinth.map((v) => v.project))].map((id) => ({ id, slug: id })));
  const project = /^\/v2\/project\/([^/]+)\/version$/.exec(url.pathname)?.[1];
  if (project) return Response.json(modrinth.filter((v) => v.project === project).map(asVersion));
  if (url.host === "cdn.modrinth.com") return new Response(new Uint8Array(modrinth.find((v) => v.id === url.pathname.slice(1))!.bytes));
  const asset = (tag: string) => `https://github.com/numycode/exchange-life/releases/download/${tag}/exchange-life.jar`;
  if (url.host === "api.github.com") {
    assert.equal(url.pathname, "/repos/numycode/exchange-life/releases", "only the owner's repository");
    return Response.json(
      releases.map((r) => ({
        tag_name: r.tag,
        draft: false,
        prerelease: !!r.prerelease,
        published_at: "2026-12-27T11:00:00Z",
        body: "life changes",
        assets: [{ name: "exchange-life.jar", digest: r.digest === undefined ? `sha256:${sha("sha256", r.bytes)}` : r.digest, browser_download_url: asset(r.tag) }],
      })),
    );
  }
  const release = releases.find((r) => asset(r.tag) === raw);
  if (release) return new Response(new Uint8Array(release.bytes));
  throw new Error(`unexpected fetch of ${raw}`);
};

// Setup

let client: PebbleHostClient;
const env = () => ({
  PEBBLEHOST_API_KEY: "k",
  PEBBLEHOST_PANEL_URL: panelUrl,
  PEBBLEHOST_SERVER_ID: "5f1680e2",
  PEBBLEHOST_ENABLE_MOD_UPDATER: "true",
  PEBBLEHOST_MOD_GITHUB_SOURCES: "exchangelife=numycode/exchange-life",
});
const updater = () => new ModUpdater(client, { fetch: fetchFake, now: () => NOW, pollMs: 5, restartTimeoutMs: 400, stopTimeoutMs: 100, backupTimeoutMs: 200 });

before(async () => {
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  panelUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
after(() => void http.close());

beforeEach(() => {
  files = new Map();
  dirs = new Set();
  powers = [];
  backups = [];
  players = 0;
  backupSucceeds = true;
  renames = 0;
  limited = 0;
  retryAfter = "0";
  boots = [];
  breakRename = undefined;
  onStop = () => put("world/exchangelife.json", "lives saved at stop");
  client = new PebbleHostClient(loadConfig(env()));
  client.runConsoleCommand = async () => ({ lines: [`[12:00:01] [Server thread/INFO]: There are ${players} of a max of 20 players online: `], source: "console" });
  put("mods/fabric-api-0.1.0.jar", API_OLD);
  put("mods/exchange-life-1.2.0.jar", LIFE_OLD);
  put("mods/quiet-air.jar", AIR);
  put("config/exchangelife-shop.json", "old shop");
  put("config/unrelated.json", "{}");
  put("server.properties", "level-name=world\n");
  put("world/exchangelife.json", "lives before stop");
  start();
  powers = [];
  modrinth = [
    { project: "fabric-api", id: "api1", version: "0.1.0", date: "2026-10-01T00:00:00Z", bytes: API_OLD },
    { project: "fabric-api", id: "api2", version: "0.2.0", date: "2026-12-01T00:00:00Z", bytes: API_NEW, channel: "beta" },
  ];
  releases = [{ tag: "v1.3.0", bytes: LIFE_NEW, prerelease: true }];
});

const modsNow = () => [...files.keys()].filter((p) => p.startsWith("mods/")).sort();
const OLD_MODS = ["mods/exchange-life-1.2.0.jar", "mods/fabric-api-0.1.0.jar", "mods/quiet-air.jar"];
const NEW_MODS = ["mods/exchange-life.jar", "mods/fabric-api-0.2.0.jar", "mods/quiet-air.jar"];

async function apply(u = updater(), ids?: string[]) {
  const dry = (await u.update("5f1680e2", ids)) as { plan?: string; result: string };
  assert.ok(dry.plan, JSON.stringify(dry));
  return (await u.update("5f1680e2", ids, dry.plan)) as Record<string, any>;
}
const journal = () => JSON.parse(read(`${DIR}/journal.json`)!);

// Fabric rules

test("versions and predicates follow Fabric Loader", () => {
  assert.ok(compareModVersions("1.0.0-beta.2", "1.0.0-beta.10") < 0);
  assert.ok(compareModVersions("1.0.0-rc", "1.0.0") < 0);
  assert.equal(compareModVersions("1.0+a", "1.0.0+b"), 0);
  for (const [v, p] of [["26.4", ">=26.4"], ["1.9", "1.x"], ["26.4.1", "~26.4"], ["1.5", "^1.2"], ["26.4", ">=26.3 <26.5"], ["abc", "abc"], ["2.0", "*"]]) assert.ok(matches(v, p), `${v} ${p}`);
  for (const [v, p] of [["26.3", ">=26.4"], ["2.0", "1.x"], ["26.5", "~26.4"], ["2.0", "^1.2"], ["26.5", ">=26.3 <26.5"], ["abc", ">abc"], ["1.0.0-beta", ">=1.0.0"]]) assert.ok(!matches(v, p), `${v} ${p}`);
});

test("a set is checked across depends, breaks, conflicts, duplicates, and bundled jars", () => {
  const builtins = new Map<string, string | undefined>([["minecraft", MC]]);
  const lib = (v: string) => jar("lib", v);
  const host = readMod(jar("host", "1", {}, { "META-INF/jars/lib.jar": lib("2.0") }));
  const needs = (range: string) => readMod(jar("needs", "1", { depends: { lib: range } }));
  assert.deepEqual(resolveMods([host, needs(">=2")], builtins).errors, []);
  assert.match(resolveMods([host, needs(">=3")], builtins).errors[0], /depends on lib >=3, but lib is 2\.0/);
  // A jar in mods/ wins over a bundled one.
  assert.match(resolveMods([host, needs(">=2"), readMod(lib("1.0"))], builtins).errors[0], /lib is 1\.0/);
  assert.match(resolveMods([host, readMod(jar("bb", "1", { breaks: { lib: "<3" } }))], builtins).errors[0], /bb 1 breaks lib/);
  assert.equal(resolveMods([host, readMod(jar("cc", "1", { conflicts: { lib: "*" } }))], builtins).conflicts.length, 1);
  assert.match(resolveMods([host, host], builtins).errors[0], /twice/);
  const plain = readMod(jar("host", "1", {}, { "META-INF/jars/plain.jar": zipOf({ "a/B.class": "x" }) }));
  assert.deepEqual(plain.nested, []);
});

test("the mod list is read from Fabric's log, bundled entries included", () => {
  const log = readFabricLog("[1] [main/INFO]: Loading Minecraft 26.4 with Fabric Loader 0.20.1\n[1] [main/INFO]: Loading 3 mods:\n\t- aa 1.0\n\t   |-- bb 2.0\n\t    \\-- cc 3.0\n[1] [main/INFO]: <x> \t- dd 4\n");
  assert.deepEqual([log.minecraft, log.loader, [...log.mods]], ["26.4", "0.20.1", [["aa", "1.0"], ["bb", "2.0"], ["cc", "3.0"]]]);
});

// Player count

test("the player count is read from Fabric 26.4's reply, never from chat", async () => {
  const count = (...lines: string[]) => onlinePlayers({ runConsoleCommand: async () => ({ lines, source: "console" }) } as any, "5f1680e2");
  const real = "[18:45:15] [Server thread/INFO]: System chat: There are 0 of a max of 20 players online: ";
  assert.equal(await count(real), 0);
  assert.equal(await count(real.replace("System chat: ", "")), 0);
  const says = (who: string) => real.replace("System chat: ", who);
  assert.equal(await count(says("<Steve> "), says("<Steve> System chat: "), says("System chat: <Steve> "), says("System chat: * Steve ")), undefined);
  assert.equal(await count(real, real.replace("are 0", "are 1")), undefined, "replies that disagree");
});

// Malware check

/** A class file with these text constants, called methods ("owner.name"), and raw bytes after them. */
function classFile(texts: string[], calls: string[] = [], code = Buffer.alloc(0)): Buffer {
  const u2 = (n: number) => Buffer.from([n >> 8, n & 255]);
  const pool: Buffer[] = [];
  const add = (tag: number, ...rest: Buffer[]) => pool.push(Buffer.concat([Buffer.from([tag]), ...rest]));
  const utf8 = (s: string) => add(1, u2(Buffer.byteLength(s)), Buffer.from(s));
  texts.forEach(utf8);
  for (const call of calls) {
    const dot = call.lastIndexOf(".");
    const owner = add(7, u2(utf8(call.slice(0, dot))));
    const nameAndType = add(12, u2(utf8(call.slice(dot + 1))), u2(utf8("()V")));
    add(10, u2(owner), u2(nameAndType));
  }
  return Buffer.concat([Buffer.from("cafebabe00000041", "hex"), u2(pool.length + 1), ...pool, code]);
}
/** new byte[] { ... } as javac compiles it. */
const byteArray = (s: string) => Buffer.concat([...Buffer.from(s)].map((c, i) => Buffer.from([0x59, ...(i < 6 ? [3 + i] : [0x10, i]), 0x10, c, 0x54])));
const hiddenLoader = classFile([], [], byteArray("java.net.URLClassLoader"));

test("known malware is recognised, also in bundled jars and files that pretend to be something else", () => {
  const found = (files: Record<string, Buffer>) => [...scanJar(zipOf(files)).malware].join();
  assert.match(found({ "A.class": hiddenLoader }), /A\.class hides "java\.net\.URLClassLoader"/);
  assert.match(found({ "x.jar": zipOf({ "y.jar": zipOf({ "A.class": hiddenLoader }) }) }), /x\.jar!\/y\.jar!\/A\.class/);
  assert.match(found({ "icon.png": hiddenLoader }), /icon\.png hides/);
  assert.match(found({ "A.class": classFile(["http://files-8ie.pages.dev/ip"]) }), /trace of known malware/);
  assert.match(found({ "dev/neko/nekoclient/Client.class": classFile([]) }), /named like known malware/);
  assert.equal(found({ "A.class": classFile(["java/net/URLClassLoader", "http://example.com"], [], byteArray("just some bytes")) }), "");
});

test("only risky abilities that the installed build lacks are reported", () => {
  const scan = (files: Record<string, Buffer | string>) => scanJar(zipOf(files));
  const exec = classFile([], ["java/lang/Runtime.exec"]);
  const plain = scan({ "A.class": classFile(["hello"], ["java/lang/String.length"]) });
  assert.deepEqual([...plain.risks], []);
  assert.deepEqual(newRisks(plain, scan({ "A.class": exec })), ["NEW: it runs other programs: A.class"]);
  assert.deepEqual(newRisks(scan({ "lib-1.0.jar": zipOf({ "A.class": exec }) }), scan({ "lib-1.1.jar": zipOf({ "A.class": exec }) })), [], "a bundled library's version doesn't matter");
  assert.match(newRisks(scan({ "A.class": exec }), scan({ "A.class": exec, "B.class": exec })).join(), /^in new places, it runs other programs: B\.class$/);
  const risky: Array<[Record<string, Buffer | string>, RegExp]> = [
    [{ "A.class": classFile([], ["a/Loader.defineClass"]) }, /loads code/],
    [{ "A.class": classFile([], ["java/lang/System.loadLibrary"]) }, /native code/],
    [{ "A.class": classFile(["java.lang.ProcessBuilder"]) }, /as text/],
    [{ "A.class": classFile(["http://203.0.113.5:8080/x"]) }, /bare IP/],
    [{ "A.class": classFile(["https://discord.com/api/webhooks/123/abc"]) }, /chat or paste/],
    [{ "data.bin": classFile([]) }, /another type/],
    [{ "a.dll": "MZ" }, /native libraries/],
    [{ "A.class": "not a class" }, /can't be read/],
    [{ "x.jar": Buffer.concat([Buffer.from("junk"), zipOf({ "A.class": exec })]) }, /can't be read/],
    [{ "A.class": classFile(["cut"]).subarray(0, 12) }, /can't be read/],
  ];
  const lying = zipOf({ "A.class": exec });
  lying.writeUInt32LE(0, lying.indexOf("PK\x01\x02") + 24);
  assert.match(newRisks(plain, scanJar(lying)).join(), /can't be read/, "an entry that claims to be empty");
  for (const [files, what] of risky) assert.match(newRisks(plain, scan(files)).join(), what);
});

test("an update that looks like malware is refused with every other build of the mod; new risks show in the dry run", async () => {
  modrinth.push({ project: "fabric-api", id: "api3", version: "0.3.0", date: "2026-12-20T00:00:00Z", bytes: jar("fabric-api", "0.3.0", {}, { "bad.jar": zipOf({ "A.class": hiddenLoader }) }) });
  const extra = { "A.class": classFile([], ["java/lang/ProcessBuilder.start"]) };
  releases = [{ tag: "v1.3.0", bytes: zipOf({ "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: "exchangelife", version: "1.3.0" }), ...extra }) }];
  const dry = (await updater().update("5f1680e2")) as Record<string, any>;
  assert.match(dry.errors["fabric-api"], /0\.3\.0 LOOKS LIKE MALWARE, so no build of this mod is offered/);
  assert.deepEqual(dry.changes.map((c: any) => [c.mod, c.malware_scan]), [["exchangelife", ["NEW: it runs other programs: A.class"]]]);
});

// Finding and planning

test("jars are identified by hash or the owner's repository; unknown ones are skipped; pre-releases are flagged", async () => {
  modrinth.push({ project: "fabric-api", id: "api3", version: "9.0.0", date: "2026-12-20T00:00:00Z", bytes: jar("fabric-api", "9.0.0"), games: ["27.1"] });
  const report = (await updater().check("5f1680e2")) as Record<string, any>;
  assert.deepEqual(report.updates.map((u: any) => [u.mod, u.to, u.channel, u.major]), [["exchangelife", "1.3.0", "beta", false], ["fabric-api", "0.2.0", "beta", false]]);
  assert.match(report.updates[0].warnings.join(), /beta pre-release,very new/);
  assert.equal(report.updates[1].changelog, "notes for 0.2.0");
  assert.match(report.skipped_jars[0], /quiet-air\.jar: Modrinth does not know/);
});

test("a dry run changes nothing, and applying needs the plan it returned", async () => {
  const before = new Map(files);
  const u = updater();
  const dry = (await u.update("5f1680e2")) as Record<string, any>;
  assert.equal(dry.backup_first, true);
  const wrong = (await u.update("5f1680e2", undefined, "nope")) as Record<string, any>;
  assert.match(wrong.result, /differ from the plan/);
  assert.deepEqual(files, before);
  assert.deepEqual([powers, backups], [[], []]);
});

test("a set that does not resolve is refused with the reason", async () => {
  releases = [{ tag: "v1.3.0", bytes: jar("exchangelife", "1.3.0", { depends: { "fabric-api": ">=5" } }) }];
  const result = (await updater().update("5f1680e2")) as Record<string, any>;
  assert.match(result.result, /does not resolve/);
  assert.match(result.problems.join(), /exchangelife 1\.3\.0 depends on fabric-api >=5/);
  assert.equal(result.plan, undefined);
});

test("builds with a bad hash, no digest, another mod id, or an unmet loader version are never offered", async () => {
  releases = [
    { tag: "v1.6.0", bytes: LIFE_NEW, digest: null },
    { tag: "v1.5.0", bytes: jar("other", "1.5.0") },
    { tag: "v1.4.0", bytes: jar("exchangelife", "1.4.0", { depends: { fabricloader: ">=9" } }) },
    { tag: "v1.3.1", bytes: LIFE_NEW, digest: `sha256:${"0".repeat(64)}` },
  ];
  modrinth[1].hash = "0".repeat(128);
  const report = (await updater().check("5f1680e2")) as Record<string, any>;
  assert.deepEqual(report.updates, []);
  assert.match(report.rejected_builds.exchangelife.join("\n"), /v1\.5\.0: its mod id is other[\s\S]*v1\.4\.0: .*fabricloader >=9[\s\S]*v1\.3\.1: .*does not match its published sha256/);
  assert.match(report.rejected_builds["fabric-api"][0], /does not match its published sha512/);
});

// Applying

test("a commit code at the end of a version doesn't hide a later build, and downgrades stay refused", async () => {
  const offer = async (from: string, to: string) => {
    files.delete("mods/grimac.jar");
    put("mods/grimac.jar", jar("grimac", from));
    start();
    modrinth = [
      { project: "grimac", id: "g1", version: from, date: "2026-12-26T17:37:00Z", bytes: jar("grimac", from) },
      { project: "grimac", id: "g2", version: to, date: "2026-12-27T02:13:00Z", bytes: jar("grimac", to) },
    ];
    const dry = (await updater().update("5f1680e2", ["grimac"])) as Record<string, any>;
    return dry.changes?.[0]?.to ?? JSON.stringify(dry);
  };
  for (const [from, to] of [["2.3.75-75ee45e", "2.3.74-3608526"], ["2.3.75", "2.3.75-3608526"], ["2.3.75+ci-75ee45e", "2.3.75-3608526"], ["2.3.75-beta.2", "2.3.75-beta.1"]]) {
    assert.match(await offer(from, to), /is not newer/, `${from} -> ${to}`);
  }
  assert.equal(await offer("2.3.75-75ee45e+a", "2.3.75-3608526+b"), "2.3.75-3608526+b");
  assert.equal(await offer("2.3.75-75ee45e", "2.3.75-3608526"), "2.3.75-3608526");
  assert.match((await apply(updater(), ["grimac"])).result, /^Updated/);
});

test("an update swaps the jars with the server stopped and keeps the old jars, configs, and data", async () => {
  const result = await apply();
  assert.match(result.result, /^Updated/);
  assert.deepEqual(modsNow(), NEW_MODS);
  assert.deepEqual(files.get(`${DIR}/old/exchange-life-1.2.0.jar`), LIFE_OLD);
  assert.equal(read(`${DIR}/before/config/exchangelife-shop.json`), "old shop");
  assert.equal(read(`${DIR}/before/world/exchangelife.json`), "lives saved at stop", "copied after the stop");
  assert.equal(read(`${DIR}/before/config/unrelated.json`), undefined);
  assert.deepEqual(powers, ["stop", "start"]);
  assert.equal(backups.length, 1);
  assert.equal(journal().status, "done");
});

test("mod_update changes only the chosen mods, and refuses unknown ones", async () => {
  await assert.rejects(updater().update("5f1680e2", ["quiet-air"]), /never touched/);
  await apply(updater(), ["fabric-api"]);
  assert.deepEqual(modsNow(), ["mods/exchange-life-1.2.0.jar", "mods/fabric-api-0.2.0.jar", "mods/quiet-air.jar"]);
  assert.equal(backups.length, 0, "no backup for an ordinary mod update");
});

test("players online or a failed backup stop the update before anything changes", async () => {
  players = 1;
  await assert.rejects(apply(), /1 player\(s\) online/);
  players = 0;
  backupSucceeds = false;
  await assert.rejects(apply(), /backup failed/);
  assert.deepEqual([modsNow(), powers], [OLD_MODS, []]);
});

for (const failure of ["crash", "hang", "lose-mod"] as const) {
  test(`${failure} after the swap puts the old jars, configs, and data back`, async () => {
    boots = [failure];
    const stop = onStop!;
    onStop = () => {
      if (powers.length === 1) stop();
      // What the new version wrote before failing.
      else put("world/exchangelife.json", "broken by the new version");
      if (powers.length > 1) put("config/exchangelife-shop.json", "rewritten");
    };
    const result = await apply();
    assert.match(result.result, /^The update failed/);
    assert.match(result.rollback, /^Rolled back/);
    assert.deepEqual(modsNow(), OLD_MODS);
    assert.equal(read("world/exchangelife.json"), "lives saved at stop");
    assert.equal(read("config/exchangelife-shop.json"), "old shop");
    assert.equal(journal().status, "rolled_back");
    assert.equal(powers.includes("kill"), failure === "hang");
    assert.ok(files.has(`${DIR}/failed/fabric-api-0.2.0.jar`), "nothing is deleted");
  });
}

test("a rename request that dies halfway is undone", async () => {
  breakRename = (n) => n === 1;
  const result = await apply();
  assert.match(result.result, /Swapping the jars failed/);
  assert.match(result.rollback, /^Rolled back/);
  assert.deepEqual(modsNow(), OLD_MODS);
});

test("an interrupted update blocks new ones until mod_rollback finishes it", async () => {
  await apply();
  // As if the process had died halfway: one jar swapped back, the journal still says applying.
  put("mods/fabric-api-0.1.0.jar", API_OLD);
  files.delete("mods/fabric-api-0.2.0.jar");
  files.delete(`${DIR}/old/fabric-api-0.1.0.jar`);
  put(`${DIR}/journal.json`, JSON.stringify({ ...journal(), status: "applying" }));
  power = "offline";
  assert.match((await updater().lastUpdate("5f1680e2")).unfinished_update!, /mod_rollback/);
  modrinth.push({ project: "fabric-api", id: "api4", version: "0.3.0", date: "2026-12-21T00:00:00Z", bytes: jar("fabric-api", "0.3.0") });
  await assert.rejects(apply(), /did not finish/);
  const result = (await updater().rollback("5f1680e2", false)) as { result: string };
  assert.match(result.result, /^Rolled back/);
  assert.deepEqual(modsNow(), OLD_MODS);
  assert.equal(power, "running");
});

test("mod_rollback restores lives only when asked, and not while players are online", async () => {
  await apply();
  put("world/exchangelife.json", "lives earned since");
  players = 2;
  await assert.rejects(updater().rollback("5f1680e2", false), /no players are online/);
  assert.deepEqual(modsNow(), NEW_MODS);
  players = 0;
  onStop = undefined;
  const first = (await updater().rollback("5f1680e2", false)) as { result: string };
  assert.match(first.result, /exchangelife\.json was not restored/);
  assert.deepEqual(modsNow(), OLD_MODS);
  assert.equal(read("world/exchangelife.json"), "lives earned since");
  put("config/exchangelife-shop.json", "edited after the rollback");
  await updater().rollback("5f1680e2", true);
  assert.equal(read("world/exchangelife.json"), "lives saved at stop");
  assert.equal(read("config/exchangelife-shop.json"), "edited after the rollback");
  assert.ok([...files].some(([p, b]) => p.startsWith(`${DIR}/after/`) && b.toString() === "lives earned since"), "what was replaced is kept");
});

test("after latest.log rolls over at midnight, the boot lines come from the archive", async () => {
  put("logs/2026-12-27-1.log.gz", gzipSync(files.get("logs/latest.log")!));
  put("logs/latest.log", "[00:00:01] [Server thread/INFO]: <p> hi\n");
  assert.equal(((await updater().check("5f1680e2")) as Record<string, any>).minecraft_version, MC);
});

test("a rate-limited panel call is sent again", async () => {
  limited = 2;
  assert.ok((await client.listFiles("5f1680e2", "mods")).length);
});

test("a rate limit given as a date is waited out, and console commands are never resent", async () => {
  limited = 1;
  retryAfter = new Date(Date.now() - 1000).toUTCString();
  assert.ok((await client.listFiles("5f1680e2", "mods")).length);
  limited = 1;
  await assert.rejects(client.sendCommand("5f1680e2", "list"), /429/);
});

test("one bundled copy has to suit every mod", () => {
  const host = (id: string, v: string) => readMod(jar(id, "1", {}, { "META-INF/jars/lib.jar": jar("lib", v) }));
  const needs = (id: string, range: string) => readMod(jar(id, "1", { depends: { lib: range } }));
  const two = [host("h1", "1.0"), host("h2", "2.0")];
  assert.match(resolveMods([...two, needs("aa", "<2"), needs("bb", ">=2")], new Map()).errors.join(), /no single bundled copy of lib/);
  assert.deepEqual(resolveMods([...two, needs("aa", "<2")], new Map()).errors, []);
});

test("client-only mods are left alone", async () => {
  put("mods/fabric-api-0.1.0.jar", jar("fabric-api", "0.1.0", { environment: "client" }));
  const report = (await updater().check("5f1680e2")) as Record<string, any>;
  assert.ok(!report.updates.some((u: any) => u.mod === "fabric-api"));
  assert.match(report.skipped_jars.join("\n"), /client-only/);
});

test("a jar replaced while the server stops is not swapped out", async () => {
  const other = jar("fabric-api", "0.1.5");
  onStop = () => put("mods/fabric-api-0.1.0.jar", other);
  await assert.rejects(apply(), /fabric-api-0\.1\.0\.jar changed during the update/);
  assert.deepEqual([modsNow(), files.get("mods/fabric-api-0.1.0.jar")], [OLD_MODS, other]);
});

test("the plan covers the installed jars", async () => {
  const u = updater();
  const first = (await u.update("5f1680e2")) as { plan: string };
  put("mods/quiet-air.jar", jar("quiet-air", "0.9.0"));
  assert.notEqual(((await u.update("5f1680e2")) as { plan: string }).plan, first.plan);
});

test("power is held while an update runs", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(client).connect(b);
  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(a);
  backups.push({ uuid: "old", completed_at: "2026-12-26T12:00:00Z", is_successful: true });
  const calls = [["set_power", { action: "start" }], ["kill_server", {}], ["restore_backup", { backup: "old" }]] as const;
  let refused: Promise<unknown[]> | undefined;
  onStop = () => (refused = Promise.all(calls.map(([name, args]) => mcp.callTool({ name, arguments: args }))));
  await apply();
  const results = await refused!;
  assert.equal(results.length, 3);
  for (const r of results) assert.match(JSON.stringify(r), /update or rollback is running/);
  assert.deepEqual(powers, ["stop", "start"]);
  client.checkPowerFree("5f1680e2");
  // The short identifier and the full UUID are one server.
  await client.holdingPower("5F1680E2-0000-4000-8000-000000000000", async () => assert.throws(() => client.checkPowerFree("5f1680e2")));
});

test("chat that quotes a crash can't roll a healthy update back", async () => {
  boots = ["chat"];
  assert.match((await apply()).result, /^Updated/);
  assert.deepEqual(powers, ["stop", "start"]);
});

test("a journal cut short is read from its spare copy", async () => {
  await apply();
  for (const damaged of ["", '{"stamp": "2026']) {
    put(`${DIR}/journal.json`, damaged);
    assert.equal(((await updater().lastUpdate("5f1680e2")).last_update as { status: string }).status, "done");
  }
  assert.match(((await updater().rollback("5f1680e2", false)) as { result: string }).result, /^Rolled back/);
  assert.deepEqual(modsNow(), OLD_MODS);
});

test("rank and secret files are never saved or rolled back, and the dry run says so", async () => {
  const [old, next] = [jar("luckperms", "5.0.0"), jar("luckperms", "5.1.0")];
  put("mods/luckperms.jar", old);
  put("config/luckperms/luckperms-h2.mv.db", "ranks");
  put("config/fabric-api/secret.txt", "s");
  power = "running";
  start();
  powers = [];
  modrinth.push({ project: "luckperms", id: "lp1", version: "5.0.0", date: "2026-10-01T00:00:00Z", bytes: old }, { project: "luckperms", id: "lp2", version: "5.1.0", date: "2026-12-01T00:00:00Z", bytes: next });
  const dry = (await updater().update("5f1680e2", ["luckperms"])) as Record<string, any>;
  assert.match(dry.changes[0].warnings.join(), /controls ranks/);
  assert.equal(dry.changes[0].source, "https://modrinth.com/mod/luckperms (project luckperms)");
  assert.equal(dry.backup_first, true);
  assert.deepEqual((await apply()).not_saved, ["config/luckperms", "config/fabric-api/secret.txt"]);
  put("config/luckperms/luckperms-h2.mv.db", "a rank was removed since");
  assert.match(((await updater().rollback("5f1680e2", false)) as { result: string }).result, /Never saved.*config\/luckperms/);
  assert.equal(read("config/luckperms/luckperms-h2.mv.db"), "a rank was removed since");
  assert.ok(![...files.keys()].some((p) => p.startsWith(DIR) && /luckperms-h2|secret/.test(p)));
  await assert.rejects(client.modsUpload("5f1680e2", "config/luckperms/x.conf", new Uint8Array(1)), /controls ranks/);
});

test("mod_update_status finds a run by the short identifier or the full UUID", async () => {
  const all = new PebbleHostClient(loadConfig({ ...env(), PEBBLEHOST_ALLOW_ALL_SERVERS: "true" }));
  all.updaterList = async () => [];
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createMcpServer(all).connect(b);
  const mcp = new Client({ name: "t", version: "0" });
  await mcp.connect(a);
  await mcp.callTool({ name: "mod_rollback", arguments: { server: "5f1680e2" } });
  const status = await mcp.callTool({ name: "mod_update_status", arguments: { server: "5F1680E2-0000-4000-8000-000000000000" } });
  assert.match(JSON.stringify(status), /no mod update to roll back/);
});

test("a boot that logs Done and then crashes counts as a crash", async () => {
  boots = ["done-crash"];
  assert.match((await apply()).result, /crashed while starting/);
});

test("a crashed server that can't answer is still rolled back", async () => {
  boots = ["done-crash"];
  const answer = client.runConsoleCommand;
  client.runConsoleCommand = async (...args) => (powers.at(-1) === "start" ? { lines: [], source: "none" } : answer(...args));
  assert.match((await apply()).rollback, /^Rolled back/);
  assert.deepEqual(modsNow(), OLD_MODS);
});

test("lives are back even when the rollback then fails, and a retry finishes it", async () => {
  boots = ["crash"];
  const power = client.setPower.bind(client);
  client.setPower = async (server, signal) => {
    await power(server, signal);
    if (signal !== "start" || powers.filter((p) => p === "start").length > 1) return;
    put("world/exchangelife.json", "broken by the new version");
    breakRename = () => !(breakRename = undefined);
  };
  assert.match((await apply()).rollback, /ROLLBACK FAILED/);
  assert.equal(read("world/exchangelife.json"), "lives saved at stop");
  onStop = undefined;
  assert.match(((await updater().rollback("5f1680e2", false)) as { result: string }).result, /^Rolled back/);
  assert.deepEqual(modsNow(), OLD_MODS);
});

test("a stop that takes too long is never reported as started again", async () => {
  client.setPower = async (_, signal) => void (signal === "stop" && (power = "stopping"));
  await assert.rejects(apply(), /did not stop in time.*NOT UP \(state: stopping\)/);
  assert.deepEqual(modsNow(), OLD_MODS);
});

test("a journal write is retried, and a lasting failure doesn't hide that the update worked", async () => {
  const write = client.modsWriteJournal.bind(client);
  let failures = 2;
  client.modsWriteJournal = async (s, p, c) => {
    if (c.includes('"done"') && failures-- > 0) throw new Error("HTTP 502");
    return write(s, p, c);
  };
  assert.match((await apply()).result, /new version\.$/);
  assert.equal(journal().status, "done");
});

test("a lasting journal failure still says that the update worked", async () => {
  const write = client.modsWriteJournal.bind(client);
  client.modsWriteJournal = async (s, p, c) => {
    if (c.includes('"done"')) throw new Error("HTTP 502");
    return write(s, p, c);
  };
  assert.match((await apply()).result, /^Updated.*recording that failed \(HTTP 502\)/);
});

test("too many config files refuse the update before the server stops", async () => {
  for (let i = 0; i < 201; i++) put(`config/exchangelife/${i}.json`, "x");
  await assert.rejects(apply(), /more than 200 config files/);
  assert.deepEqual(powers, []);
});

test("saving many config files doesn't list their folders again each time", async () => {
  for (let i = 0; i < 50; i++) put(`config/exchangelife/${i}.json`, "x");
  let lists = 0;
  const list = client.updaterList.bind(client);
  client.updaterList = async (...args) => (lists++, list(...args));
  await apply();
  assert.ok(lists < 100, `${lists} listings`);
});

test("chat can't fake the server's version", async () => {
  put("logs/2026-12-27-1.log.gz", gzipSync(files.get("logs/latest.log")!));
  put("logs/latest.log", "[00:00:01] [Server thread/INFO]: <p> Loading Minecraft 1.20 with Fabric Loader 0.1\n");
  assert.equal(((await updater().check("5f1680e2")) as Record<string, any>).minecraft_version, MC);
});

test("a rate limit longer than a minute is reported at once", async () => {
  limited = 1;
  retryAfter = "600";
  await assert.rejects(client.createBackup("5f1680e2"), /429/);
  assert.equal(limited, 0);
});

test("rollback recreates a config folder the new version removed", async () => {
  put("config/exchangelife/shop.json", "kept");
  await apply();
  files.delete("config/exchangelife/shop.json");
  dirs.delete("config/exchangelife");
  assert.match(((await updater().rollback("5f1680e2", false)) as { result: string }).result, /^Rolled back/);
  assert.equal(read("config/exchangelife/shop.json"), "kept");
});

// Guards and registration

test("general file tools still refuse mod jars and can't touch the updater's archive", async () => {
  await assert.rejects(client.renameFile("5f1680e2", "mods/quiet-air.jar", "old-jars/quiet-air.jar"), /Refused/);
  await assert.rejects(client.uploadFile("5f1680e2", "x.jar", new Uint8Array(1), "mods"), /Refused/);
  await assert.rejects(client.readFile("5f1680e2", `${DIR}/before/config/x.json`), /Refused/);
  await assert.rejects(client.writeFile("5f1680e2", `${DIR}/journal.json`, "{}"), /Refused/);
  await assert.rejects(client.modsMove("5f1680e2", [{ from: "mods/a.jar", to: "plugins/a.jar" }]), /Refused/);
  const archives = new PebbleHostClient(loadConfig({ ...env(), PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES: "true" }));
  for (const path of ["old-jars", "./old-jars", "OLD-JARS/", "old-jars/mods", ".", "/"]) await assert.rejects(archives.compressFiles("5f1680e2", [path]), /Refused/, path);
  await assert.rejects(client.compressFiles("5f1680e2", ["old-jars/mods/"]), /Refused/);
  await assert.rejects(client.modsUpload("5f1680e2", "mods/a.jar", new Uint8Array(1)), /can't write/);
  await assert.rejects(client.modsDownload("5f1680e2", "ops.json", 10), /can't read/);
});

test("the mod tools register only when enabled, and the sources come from the environment alone", async () => {
  const tools = async (c: PebbleHostClient) => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer(c).connect(b);
    const mcp = new Client({ name: "t", version: "0" });
    await mcp.connect(a);
    return (await mcp.listTools()).tools.filter((t) => t.name.startsWith("mod_"));
  };
  assert.deepEqual(await tools(new PebbleHostClient(loadConfig({ PEBBLEHOST_API_KEY: "k" }))), []);
  const on = await tools(client);
  assert.deepEqual(on.map((t) => t.name).sort(), ["mod_rollback", "mod_update", "mod_update_all", "mod_update_status", "mod_updates_check"]);
  assert.ok(!JSON.stringify(on.map((t) => t.inputSchema)).match(/repo|source/i));
  assert.deepEqual(client.modGithubSources, { exchangelife: "numycode/exchange-life" });
  for (const bad of ["exchangelife", "a b=c/d", "exchangelife=https://github.com/x/y", "xx=a/b,xx=c/d"]) {
    assert.throws(() => loadConfig({ ...env(), PEBBLEHOST_MOD_GITHUB_SOURCES: bad }), /MOD_GITHUB_SOURCES/, bad);
  }
});
