// plugin_updates_check and plugin_update: updates the plugins in src/plugin-sources.ts from their
// pinned sources. Everything runs inside this MCP server: it downloads, checks, archives, uploads,
// verifies, restarts, and rolls back itself, and never deletes anything.
import { createHash } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { parse } from "yaml";
import { PLUGIN_ARCHIVE_DIR, redactSecrets } from "./guard.js";
import { cleanConsoleLine, entryKind, isDirectory, readCapped, type FileAttributes, type PebbleHostClient } from "./pebblehost.js";
import { PLUGIN_SOURCES, findPluginSource, type PluginSource, type PluginSourceEntry } from "./plugin-sources.js";

/** Hosts each source type may be downloaded from, redirects included. https only, default port. */
export const SOURCE_HOSTS: Record<PluginSource["type"], readonly string[]> = {
  modrinth: ["api.modrinth.com", "cdn.modrinth.com"],
  hangar: ["hangar.papermc.io", "hangarcdn.papermc.io"],
  github: ["api.github.com", "github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"],
};

export const MAX_JAR_BYTES = 64 * 1024 * 1024;
const MAX_API_BYTES = 16 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const USER_AGENT = "pebblehost-mcp/0.3.0 (github.com/numycode/pebblehost-mcp)";
const LOG = "logs/latest.log";
/** Loaders that run on a Paper server. */
const PLATFORMS = ["paper", "bukkit", "spigot", "purpur"];
/** An archive timestamp, as stamp() writes it. */
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
/** A version name that marks a test build, whatever channel it was published in. */
const PRE_RELEASE = /(^|[^a-z])(alpha|beta|snapshot|pre|preview|rc|dev|nightly)([^a-z]|$)/i;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const MC_TAG = /\(MC: (\d+\.\d+(?:\.\d+)?)\)/;

/**
 * The logger prefix of a server line: bracketed timestamp, thread, and level, then a colon. The
 * message must start right after it, so a plugin's line (which has a "[Plugin]" tag after the
 * colon) never matches.
 */
export const SERVER_PREFIX = String.raw`^(?:\[[^\]]*\]\s*)+:\s*`;

/**
 * The Minecraft version from Paper's `version` command output. Only a line whose message starts
 * with "This server is running" counts, so a plugin's line can't supply it: "(MC: 1.21.4)" on older Paper,
 * "Implementing API version 1.21.4-R0.1-SNAPSHOT", or 26.x's "Implementing API version 26.2.build.135-stable".
 */
export function versionFromVersionCommand(lines: string[]): string | undefined {
  for (const line of lines) {
    if (!new RegExp(`${SERVER_PREFIX}This server is running \\S+ version `).test(cleanConsoleLine(line))) continue;
    const v =
      MC_TAG.exec(line)?.[1] ??
      /Implementing API version (\d+\.\d+(?:\.\d+)?)-R\d/.exec(line)?.[1] ??
      /Implementing API version (\d+\.\d+(?:\.\d+)?)\.build\./.exec(line)?.[1];
    if (v) return v;
  }
  return undefined;
}

/**
 * Every distinct version in the server's own "Starting minecraft server version X" startup lines of
 * the current logs/latest.log. The message must follow the logger prefix directly and end the line.
 * More than one version means the log disagrees with itself, which the caller refuses.
 */
export function versionsFromLog(log: string): string[] {
  const versions = new Set<string>();
  const startLine = new RegExp(`${SERVER_PREFIX}Starting minecraft server version (\\d+\\.\\d+(?:\\.\\d+)?)\\s*$`);
  for (const raw of log.split("\n")) {
    const m = startLine.exec(cleanConsoleLine(raw));
    if (m) versions.add(m[1]);
  }
  return [...versions];
}

function checkSourceUrl(raw: string, hosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Refused: ${raw} is not a valid URL.`);
  }
  if (url.protocol !== "https:") throw new Error(`Refused: ${url.href} is not https.`);
  if (url.username || url.password || url.port) throw new Error(`Refused: ${url.host} has credentials or a port.`);
  if (!hosts.includes(url.hostname.toLowerCase())) {
    throw new Error(`Refused: ${url.hostname} is not an allowed host for this source (${hosts.join(", ")}).`);
  }
  return url;
}

/** GETs a URL from the allowlist, following redirects only to hosts on the same allowlist. */
export async function fetchAllowed(fetchImpl: Fetch, raw: string, hosts: readonly string[], maxBytes: number, post?: unknown): Promise<Uint8Array<ArrayBuffer>> {
  let url = checkSourceUrl(raw, hosts);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchImpl(url.href, {
      redirect: "manual",
      ...(post === undefined ? {} : { method: "POST", body: JSON.stringify(post) }),
      headers: { "User-Agent": USER_AGENT, ...(post === undefined ? {} : { "Content-Type": "application/json" }) },
      signal: AbortSignal.timeout(2 * 60_000),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      await res.body?.cancel();
      if (!location) throw new Error(`${url.hostname} sent a redirect without a location.`);
      url = checkSourceUrl(new URL(location, url).href, hosts);
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GET ${url.hostname}${url.pathname} failed with HTTP ${res.status}.`);
    }
    return readCapped(res, maxBytes, `the download from ${url.hostname}`);
  }
  throw new Error(`Refused: more than ${MAX_REDIRECTS} redirects.`);
}

// Plugin jars

export interface PluginDescriptor {
  name: string;
  version: string;
  /** Hard dependencies: plugin.yml depend, or required server dependencies in paper-plugin.yml. */
  depend: string[];
  provides: string[];
  /** plugin.yml prefix: the tag Paper puts on the plugin's own log lines instead of its name. */
  prefix?: string;
}

export interface ZipEntry {
  flags: number;
  method: number;
  compressedSize: number;
  size: number;
  offset: number;
}

const DESCRIPTORS = ["paper-plugin.yml", "plugin.yml"];

export function zipEntries(buf: Buffer): Map<string, ZipEntry> {
  const notZip = new Error("not a valid zip file");
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw notZip;
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new Error("zip64 archives are not supported");
  if (cdOffset + cdSize > eocd) throw notZip;
  const entries = new Map<string, ZipEntry>();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw notZip;
    const nameLength = buf.readUInt16LE(p + 28);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLength);
    if ((DESCRIPTORS.includes(name) || name === "fabric.mod.json") && entries.has(name)) throw new Error(`it has ${name} twice`);
    entries.set(name, {
      flags: buf.readUInt16LE(p + 8),
      method: buf.readUInt16LE(p + 10),
      compressedSize: buf.readUInt32LE(p + 20),
      size: buf.readUInt32LE(p + 24),
      offset: buf.readUInt32LE(p + 42),
    });
    p += 46 + nameLength + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
  }
  return entries;
}

export function readZipEntry(buf: Buffer, e: ZipEntry, name: string, max = 1024 * 1024): Buffer {
  if (e.flags & 1) throw new Error(`${name} is encrypted`);
  const p = e.offset;
  if (p + 30 > buf.length || buf.readUInt32LE(p) !== 0x04034b50) throw new Error("not a valid zip file");
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const end = start + e.compressedSize;
  if (end > buf.length || e.size > max) throw new Error(`${name} is damaged or too large`);
  const data = buf.subarray(start, end);
  let out: Buffer;
  if (e.method === 0) out = data;
  else if (e.method === 8) out = inflateRawSync(data, { maxOutputLength: max });
  else throw new Error(`${name} uses an unsupported compression method`);
  if (out.length !== e.size) throw new Error(`${name} is damaged`);
  return out;
}

const strings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function parseDescriptor(text: string, file: string): PluginDescriptor {
  let doc: unknown;
  try {
    // failsafe keeps every scalar a string, so a version like 1.10 is not read as the number 1.1.
    doc = parse(text, { schema: "failsafe" });
  } catch (err) {
    throw new Error(`${file} is not valid YAML (${(err as Error).message.split("\n")[0]})`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${file} is not a YAML map`);
  const d = doc as Record<string, unknown>;
  if (typeof d.name !== "string" || !d.name) throw new Error(`${file} has no name`);
  if (typeof d.version !== "string" || !d.version) throw new Error(`${file} has no version`);
  let depend = strings(d.depend);
  if (file === "paper-plugin.yml") {
    const deps = (d.dependencies as Record<string, unknown> | undefined)?.server;
    depend = [];
    if (deps && typeof deps === "object" && !Array.isArray(deps)) {
      for (const [name, opts] of Object.entries(deps)) {
        if ((opts as Record<string, unknown> | undefined)?.required !== "false") depend.push(name);
      }
    }
  }
  return { name: d.name, version: d.version, depend, provides: strings(d.provides), ...(typeof d.prefix === "string" && d.prefix ? { prefix: d.prefix } : {}) };
}

/** Reads plugin.yml or paper-plugin.yml (which Paper prefers) from a jar's bytes. */
export function readPluginDescriptor(bytes: Uint8Array): PluginDescriptor {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const entries = zipEntries(buf);
  const found = DESCRIPTORS.filter((n) => entries.has(n)).map((n) => parseDescriptor(readZipEntry(buf, entries.get(n)!, n).toString("utf8"), n));
  if (!found.length) throw new Error("it has no plugin.yml or paper-plugin.yml");
  if (found.length === 2 && found[0].name !== found[1].name) throw new Error("its plugin.yml and paper-plugin.yml have different names");
  return found[0];
}

// Versions

/** The leading numeric parts of a version: "v5.5.71-bukkit" gives [5, 5, 71]. */
export function versionParts(version: string): number[] | undefined {
  const m = /^v?(\d+(?:\.\d+)*)/i.exec(version.trim());
  return m?.[1].split(".").map(Number);
}

export function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

// Sources

interface Listed {
  version: string;
  published: string;
  url?: string;
  file?: string;
  hash?: { type: "sha512" | "sha256"; value: string };
  compatibility: string;
  /** Why this build can't be a candidate; empty for a candidate. */
  reasons: string[];
}

export interface Candidate {
  version: string;
  published: string;
  url: string;
  file: string;
  hash: { type: "sha512" | "sha256"; value: string };
  compatibility: string;
}

const describeSource = (s: PluginSource) =>
  s.type === "modrinth" ? `Modrinth project ${s.projectId}` : s.type === "hangar" ? `Hangar ${s.owner}/${s.slug}` : `GitHub releases of ${s.owner}/${s.repo}`;

export interface UpdaterOptions {
  minAgeHours: number;
  /** For tests; source downloads still go through the host allowlist. */
  fetch?: Fetch;
  now?: () => number;
  restartTimeoutMs?: number;
  pollMs?: number;
  /** How long to collect the output of `version` and `list`. */
  consoleWaitMs?: number;
}

interface Inspection {
  installed?: PluginDescriptor;
  installedParts?: number[];
  candidate?: Candidate;
  major?: Candidate;
  skipped: string[];
  error?: string;
}

export interface UpdateResult {
  jar: string;
  plugin: string;
  source: string;
  status: "staged" | "enabled" | "unconfirmed" | "rolled back" | "no update" | "refused" | "failed";
  old_version?: string;
  new_version?: string;
  hash_checked?: string;
  upload_verified?: string;
  archive_path?: string;
  load_result?: string;
  reason?: string;
  skipped?: string[];
  /** The jar may be out of place in plugins/; no automatic restart happens until the owner checks. */
  needs_owner?: boolean;
  /** The marker file that keeps restarts blocked until the owner deletes it. */
  recovery_marker?: string;
}

export class PluginUpdater {
  private readonly fetch: Fetch;
  private readonly now: () => number;
  private readonly restartTimeoutMs: number;
  private readonly pollMs: number;
  private readonly consoleWaitMs: number | undefined;
  private lastStampMs = 0;
  /** Per staged result, the log tags of its old and new jar, for the post-restart checks. */
  private readonly logTags = new WeakMap<UpdateResult, { old: string; new: string }>();

  constructor(
    private readonly client: PebbleHostClient,
    private readonly options: UpdaterOptions,
  ) {
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    this.restartTimeoutMs = options.restartTimeoutMs ?? 5 * 60_000;
    this.pollMs = options.pollMs ?? 5_000;
    this.consoleWaitMs = options.consoleWaitMs;
  }

  /**
   * The server's Minecraft version, from these sources: the live `version` command's
   * "This server is running ..." line, Paper's version_history.json (in the root on older Paper,
   * in .paper/ on newer), and the
   * server's own "Starting minecraft server version X" line in logs/latest.log. Refuses when none
   * says, or when any two disagree.
   */
  async minecraftVersion(server: string): Promise<string> {
    const found: Array<[string, string]> = [];
    const consoleVersion = await this.client
      .runConsoleCommand(server, "version", { waitMs: this.consoleWaitMs ?? 4000, maxLines: 50, logFallback: true })
      .then(({ lines }) => versionFromVersionCommand(lines))
      .catch(() => undefined);
    if (consoleVersion) found.push(["the version command", consoleVersion]);
    for (const file of ["version_history.json", ".paper/version_history.json"] as const) {
      const fileVersion = await this.client
        .updaterReadText(server, file)
        .then((t) => MC_TAG.exec(String((JSON.parse(t) as { currentVersion?: unknown }).currentVersion))?.[1])
        .catch(() => undefined);
      if (fileVersion) found.push([file, fileVersion]);
    }
    const logVersions = await this.client
      .updaterReadText(server, LOG)
      .then(versionsFromLog)
      .catch(() => []);
    for (const v of logVersions) found.push(["logs/latest.log", v]);

    if (new Set(found.map(([, v]) => v)).size > 1) {
      throw new Error(`Refused: the server's Minecraft version is unclear (${found.map(([where, v]) => `${where} says ${v}`).join(", ")}); restart the server and try again.`);
    }
    if (!found.length) {
      throw new Error(
        "Refused: the server's Minecraft version could not be determined from the version command, version_history.json, .paper/version_history.json, or logs/latest.log. Start the server and try again.",
      );
    }
    return found[0][1];
  }

  /** plugin_updates_check: the installed version and newest candidate of every registry plugin. */
  async check(server: string) {
    const mc = await this.minecraftVersion(server);
    const pluginFiles = await this.client.updaterList(server, "plugins");
    const plugins = [];
    for (const entry of PLUGIN_SOURCES) {
      const ins = await this.inspect(server, entry, mc, pluginFiles);
      const show = (c?: Candidate) => c && { version: c.version, published: c.published, hash_type: c.hash.type, compatibility: c.compatibility, file: c.file };
      plugins.push({
        jar: entry.jar,
        plugin: entry.name,
        source: describeSource(entry.source),
        installed_version: ins.installed?.version ?? null,
        candidate: show(ins.candidate) ?? null,
        ...(ins.major ? { major_update: { ...show(ins.major), note: "A major version change: plugin_update refuses it; the owner does those." } } : {}),
        ...(ins.skipped.length ? { skipped: ins.skipped } : {}),
        ...(ins.error ? { error: ins.error } : {}),
      });
    }
    return {
      minecraft_version: mc,
      min_age_hours: this.options.minAgeHours,
      plugins,
      note: "Only plugins in src/plugin-sources.ts are checked; every other plugin is updated by hand.",
    };
  }

  private async inspect(server: string, entry: PluginSourceEntry, mc: string, pluginFiles: FileAttributes[]): Promise<Inspection> {
    const out: Inspection = { skipped: [] };
    const file = pluginFiles.find((a) => a.name === entry.jar);
    if (!file) return { ...out, error: `plugins/${entry.jar} is not installed.` };
    if (entryKind(file) !== "file") {
      return { ...out, error: `plugins/${entry.jar} is not a regular file, or its symlink status could not be confirmed.` };
    }
    try {
      out.installed = readPluginDescriptor(await this.client.updaterDownload(server, `plugins/${entry.jar}`, MAX_JAR_BYTES));
    } catch (err) {
      return { ...out, error: `Reading the installed jar failed: ${(err as Error).message}.` };
    }
    if (out.installed.name !== entry.name) {
      return { ...out, error: `The installed jar's plugin name is "${out.installed.name}", not "${entry.name}", so it is not treated as this plugin.` };
    }
    out.installedParts = versionParts(out.installed.version);
    if (!out.installedParts) return { ...out, error: `The installed version "${out.installed.version}" has no numeric version to compare.` };

    let listed: Listed[];
    try {
      listed = await this.listBuilds(entry, mc);
    } catch (err) {
      return { ...out, error: `Asking ${describeSource(entry.source)} failed: ${(err as Error).message}` };
    }
    const installed = out.installedParts;
    const newer = listed.filter((b) => {
      const parts = versionParts(b.version);
      return parts && compareVersions(parts, installed) > 0;
    });
    const best = (builds: Listed[]) =>
      builds.sort((a, b) => compareVersions(versionParts(b.version)!, versionParts(a.version)!))[0] as Candidate | undefined;
    const accepted = newer.filter((b) => !b.reasons.length);
    out.candidate = best(accepted.filter((b) => versionParts(b.version)![0] === installed[0]));
    out.major = best(accepted.filter((b) => versionParts(b.version)![0] !== installed[0]));
    const skipped = newer.filter((b) => b.reasons.length).map((b) => `${b.version}: ${b.reasons.join("; ")}`);
    out.skipped = skipped.length > 10 ? [...skipped.slice(0, 10), `...and ${skipped.length - 10} more`] : skipped;
    return out;
  }

  /** Every build the source lists, with the reasons each one can't be a candidate. */
  private async listBuilds(entry: PluginSourceEntry, mc: string): Promise<Listed[]> {
    const s = entry.source;
    const hosts = SOURCE_HOSTS[s.type];
    const json = async <T>(url: string) => JSON.parse(new TextDecoder().decode(await fetchAllowed(this.fetch, url, hosts, MAX_API_BYTES))) as T;
    const minAgeMs = this.options.minAgeHours * 3_600_000;
    const common = (b: Listed, prerelease: boolean) => {
      if (prerelease || PRE_RELEASE.test(b.version)) b.reasons.unshift("pre-release");
      const time = Date.parse(b.published);
      if (!Number.isFinite(time)) b.reasons.push("no publish time");
      else if (this.now() - time < minAgeMs) b.reasons.push(`published ${b.published}, less than ${this.options.minAgeHours} hours ago`);
      if (!b.url) {
        if (!b.reasons.length) b.reasons.push("no download");
      }
      else {
        try {
          checkSourceUrl(b.url, hosts);
        } catch (err) {
          b.reasons.push((err as Error).message);
        }
      }
      return b;
    };

    if (s.type === "modrinth") {
      type V = {
        version_number: string;
        version_type: string;
        date_published: string;
        loaders?: string[];
        game_versions?: string[];
        files?: Array<{ url: string; filename: string; primary?: boolean; hashes?: { sha512?: string } }>;
      };
      const versions = await json<V[]>(`https://api.modrinth.com/v2/project/${encodeURIComponent(s.projectId)}/version`);
      return versions.map((v) => {
        const files = v.files ?? [];
        // Always the primary file (or the only one); a pattern only checks it, never picks another file.
        const f = files.find((x) => x.primary) ?? (files.length === 1 ? files[0] : undefined);
        const sha = f?.hashes?.sha512?.toLowerCase();
        const b: Listed = { version: v.version_number, published: v.date_published, url: f?.url, file: f?.filename, compatibility: `declared for Minecraft ${mc}`, reasons: [] };
        if (!(v.loaders ?? []).some((l) => PLATFORMS.includes(l))) b.reasons.push("not for Paper, Bukkit, Spigot, or Purpur");
        if (!(v.game_versions ?? []).includes(mc)) b.reasons.push(`not declared for Minecraft ${mc}`);
        if (!f) b.reasons.push("no primary file");
        else if (s.file && !s.file.test(f.filename)) b.reasons.push(`primary file ${f.filename} does not match ${s.file}`);
        else if (!sha || !/^[0-9a-f]{128}$/.test(sha)) b.reasons.push("no published sha512");
        else b.hash = { type: "sha512", value: sha };
        return common(b, v.version_type !== "release");
      });
    }

    if (s.type === "hangar") {
      type V = {
        name: string;
        createdAt: string;
        channel?: { name?: string };
        downloads?: Record<string, { fileInfo?: { name?: string; sha256Hash?: string } | null; externalUrl?: string | null; downloadUrl?: string | null }>;
        platformDependencies?: Record<string, string[]>;
      };
      const { result } = await json<{ result: V[] }>(
        `https://hangar.papermc.io/api/v1/projects/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.slug)}/versions?limit=25&offset=0&platform=PAPER&channel=Release`,
      );
      return result.map((v) => {
        const d = v.downloads?.PAPER;
        const sha = d?.fileInfo?.sha256Hash?.toLowerCase();
        const b: Listed = { version: v.name, published: v.createdAt, url: d?.downloadUrl ?? undefined, file: d?.fileInfo?.name, compatibility: `declared for Minecraft ${mc}`, reasons: [] };
        if (!d) b.reasons.push("no Paper download");
        if (!(v.platformDependencies?.PAPER ?? []).includes(mc)) b.reasons.push(`not declared for Minecraft ${mc}`);
        if (d && !d.downloadUrl) b.reasons.push("external download without a published hash");
        else if (d && (!sha || !/^[0-9a-f]{64}$/.test(sha))) b.reasons.push("no published sha256");
        else if (sha) b.hash = { type: "sha256", value: sha };
        return common(b, v.channel?.name !== "Release");
      });
    }

    type R = { tag_name: string; draft?: boolean; prerelease?: boolean; published_at: string; assets?: Array<{ name: string; digest?: string | null; browser_download_url: string }> };
    const releases = await json<R[]>(`https://api.github.com/repos/${encodeURIComponent(s.owner)}/${encodeURIComponent(s.repo)}/releases?per_page=20`);
    return releases.map((r) => {
      const a = (r.assets ?? []).find((x) => s.asset.test(x.name));
      const digest = /^sha256:([0-9a-f]{64})$/i.exec(a?.digest ?? "")?.[1]?.toLowerCase();
      const b: Listed = {
        version: r.tag_name,
        published: r.published_at,
        url: a?.browser_download_url,
        file: a?.name,
        compatibility: "unverified: GitHub releases declare no Minecraft versions",
        reasons: [],
      };
      if (r.draft) b.reasons.push("draft");
      if (!a) b.reasons.push(`no asset matching ${s.asset}`);
      else if (!digest) b.reasons.push("no published sha256 digest");
      else b.hash = { type: "sha256", value: digest };
      return common(b, r.prerelease === true);
    });
  }

  /** plugin_update: see the tool description and README for every step. */
  async update(server: string, jars: string[], restart: boolean) {
    if (!jars.length) throw new Error("Name at least one jar.");
    if (new Set(jars).size !== jars.length) throw new Error("Refused: a jar is named twice.");
    const entries = jars.map((jar) => {
      const entry = findPluginSource(jar);
      if (!entry) throw new Error(`Refused: ${jar} is not in the plugin source registry (src/plugin-sources.ts); only registry plugins can be updated.`);
      return entry;
    });
    return this.client.withPluginLock(server, () => this.updateLocked(server, entries, restart));
  }

  private async updateLocked(server: string, entries: PluginSourceEntry[], restart: boolean) {
    const mc = await this.minecraftVersion(server);
    const pluginFiles = await this.client.updaterList(server, "plugins");
    const names = new Map<string, Set<string>>();
    const results: UpdateResult[] = [];
    for (const entry of entries) results.push(await this.stage(server, entry, mc, pluginFiles, names));

    const staged = results.filter((r) => r.status === "staged");
    let restartNote: string;
    if (!staged.length) {
      restartNote = "Nothing was staged, so the server was not restarted.";
    } else if (!restart) {
      restartNote = "Not restarted (restart was false): the new jars load at the next restart.";
      for (const r of staged) r.load_result = "staged: loads at the next restart";
    } else if (results.some((r) => r.needs_owner)) {
      // A jar may be missing from plugins/; restarting now could start the server without it.
      const jars = results.filter((r) => r.needs_owner).map((r) => r.jar).join(", ");
      restartNote = `Not restarted: ${jars} may not be in plugins/ (see reason). Ask the owner to check before the next restart; the staged jars load then.`;
      for (const r of staged) r.load_result = "staged: loads at the next restart";
    } else {
      const gate = await this.restartGate(server);
      if ("refused" in gate) {
        restartNote = `Not restarted: ${gate.refused}. The new jars load at the next restart.`;
        for (const r of staged) r.load_result = "staged: loads at the next restart";
      } else {
        restartNote = await this.restartAndVerify(server, staged, gate.baseline);
      }
    }
    // Remembered for later calls: their restarts stay blocked until the owner deals with these.
    const pending = this.client.pluginRecoveriesFor(server);
    for (const r of results) {
      if (!r.needs_owner) continue;
      if (r.archive_path) pending.set(r.jar, r.archive_path);
      await this.writeMarker(server, r);
    }
    return { minecraft_version: mc, restart: restartNote, results };
  }

  private async stage(server: string, entry: PluginSourceEntry, mc: string, pluginFiles: FileAttributes[], names: Map<string, Set<string>>): Promise<UpdateResult> {
    const base: UpdateResult = { jar: entry.jar, plugin: entry.name, source: describeSource(entry.source), status: "refused" };
    const refuse = (reason: string): UpdateResult => ({ ...base, reason: `Refused: ${reason}` });
    let ins: Inspection;
    try {
      ins = await this.inspect(server, entry, mc, pluginFiles);
    } catch (err) {
      return refuse((err as Error).message);
    }
    if (ins.error) return refuse(ins.error);
    const installed = ins.installed!;
    const installedParts = ins.installedParts!;
    names.set(entry.jar, new Set([installed.name, ...installed.provides]));
    base.old_version = installed.version;
    const c = ins.candidate;
    if (!c) {
      if (ins.major) {
        return refuse(`only a major version change (${installed.version} to ${ins.major.version}) is available; plugin_update never does those, the owner does.`);
      }
      return { ...base, status: "no update", ...(ins.skipped.length ? { skipped: ins.skipped } : {}) };
    }

    let bytes: Uint8Array<ArrayBuffer>;
    let desc: PluginDescriptor;
    try {
      bytes = await fetchAllowed(this.fetch, c.url, SOURCE_HOSTS[entry.source.type], MAX_JAR_BYTES);
      if (createHash(c.hash.type).update(bytes).digest("hex") !== c.hash.value) {
        return refuse(`the download of ${c.version} does not match its published ${c.hash.type}.`);
      }
      desc = readPluginDescriptor(bytes);
    } catch (err) {
      return refuse(`the download of ${c.version} failed or is not a valid plugin jar: ${(err as Error).message}.`);
    }
    if (desc.name !== entry.name) return refuse(`the download's plugin name is "${desc.name}", not "${entry.name}".`);
    // Another plugin may depend on a name the old jar provides, so the new jar must keep all of them.
    const dropped = installed.provides.filter((p) => !desc.provides.includes(p));
    if (dropped.length) return refuse(`${desc.version} no longer provides ${dropped.join(", ")}, which other plugins may depend on; the owner updates this one.`);
    const newParts = versionParts(desc.version);
    if (!newParts) return refuse(`the download's version "${desc.version}" has no numeric version.`);
    if (newParts[0] !== installedParts[0]) {
      return refuse(`${installed.version} to ${desc.version} is a major version change; plugin_update never does those, the owner does.`);
    }
    if (compareVersions(newParts, installedParts) <= 0) return refuse(`the download's version ${desc.version} is not newer than ${installed.version}.`);
    for (const dep of desc.depend) {
      if (!(await this.isInstalled(server, dep, pluginFiles, names))) return refuse(`${desc.version} requires ${dep}, which is not installed.`);
    }
    const hashChecked = `${c.hash.type} matched the published hash`;

    let archive: string;
    try {
      archive = await this.archivePath(server, entry.jar, false);
    } catch (err) {
      return refuse((err as Error).message);
    }
    try {
      await this.client.updaterMove(server, `plugins/${entry.jar}`, archive);
    } catch (err) {
      const where = await this.reconcileArchiveMove(server, entry.jar, archive, (err as Error).message);
      // The jar may not be in plugins/, so no later plugin in this batch may count on it.
      if (!where.ok) names.set(entry.jar, new Set());
      return { ...base, status: "failed", reason: where.text, ...(where.ok ? {} : { archive_path: archive, needs_owner: true }) };
    }
    // A move the panel accepted is checked too: the upload must never land on the old jar, and a
    // jar that went missing must be flagged before any restart.
    {
      const where = await this.locate(server, entry.jar, archive);
      if (!where || where.inPlugins || !where.inArchive) {
        const missing = !where || !where.inPlugins;
        if (missing) names.set(entry.jar, new Set());
        const seen = !where ? "where the jars are could not be read" : `plugins/${entry.jar} ${where.inPlugins ? "is still there" : "is missing"} and ${archive} ${where.inArchive ? "exists" : "does not exist"}`;
        return {
          ...base,
          status: "failed",
          reason: `The panel accepted moving the old jar to ${archive}, but ${seen}, so nothing was uploaded.${missing ? ` Ask the owner to check plugins/${entry.jar} before the next restart.` : ""}`,
          ...(missing ? { archive_path: archive, needs_owner: true } : {}),
        };
      }
    }
    const fail = async (reason: string): Promise<UpdateResult> => {
      const restored = await this.restoreOld(server, entry.jar, archive);
      // The old jar's names stay only when it is confirmed back in plugins/.
      if (!restored.ok) names.set(entry.jar, new Set());
      return {
        ...base,
        status: "failed",
        new_version: desc.version,
        hash_checked: hashChecked,
        archive_path: archive,
        reason: `${reason} ${restored.text}`,
        ...(restored.ok ? {} : { needs_owner: true }),
      };
    };
    try {
      await this.client.updaterUploadJar(server, entry.jar, bytes);
    } catch (err) {
      return fail(`Uploading the new jar failed (${(err as Error).message}).`);
    }
    try {
      const back = await this.client.updaterDownload(server, `plugins/${entry.jar}`, MAX_JAR_BYTES);
      if (sha256(back) !== sha256(bytes)) return fail("The uploaded jar, downloaded again, did not match the new jar's hash.");
    } catch (err) {
      return fail(`Downloading the uploaded jar again to verify it failed (${(err as Error).message}).`);
    }
    names.set(entry.jar, new Set([desc.name, ...desc.provides]));
    const staged: UpdateResult = {
      ...base,
      status: "staged",
      new_version: desc.version,
      hash_checked: hashChecked,
      upload_verified: "the jar downloaded again from plugins/ has the new jar's sha256",
      archive_path: archive,
      reason: undefined,
    };
    this.logTags.set(staged, { old: installed.prefix ?? installed.name, new: desc.prefix ?? desc.name });
    return staged;
  }

  /** True when a jar directly in plugins/ has this plugin name or provides it. */
  private async isInstalled(server: string, dep: string, pluginFiles: FileAttributes[], names: Map<string, Set<string>>): Promise<boolean> {
    const jars = pluginFiles.filter((a) => entryKind(a) === "file" && /\.jar$/i.test(a.name)).map((a) => a.name);
    // Registry jars of that name first, so the usual case downloads at most one jar.
    const hinted = PLUGIN_SOURCES.filter((e) => e.name === dep).map((e) => e.jar);
    for (const jar of [...hinted.filter((j) => jars.includes(j)), ...jars.filter((j) => !hinted.includes(j))]) {
      if (!names.has(jar)) {
        const d = await this.client
          .updaterDownload(server, `plugins/${jar}`, MAX_JAR_BYTES)
          .then(readPluginDescriptor)
          .catch(() => undefined);
        names.set(jar, new Set(d ? [d.name, ...d.provides] : []));
      }
      if (names.get(jar)!.has(dep)) return true;
    }
    return false;
  }

  /** A UTC timestamp for archive names, never the same twice in this process. */
  private stamp(): string {
    this.lastStampMs = Math.max(this.now(), this.lastStampMs + 1);
    return new Date(this.lastStampMs).toISOString().replace(/[:.]/g, "-");
  }

  /**
   * Checks that plugins/JAR is a regular file, that old-jars/ and old-jars/plugins/ are real folders
   * (creating them if missing), and that the archive name is free, failing closed on symlink status.
   * Returns old-jars/plugins/JAR.TIMESTAMP, or JAR.failed.TIMESTAMP.
   */
  private async archivePath(server: string, jar: string, failed: boolean): Promise<string> {
    const realDir = (list: FileAttributes[], name: string, where: string) => {
      const dir = list.find((a) => a.name === name);
      if (!dir) return undefined;
      if (entryKind(dir) !== "directory") {
        throw new Error(`${where} is not a regular folder, or its symlink status could not be confirmed.`);
      }
      return dir;
    };
    const ensure = async (parent: string, name: string, path: "old-jars" | "old-jars/plugins") => {
      if (realDir(await this.client.updaterList(server, parent), name, `${path}/`)) return;
      await this.client.updaterCreateFolder(server, path);
      if (!realDir(await this.client.updaterList(server, parent), name, `${path}/`)) throw new Error(`Creating ${path}/ failed.`);
    };
    const root = await this.client.updaterList(server, "/");
    if (!realDir(root, "plugins", "plugins/")) throw new Error("plugins/ was not found.");
    const file = (await this.client.updaterList(server, "plugins")).find((a) => a.name === jar);
    if (!file || entryKind(file) !== "file") {
      throw new Error(`plugins/${jar} is not a regular file, or its symlink status could not be confirmed.`);
    }
    await ensure("/", "old-jars", "old-jars");
    await ensure("old-jars", "plugins", PLUGIN_ARCHIVE_DIR);
    const name = `${jar}.${failed ? "failed." : ""}${this.stamp()}`;
    if ((await this.client.updaterList(server, PLUGIN_ARCHIVE_DIR)).some((a) => a.name === name)) {
      throw new Error(`${PLUGIN_ARCHIVE_DIR}/${name} already exists, and archives are never overwritten.`);
    }
    return `${PLUGIN_ARCHIVE_DIR}/${name}`;
  }

  /**
   * Moves whatever is now at plugins/JAR to a .failed archive, then the archived old jar back. After
   * a move that reports an error, it looks where the jars are, since the panel may have moved them
   * anyway (such as a timeout). ok is false when the old jar may not be back in plugins/, which
   * blocks every automatic restart.
   */
  private async restoreOld(server: string, jar: string, archive: string): Promise<{ ok: boolean; text: string }> {
    const checkBoth = `Ask the owner to check plugins/${jar} and ${PLUGIN_ARCHIVE_DIR}/ before the next restart, and put the old jar (from ${archive}) back in plugins/ if it is not there.`;
    let failedPath: string | undefined;
    try {
      if ((await this.client.updaterList(server, "plugins")).some((a) => a.name === jar)) {
        failedPath = await this.archivePath(server, jar, true);
        let error: string | undefined;
        try {
          await this.client.updaterMove(server, `plugins/${jar}`, failedPath);
        } catch (err) {
          error = (err as Error).message;
        }
        // Checked whether the panel reported success or not: carry on only when plugins/JAR is free
        // and the new jar is in its .failed archive.
        const where = await this.locate(server, jar, failedPath);
        if (!(where && !where.inPlugins && where.inArchive)) {
          return { ok: false, text: `MOVING THE NEW JAR OUT OF plugins/ FAILED (${error ?? "the panel reported success, but it did not move"}), so the old jar was not moved back; it is in ${archive}. ${checkBoth}` };
        }
      }
    } catch (err) {
      return { ok: false, text: `MOVING THE OLD JAR BACK FAILED (${(err as Error).message}): it should still be in ${archive}. ${checkBoth}` };
    }
    const done = `The old jar was moved back to plugins/${jar}${failedPath ? `, and the new one to ${failedPath}` : ""}.`;
    let error: string | undefined;
    try {
      await this.client.updaterMove(server, archive, `plugins/${jar}`);
    } catch (err) {
      error = (err as Error).message;
    }
    // Success only when the old jar is confirmed in plugins/ and gone from the archive.
    const where = await this.locate(server, jar, archive);
    const failedMsg = error ?? "the panel reported success, but it is not confirmed back in plugins/";
    if (where && where.inPlugins && !where.inArchive) return { ok: true, text: error ? `${done} (The panel reported an error but had moved it.)` : done };
    if (where && !where.inPlugins && where.inArchive) {
      return { ok: false, text: `MOVING THE OLD JAR BACK FAILED (${failedMsg}): it is in ${archive}. Ask the owner to move it back to plugins/${jar} in the panel before the next restart.` };
    }
    return { ok: false, text: `MOVING THE OLD JAR BACK FAILED (${failedMsg}), and where it is now could not be confirmed. ${checkBoth}` };
  }

  /**
   * After the archive move reported an error, which may have come after the panel moved the jar
   * anyway (such as a timeout): finds the jar, and moves it back if it is only in the archive.
   */
  private async reconcileArchiveMove(server: string, jar: string, archive: string, error: string): Promise<{ ok: boolean; text: string }> {
    const where = await this.locate(server, jar, archive);
    const failed = `Archiving the old jar to ${archive} failed (${error}).`;
    if (where?.inPlugins && !where.inArchive) return { ok: true, text: `${failed} plugins/${jar} is still in place; nothing was changed.` };
    if (where && !where.inPlugins && where.inArchive) {
      try {
        await this.client.updaterMove(server, archive, `plugins/${jar}`);
        const back = await this.locate(server, jar, archive);
        if (back?.inPlugins && !back.inArchive) return { ok: true, text: `${failed} The panel had moved it anyway, so it was moved back to plugins/${jar}; nothing else was changed.` };
        return { ok: false, text: `${failed} The panel had moved it anyway, and moving it back was accepted but not confirmed; check plugins/${jar} and ${archive}. Ask the owner to put it back in plugins/${jar} in the panel before the next restart.` };
      } catch (err) {
        const again = await this.locate(server, jar, archive);
        if (again?.inPlugins && !again.inArchive) return { ok: true, text: `${failed} The panel had moved it anyway; it was moved back to plugins/${jar} (that move also reported an error, but completed).` };
        const at = again && !again.inPlugins && again.inArchive ? `it is in ${archive}` : `where it is now could not be confirmed; check plugins/${jar} and ${archive}`;
        return { ok: false, text: `${failed} The panel had moved it anyway, and MOVING IT BACK FAILED (${(err as Error).message}): ${at}. Ask the owner to put it back in plugins/${jar} in the panel before the next restart.` };
      }
    }
    return { ok: false, text: `${failed} Where the jar is now could not be confirmed. Ask the owner to check that plugins/${jar} is in place (or in ${archive}) before the next restart.` };
  }

  /**
   * Registry jars missing from plugins/ while an archive of them (JAR.TIMESTAMP, not .failed) is in
   * old-jars/plugins/: a move back that never finished, in this call or an earlier one. Read from
   * the server, so it holds across calls and processes. Throws when a listing fails.
   */
  private async strandedArchives(server: string): Promise<string[]> {
    const hasDir = (list: FileAttributes[], name: string) => list.some((a) => a.name === name && isDirectory(a));
    if (!hasDir(await this.client.updaterList(server, "/"), "old-jars")) return [];
    if (!hasDir(await this.client.updaterList(server, "old-jars"), "plugins")) return [];
    const archived = (await this.client.updaterList(server, PLUGIN_ARCHIVE_DIR)).map((a) => a.name);
    // Fails closed: only an entry the panel confirms is a regular file and not a symlink (see
    // entryKind) counts as installed; a folder, or an entry without usable fields, does not.
    const installed = new Set((await this.client.updaterList(server, "plugins")).filter((a) => entryKind(a) === "file").map((a) => a.name));
    return PLUGIN_SOURCES.map((e) => e.jar).filter(
      (jar) => !installed.has(jar) && archived.some((n) => n.startsWith(`${jar}.`) && STAMP.test(n.slice(jar.length + 1))),
    );
  }

  /**
   * Leaves old-jars/plugins/JAR.needs-owner.TIMESTAMP on the server, so restarts stay blocked in
   * every MCP process until the owner deletes it. If writing it fails, the result says so.
   */
  private async writeMarker(server: string, r: UpdateResult): Promise<void> {
    const path = `${PLUGIN_ARCHIVE_DIR}/${r.jar}.needs-owner.${this.stamp()}`;
    const content = [
      `plugin_update could not finish recovering ${r.jar} (${r.plugin}).`,
      `Old jar archive: ${r.archive_path ?? "unknown"}`,
      `What happened: ${r.reason ?? r.load_result ?? "see the plugin_update result"}`,
      `Put plugins/${r.jar} right in the panel, then delete this file. plugin_update won't restart the server while it exists.`,
      "",
    ].join("\n");
    try {
      await this.client.updaterWriteMarker(server, path, content);
      r.recovery_marker = path;
    } catch (err) {
      r.reason = `${r.reason ?? ""} Writing the recovery marker ${path} failed (${(err as Error).message}), so only this MCP process remembers to block restarts.`.trim();
    }
  }

  /** Recovery markers (JAR.needs-owner.TIMESTAMP) in old-jars/plugins/. Throws when listing fails. */
  private async recoveryMarkers(server: string): Promise<string[]> {
    const hasDir = (list: FileAttributes[], name: string) => list.some((a) => a.name === name && isDirectory(a));
    if (!hasDir(await this.client.updaterList(server, "/"), "old-jars")) return [];
    if (!hasDir(await this.client.updaterList(server, "old-jars"), "plugins")) return [];
    // Only the exact name updaterWriteMarker writes: a registry jar, ".needs-owner.", a timestamp.
    const marker = /^(.+)\.needs-owner\.(.+)$/;
    return (await this.client.updaterList(server, PLUGIN_ARCHIVE_DIR))
      .map((a) => a.name)
      .filter((n) => {
        const m = marker.exec(n);
        return !!m && !!findPluginSource(m[1]) && STAMP.test(m[2]);
      });
  }

  /** Whether plugins/JAR and an archive name in old-jars/plugins/ exist, or undefined when that can't be read. */
  private async locate(server: string, jar: string, archive: string): Promise<{ inPlugins: boolean; inArchive: boolean } | undefined> {
    const archiveName = archive.slice(PLUGIN_ARCHIVE_DIR.length + 1);
    return Promise.all([this.client.updaterList(server, "plugins"), this.client.updaterList(server, PLUGIN_ARCHIVE_DIR)])
      .then(([plugins, archived]) => ({ inPlugins: plugins.some((a) => a.name === jar), inArchive: archived.some((a) => a.name === archiveName) }))
      .catch(() => undefined);
  }

  /**
   * Decides whether a restart may happen now. The log baseline is read first, so the only call
   * between the 0-player check and the restart request is the request itself. Without a baseline
   * a new boot can't be told from the last one, so there is no restart.
   */
  private async restartGate(server: string): Promise<{ baseline: string } | { refused: string }> {
    // A recovery that needed the owner (such as a bad upload that couldn't leave plugins/) stays a
    // blocker until its archived old jar is no longer in the archive: moved back, or otherwise
    // handled by the owner in the panel.
    const markers = await this.recoveryMarkers(server).catch(() => undefined);
    if (markers === undefined) return { refused: `${PLUGIN_ARCHIVE_DIR}/ could not be listed to check for recovery markers` };
    if (markers.length) {
      return { refused: `an earlier update needs the owner (${markers.map((m) => `${PLUGIN_ARCHIVE_DIR}/${m}`).join(", ")}); put plugins/ right in the panel and delete the marker to allow restarts again` };
    }
    const pending = this.client.pluginRecoveriesFor(server);
    for (const [jar, archive] of pending) {
      const where = await this.locate(server, jar, archive);
      if (where === undefined) return { refused: `${PLUGIN_ARCHIVE_DIR}/ could not be listed to check the unfinished update of ${jar}` };
      if (where.inArchive) {
        return { refused: `an earlier update of ${jar} needs the owner: its old jar is still in ${archive}. Once the owner has put plugins/${jar} right in the panel and moved that archive out, restarts are allowed again` };
      }
      pending.delete(jar);
    }
    const stranded = await this.strandedArchives(server).catch(() => undefined);
    if (stranded === undefined) return { refused: `${PLUGIN_ARCHIVE_DIR}/ and plugins/ could not be listed to check that no archived jar is missing from plugins/` };
    if (stranded.length) {
      return { refused: `${stranded.map((jar) => `plugins/${jar}`).join(", ")} is missing while an archived copy is in ${PLUGIN_ARCHIVE_DIR}/ (an earlier update may not have finished); ask the owner to check before the next restart` };
    }
    const baseline = await this.client.updaterReadText(server, LOG).catch(() => undefined);
    if (baseline === undefined) return { refused: "logs/latest.log could not be read first, so a new boot could not be told from the last one" };
    const players = await onlinePlayers(this.client, server, this.consoleWaitMs);
    if (players !== 0) return { refused: players === undefined ? "could not confirm that no players are online" : `${players} player(s) online` };
    return { baseline };
  }

  /**
   * Sends restart and returns the log lines written since baseline, once the server prints
   * "Done (...)!"; or the request's error, or a timeout.
   */
  private async restartAndWait(server: string, baseline: string): Promise<{ lines: string[] } | { error: string } | { timeout: true }> {
    try {
      await this.client.setPower(server, "restart");
    } catch (err) {
      return { error: (err as Error).message };
    }
    const deadline = Date.now() + this.restartTimeoutMs;
    // A boot counts only when a log read that finished before the deadline shows its Done line;
    // each read is cut off at the deadline, so the wait never runs past restartTimeoutMs.
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(this.pollMs, Math.max(0, deadline - Date.now()))));
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timer: NodeJS.Timeout | undefined;
      const log = await Promise.race([
        this.client.updaterReadText(server, LOG).catch(() => undefined),
        new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), remaining))),
      ]);
      clearTimeout(timer);
      if (log === undefined || Date.now() >= deadline) continue;
      // Until the log rotates it still starts with the baseline, so only its new lines count; a
      // rotated log belongs to the new boot.
      const fresh = log.startsWith(baseline) ? log.slice(baseline.length) : log;
      const lines = fresh.split("\n").map(cleanConsoleLine);
      if (lines.some((l) => /Done \([\d.,]+s\)!/.test(l))) return { lines };
    }
    return { timeout: true };
  }

  /**
   * Whether a plugin loaded. Only its own lifecycle lines count: the message right after the server's
   * log prefix is "[TAG] Enabling|Disabling NAME vVERSION", where TAG is its logger tag (plugin.yml
   * prefix, or its name), so another plugin's text never counts. Its last such line before Done
   * must enable this exact version. Rolled back also for Paper's "Could not load" or "Error occurred
   * while enabling/loading" for it, or its own ERROR/SEVERE before it first enabled; its errors after
   * that first enable (such as a background task, even across a disable and re-enable) are reported.
   */
  private loadResult(lines: string[], name: string, version: string, jar: string, tag: string): { ok: boolean; text: string } {
    // Every variable part is escaped, so these patterns are fixed text plus \S+.
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const doneAt = lines.findIndex((l) => /Done \([\d.,]+s\)!/.test(l));
    const bootEnd = doneAt < 0 ? lines.length : doneAt + 1;
    const lifecycle = new RegExp(`${SERVER_PREFIX}\\[${esc(tag)}\\] (Enabling|Disabling) ${esc(name)} v(\\S+)\\s*$`);
    let firstEnabledAt = -1;
    let last: { at: number; kind: string; version: string; text: string } | undefined;
    for (let i = 0; i < bootEnd; i++) {
      const m = lifecycle.exec(cleanConsoleLine(lines[i]));
      if (!m) continue;
      last = { at: i, kind: m[1], version: m[2], text: lines[i] };
      if (firstEnabledAt < 0 && m[1] === "Enabling" && m[2] === version) firstEnabledAt = i;
    }
    // The final state comes from the last lifecycle line; the error boundary from the first enable.
    const enabledNow = last?.kind === "Enabling" && last.version === version;
    // Paper names the plugin then " v<version>", so "Multiverse-Core-Addon v1" never counts as Multiverse-Core.
    // Paper's own messages only (right after the log prefix), and only during the boot, so a chat
    // line repeating one, or anything after Done, never counts.
    const fatalRe = new RegExp(`${SERVER_PREFIX}(?:Could not load '?plugins/${esc(jar)}|Error occurred while (?:enabling|loading) ${esc(name)} v)`);
    const fatal = { test: (l: string) => fatalRe.test(cleanConsoleLine(l)) };
    const own = (l: string) => l.includes(`[${tag}]`) || l.includes(jar);
    const isError = (l: string) => /\b(ERROR|SEVERE)\b/.test(l);
    const failures = lines.filter((l, i) => (i < bootEnd && fatal.test(l)) || (own(l) && isError(l) && (firstEnabledAt < 0 || i < firstEnabledAt))).slice(0, 5).map(redactSecrets);
    const later = firstEnabledAt < 0 ? [] : lines.slice(firstEnabledAt + 1).filter((l) => own(l) && isError(l) && !fatal.test(l)).slice(0, 3).map(redactSecrets);
    if (enabledNow && !failures.length) {
      const note = later.length ? `; errors after enabling, not rolled back: ${later.join(" | ")}` : "";
      return { ok: true, text: `enabled v${version}, with no load or enable errors in logs/latest.log${note}` };
    }
    const missing = enabledNow
      ? []
      : last?.kind === "Disabling"
        ? [`${name} disabled itself during startup ("${last.text}")`]
        : [`no "Enabling ${name} v${version}" line in logs/latest.log`];
    return { ok: false, text: `failed: ${[...missing, ...failures].join(" | ")}` };
  }

  private tagOf(r: UpdateResult, which: "old" | "new"): string {
    return this.logTags.get(r)?.[which] ?? r.plugin;
  }

  private async restartAndVerify(server: string, staged: UpdateResult[], baseline: string): Promise<string> {
    const timeout = `${Math.round(this.restartTimeoutMs / 1000)} seconds`;
    const first = await this.restartAndWait(server, baseline);
    if ("error" in first) {
      for (const r of staged) r.load_result = `unknown: the restart request failed (${first.error}); the new jar is in plugins/ and loads at the next restart.`;
      return `The restart request failed (${first.error}), so the server may not have restarted; nothing was rolled back.`;
    }
    if ("timeout" in first) {
      for (const r of staged) r.load_result = `unknown: the server did not print "Done" within ${timeout}; check read_console. Nothing was rolled back.`;
      return `Restarted with 0 players online, but the server did not finish starting within ${timeout}.`;
    }
    const failed: UpdateResult[] = [];
    const kept: UpdateResult[] = [];
    for (const r of staged) {
      const result = this.loadResult(first.lines, r.plugin, r.new_version!, r.jar, this.tagOf(r, "new"));
      r.load_result = result.text;
      if (result.ok) {
        r.status = "enabled";
        kept.push(r);
      } else failed.push(r);
    }
    if (!failed.length) return "Restarted with 0 players online; every updated plugin enabled.";

    for (const r of failed) {
      const restored = await this.restoreOld(server, r.jar, r.archive_path!);
      r.status = restored.ok ? "rolled back" : "failed";
      if (!restored.ok) r.needs_owner = true;
      r.reason = `Rolled back after the failed enable. ${restored.text}`;
    }
    const rolledBack = failed.filter((r) => r.status === "rolled back");
    const later = " | The old jar is back and loads at the next restart.";
    if (failed.some((r) => r.needs_owner)) {
      for (const r of rolledBack) r.load_result += later;
      return "Restarted with 0 players online; some plugins failed to enable and could not all be moved back, so the server was not restarted again. Ask the owner to check plugins/ before the next restart.";
    }
    const gate = await this.restartGate(server);
    if ("refused" in gate) {
      for (const r of rolledBack) r.load_result += later;
      return `Restarted with 0 players online; some plugins failed and were rolled back, but the server was not restarted again (${gate.refused}).`;
    }
    const again = await this.restartAndWait(server, gate.baseline);
    if (!("lines" in again)) {
      const why = "error" in again ? `the second restart request failed (${again.error})` : `the server did not print "Done" within ${timeout} after the rollback restart`;
      for (const r of rolledBack) r.load_result += ` | The old jar is back, but its load was not confirmed: ${why}.`;
      for (const r of kept) {
        r.status = "unconfirmed";
        r.load_result += ` | Not confirmed after the rollback restart: ${why}.`;
      }
      return `Restarted with 0 players online; some plugins failed and were rolled back, but ${why}.`;
    }
    for (const r of rolledBack) {
      const old = this.loadResult(again.lines, r.plugin, r.old_version!, r.jar, this.tagOf(r, "old"));
      r.load_result += ` | After the rollback restart, the old version ${old.ok ? "enabled again" : old.text}.`;
    }
    // Updates that enabled on the first boot are checked again, but not rolled back: that would need a third restart.
    for (const r of kept) {
      const now = this.loadResult(again.lines, r.plugin, r.new_version!, r.jar, this.tagOf(r, "new"));
      if (now.ok) r.load_result += " | Enabled again after the rollback restart.";
      else {
        r.status = "failed";
        r.load_result += ` | After the rollback restart: ${now.text}`;
        r.reason = "Enabled on the first boot but not after the rollback restart; not rolled back, since that would need a third restart. The old jar is in archive_path.";
      }
    }
    return "Restarted with 0 players online; some plugins failed to enable, were rolled back, and the server was restarted once more.";
  }
}

/** Players online from the `list` command, or undefined when it can't be read. */
export async function onlinePlayers(client: PebbleHostClient, server: string, waitMs = 2000): Promise<number | undefined> {
  try {
    const { lines } = await client.runConsoleCommand(server, "list", { waitMs, maxLines: 50 });
    // Only the server's own reply counts (the message right after its log prefix), never a chat
    // line repeating it. Fabric on 26.4 logs it as "System chat: There are ...". Replies that disagree mean the count is unknown.
    const reply = new RegExp(`${SERVER_PREFIX}(?:System chat: )?There are (\\d+)(?: of a max of |\\/)\\d+ players online`, "i");
    const counts = new Set(lines.map((l) => reply.exec(cleanConsoleLine(l))?.[1]).filter((c): c is string => c !== undefined));
    return counts.size === 1 ? Number([...counts][0]) : undefined;
  } catch {
    return undefined;
  }
}

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
