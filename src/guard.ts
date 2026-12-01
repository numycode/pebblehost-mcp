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
};

/**
 * True when changing this path could grant ranks or op: ops.json, permissions.yml, and bukkit.yml
 * (which names the permissions file) at the root; anything in a LuckPerms folder (its config and
 * storage); and anything in a datapacks folder (a load function can run op on startup).
 */
export function isProtectedPath(path: string): boolean {
  const segments = path
    .toLowerCase()
    .split("/")
    .filter((s) => s && s !== ".");
  if (segments.length === 1 && ["ops.json", "permissions.yml", "bukkit.yml"].includes(segments[0])) return true;
  return segments.some((s) => s === "luckperms" || s === "datapacks");
}

/** Throws when a file change targets a path that could grant ranks or op. */
export function checkWritablePath(path: string): void {
  if (isProtectedPath(path)) {
    throw new Error(
      `Refused: ${path} controls ranks or op (ops.json, permissions.yml, bukkit.yml, LuckPerms, or datapacks), which this MCP server never changes.`,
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
function normalizedSegments(path: string): string[] {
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
  return segments[0] === "plugins" || isProtectedPath(path);
}

/**
 * True when a file may hold secrets, so no tool reads, downloads, or changes it (list_files still
 * shows its name): any path with "secret" in a folder or file name, databases (.db, .sqlite, .h2*),
 * the LuckPerms and AuthMe configs, and everything in plugins/BungeeGuard.
 */
export function isSecretPath(path: string): boolean {
  const segments = normalizedSegments(path);
  const exts = extensions(segments.at(-1) ?? "");
  const joined = segments.join("/");
  return (
    segments.some((s) => s.includes("secret")) ||
    exts.some((e) => e === "db" || e.startsWith("sqlite") || e.startsWith("h2")) ||
    joined === "plugins/luckperms/config.yml" ||
    joined === "plugins/authme/config.yml" ||
    (segments[0] === "plugins" && segments[1] === "bungeeguard")
  );
}

export function checkSecretPath(path: string): void {
  if (isSecretPath(path)) {
    throw new Error(
      `Refused: ${path} may hold secrets (secret files, databases, LuckPerms, AuthMe, or BungeeGuard config), so this MCP server never reads or changes it.`,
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

/**
 * For a move that involves an archive or executable, throws unless it moves a plain NAME.jar,
 * keeping its name, between plugins/ and plugins/disabled/ or old-jars-1.17.1/, and returns the
 * destination folder. Returns undefined for moves that involve no such file.
 */
export function checkJarMove(from: string, to: string): string | undefined {
  const involves = [from, to].some((p) => isCodeFile(normalizedSegments(p).at(-1) ?? ""));
  if (!involves) return undefined;
  const refused = () =>
    new Error(
      `Refused: a jar can only be moved, keeping the same plain NAME.jar name, between ${JAR_FOLDERS.plugins}/ and ${JAR_FOLDERS.disabled}/ or ${JAR_FOLDERS.oldJars}/.`,
    );
  const split = (p: string) => {
    if (p.includes("\\")) throw refused();
    const parts = p.split("/").filter((s) => s && s !== ".");
    return { dir: parts.slice(0, -1).join("/"), name: parts.at(-1) ?? "" };
  };
  const a = split(from);
  const b = split(to);
  if (a.name !== b.name || !PLAIN_JAR.test(a.name)) throw refused();
  const others: string[] = [JAR_FOLDERS.disabled, JAR_FOLDERS.oldJars];
  const allowed = (a.dir === JAR_FOLDERS.plugins && others.includes(b.dir)) || (b.dir === JAR_FOLDERS.plugins && others.includes(a.dir));
  if (!allowed) throw refused();
  return b.dir;
}
