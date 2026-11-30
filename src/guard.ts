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
