// Rank guard: the agent must never assign ranks or op. Console commands from tools are checked
// here, LuckPerms commands are built only from typed arguments, and file writes that could change
// ranks or op are refused.

/** Every name LuckPerms registers its command under (Bukkit, Velocity, BungeeCord). */
const LUCKPERMS_COMMANDS = new Set([
  "lp",
  "luckperms",
  "perm",
  "perms",
  "permission",
  "permissions",
  "lpv",
  "luckpermsvelocity",
  "lpb",
  "luckpermsbungee",
]);

/** Commands that grant or move ranks, or run other commands (which could be one of these). */
const RANK_COMMANDS = new Set([
  "op",
  "deop",
  "parent",
  "promote",
  "demote",
  "track",
  "tracks",
  "settrack",
  "createtrack",
  "deletetrack",
  "listtracks",
  "execute",
  "function",
  "sudo",
  "esudo",
]);

/**
 * Throws when a console command could assign ranks or op. Checks every word, with a leading slash
 * or namespace ("minecraft:op") removed, so "execute ... run op" and "luckperms:lp" are caught too.
 * LuckPerms commands are refused outright here; the lp_* tools build the few that are allowed.
 */
export function checkConsoleCommand(command: string): void {
  const words = command
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^\/+/, "").replace(/^[a-z0-9_.-]+:/, ""))
    .filter(Boolean);
  const lp = words.find((w) => LUCKPERMS_COMMANDS.has(w));
  if (lp) {
    throw new Error(
      `Refused: LuckPerms commands ("${lp}") can't be sent as console commands. Use the lp_* tools; assigning ranks is not allowed.`,
    );
  }
  const rank = words.find((w) => RANK_COMMANDS.has(w));
  if (rank) throw new Error(`Refused: "${rank}" can assign ranks or op, which this MCP server never does.`);
}

export const GROUP = /^[a-z0-9_-]{1,36}$/;
export const NODE = /^[A-Za-z0-9_.:-]{1,120}$/;
export const WORLD = /^[A-Za-z0-9_.-]{1,64}$/;

/** True for permission nodes no group may get or lose: wildcards, LuckPerms admin, group inheritance, and op. */
export function isBlockedNode(node: string): boolean {
  const n = node.toLowerCase();
  return (
    n.includes("*") ||
    n.startsWith("luckperms.") ||
    n.startsWith("group.") ||
    // weight.N is the group's weight (what setweight writes); meta.K.V would bypass the meta key checks.
    n.startsWith("weight.") ||
    n.startsWith("meta.") ||
    n === "minecraft.command.op" ||
    n === "bukkit.command.op"
  );
}

function checkGroup(group: string) {
  if (!GROUP.test(group)) throw new Error(`Invalid group "${group}": use 1-36 of a-z, 0-9, _ and -.`);
}

function checkNode(node: string, change: boolean) {
  if (!NODE.test(node)) throw new Error(`Invalid permission node "${node}": use 1-120 of A-Z, a-z, 0-9, _ . : and -.`);
  if (change && isBlockedNode(node)) {
    throw new Error(`Refused: "${node}" is a wildcard, LuckPerms, group, or op node, which this MCP server never changes.`);
  }
}

function worldContext(world?: string): string {
  if (world === undefined) return "";
  if (!WORLD.test(world)) throw new Error(`Invalid world "${world}": use 1-64 of A-Z, a-z, 0-9, _ . and -.`);
  return ` world=${world}`;
}

export const META_KEY = /^[a-z0-9_.-]{1,64}$/;
// Prefix, suffix, and meta values: one line, no double quotes (they delimit the value on the console).
export const META_VALUE = /^[^"\u0000-\u001f\u007f]{1,128}$/;
const PRIORITY = /^\d{1,6}$/;

/**
 * Meta keys that LuckPerms or common plugins read for rank order or group membership. LuckPerms keeps
 * weight as a weight.N node, but some plugins read a "weight" meta key, so these are refused too.
 */
export function isBlockedMetaKey(key: string): boolean {
  return /^(weight|primarygroup|primary-group|primary_group|group|groups|parent|parents|inherit|track|rank|luckperms)/.test(key.toLowerCase());
}

function checkMetaKey(key: string) {
  if (!META_KEY.test(key)) throw new Error(`Invalid meta key "${key}": use 1-64 of a-z, 0-9, _ . and -.`);
  if (isBlockedMetaKey(key)) throw new Error(`Refused: meta key "${key}" can affect ranks, which this MCP server never changes.`);
}

function checkMetaValue(value: string) {
  if (!META_VALUE.test(value)) throw new Error("Invalid value: 1-128 characters on one line, without double quotes.");
}

function checkPriority(priority: string | number) {
  if (!PRIORITY.test(String(priority))) throw new Error(`Invalid priority "${priority}": use a whole number from 0 to 999999.`);
}

/** A value as one console argument: quoted when it has spaces. */
const arg = (value: string) => (/\s/.test(value) ? `"${value}"` : value);

const MAX_TEMP_SECONDS = 30 * 24 * 60 * 60;
const UNIT_SECONDS: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };

/** Checks a settemp duration such as "2h" or "1d12h": 1 minute to 30 days. */
function checkDuration(duration: string) {
  if (!/^(?:\d{1,6}[smhdw])+$/i.test(duration)) throw new Error(`Invalid duration "${duration}": use a form like 30m, 2h, or 1d12h.`);
  let seconds = 0;
  for (const [, n, unit] of duration.toLowerCase().matchAll(/(\d+)([smhdw])/g)) seconds += Number(n) * UNIT_SECONDS[unit];
  if (seconds < 60 || seconds > MAX_TEMP_SECONDS) throw new Error(`Refused: temporary permissions last 1 minute to 30 days, not ${duration}.`);
}

/** The only LuckPerms commands this MCP server sends. Each validates its arguments. */
export const luckperms = {
  listGroups: () => "lp listgroups",
  groupInfo: (group: string) => (checkGroup(group), `lp group ${group} info`),
  permissionInfo: (group: string) => (checkGroup(group), `lp group ${group} permission info`),
  permissionCheck: (group: string, node: string) => {
    checkGroup(group);
    checkNode(node, false);
    return `lp group ${group} permission check ${node}`;
  },
  permissionSet: (group: string, node: string, value: boolean, world?: string) => {
    checkGroup(group);
    checkNode(node, true);
    return `lp group ${group} permission set ${node} ${value}${worldContext(world)}`;
  },
  permissionUnset: (group: string, node: string, world?: string) => {
    checkGroup(group);
    checkNode(node, true);
    return `lp group ${group} permission unset ${node}${worldContext(world)}`;
  },
  permissionSetTemp: (group: string, node: string, value: boolean, duration: string, modifier?: string, world?: string) => {
    checkGroup(group);
    checkNode(node, true);
    checkDuration(duration);
    if (modifier !== undefined && !["accumulate", "replace", "deny"].includes(modifier)) {
      throw new Error(`Invalid temporary modifier "${modifier}": use accumulate, replace, or deny.`);
    }
    return `lp group ${group} permission settemp ${node} ${value} ${duration}${modifier ? ` ${modifier}` : ""}${worldContext(world)}`;
  },
  permissionUnsetTemp: (group: string, node: string, duration?: string, world?: string) => {
    checkGroup(group);
    checkNode(node, true);
    if (duration !== undefined) checkDuration(duration);
    return `lp group ${group} permission unsettemp ${node}${duration ? ` ${duration}` : ""}${worldContext(world)}`;
  },
  metaInfo: (group: string) => (checkGroup(group), `lp group ${group} meta info`),
  metaSet: (group: string, key: string, value: string, world?: string) => {
    checkGroup(group);
    checkMetaKey(key);
    checkMetaValue(value);
    return `lp group ${group} meta set ${key} ${arg(value)}${worldContext(world)}`;
  },
  metaUnset: (group: string, key: string, world?: string) => {
    checkGroup(group);
    checkMetaKey(key);
    return `lp group ${group} meta unset ${key}${worldContext(world)}`;
  },
  setAffix: (group: string, kind: "prefix" | "suffix", priority: string | number, value: string, world?: string) => {
    checkGroup(group);
    checkPriority(priority);
    checkMetaValue(value);
    return `lp group ${group} meta set${kind} ${priority} ${arg(value)}${worldContext(world)}`;
  },
  removeAffix: (group: string, kind: "prefix" | "suffix", priority: string | number, value?: string, world?: string) => {
    checkGroup(group);
    checkPriority(priority);
    if (value !== undefined) checkMetaValue(value);
    return `lp group ${group} meta remove${kind} ${priority}${value !== undefined ? ` ${arg(value)}` : ""}${worldContext(world)}`;
  },
  listTracks: () => "lp listtracks",
  trackInfo: (track: string) => {
    if (!GROUP.test(track)) throw new Error(`Invalid track "${track}": use 1-36 of a-z, 0-9, _ and -.`);
    return `lp track ${track} info`;
  },
  search: (node: string) => (checkNode(node, false), `lp search ${node}`),
};

/**
 * Parses a LuckPerms console command (after lp or luckperms) against an allowlist of group-level
 * commands and returns it rebuilt by the luckperms builders, which validate every argument. Anything
 * else, including every user, parent, track-editing, and group-admin command, is refused.
 */
export function parseLuckPermsCommand(rest: string): string {
  const refused = () =>
    new Error(
      `Refused: "lp ${rest}" is not an allowed LuckPerms command. Allowed: listgroups, listtracks, track T info, search NODE, and group G info, permission info/check/set/unset/settemp/unsettemp, meta info/set/unset/setprefix/setsuffix/removeprefix/removesuffix. Users, parents, tracks, and group admin are never changed.`,
    );
  // Words, or "double-quoted values" without inner quotes; anything else (a stray quote) is refused.
  if (!/^\s*(?:(?:"[^"]*"|[^\s"]+)\s*)*$/.test(rest)) throw refused();
  const tokens = [...rest.matchAll(/"([^"]*)"|([^\s"]+)/g)].map((m) => ({ text: m[1] ?? m[2], quoted: m[1] !== undefined }));
  const word = (i: number) => (tokens[i] && !tokens[i].quoted ? tokens[i].text.toLowerCase() : undefined);
  const plain = (i: number) => (tokens[i] && !tokens[i].quoted ? tokens[i].text : undefined);
  // An optional trailing world=NAME context; any other context (server=, or a second one) is refused.
  let world: string | undefined;
  const last = tokens.at(-1);
  if (last && !last.quoted && /^world=/i.test(last.text)) {
    world = last.text.slice(6);
    tokens.pop();
  }
  if (tokens.some((t) => !t.quoted && t.text.includes("="))) throw refused();
  const n = tokens.length;
  const noWorld = (cmd: string) => {
    if (world !== undefined) throw refused();
    return cmd;
  };
  const bool = (i: number) => {
    const v = word(i);
    if (v !== "true" && v !== "false") throw refused();
    return v === "true";
  };

  switch (word(0)) {
    case "listgroups":
      if (n === 1) return noWorld(luckperms.listGroups());
      break;
    case "listtracks":
      if (n === 1) return noWorld(luckperms.listTracks());
      break;
    case "track":
      if (n === 3 && word(2) === "info") return noWorld(luckperms.trackInfo(plain(1) ?? ""));
      break;
    case "search":
      if (n === 2) return noWorld(luckperms.search(plain(1) ?? ""));
      break;
    case "group": {
      const g = plain(1) ?? "";
      const sub = word(3);
      const p = plain(4) ?? "";
      const value = (i: number) => tokens[i]?.text ?? "";
      if (word(2) === "info" && n === 3) return noWorld(luckperms.groupInfo(g));
      if (word(2) === "permission") {
        if (sub === "info" && n === 4) return noWorld(luckperms.permissionInfo(g));
        if (sub === "check" && n === 5) return luckperms.permissionCheck(g, p) + worldContext(world);
        if (sub === "set" && (n === 5 || n === 6)) return luckperms.permissionSet(g, p, n === 6 ? bool(5) : true, world);
        if (sub === "unset" && n === 5) return luckperms.permissionUnset(g, p, world);
        if (sub === "settemp" && (n === 7 || n === 8)) {
          return luckperms.permissionSetTemp(g, p, bool(5), plain(6) ?? "", n === 8 ? word(7) : undefined, world);
        }
        if (sub === "unsettemp" && (n === 5 || n === 6)) return luckperms.permissionUnsetTemp(g, p, n === 6 ? plain(5) : undefined, world);
      }
      if (word(2) === "meta") {
        if (sub === "info" && n === 4) return noWorld(luckperms.metaInfo(g));
        if (sub === "set" && n === 6) return luckperms.metaSet(g, p.toLowerCase(), value(5), world);
        if (sub === "unset" && n === 5) return luckperms.metaUnset(g, p.toLowerCase(), world);
        if ((sub === "setprefix" || sub === "setsuffix") && n === 6) {
          return luckperms.setAffix(g, sub === "setprefix" ? "prefix" : "suffix", p, value(5), world);
        }
        if ((sub === "removeprefix" || sub === "removesuffix") && (n === 5 || n === 6)) {
          return luckperms.removeAffix(g, sub === "removeprefix" ? "prefix" : "suffix", p, n === 6 ? value(5) : undefined, world);
        }
      }
      break;
    }
  }
  throw refused();
}

/**
 * Where config_set saves the raw original of a config before changing it. Snapshots hold the real
 * secret values, so the folder is both protected and secret: no file tool reads, downloads,
 * changes, moves, deletes, or restores anything in it.
 */
export const SNAPSHOT_DIR = "mcp-config-snapshots";

/**
 * True when changing this path could grant ranks or op: ops.json, permissions.yml, and bukkit.yml
 * (which names the permissions file) at the root; anything in a LuckPerms folder (its config and
 * storage); and anything in a datapacks folder (a load function can run op on startup). Also
 * anything in the config snapshot folder (SNAPSHOT_DIR), which only config_set writes.
 */
export function isProtectedPath(path: string): boolean {
  const segments = path
    .toLowerCase()
    .split("/")
    .filter((s) => s && s !== ".");
  if (segments.length === 1 && ["ops.json", "permissions.yml", "bukkit.yml"].includes(segments[0])) return true;
  return segments.some((s) => s === "luckperms" || s === "datapacks" || s.replace(/[. ]+$/, "") === SNAPSHOT_DIR);
}

/** Where plugin_update archives replaced and failed plugin jars, so they can be put back. */
export const PLUGIN_ARCHIVE_DIR = "old-jars/plugins";

/** Where the mod updater keeps replaced jars, config copies, and its journals. */
export const MOD_ARCHIVE_DIR = "old-jars/mods";

/**
 * True for the old-jars folder itself and anything in old-jars/plugins/ or old-jars/mods/, which
 * only the plugin and mod updaters write. No file tool creates, changes, moves, deletes, or restores anything there, so an archived
 * jar is always where plugin_update left it.
 */
export function isPluginArchivePath(path: string): boolean {
  const segments = normalizedSegments(path);
  return segments[0] === "old-jars" && (segments.length === 1 || segments[1] === "plugins" || segments[1] === "mods");
}

/** Throws when a file change targets a path that could grant ranks or op, or the plugin jar archive. */
export function checkWritablePath(path: string): void {
  if (isPluginArchivePath(path)) {
    throw new Error(`Refused: ${path} is the old-jars folder or in ${PLUGIN_ARCHIVE_DIR}/ or ${MOD_ARCHIVE_DIR}/, which only the updaters write.`);
  }
  if (isProtectedPath(path)) {
    throw new Error(
      `Refused: ${path} controls ranks or op (ops.json, permissions.yml, bukkit.yml, LuckPerms, or datapacks) or is a config snapshot, which this MCP server never changes.`,
    );
  }
}

/** Archive formats and executable code: never created or overwritten by any tool. */
const CODE_EXTENSIONS = new Set([
  // Archives (multi-part ones like .tar.gz are caught by their parts).
  "zip", "tar", "gz", "tgz", "xz", "txz", "bz2", "tbz2", "zst", "7z", "rar", "war", "ear",
  // Executables and scripts.
  "jar", "sh", "bash", "py", "js", "mjs", "cjs", "bat", "cmd", "ps1", "exe", "so", "class",
]);

/** Plugins read these; nothing else may be written into plugins/. */
const CONFIG_EXTENSIONS = [".yml", ".yaml", ".json", ".properties", ".conf", ".toml"];

/**
 * Splits a path into lowercase segments, percent-decoded (repeatedly, so %252E is caught), without
 * empty and "." segments, and with trailing dots and spaces trimmed from each.
 */
export function normalizedSegments(path: string): string[] {
  let decoded = path;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  // Control characters (a decoded %00, newlines) never belong in a file name.
  if (/[\u0000-\u001f\u007f]/.test(decoded)) throw new Error(`Refused: ${JSON.stringify(path)} contains control characters.`);
  if (decoded.split(/[\\/]/).includes("..")) {
    throw new Error(`Invalid path "${path}": ".." segments are not allowed. Use a path from the server root.`);
  }
  return decoded
    .toLowerCase()
    .split(/[\\/]/)
    .map((s) => s.replace(/[. ]+$/, ""))
    .filter((s) => s && s !== ".");
}

/** The name's extensions: "x.tar.gz" gives ["tar", "gz"]; a leading dot counts (".sh" gives ["sh"]). */
const extensions = (name: string) => name.split(".").slice(1);

/** True when a file name has any archive or executable extension, anywhere in it ("x.jar.yml" too). */
export function isCodeFile(name: string): boolean {
  return extensions(name).some((ext) => CODE_EXTENSIONS.has(ext));
}

export interface FileTargetOptions {
  /** PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES: allow a plain NAME.jar directly in plugins/. */
  allowPluginJar?: boolean;
}

/**
 * Throws unless a tool may create or overwrite a file at this path: not protected (see
 * checkWritablePath), no archive or executable extension, not the plugins folder itself, and inside
 * plugins/ only config files (or, with the opt-in, a plugin jar directly in plugins/).
 */
export function checkFileTarget(path: string, { allowPluginJar = false }: FileTargetOptions = {}): void {
  checkWritablePath(path);
  checkSecretPath(path);
  const segments = normalizedSegments(path);
  const name = segments.at(-1) ?? "";
  const inPlugins = segments[0] === "plugins";
  if (inPlugins && segments.length === 1) throw new Error("Refused: the plugins folder itself can't be replaced.");
  if (allowPluginJar && inPlugins && segments.length === 2 && /^[^.]+\.jar$/.test(name)) return;
  if (isCodeFile(name)) {
    throw new Error(`Refused: ${path} is an archive or executable file, which this MCP server never creates or overwrites.`);
  }
  if (inPlugins && !CONFIG_EXTENSIONS.some((ext) => name.endsWith(ext))) {
    throw new Error(`Refused: only config files (${CONFIG_EXTENSIONS.join(" ")}) can be written in plugins/, not ${path}.`);
  }
}

/** Throws unless a folder may be created here: not protected and not named like an archive or executable. */
export function checkFolderTarget(path: string): void {
  checkWritablePath(path);
  const name = normalizedSegments(path).at(-1) ?? "";
  if (isCodeFile(name)) throw new Error(`Refused: a folder can't be named like an archive or executable (${path}).`);
}

/** True when an archive created in this folder could be loaded as code: plugins/ or a protected folder. */
export function isCodeFolder(path: string): boolean {
  const segments = normalizedSegments(path);
  return segments[0] === "plugins" || isProtectedPath(path) || isPluginArchivePath(path);
}

/**
 * True when a file may hold secrets, so no tool reads, downloads, or changes it (list_files still
 * shows its name): any path with "secret" in a folder or file name, databases (.db, .sqlite, .h2*),
 * the LuckPerms and AuthMe configs, everything in plugins/BungeeGuard, and config snapshots
 * (SNAPSHOT_DIR). config_get and config_set reach the configs in config-policy.ts by their own rules.
 */
export function isSecretPath(path: string): boolean {
  const segments = normalizedSegments(path);
  const exts = extensions(segments.at(-1) ?? "");
  const joined = segments.join("/");
  return (
    segments.some((s) => s.includes("secret") || s === SNAPSHOT_DIR) ||
    exts.some((e) => e === "db" || e.startsWith("sqlite") || e.startsWith("h2")) ||
    joined === "plugins/luckperms/config.yml" ||
    joined === "plugins/authme/config.yml" ||
    // The mod updater's config copies can hold tokens.
    joined.startsWith(`${MOD_ARCHIVE_DIR}/`) ||
    (segments[0] === "plugins" && segments[1] === "bungeeguard")
  );
}

export function checkSecretPath(path: string): void {
  if (isSecretPath(path)) {
    throw new Error(
      `Refused: ${path} may hold secrets (secret files, databases, LuckPerms, AuthMe, or BungeeGuard config, or config snapshots), so this MCP server never reads or changes it.`,
    );
  }
}

export const REDACTED = "[redacted]";
const SECRET_WORDS = "secret|password|passwd|token|api[-_]?key|private|credential";
const SECRET_KEY = new RegExp(SECRET_WORDS, "i");
// A key containing one of the words, an optional closing quote, then = or :, then a value.
const SECRET_LINE = new RegExp(`^(.*?[\\w.-]*(?:${SECRET_WORDS})[\\w.-]*["']?\\s*[:=]\\s*)(\\S[^\\r\\n]*)(\\r?)$`, "i");

/** True when a setting's name suggests a secret value. */
export const isSecretKey = (key: string) => SECRET_KEY.test(key);

// Broader, for config_get and config_set: also licence keys, client IDs, user names, accounts, mail
// addresses, and any name ending in "key" (such as AuthMe's licenseKey). Over-matching only hides more.
const CONFIG_SECRET_KEY = new RegExp(`${SECRET_WORDS}|licen[cs]e|client[-_]?id|user[-_]?name|account|key$|mail[-_]?address`, "i");

/** True when one key name (not a dotted path) in a structured config may hold a secret. */
export const isConfigSecretKey = (key: string) => CONFIG_SECRET_KEY.test(key);

/** Replaces the value of every key=value or key: value line whose key looks secret, keeping the key. */
export function redactSecrets(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(SECRET_LINE, (_, key: string, _value: string, cr: string) => `${key}${REDACTED}${cr}`))
    .join("\n");
}

/**
 * Puts the real values back into content that was read with redactions, from the file's current
 * content. A line with [redacted] must be a redacted line of the current file, unchanged; anything
 * else (a new or edited redacted line, or duplicates that can't be told apart) is refused, so a
 * placeholder never overwrites a real value.
 */
export function restoreRedacted(content: string, original: string | undefined): string {
  if (!content.includes(REDACTED)) return content;
  const hidden = new Map<string, string[]>();
  for (const raw of (original ?? "").split("\n")) {
    const shown = redactSecrets(raw);
    if (shown.includes(REDACTED)) hidden.set(shown, [...(hidden.get(shown) ?? []), raw]);
  }
  const refused = () =>
    new Error(
      `Refused: the content has ${REDACTED} where a hidden value was, and it doesn't match an unchanged redacted line of the current file. Keep redacted lines exactly as read, or have the user change secret values in the panel.`,
    );
  const lines = content.split("\n");
  for (const [shown, raws] of hidden) {
    const uses = lines.filter((l) => l === shown).length;
    // Same-looking lines with different values can only be restored in order if none was added or removed.
    if (uses && new Set(raws).size > 1 && uses !== raws.length) throw refused();
  }
  return lines
    .map((line) => {
      if (!line.includes(REDACTED)) return line;
      const raws = hidden.get(line);
      if (!raws?.length) throw refused();
      return raws.length > 1 ? raws.shift()! : raws[0];
    })
    .join("\n");
}

/** Commands send_command refuses because they need the owner directly; first word, namespace removed. */
const OWNER_COMMANDS = new Set(["op", "deop", "stop", "restart", "reload", "rl", "ban-ip", "pardon-ip"]);

/**
 * Checks a send_command command and returns it without a leading slash. Refuses empty or multi-line
 * input, the rank guard's commands (checkConsoleCommand), and commands that need the owner.
 */
export function checkSendCommand(input: string): string {
  if (/[\u0000-\u001f\u007f]/.test(input)) throw new Error("Refused: send one command on one line, without control characters.");
  const command = input.trim().replace(/^\/+/, "").trim();
  if (!command) throw new Error("Refused: the command is empty.");
  if (command.length > 500) throw new Error("Refused: the command is longer than 500 characters.");
  // lp and luckperms (also namespaced, as luckperms:lp) go through the strict group-level parser
  // instead of the word check; every other command keeps the full rank guard.
  const lp = /^(?:[a-z0-9_.-]+:)?(lp|luckperms)(?:\s+([\s\S]*))?$/i.exec(command);
  if (lp) return parseLuckPermsCommand(lp[2] ?? "");
  checkConsoleCommand(command);
  const words = command
    .toLowerCase()
    .split(/\s+/)
    .map((w) => w.replace(/^[a-z0-9_.-]+:/, ""));
  const [first, second] = words;
  const owner =
    OWNER_COMMANDS.has(first) ||
    (first === "whitelist" && second === "off") ||
    (["authme", "authmereloaded"].includes(first) && ["password", "unregister", "changepassword"].includes(second));
  if (owner) throw new Error(`Refused: "${words.slice(0, 2).join(" ")}" needs the owner; ask them to run it in the panel.`);
  return command;
}

/** Where a plugin jar may be moved: top-level plugins/, and from or to one of these folders. */
export const JAR_FOLDERS = { plugins: "plugins", disabled: "plugins/disabled", oldJars: "old-jars-1.17.1" } as const;
// NAME.jar; dots only before version parts that start with a digit (ViaVersion-5.0.3.jar), so x.zip.jar is refused.
const PLAIN_JAR = /^[A-Za-z0-9][A-Za-z0-9_+() -]*(?:\.[0-9][A-Za-z0-9_+-]*)*\.jar$/;
/** A server jar in the root, such as paper-1.21.4-232.jar, which may only be moved out to an archive folder. */
const PAPER_JAR = /^paper-[A-Za-z0-9._-]+\.jar$/;
export const SERVER_JAR_ARCHIVES = [JAR_FOLDERS.oldJars, "old-jars"] as const;

/**
 * For a move that involves an archive or executable, throws unless it moves a plain NAME.jar,
 * keeping its name, between plugins/ and plugins/disabled/ or old-jars-1.17.1/, or moves a root
 * paper-*.jar, keeping its name, into old-jars-1.17.1/ or old-jars/. Returns the destination
 * folder, or undefined for moves that involve no such file.
 */
export function checkJarMove(from: string, to: string): string | undefined {
  const involves = [from, to].some((p) => isCodeFile(normalizedSegments(p).at(-1) ?? ""));
  if (!involves) return undefined;
  const refused = () =>
    new Error(
      `Refused: a jar can only be moved, keeping the same plain NAME.jar name, between ${JAR_FOLDERS.plugins}/ and ${JAR_FOLDERS.disabled}/ or ${JAR_FOLDERS.oldJars}/, or a paper-*.jar from the server root into ${SERVER_JAR_ARCHIVES.map((f) => `${f}/`).join(" or ")}.`,
    );
  const split = (p: string) => {
    if (p.includes("\\")) throw refused();
    const parts = p.split("/").filter((s) => s && s !== ".");
    return { dir: parts.slice(0, -1).join("/"), name: parts.at(-1) ?? "" };
  };
  const a = split(from);
  const b = split(to);
  // A server jar may leave the root for an archive folder; the paths must be exactly NAME and FOLDER/NAME.
  if (a.dir === "" && PAPER_JAR.test(a.name)) {
    const exact = (p: string) => p.replace(/^\/+/, "");
    const folder = SERVER_JAR_ARCHIVES.find((f) => exact(to) === `${f}/${a.name}`);
    if (exact(from) !== a.name || !folder || a.name.includes("..")) throw refused();
    return folder;
  }
  if (a.name !== b.name || !PLAIN_JAR.test(a.name)) throw refused();
  const others: string[] = [JAR_FOLDERS.disabled, JAR_FOLDERS.oldJars];
  const allowed = (a.dir === JAR_FOLDERS.plugins && others.includes(b.dir)) || (b.dir === JAR_FOLDERS.plugins && others.includes(a.dir));
  if (!allowed) throw refused();
  return b.dir;
}
