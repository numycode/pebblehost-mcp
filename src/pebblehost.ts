import { BlockList, isIP } from "node:net";
import WebSocket from "ws";
import {
  checkConsoleCommand,
  checkFileTarget,
  checkJarMove,
  JAR_FOLDERS,
  SERVER_JAR_ARCHIVES,
  checkFolderTarget,
  checkSecretPath,
  checkWritablePath,
  isCodeFolder,
  isPluginArchivePath,
  isProtectedPath,
  isSecretPath,
  normalizedSegments,
  REDACTED,
  redactSecrets,
  restoreRedacted,
  PLUGIN_ARCHIVE_DIR,
  MOD_ARCHIVE_DIR,
} from "./guard.js";
import { findPluginSource } from "./plugin-sources.js";
import { maskedConfig, parseConfig, parseKey, planConfigChange, requireConfigPolicy, snapshotPath, verifyChange, type ConfigPolicy, type ConfigValue } from "./config-policy.js";

export const DEFAULT_PANEL_URL = "https://panel.pebblehost.com";
const USER_AGENT = "pebblehost-mcp/0.3.0";

export interface Config {
  apiKey: string;
  panelUrl: string;
  /** The server the tools act on (PEBBLEHOST_SERVER_ID). */
  serverId?: string;
  /** When false (the default), tools refuse any server other than serverId. */
  allowAllServers: boolean;
  /**
   * PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES: allow uploading NAME.jar plugins directly into plugins/ and
   * compress_files. Off by default, since a plugin jar runs arbitrary code (such as granting ranks).
   */
  allowJarsAndArchives?: boolean;
  /**
   * PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS: leave out delete_files, restore_files, restore_backup,
   * delete_backup, and kill_server. Off by default.
   */
  disableDestructiveTools?: boolean;
  /**
   * PEBBLEHOST_ENABLE_PLUGIN_UPDATER: register plugin_updates_check and plugin_update, which update
   * the plugins in src/plugin-sources.ts from their pinned sources. Off by default.
   */
  enablePluginUpdater?: boolean;
  /**
   * PEBBLEHOST_ENABLE_MOD_UPDATER: register the Fabric mod updater tools (src/mod-updater.ts). Off by
   * default.
   */
  enableModUpdater?: boolean;
  /**
   * PEBBLEHOST_MOD_GITHUB_SOURCES: mod id -> "owner/repo" for mods published only as GitHub releases.
   * Only the environment sets this; no tool can.
   */
  modGithubSources?: Record<string, string>;
  /** PEBBLEHOST_PLUGIN_MIN_AGE_HOURS: how old a plugin release must be before it is offered. Default 72. */
  pluginMinAgeHours?: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env.PEBBLEHOST_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      "PEBBLEHOST_API_KEY is not set. Create an API key in the PebbleHost game panel (account settings) and pass it to this server as an environment variable.",
    );
  }
  return {
    apiKey,
    panelUrl: (env.PEBBLEHOST_PANEL_URL?.trim() || DEFAULT_PANEL_URL).replace(/\/+$/, ""),
    serverId: env.PEBBLEHOST_SERVER_ID?.trim() || undefined,
    allowAllServers: isTrue(env.PEBBLEHOST_ALLOW_ALL_SERVERS),
    allowJarsAndArchives: isTrue(env.PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES),
    disableDestructiveTools: isTrue(env.PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS),
    enablePluginUpdater: isTrue(env.PEBBLEHOST_ENABLE_PLUGIN_UPDATER),
    enableModUpdater: isTrue(env.PEBBLEHOST_ENABLE_MOD_UPDATER),
    modGithubSources: isTrue(env.PEBBLEHOST_ENABLE_MOD_UPDATER) ? githubSources(env.PEBBLEHOST_MOD_GITHUB_SOURCES) : undefined,
    // Only read when the updater is on, so a bad value never breaks startup without it.
    pluginMinAgeHours: isTrue(env.PEBBLEHOST_ENABLE_PLUGIN_UPDATER) ? minAgeHours(env.PEBBLEHOST_PLUGIN_MIN_AGE_HOURS) : undefined,
  };
}

function minAgeHours(value?: string): number {
  if (!value?.trim()) return DEFAULT_PLUGIN_MIN_AGE_HOURS;
  const hours = Number(value.trim());
  if (!Number.isFinite(hours) || hours < 0) {
    throw new Error(`PEBBLEHOST_PLUGIN_MIN_AGE_HOURS must be a number of hours of 0 or more, not "${value}".`);
  }
  return hours;
}

export const DEFAULT_PLUGIN_MIN_AGE_HOURS = 72;

function githubSources(value?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of value?.split(",").map((p) => p.trim()).filter(Boolean) ?? []) {
    const m = /^([a-z][a-z0-9_-]{1,63})=([A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+)$/.exec(pair);
    if (!m || Object.hasOwn(out, m[1])) throw new Error(`PEBBLEHOST_MOD_GITHUB_SOURCES must be modid=owner/repo pairs, one per mod, separated by commas, not "${pair}".`);
    out[m[1]] = m[2];
  }
  return out;
}

const isTrue = (value?: string) => ["1", "true", "yes"].includes(value?.trim().toLowerCase() ?? "");

/** The same key for a server's short identifier and its full UUID. */
export const serverKey = (server: string) => server.toLowerCase().slice(0, 8);

/** True when a and b name the same server: equal, or one is the 8-character identifier that prefixes the other's UUID. */
function sameServer(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x === y || (x.length === 8 && y.startsWith(`${x}-`)) || (y.length === 8 && x.startsWith(`${y}-`));
}

export type PowerSignal = "start" | "stop" | "restart" | "kill";

export interface ConsoleCapture {
  /** Last power state the daemon reported over the websocket (offline, starting, running, stopping). */
  state: string | null;
  lines: string[];
}

interface ConsoleOptions {
  /** How long to keep listening after authenticating. */
  waitMs: number;
  /** Keep only the last this many lines. */
  maxLines: number;
  /** Replay the daemon's recent console history first (Wings "send logs"). */
  history: boolean;
  /** Command to run once the socket is listening, so its output is captured. */
  command?: string;
}

// Strips ANSI escape sequences (colors, cursor moves) that Minecraft and the daemon put in console lines.
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;

const LATEST_LOG = "logs/latest.log";
const UPDATER_TEXT_FILES = [LATEST_LOG, "version_history.json", ".paper/version_history.json"] as const;
export type UpdaterTextFile = (typeof UPDATER_TEXT_FILES)[number];
// A plain jar file name directly in plugins/.
const PLUGIN_JAR_PATH = /^plugins\/[A-Za-z0-9][A-Za-z0-9_+() -]*(?:\.[A-Za-z0-9_+() -]+)*\.jar$/;
// The part after NAME. in an archived jar: a UTC timestamp, optionally after "failed.".
const ARCHIVE_SUFFIX = /^(?:failed\.)?\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/** Reads a response body into memory, refusing more than maxBytes. */
export async function readCapped(res: Response, maxBytes: number, what: string): Promise<Uint8Array<ArrayBuffer>> {
  const tooBig = () => new Error(`Refused: ${what} is larger than ${Math.round(maxBytes / 1024 / 1024)} MB.`);
  if (Number(res.headers.get("content-length")) > maxBytes) {
    await res.body?.cancel();
    throw tooBig();
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw tooBig();
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** The command a console line echoes ("> list", or "... issued server command: /list"), lowercased, if any. */
function echoedCommand(line: string): string | undefined {
  const m = /^(?:\[[^\]]*\]:?\s*)*>\s*(\S.*)$/.exec(line) ?? /issued server command: \/?(\S.*)$/.exec(line);
  return m?.[1].trim().toLowerCase();
}

/**
 * Keeps the lines that belong to command: after its own echo if the console shows one, and before
 * the echo of any other command (such as a scheduled task or a player's command).
 */
export function ownCommandLines(lines: string[], command: string): string[] {
  const own = command.trim().toLowerCase();
  const ownEcho = lines.findIndex((l) => echoedCommand(l) === own);
  const rest = ownEcho < 0 ? lines : lines.slice(ownEcho + 1);
  const next = rest.findIndex((l) => {
    const echoed = echoedCommand(l);
    return echoed !== undefined && echoed !== own;
  });
  return next < 0 ? rest : rest.slice(0, next);
}

export function cleanConsoleLine(line: string): string {
  return line.replace(ANSI, "").replace(/\r/g, "");
}

/**
 * Runs fn when no earlier operation queued under key has finished, in order; the queue moves on
 * however fn ends.
 */
async function runQueued<T>(queues: Map<string, Promise<void>>, key: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const done = run.then(
    () => {},
    () => {},
  );
  queues.set(key, done);
  try {
    return await run;
  } finally {
    if (queues.get(key) === done) queues.delete(key);
  }
}

export class PebbleHostClient {
  /** Per server, the tail of the queue of console operations; see withConsoleLock. */
  private readonly consoleQueues = new Map<string, Promise<void>>();
  /** Per server and config, the tail of the queue of config_set calls. */
  private readonly configQueues = new Map<string, Promise<void>>();
  /** Per server, the tail of the queue of plugin_update calls. */
  private readonly pluginQueues = new Map<string, Promise<void>>();
  /** The last snapshot time used, so two snapshots never get the same name. */
  private lastSnapshotMs = 0;

  constructor(private readonly config: Config) {}

  /**
   * Runs fn when no other console operation on this server is running, so a command's output can't
   * mix with another's. Operations queue in order; the lock is released however fn ends.
   */
  async withConsoleLock<T>(server: string, fn: () => Promise<T>): Promise<T> {
    // The 8-character identifier prefixes the UUID, so both name the same queue.
    return runQueued(this.consoleQueues, serverKey(server), fn);
  }

  /**
   * Runs a console command under the console lock and returns only its own output: console lines
   * printed after it was sent, cut at another command's echo. With logFallback, when the console
   * shows nothing, returns the lines logs/latest.log gained while the command ran instead.
   */
  async runConsoleCommand(
    server: string,
    command: string,
    { waitMs, maxLines, logFallback = false }: { waitMs: number; maxLines: number; logFallback?: boolean },
  ): Promise<{ lines: string[]; source: "console" | "log" | "none" }> {
    return this.withConsoleLock(server, async () => {
      const before = logFallback ? await this.readText(server, LATEST_LOG).catch(() => undefined) : undefined;
      const capture = await this.captureConsole(server, { command, history: false, waitMs, maxLines });
      if (capture.lines.length) return { lines: capture.lines, source: "console" };
      if (before === undefined) return { lines: [], source: "none" };
      const after = await this.readText(server, LATEST_LOG).catch(() => undefined);
      // A rotated log no longer starts with what was there before, so its new lines can't be told apart.
      if (after === undefined || !after.startsWith(before)) return { lines: [], source: "none" };
      const added = after.slice(before.length).split("\n").map(cleanConsoleLine).filter((l) => l.trim());
      const lines = ownCommandLines(added, command).slice(-maxLines).map(redactSecrets);
      return { lines, source: lines.length ? "log" : "none" };
    });
  }

  /** Whether PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES is set. */
  get allowsJarsAndArchives(): boolean {
    return this.config.allowJarsAndArchives === true;
  }

  /** Whether PEBBLEHOST_ENABLE_PLUGIN_UPDATER is set. */
  get pluginUpdaterEnabled(): boolean {
    return this.config.enablePluginUpdater === true;
  }

  /** PEBBLEHOST_PLUGIN_MIN_AGE_HOURS, or the default of 72. */
  get pluginMinAgeHours(): number {
    return this.config.pluginMinAgeHours ?? DEFAULT_PLUGIN_MIN_AGE_HOURS;
  }

  private readonly heldPower = new Set<string>();

  /** While a mod update or rollback runs, the power tools refuse: a start mid-swap would load half a set. */
  async holdingPower<T>(server: string, fn: () => Promise<T>): Promise<T> {
    const key = serverKey(server);
    this.heldPower.add(key);
    try {
      return await fn();
    } finally {
      this.heldPower.delete(key);
    }
  }

  checkPowerFree(server: string): void {
    if (this.heldPower.has(serverKey(server))) throw new Error("Refused: a mod update or rollback is running; call mod_update_status.");
  }

  /** Runs fn when no other plugin or mod update on this server is running; the lock is released however fn ends. */
  async withPluginLock<T>(server: string, fn: () => Promise<T>): Promise<T> {
    return runQueued(this.pluginQueues, serverKey(server), fn);
  }

  /** Per server, unresolved plugin_update recoveries: jar -> the archive holding its old jar. */
  private readonly pluginRecoveries = new Map<string, Map<string, string>>();

  /**
   * The unresolved plugin_update recoveries of a server (jar -> archive path), kept for this
   * process, so a later call (from any session) still refuses to restart until each is resolved.
   */
  pluginRecoveriesFor(server: string): Map<string, string> {
    const key = serverKey(server);
    let m = this.pluginRecoveries.get(key);
    if (!m) this.pluginRecoveries.set(key, (m = new Map()));
    return m;
  }

  // For the plugin updater only (src/plugin-updater.ts). These skip the file tools' guards on
  // purpose and check their own narrower rules instead: they only list folders, read the log and
  // Paper's version file, download plugin jars, move a registry jar between plugins/ and
  // old-jars/plugins/, create those archive folders, and upload a registry jar under its own name.

  /** Raw directory entries, with every field as the panel sent it. */
  updaterList(server: string, directory: string): Promise<FileAttributes[]> {
    return this.listAttributes(server, directory);
  }

  /**
   * The raw text of logs/latest.log or Paper's version_history.json (in the root on older Paper, in
   * .paper/ on newer); never returned to a client as is.
   */
  async updaterReadText(server: string, path: UpdaterTextFile): Promise<string> {
    if (!UPDATER_TEXT_FILES.includes(path)) throw new Error(`Refused: the updater can't read ${path}.`);
    return this.readText(server, path);
  }

  /** Downloads a jar directly in plugins/ into memory through the panel's download link. */
  async updaterDownload(server: string, path: string, maxBytes: number): Promise<Uint8Array> {
    if (!PLUGIN_JAR_PATH.test(path)) throw new Error(`Refused: the updater only downloads jars directly in plugins/, not ${path}.`);
    const res = await fetch(await this.fileDownloadUrl(server, path), {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(5 * 60_000),
    });
    if (!res.ok) throw new Error(`Downloading ${path} failed: ${describeError(res.status, await res.text())}`);
    return readCapped(res, maxBytes, path);
  }

  /**
   * Moves a registry jar between plugins/NAME and old-jars/plugins/NAME.TIMESTAMP (or
   * NAME.failed.TIMESTAMP). The caller checks the folders and that the destination is free.
   */
  async updaterMove(server: string, from: string, to: string): Promise<void> {
    const archived = (p: string, jar: string) =>
      p.startsWith(`${PLUGIN_ARCHIVE_DIR}/${jar}.`) && ARCHIVE_SUFFIX.test(p.slice(PLUGIN_ARCHIVE_DIR.length + jar.length + 2));
    const jarOf = (p: string) => (p.startsWith("plugins/") ? p.slice(8) : "");
    const jar = jarOf(from) || jarOf(to);
    const ok = !!findPluginSource(jar) && ((from === `plugins/${jar}` && archived(to, jar)) || (to === `plugins/${jar}` && archived(from, jar)));
    if (!ok) throw new Error(`Refused: the updater only moves a registry jar between plugins/ and ${PLUGIN_ARCHIVE_DIR}/, not ${from} to ${to}.`);
    await this.request("PUT", this.filesPath(server, "rename"), { root: "/", files: [{ from, to }] });
  }

  /** Creates old-jars/ or old-jars/plugins/. */
  async updaterCreateFolder(server: string, folder: "old-jars" | "old-jars/plugins"): Promise<void> {
    const body = folder === "old-jars" ? { root: "/", name: "old-jars" } : folder === PLUGIN_ARCHIVE_DIR ? { root: "/old-jars", name: "plugins" } : undefined;
    if (!body) throw new Error(`Refused: the updater can't create ${folder}.`);
    await this.request("POST", this.filesPath(server, "create-folder"), body);
  }

  /**
   * Writes a plugin_update recovery marker, old-jars/plugins/JAR.needs-owner.TIMESTAMP for a registry
   * jar. Restarts stay blocked while one exists, in any process; the owner deletes it in the panel.
   */
  async updaterWriteMarker(server: string, path: string, content: string): Promise<void> {
    const prefix = `${PLUGIN_ARCHIVE_DIR}/`;
    const m = path.startsWith(prefix) ? /^(.+)\.needs-owner\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)$/.exec(path.slice(prefix.length)) : null;
    if (!m || !findPluginSource(m[1])) throw new Error(`Refused: the updater only writes recovery markers for registry jars in ${prefix}, not ${path}.`);
    await this.writeText(server, path, content);
  }

  /** Uploads a registry jar into plugins/ under its registry file name. */
  async updaterUploadJar(server: string, jar: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    if (!findPluginSource(jar)) throw new Error(`Refused: ${jar} is not in the plugin source registry.`);
    await this.signedUpload(server, jar, bytes, "plugins");
  }

  /** Whether PEBBLEHOST_ENABLE_MOD_UPDATER is set. */
  get modUpdaterEnabled(): boolean {
    return this.config.enableModUpdater === true;
  }

  get modGithubSources(): Record<string, string> {
    return this.config.modGithubSources ?? {};
  }

  // For the mod updater only (src/mod-updater.ts), with its own narrower path rules.

  /** Downloads a jar in mods/, a config file, a world's mod data file, or an archived copy. */
  async modsDownload(server: string, path: string, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
    checkModsPath(path, "read");
    const { attributes } = await this.request<{ attributes: { url: string } }>("GET", this.filesPath(server, "download", { file_path: path }));
    const res = await fetch(attributes.url, { headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(5 * 60_000) });
    if (!res.ok) throw new Error(`Downloading ${path} failed: ${describeError(res.status, await res.text())}`);
    return readCapped(res, maxBytes, path);
  }

  /** logs/latest.log, server.properties, or a journal; never returned to a client as is. */
  async modsReadText(server: string, path: string): Promise<string> {
    if (path !== LATEST_LOG && path !== "server.properties" && !path.startsWith(`${MOD_ARCHIVE_DIR}/`)) checkModsPath(path, "read");
    return this.readText(server, safePath(path));
  }

  /** Writes a file into old-jars/mods/, config/, or restores a mod data file. */
  async modsUpload(server: string, path: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
    checkModsPath(path, "write");
    const { dir, name } = splitPath(path);
    await this.signedUpload(server, name, bytes, dir);
  }

  async modsWriteJournal(server: string, path: string, content: string): Promise<void> {
    if (!path.startsWith(`${MOD_ARCHIVE_DIR}/`) || !/\/(?:spare-)?journal\.json$/.test(path)) throw new Error(`Refused: ${path} is not a mod updater journal.`);
    await this.writeText(server, safePath(path), content);
  }

  /** Creates old-jars/, old-jars/mods/, or a folder below old-jars/mods/ or config/. */
  async modsCreateFolder(server: string, path: string): Promise<void> {
    const { dir, name } = splitPath(path);
    safePath(path);
    if (path !== "old-jars" && path !== MOD_ARCHIVE_DIR && !path.startsWith(`${MOD_ARCHIVE_DIR}/`) && path !== "config" && !path.startsWith("config/")) throw new Error(`Refused: the mod updater can't create ${path}.`);
    await this.request("POST", this.filesPath(server, "create-folder"), { root: `/${dir}`, name });
  }

  /** Moves jars between mods/ and old-jars/mods/STAMP/{new,old,failed}/, all in one request. */
  async modsMove(server: string, moves: Array<{ from: string; to: string }>): Promise<void> {
    const live = (p: string) => /^mods\/[^/]+\.jar$/i.test(p);
    const stored = (p: string) => p.startsWith(`${MOD_ARCHIVE_DIR}/`) && /^[^/]+\/(?:new|old|failed)\/[^/]+\.jar$/i.test(p.slice(MOD_ARCHIVE_DIR.length + 1));
    for (const { from, to } of moves) {
      safePath(from);
      safePath(to);
      if (!((live(from) && stored(to)) || (stored(from) && live(to)))) throw new Error(`Refused: the mod updater only moves jars between mods/ and ${MOD_ARCHIVE_DIR}/, not ${from} to ${to}.`);
    }
    await this.request("PUT", this.filesPath(server, "rename"), { root: "/", files: moves });
  }

  /** Whether PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS is set. */
  get destructiveToolsDisabled(): boolean {
    return this.config.disableDestructiveTools === true;
  }

  /**
   * Resolves the server argument of a tool call. Unless PEBBLEHOST_ALLOW_ALL_SERVERS is set,
   * only the configured PEBBLEHOST_SERVER_ID is allowed.
   */
  resolveServer(server?: string): string {
    const requested = server?.trim();
    const configured = this.config.serverId;
    if (this.config.allowAllServers) {
      const id = requested || configured;
      if (!id) throw new Error("No server given. Call list_servers and pass a server identifier.");
      return id;
    }
    if (!configured) {
      throw new Error(
        "PEBBLEHOST_SERVER_ID is not set. Call list_servers to find the server's identifier, then set PEBBLEHOST_SERVER_ID in this MCP server's environment.",
      );
    }
    if (requested && !sameServer(requested, configured)) {
      throw new Error(
        `This MCP server is limited to server ${configured} (PEBBLEHOST_SERVER_ID). Set PEBBLEHOST_ALLOW_ALL_SERVERS=true to manage other servers.`,
      );
    }
    return configured;
  }

  /** True when the server may be managed under the current server restriction. */
  isAllowed(server: { identifier: string; uuid: string }): boolean {
    if (this.config.allowAllServers || !this.config.serverId) return true;
    return sameServer(server.identifier, this.config.serverId) || sameServer(server.uuid, this.config.serverId);
  }

  /** Sends a JSON body (or a raw text body when rawBody is set) and returns the response text. */
  private async send(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
    rawBody?: string,
  ): Promise<string> {
    const contentType = rawBody !== undefined ? "text/plain" : body !== undefined ? "application/json" : undefined;
    const request = () => fetch(`${this.config.panelUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.config.apiKey}`,
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...(contentType ? { "Content-Type": contentType } : {}),
      },
      body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
      // A hung request would hold the console lock, so every request has a deadline.
      signal: AbortSignal.timeout(5 * 60_000),
    });
    let res = await request();
    // Rate limited means not done, so it is safe to send again; the mod updater makes many calls in a row.
    // A console command is not resent: its caller may have given up and sent the next one.
    for (let retry = 0; res.status === 429 && retry < 3 && !path.endsWith("/command"); retry++) {
      // Seconds or an HTTP date.
      const after = res.headers.get("retry-after") ?? "5";
      const seconds = Number.isNaN(Number(after)) ? (Date.parse(after) - Date.now()) / 1000 : Number(after);
      // Such as the panel's limit on backups: report it instead of hanging.
      if (seconds > 60) break;
      await res.body?.cancel();
      await new Promise((r) => setTimeout(r, (Number.isNaN(seconds) ? 5 : Math.max(0, seconds)) * 1000));
      res = await request();
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`PebbleHost API ${method} ${path} failed: ${describeError(res.status, text)}`);
    return text;
  }

  async request<T>(method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
    const text = await this.send(method, path, body);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  /** Path of a per-server Client API endpoint, such as serverPath(id, "backups"). */
  private serverPath(server: string, rest: string, query?: Record<string, string>): string {
    const qs = query ? `?${new URLSearchParams(query)}` : "";
    return `/api/client/servers/${encodeURIComponent(server)}/${rest}${qs}`;
  }

  private filesPath(server: string, action: string, query?: Record<string, string>): string {
    return this.serverPath(server, `files/${action}`, query);
  }

  private async listAttributes(server: string, directory: string): Promise<FileAttributes[]> {
    const { data } = await this.request<{ data: Array<{ attributes: FileAttributes }> }>(
      "GET",
      this.filesPath(server, "list", { directory: safePath(directory) }),
    );
    return data.map((d) => d.attributes);
  }

  async listFiles(server: string, directory: string): Promise<FileEntry[]> {
    return (await this.listAttributes(server, directory)).map((a) => ({
      name: a.name,
      type: isDirectory(a) ? "directory" : "file",
      size: a.size === null || a.size === undefined ? null : Number(a.size),
      modified: a.modified ?? null,
    }));
  }

  /** Reads a text file, with secret values redacted. Refuses files that may hold secrets. */
  async readFile(server: string, path: string): Promise<string> {
    checkSecretPath(path);
    return redactSecrets(await this.readText(server, path));
  }

  /** The file's real content. Throws on binary files, which the API returns as raw bytes. */
  private async readText(server: string, path: string): Promise<string> {
    const content = await this.send("GET", this.filesPath(server, "contents", { file: safePath(path) }));
    if (content.includes("\u0000")) {
      throw new Error(`${path} is a binary file; only text files can be read.`);
    }
    return content;
  }

  /** Creates the file or replaces its whole content. Redacted lines read earlier get their real values back. */
  async writeFile(server: string, path: string, content: string): Promise<void> {
    checkFileTarget(path);
    const original = content.includes(REDACTED) ? await this.readText(server, path).catch(() => undefined) : undefined;
    await this.writeText(server, path, restoreRedacted(content, original));
  }

  private async writeText(server: string, path: string, content: string): Promise<void> {
    await this.send("POST", this.filesPath(server, "write", { file: safePath(path) }), undefined, content);
  }

  /** Replaces oldText with newText, refusing ambiguous or missing matches so a wrong edit is never written. */
  async editFile(server: string, path: string, oldText: string, newText: string, replaceAll = false): Promise<number> {
    checkFileTarget(path);
    // Matching runs on the redacted text, so whether old_text matches never reveals a hidden value.
    const raw = await this.readText(server, path);
    const content = redactSecrets(raw);
    const count = oldText ? content.split(oldText).length - 1 : 0;
    if (count === 0) throw new Error(`The text to replace was not found in ${path}. Read the file and copy the text exactly.`);
    if (count > 1 && !replaceAll) {
      throw new Error(
        `The text to replace appears ${count} times in ${path}. Include more surrounding lines to make it unique, or set replace_all.`,
      );
    }
    await this.writeText(server, path, restoreRedacted(content.split(oldText).join(newText), raw));
    return count;
  }

  /**
   * A config from config-policy.ts as YAML (the whole file or the subtree at key) with every secret
   * value masked. The raw content is parsed here and never returned.
   */
  async configGet(server: string, path: string, key?: string): Promise<{ path: string; yaml: string }> {
    const policy = requireConfigPolicy(path);
    if (key !== undefined) parseKey(key);
    return { path: policy.path, yaml: maskedConfig(policy, await this.readText(server, policy.path), key) };
  }

  /**
   * Changes one existing value in a config from config-policy.ts (see planConfigChange for the
   * rules). Saves the raw original to a snapshot and reads it back first, re-reads the config right
   * before writing and refuses if it changed, and reads the result back to verify it. Calls on the
   * same server and config run one at a time within this process. Another process or a panel edit
   * landing between the re-read and the write is still overwritten.
   */
  async configSet(
    server: string,
    path: string,
    key: string,
    value: unknown,
  ): Promise<{ path: string; key: string; old_value: ConfigValue; new_value: ConfigValue; snapshot: string }> {
    const policy = requireConfigPolicy(path);
    checkWritablePath(policy.path);
    return runQueued(this.configQueues, `${serverKey(server)}/${policy.path}`, () => this.configSetLocked(server, policy, key, value));
  }

  private async configSetLocked(server: string, policy: ConfigPolicy, key: string, value: unknown) {
    const raw = await this.readText(server, policy.path);
    const plan = planConfigChange(policy, raw, key, value);

    this.lastSnapshotMs = Math.max(Date.now(), this.lastSnapshotMs + 1);
    const snapshot = snapshotPath(policy, new Date(this.lastSnapshotMs));
    try {
      await this.writeText(server, snapshot, raw);
      if ((await this.readText(server, snapshot)) !== raw) throw new Error("its content did not match");
    } catch (err) {
      throw new Error(`Refused: saving the snapshot ${snapshot} failed (${(err as Error).message}), so ${policy.path} was not changed.`);
    }

    if ((await this.readText(server, policy.path)) !== raw) {
      throw new Error(`Refused: ${policy.path} changed while config_set was working, so it was not written. Call config_set again.`);
    }
    try {
      await this.writeText(server, policy.path, plan.newText);
    } catch (err) {
      throw new Error(
        `Writing ${policy.path} failed (${(err as Error).message}), so it may or may not have been changed. The original is in ${snapshot}; ask the owner to check the file.`,
      );
    }

    const written = await this.readText(server, policy.path).catch(() => undefined);
    try {
      if (written === undefined) throw new Error();
      parseConfig(written, policy.path);
      verifyChange(policy, raw, written, parseKey(key), plan.newValue);
    } catch {
      throw new Error(
        `${policy.path} was written but reading it back did not show the expected result. The original is in ${snapshot}; ask the owner to check the file.`,
      );
    }
    return { path: policy.path, key, old_value: plan.oldValue, new_value: plan.newValue, snapshot };
  }

  async createFolder(server: string, path: string): Promise<void> {
    checkFolderTarget(path);
    await this.request("POST", this.filesPath(server, "create-folder"), { root: "/", name: relative(path) });
  }

  async renameFile(server: string, from: string, to: string): Promise<void> {
    checkWritablePath(from);
    checkSecretPath(from);
    // Jars move only to disable or re-enable a plugin (see checkJarMove); every other target is checked like a write.
    const jarDestination = checkJarMove(from, to);
    if (jarDestination === undefined) checkFileTarget(to);
    if (jarDestination === JAR_FOLDERS.disabled) {
      const entries = await this.listFiles(server, JAR_FOLDERS.plugins);
      if (!entries.some((e) => e.type === "directory" && e.name === "disabled")) {
        await this.request("POST", this.filesPath(server, "create-folder"), { root: `/${JAR_FOLDERS.plugins}`, name: "disabled" });
      }
    }
    // Only a paper-*.jar passes checkJarMove from the root; plugin jars also move to old-jars-1.17.1/.
    if (jarDestination !== undefined && !relative(from).includes("/") && SERVER_JAR_ARCHIVES.some((f) => f === jarDestination)) {
      await this.checkServerJarArchive(server, relative(from), jarDestination);
    }
    await this.request("PUT", this.filesPath(server, "rename"), {
      root: "/",
      files: [{ from: relative(from), to: relative(to) }],
    });
  }

  /**
   * Before a root server jar moves to an archive folder: the jar must be a regular file in the root,
   * the folder a real directory (old-jars/ is created if missing), and the name free there, so
   * nothing is overwritten or moved through a symlink.
   */
  private async checkServerJarArchive(server: string, name: string, folder: string): Promise<void> {
    const root = await this.listAttributes(server, "/");
    const jar = root.find((a) => a.name === name);
    if (!jar || isDirectory(jar) || entryKind(jar) === "symlink") throw new Error(`Refused: ${name} is not a regular file in the server root.`);
    if (entryKind(jar) !== "file") throw new Error(`Refused: ${name} is not a confirmed regular file; its type or symlink status could not be confirmed.`);
    const dir = root.find((a) => a.name === folder);
    if (!dir) {
      if (folder !== "old-jars") throw new Error(`Refused: ${folder}/ does not exist.`);
      await this.request("POST", this.filesPath(server, "create-folder"), { root: "/", name: folder });
      return;
    }
    if (!isDirectory(dir) || entryKind(dir) === "symlink") throw new Error(`Refused: ${folder} is not a regular folder.`);
    if (entryKind(dir) !== "directory") throw new Error(`Refused: ${folder} is not a confirmed regular folder; its type or symlink status could not be confirmed.`);
    if ((await this.listAttributes(server, folder)).some((a) => a.name === name)) {
      throw new Error(`Refused: ${folder}/${name} already exists; move_file never overwrites it.`);
    }
  }

  /** By default PebbleHost moves deleted files to a trash bin they can be restored from for 24 hours. */
  async deleteFiles(server: string, paths: string[], permanent: boolean): Promise<void> {
    paths.forEach(checkWritablePath);
    await this.request("POST", this.filesPath(server, "delete"), {
      root: "/",
      files: paths.map(relative),
      permanent,
    });
  }

  async restoreFiles(server: string, paths: string[]): Promise<void> {
    for (const path of paths) checkFileTarget(path);
    await this.request("POST", this.filesPath(server, "restore"), { root: "/", paths: paths.map(relative) });
  }

  /** Has the server download a file from a URL, waiting until the download finishes. */
  async pullFile(server: string, url: string, directory: string, filename: string): Promise<void> {
    checkPullUrl(url);
    // Always named by the caller, never by the download, so the name can be checked.
    if (!filename || /[\\/]/.test(filename) || filename === ".." || filename === ".") {
      throw new Error("filename must be a plain file name without folders.");
    }
    checkFileTarget(`${directory}/${filename}`, { allowPluginJar: this.allowsJarsAndArchives });
    await this.request("POST", this.filesPath(server, "pull"), {
      url,
      root: safePath(directory),
      filename,
      foreground: true,
    });
  }

  /**
   * Compresses files into an archive created in their shared parent directory.
   * The API takes a base directory plus names relative to it, so all paths must share one parent.
   */
  async compressFiles(server: string, paths: string[]): Promise<string> {
    const parents = new Set(paths.map((p) => splitPath(p).dir));
    if (parents.size !== 1) {
      throw new Error("All paths to compress must be in the same folder. Compress the folder that contains them instead.");
    }
    const [root] = parents;
    paths.forEach(checkSecretPath);
    // Folders that contain the updaters' copies: zipping them would expose saved configs.
    const holder = paths.find((p) => isPluginArchivePath(p) || !normalizedSegments(p).length);
    if (holder) throw new Error(`Refused: ${holder} holds the mod updater's config copies, which may hold secrets.`);
    if (!this.allowsJarsAndArchives) {
      throw new Error("compress_files is off: it creates archives. Set PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES=true to allow it.");
    }
    if (isCodeFolder(root)) throw new Error(`Refused: archives can't be created in ${root || "/"}, where they could be loaded as code.`);
    return this.send("POST", this.filesPath(server, "compress"), {
      root: `/${root}`,
      files: paths.map((p) => splitPath(p).name),
    });
  }

  /** Uploads a local file's bytes through a one-time signed upload URL from the panel. */
  async uploadFile(server: string, name: string, bytes: Uint8Array<ArrayBuffer>, directory: string): Promise<void> {
    safePath(name);
    checkFileTarget(`${directory}/${name}`, { allowPluginJar: this.allowsJarsAndArchives });
    await this.signedUpload(server, name, bytes, directory);
  }

  private async signedUpload(server: string, name: string, bytes: Uint8Array<ArrayBuffer>, directory: string): Promise<void> {
    const { attributes } = await this.request<{ attributes: { url: string } }>("GET", this.filesPath(server, "upload"));
    const url = new URL(attributes.url);
    url.searchParams.set("directory", `/${relative(directory)}`);
    const form = new FormData();
    form.append("files", new Blob([bytes]), name);
    // A stalled upload would hold plugin_update's lock with the old jar out of plugins/, so it has a deadline too.
    const res = await fetch(url, { method: "POST", body: form, headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(5 * 60_000) });
    if (!res.ok) throw new Error(`Upload failed: ${describeError(res.status, await res.text())}`);
  }

  async fileDownloadUrl(server: string, path: string): Promise<string> {
    checkSecretPath(path);
    const { attributes } = await this.request<{ attributes: { url: string } }>(
      "GET",
      this.filesPath(server, "download", { file_path: safePath(path) }),
    );
    return attributes.url;
  }

  // Backups

  async listBackups(server: string): Promise<BackupAttributes[]> {
    const { data } = await this.request<{ data: Array<{ attributes: BackupAttributes }> }>(
      "GET",
      this.serverPath(server, "backups"),
    );
    return data.map((d) => d.attributes);
  }

  /** Backup, export, and restore operations still running on the node. */
  backupStatus(server: string): Promise<unknown> {
    return this.request("GET", this.serverPath(server, "backups/status"));
  }

  async createBackup(server: string): Promise<void> {
    await this.send("POST", this.serverPath(server, "backups"));
  }

  /**
   * Returns a download URL for a backup. PebbleHost only serves exported backups, so for one
   * that is not exported yet this starts the export and returns null.
   */
  async backupDownloadUrl(server: string, backup: string): Promise<string | null> {
    const found = await this.findBackup(server, backup);
    const id = encodeURIComponent(found.uuid);
    if (!found.is_exported) {
      await this.send("POST", this.serverPath(server, `backups/${id}/export`));
      return null;
    }
    const { attributes } = await this.request<{ attributes: { url: string } }>(
      "GET",
      this.serverPath(server, `backups/${id}/download`),
    );
    return attributes.url;
  }

  /** Looks a backup up by UUID or numeric ID, so destructive calls only ever target a backup that exists. */
  async findBackup(server: string, backup: string): Promise<BackupAttributes> {
    const found = (await this.listBackups(server)).find((b) => b.uuid === backup || String(b.id) === backup);
    if (!found) throw new Error(`No backup ${backup} on this server. Call list_backups for the IDs.`);
    return found;
  }

  async restoreBackup(server: string, backup: string): Promise<BackupAttributes> {
    const found = await this.findBackup(server, backup);
    await this.send("POST", this.serverPath(server, `backups/${encodeURIComponent(found.uuid)}/restore`));
    return found;
  }

  async deleteBackup(server: string, backup: string): Promise<BackupAttributes> {
    const found = await this.findBackup(server, backup);
    await this.send("DELETE", this.serverPath(server, `backups/${encodeURIComponent(found.uuid)}`));
    return found;
  }

  // Startup settings and server software

  async getStartupVariables(server: string): Promise<StartupVariable[]> {
    const { data } = await this.request<{ data: Array<{ attributes: StartupVariable }> }>(
      "GET",
      this.serverPath(server, "startup"),
    );
    return data.map((d) => d.attributes);
  }

  async setStartupVariable(server: string, key: string, value: string): Promise<StartupVariable> {
    const { attributes } = await this.request<{ attributes: StartupVariable }>(
      "PUT",
      this.serverPath(server, "startup/variable"),
      { key, value },
    );
    return attributes;
  }

  /** Server software (Paper, Purpur, Velocity, ...) and their installable versions. */
  async listProjects(server: string): Promise<ProjectAttributes[]> {
    const { data } = await this.request<{ data: Array<{ attributes: ProjectAttributes }> }>(
      "GET",
      this.serverPath(server, "projects"),
    );
    return data.map((d) => d.attributes);
  }

  installProjectVersion(server: string, versionId: number): Promise<unknown> {
    return this.request("POST", this.serverPath(server, `projects/${versionId}`));
  }

  // Schedules

  async listSchedules(server: string): Promise<ScheduleAttributes[]> {
    const { data } = await this.request<{ data: Array<{ attributes: ScheduleAttributes }> }>(
      "GET",
      this.serverPath(server, "schedules"),
    );
    return data.map((d) => d.attributes);
  }

  /** Creates a schedule and then its tasks in order; tasks run in that order when the schedule fires. */
  async createSchedule(server: string, schedule: NewSchedule, tasks: NewScheduleTask[]): Promise<ScheduleAttributes> {
    for (const task of tasks) if (task.action === "command") checkConsoleCommand(task.payload);
    const { attributes } = await this.request<{ attributes: ScheduleAttributes }>(
      "POST",
      this.serverPath(server, "schedules"),
      schedule,
    );
    for (const [i, task] of tasks.entries()) {
      try {
        await this.request("POST", this.serverPath(server, `schedules/${attributes.id}/tasks`), {
          ...task,
          sequence_id: i + 1,
        });
      } catch (err) {
        throw new Error(
          `Created schedule ${attributes.id} but adding task ${i + 1} failed, so it has only ${i} task(s): ${(err as Error).message}`,
        );
      }
    }
    return attributes;
  }

  async deleteSchedule(server: string, scheduleId: number): Promise<void> {
    await this.send("DELETE", this.serverPath(server, `schedules/${scheduleId}`));
  }

  listServers(): Promise<{ data: Array<{ attributes: ServerAttributes }> }> {
    return this.request("GET", "/api/client?per_page=100");
  }

  getServer(server: string): Promise<{ attributes: ServerAttributes }> {
    return this.request("GET", `/api/client/servers/${encodeURIComponent(server)}`);
  }

  getResources(server: string): Promise<{ attributes: ResourceAttributes }> {
    return this.request("GET", `/api/client/servers/${encodeURIComponent(server)}/resources`);
  }

  async setPower(server: string, signal: PowerSignal): Promise<void> {
    await this.request("POST", `/api/client/servers/${encodeURIComponent(server)}/power`, { signal });
  }

  async sendCommand(server: string, command: string): Promise<void> {
    await this.request("POST", `/api/client/servers/${encodeURIComponent(server)}/command`, { command });
  }

  /**
   * Opens the server's console websocket on the node daemon (Pterodactyl Wings protocol),
   * optionally replays recent history and runs a command, and collects console lines for waitMs.
   */
  async captureConsole(server: string, options: ConsoleOptions): Promise<ConsoleCapture> {
    const { data } = await this.request<{ data: { token: string; socket: string } }>(
      "GET",
      `/api/client/servers/${encodeURIComponent(server)}/websocket`,
    );
    let socketUrl = data.socket;
    // PebbleHost's API spec shows the socket as a template with %s in place of the server UUID.
    if (socketUrl.includes("%s")) {
      const { attributes } = await this.getServer(server);
      socketUrl = socketUrl.replace("%s", attributes.uuid);
    }

    return new Promise<ConsoleCapture>((resolve, reject) => {
      const lines: string[] = [];
      let state: string | null = null;
      let settled = false;
      let listenTimer: NodeJS.Timeout | undefined;

      // The daemon only accepts connections whose Origin is the panel.
      const ws = new WebSocket(socketUrl, {
        headers: { Origin: this.config.panelUrl, "User-Agent": USER_AGENT },
      });

      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(listenTimer);
        ws.removeAllListeners();
        ws.on("error", () => {});
        ws.close();
        if (error) reject(error);
        else {
          const own = options.command === undefined ? lines : ownCommandLines(lines, options.command);
          resolve({ state, lines: own.slice(-options.maxLines).map(redactSecrets) });
        }
      };

      const connectTimer = setTimeout(
        () => finish(new Error("Timed out connecting to the server console websocket.")),
        15_000,
      );

      ws.on("open", () => ws.send(JSON.stringify({ event: "auth", args: [data.token] })));
      ws.on("unexpected-response", (_req, res) =>
        finish(new Error(`Console websocket rejected the connection with HTTP ${res.statusCode}.`)),
      );
      ws.on("error", (err) => finish(new Error(`Console websocket error: ${err.message}`)));
      // If the daemon closes the socket after we authenticated, return what was captured so far.
      ws.on("close", () =>
        finish(listenTimer ? undefined : new Error("Console websocket closed before authenticating.")),
      );

      ws.on("message", (raw) => {
        let message: { event?: string; args?: unknown[] };
        try {
          message = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const arg = typeof message.args?.[0] === "string" ? (message.args[0] as string) : "";
        switch (message.event) {
          case "auth success":
            clearTimeout(connectTimer);
            if (options.history) ws.send(JSON.stringify({ event: "send logs", args: [null] }));
            listenTimer = setTimeout(() => finish(), options.waitMs);
            if (options.command !== undefined) {
              this.sendCommand(server, options.command).catch((err: Error) => finish(err));
            }
            break;
          case "status":
            state = arg;
            break;
          case "console output":
            lines.push(...cleanConsoleLine(arg).split("\n"));
            break;
          case "daemon message":
            lines.push(`[daemon] ${cleanConsoleLine(arg)}`);
            break;
          case "daemon error":
            lines.push(`[daemon error] ${cleanConsoleLine(arg)}`);
            break;
          case "jwt error":
          case "token expired":
            finish(new Error(`Console websocket authentication failed (${message.event}${arg ? `: ${arg}` : ""}).`));
            break;
        }
      });
    });
  }
}

export interface ServerAttributes {
  identifier: string;
  uuid: string;
  name: string;
  description?: string | null;
  server_owner?: boolean;
  egg_name?: string | null;
  status?: string | null;
  status_reason?: string | null;
  is_transferring?: boolean;
  is_node_under_maintenance?: boolean;
  subdomain?: string | null;
  limits?: { memory?: number; disk?: number; cpu?: number };
  node?: { name?: string; location?: string; status_link?: string };
  relationships?: {
    allocations?: {
      data?: Array<{ attributes: { ip: string; ip_alias?: string | null; port: number; is_default?: boolean } }>;
    };
  };
}

export interface ResourceAttributes {
  state: string;
  status?: string | null;
  resources: {
    memory_bytes: number;
    cpu_absolute: number;
    disk_bytes: number;
    network_rx_bytes: number;
    network_tx_bytes: number;
    uptime: number;
  };
}

// The fields are typed unknown because only what the panel actually sends counts. PebbleHost's
// files/list sends name, modified, mode, size, and mime; mode is a Go os.FileMode as a number.
export interface FileAttributes {
  name: string;
  modified?: string | null;
  size?: number | string | null;
  mode?: unknown;
  mime?: unknown;
  mimetype?: unknown;
  is_file?: unknown;
  is_symlink?: unknown;
}

// Go os.FileMode type bits. 1 << 31 is negative in JS, so these are written as unsigned values.
const MODE_DIR = 0x80000000;
const MODE_SYMLINK = 0x08000000;
// ModeDir | ModeSymlink | ModeDevice | ModeNamedPipe | ModeSocket | ModeCharDevice | ModeIrregular
const MODE_TYPE_MASK = 0x80000000 + 0x08000000 + 0x04000000 + 0x02000000 + 0x01000000 + 0x00200000 + 0x00080000;

function validMode(mode: unknown): number | undefined {
  return typeof mode === "number" && Number.isInteger(mode) && mode >= 0 && mode <= 0xffffffff ? mode : undefined;
}

/**
 * What a listed entry is, failing closed: "symlink" when any field says so, "file" or "directory"
 * only when a field the panel sent positively confirms the type and that it is not a symlink, and
 * undefined for anything else (another file type, or missing, malformed, or conflicting fields).
 * The main check is mode's type bits; is_symlink false (with is_file) counts only without a mode.
 */
export function entryKind(a: FileAttributes): "file" | "directory" | "symlink" | undefined {
  const mimes = [a.mime, a.mimetype].filter((m) => m !== undefined && m !== null).map((m) => (typeof m === "string" ? m.trim().toLowerCase() : m));
  const mode = validMode(a.mode);
  if (a.is_symlink === true || a.is_symlink === "true" || mimes.includes("inode/symlink")) return "symlink";
  if (mode !== undefined && ((mode & MODE_SYMLINK) >>> 0) !== 0) return "symlink";
  if (mimes.some((m) => typeof m !== "string")) return undefined;
  if (a.is_symlink !== undefined && a.is_symlink !== false) return undefined;
  if (a.is_file !== undefined && typeof a.is_file !== "boolean") return undefined;
  const inode = mimes.some((m) => (m as string).startsWith("inode/"));
  const dirMime = mimes.length > 0 && mimes.every((m) => m === "inode/directory");
  if (a.mode !== undefined) {
    if (mode === undefined) return undefined;
    const type = (mode & MODE_TYPE_MASK) >>> 0;
    if (type === 0 && !inode && a.is_file !== false) return "file";
    if (type === MODE_DIR && (mimes.length === 0 || dirMime) && a.is_file !== true) return "directory";
    return undefined;
  }
  if (a.is_symlink !== false) return undefined;
  if (a.is_file === true && !inode) return "file";
  if (a.is_file === false && (mimes.length === 0 || dirMime)) return "directory";
  return undefined;
}

/** For listings only; checks that must not follow a symlink use entryKind. */
export function isDirectory(a: FileAttributes): boolean {
  const mode = validMode(a.mode);
  return a.is_file === false || a.mime === "inode/directory" || a.mimetype === "inode/directory" || (mode !== undefined && ((mode & MODE_DIR) >>> 0) !== 0);
}

export interface FileEntry {
  name: string;
  type: "file" | "directory";
  size: number | null;
  modified: string | null;
}

export interface BackupAttributes {
  id: number | string | null;
  uuid: string;
  name: string | null;
  type?: string | null;
  is_successful: boolean;
  is_locked: boolean;
  is_exported: boolean;
  restore_fee?: unknown;
  bytes: number;
  created_at: string | null;
  completed_at: string | null;
}

export interface StartupVariable {
  name: string;
  description: string;
  env_variable: string;
  dropdown_options?: unknown[];
  default_value: string | null;
  server_value: string | null;
  is_editable: boolean;
  rules: string;
}

export interface ProjectAttributes {
  id: number | string | null;
  name: string;
  description?: string | null;
  relationships?: { versions?: { data?: Array<{ attributes: Record<string, unknown> }> } };
}

export interface NewSchedule {
  name: string;
  is_active: boolean;
  minute: string;
  hour: string;
  day_of_month: string;
  month: string;
  day_of_week: string;
}

export interface NewScheduleTask {
  action: "command" | "power";
  payload: string;
  time_offset: number;
  continue_on_failure: boolean;
}

export interface ScheduleAttributes {
  id: number;
  name: string;
  cron: { minute: string; hour: string; day_of_month: string; month: string; day_of_week: string };
  is_active: boolean;
  only_when_online?: boolean;
  next_run_at?: string | null;
  last_run_at?: string | null;
  relationships?: { tasks?: { data?: Array<{ attributes: Record<string, unknown> }> } };
}

/**
 * Refuses paths with ".." segments or NUL bytes. The panel should confine paths to the server's
 * root itself; this keeps a path from climbing out even if it doesn't.
 */
function safePath(path: string): string {
  if (path.includes("\0") || path.split(/[\\/]/).includes("..")) {
    throw new Error(`Invalid path "${path}": ".." segments are not allowed. Use a path from the server root.`);
  }
  return path;
}

/** Paths are relative to the server's root directory; a leading slash is accepted. */
function relative(path: string): string {
  return safePath(path).replace(/^\/+/, "");
}

// Addresses the node should never be asked to fetch: loopback, private, link-local (cloud metadata), and similar.
const PRIVATE_ADDRESSES = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) PRIVATE_ADDRESSES.addSubnet(net, prefix, "ipv4");
// IPv6 forms that embed an IPv4 address (IPv4-compatible and -mapped, NAT64, 6to4) are refused outright.
for (const [net, prefix] of [
  ["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["2002::", 16],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) {
  PRIVATE_ADDRESSES.addSubnet(net, prefix, "ipv6");
}

/**
 * upload_file_from_url makes PebbleHost's node fetch the URL, so only public http(s) URLs are passed on.
 * This catches IP literals and local names; a public DNS name that resolves to a private address is
 * the node's to refuse.
 */
function checkPullUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${raw} is not a valid URL.`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http and https URLs can be downloaded.");
  if (url.username || url.password) throw new Error("URLs with credentials are not allowed.");
  // URL has already normalized IPv4 forms such as 0x7f.1 or 2130706433 to dotted decimal.
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const family = isIP(host);
  const blocked =
    family === 0
      ? !host.includes(".") || /\.(localhost|local|internal|home\.arpa)$/.test(host)
      : PRIVATE_ADDRESSES.check(host, family === 4 ? "ipv4" : "ipv6");
  if (blocked) throw new Error(`Refusing to download from ${url.hostname}: only public internet addresses are allowed.`);
}

/** The paths the mod updater may read or write as files. */
function checkModsPath(path: string, access: "read" | "write"): void {
  safePath(path);
  // Ranks and secrets stay out of reach here too: a rollback could bring a removed rank back.
  if (path.startsWith("config/") && (isProtectedPath(path) || isSecretPath(path))) throw new Error(`Refused: the mod updater can't ${access} ${path}, which controls ranks or may hold secrets.`);
  const ok =
    path.startsWith(`${MOD_ARCHIVE_DIR}/`) ||
    path.startsWith("config/") ||
    // <world>/exchangelife.json
    /^[^/]+\/exchangelife\.json$/.test(path) ||
    (access === "read" && /^(mods\/[^/]+\.jar|logs\/[^/]+\.log\.gz)$/i.test(path));
  if (!ok || /[\\\u0000-\u001f]/.test(path)) throw new Error(`Refused: the mod updater can't ${access} ${path}.`);
}

/** Splits "plugins/x.zip" into { dir: "plugins", name: "x.zip" }; a file at the root has dir "". */
function splitPath(path: string): { dir: string; name: string } {
  const clean = relative(path).replace(/\/+$/, "");
  const i = clean.lastIndexOf("/");
  return { dir: i < 0 ? "" : clean.slice(0, i), name: clean.slice(i + 1) };
}

function describeError(status: number, body: string): string {
  try {
    const parsed = JSON.parse(body) as { errors?: Array<{ code?: string; detail?: string }>; message?: string };
    if (parsed.errors?.length) {
      return `HTTP ${status} ${parsed.errors.map((e) => [e.code, e.detail].filter(Boolean).join(": ")).join("; ")}`;
    }
    if (parsed.message) return `HTTP ${status}: ${parsed.message}`;
  } catch {
    // Not JSON, e.g. a Cloudflare page.
  }
  return `HTTP ${status}${body ? `: ${body.slice(0, 200)}` : ""}`;
}
