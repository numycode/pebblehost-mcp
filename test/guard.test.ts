// The rank guard: console blocklist, LuckPerms command builders, node blocklist, and protected files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkConsoleCommand, checkJarMove, checkSendCommand, GROUP, isBlockedMetaKey, isBlockedNode, isProtectedPath, isSecretPath, luckperms, NODE, redactSecrets, restoreRedacted } from "../src/guard.js";

test("console commands that could assign ranks or op are refused, however they are written", () => {
  const refused = [
    "lp user Steve parent set admin",
    "lp user Steve permission set essentials.fly",
    "lp users",
    "lp group admin parent add owner",
    "lp track staff promote Steve",
    "lp user Steve promote staff",
    "lp user Steve demote staff",
    "lp createtrack staff",
    ...[
      "clear",
      "settemp",
      "unsettemp",
      "meta",
      "creategroup",
      "deletegroup",
      "rename",
      "clone",
      "setweight",
      "bulkupdate",
      "import",
      "export",
      "editor",
      "networksync",
    ].map((sub) => `lp group builder ${sub} x`),
    "lp creategroup admin2",
    "lp import backup.json",
    "lp editor",
    "lp networksync",
    "lp bulkupdate all delete",
    "lp listgroups", // Even read-only LuckPerms commands go through the lp_* tools, not the console.
    "luckperms user Steve parent set admin",
    "perms user Steve parent set admin",
    "luckperms:lp user Steve parent set admin",
    "/lp user Steve parent set admin",
    "LP USER Steve PARENT SET admin",
    "  lp    user   Steve  ",
    "lpv user Steve parent set admin",
    "op Steve",
    "deop Steve",
    "/op Steve",
    "minecraft:op Steve",
    "OP Steve",
    "execute as @a run op @s",
    "execute run lp user Steve parent set admin",
    "promote Steve",
    "demote Steve",
    "parent Steve admin",
    "sudo Steve lp user Steve parent set admin",
    "function evil:grant",
  ];
  for (const command of refused) assert.throws(() => checkConsoleCommand(command), /Refused/, command);

  for (const allowed of ["say Restarting in 1 minute", "list", "whitelist add Steve", "time set day", "save-all", "kick Steve bye"]) {
    assert.doesNotThrow(() => checkConsoleCommand(allowed), allowed);
  }
});

test("group, node, and world arguments must match their patterns", () => {
  for (const group of ["default", "builder", "vip_plus", "mod-2", "a".repeat(36)]) assert.ok(GROUP.test(group), group);
  for (const group of ["", "Admin", "a".repeat(37), "admin info", "admin;op", "admin\nop x", "ädmin", "../x"]) {
    assert.ok(!GROUP.test(group), group);
    assert.throws(() => luckperms.groupInfo(group), /Invalid group/, group);
  }
  for (const node of ["essentials.home", "minecraft.command.gamemode", "worldedit.wand", "a:b-c_d", "x".repeat(120)]) assert.ok(NODE.test(node), node);
  for (const node of ["", "x".repeat(121), "essentials.home true", "essentials.*", "a\nb", "a=b", "a/b"]) {
    assert.ok(!NODE.test(node), node);
    assert.throws(() => luckperms.permissionCheck("builder", node), /Invalid permission node/, node);
  }
  for (const world of ["world nether", "world=x", "", "w;op"]) {
    assert.throws(() => luckperms.permissionSet("builder", "essentials.home", true, world), /Invalid world/, world);
  }
});

test("the LuckPerms builders produce exactly the allowed commands", () => {
  assert.equal(luckperms.listGroups(), "lp listgroups");
  assert.equal(luckperms.groupInfo("builder"), "lp group builder info");
  assert.equal(luckperms.permissionInfo("builder"), "lp group builder permission info");
  assert.equal(luckperms.permissionCheck("builder", "worldedit.wand"), "lp group builder permission check worldedit.wand");
  assert.equal(luckperms.permissionSet("builder", "worldedit.wand", true), "lp group builder permission set worldedit.wand true");
  assert.equal(
    luckperms.permissionSet("builder", "essentials.fly", false, "world_nether"),
    "lp group builder permission set essentials.fly false world=world_nether",
  );
  assert.equal(luckperms.permissionUnset("builder", "worldedit.wand"), "lp group builder permission unset worldedit.wand");
  assert.equal(luckperms.permissionUnset("default", "essentials.fly", "lobby"), "lp group default permission unset essentials.fly world=lobby");
});

test("wildcard, LuckPerms, group, and op nodes can't be set or unset on any group", () => {
  const blocked = ["*", "luckperms.user.parent.set", "LuckPerms.editor", "group.admin", "Group.owner", "minecraft.command.op", "bukkit.command.op", "BUKKIT.COMMAND.OP"];
  for (const node of blocked) assert.ok(isBlockedNode(node), node);
  for (const group of ["default", "admin", "owner"]) {
    for (const node of blocked.filter((n) => NODE.test(n))) {
      assert.throws(() => luckperms.permissionSet(group, node, true), /Refused/, node);
      assert.throws(() => luckperms.permissionSet(group, node, false), /Refused/, node);
      assert.throws(() => luckperms.permissionUnset(group, node), /Refused/, node);
    }
  }
  for (const node of ["essentials.home", "minecraft.command.deop.notreally", "groups.list", "luckperms", "opstats.view"]) {
    assert.ok(!isBlockedNode(node), node);
  }
  // Checking is read-only, so it may name any valid node.
  assert.equal(luckperms.permissionCheck("default", "group.admin"), "lp group default permission check group.admin");
});

test("files that control ranks or op are protected, wherever and however they are named", () => {
  for (const path of [
    "ops.json",
    "/ops.json",
    "./OPS.json",
    "permissions.yml",
    "bukkit.yml",
    "plugins/LuckPerms",
    "plugins/LuckPerms/config.yml",
    "/plugins//luckperms/yaml-storage/users/x.yml",
    "plugins2/LuckPerms/luckperms-h2.mv.db",
    "world/datapacks/evil/data/evil/function/load.mcfunction",
    "world_nether/DataPacks/x.zip",
  ]) {
    assert.ok(isProtectedPath(path), path);
  }
  for (const path of ["server.properties", "plugins/ops.json", "plugins/EssentialsX/config.yml", "logs/latest.log", "plugins", "world", ""]) {
    assert.ok(!isProtectedPath(path), path);
  }
});

test("secret paths are matched case-insensitively after normalization", () => {
  for (const p of ["eagler_forwarding.secret", "EAGLER_FORWARDING.SECRET", "x.secret.", "Secrets/a.txt", "a%2Fsecret.yml", "data.db", "x.SQLITE", "x.sqlite3", "lp.h2.db", "a.h2", "plugins/LuckPerms/config.yml", "plugins/luckperms/CONFIG.YML", "plugins/AuthMe/config.yml", "plugins/BungeeGuard", "plugins/BungeeGuard/x/y.json"]) {
    assert.ok(isSecretPath(p), p);
  }
  for (const p of ["server.properties", "plugins/LuckPerms/yaml-storage/groups/default.yml", "plugins/AuthMe/messages.yml", "plugins/Essentials/config.yml", "database.yml", "logs/latest.log"]) {
    assert.ok(!isSecretPath(p), p);
  }
});

test("secret values are redacted with the key kept, and restored only into unchanged lines", () => {
  const cases: Array<[string, string]> = [
    ["management-server-secret=abc", "management-server-secret=[redacted]"],
    ["management-server-secret=", "management-server-secret="],
    ["  password: hunter2", "  password: [redacted]"],
    ["  Passwd : x y z", "  Passwd : [redacted]"],
    ['"api-key": "k1", ', '"api-key": [redacted]'],
    ["apikey=1\r", "apikey=[redacted]\r"],
    ["discord.bot-token: abc", "discord.bot-token: [redacted]"],
    ["private_key=---", "private_key=[redacted]"],
    ["credentials: x", "credentials: [redacted]"],
    ["[12:00:01 INFO]: token=abc", "[12:00:01 INFO]: token=[redacted]"],
    ["motd=A Minecraft Server", "motd=A Minecraft Server"],
    ["[12:00:01 INFO]: Steve: my password is cats", "[12:00:01 INFO]: Steve: my password is cats"],
    ["passwords:", "passwords:"],
  ];
  for (const [input, expected] of cases) assert.equal(redactSecrets(input), expected, input);

  const original = "a: 1\n  password: one\nb: 2\n  password: two\n";
  const shown = redactSecrets(original);
  assert.equal(restoreRedacted(shown.replace("a: 1", "a: 9"), original), original.replace("a: 1", "a: 9"));
  // Two same-looking redacted lines with different values: removing one makes the order unknowable.
  assert.throws(() => restoreRedacted(shown.replace("b: 2\n  password: [redacted]\n", ""), original), /Refused/);
  assert.throws(() => restoreRedacted("password: [redacted]", undefined), /Refused/);
  assert.equal(restoreRedacted("no placeholder", undefined), "no placeholder");
});

test("send_command input is one line, without a leading slash, and never a rank or owner command", () => {
  assert.equal(checkSendCommand("/plugins"), "plugins");
  assert.equal(checkSendCommand("  //viaversion list "), "viaversion list");
  for (const ok of ["whitelist on", "whitelist add Steve", "authme help", "say restarting soon", "kick Steve bye"]) assert.doesNotThrow(() => checkSendCommand(ok), ok);
  for (const bad of ["", " ", "/", "a\nb", "a\rb", "a\tb", "a\u0000", "x".repeat(501), "op Steve", "minecraft:deop Steve", "Stop", "minecraft:restart", "reload", "rl", "bukkit:reload confirm", "ban-ip 1.2.3.4", "pardon-ip 1.2.3.4", "whitelist off", "authme password a b", "authmereloaded:authme unregister a", "lp user Steve permission set *", "execute run say x", "execute run lp listgroups", "perms group builder info"]) {
    assert.throws(() => checkSendCommand(bad), /Refused/, JSON.stringify(bad));
  }
});

test("jar moves are limited to plain names between plugins/ and its disabled folders", () => {
  assert.equal(checkJarMove("plugins/a.yml", "plugins/b.yml"), undefined, "moves without code files aren't jar moves");
  assert.equal(checkJarMove("plugins/LuckPerms-5.4.jar", "plugins/disabled/LuckPerms-5.4.jar"), "plugins/disabled");
  assert.equal(checkJarMove("old-jars-1.17.1/x.jar", "plugins/x.jar"), "plugins");
  for (const [from, to] of [["plugins/a.jar", "plugins/b.jar"], ["plugins/.jar", "plugins/disabled/.jar"], ["plugins/a.tar.jar", "plugins/disabled/a.tar.jar"], ["plugins/disabled/a.jar", "plugins/disabled/a.jar"]]) {
    assert.throws(() => checkJarMove(from, to), /Refused/, `${from} -> ${to}`);
  }
});

test("a root paper-*.jar may only move out, keeping its name, to old-jars-1.17.1/ or old-jars/", () => {
  assert.equal(checkJarMove("paper-1.21.4-232.jar", "old-jars/paper-1.21.4-232.jar"), "old-jars");
  assert.equal(checkJarMove("/paper-1.17.1-411.jar", "old-jars-1.17.1/paper-1.17.1-411.jar"), "old-jars-1.17.1");
  assert.equal(checkJarMove("paper-x_y.jar", "/old-jars/paper-x_y.jar"), "old-jars");
  for (const [from, to] of [
    ["paper-1.21.jar", "old-jars/paper-1.21.1.jar"], // renamed
    ["paper-1.21.jar", "paper-1.22.jar"], // renamed in the root
    ["paper-1.21.jar", "plugins/paper-1.21.jar"], // into plugins/
    ["paper-1.21.jar", "plugins/disabled/paper-1.21.jar"],
    ["paper-1.21.jar", "old-jars/sub/paper-1.21.jar"],
    ["paper-1.21.jar", "old-jars2/paper-1.21.jar"],
    ["paper-1.21.jar", "./old-jars/paper-1.21.jar"],
    ["paper-1.21.jar", "old-jars//paper-1.21.jar"],
    ["./paper-1.21.jar", "old-jars/paper-1.21.jar"],
    ["paper-..jar", "old-jars/paper-..jar"],
    ["paper-1.21.jar", "old-jars/../paper-1.21.jar"],
    ["paper-1.21.jar", "old-jars\\paper-1.21.jar"],
    ["paper-%2E%2E.jar", "old-jars/paper-%2E%2E.jar"],
    ["Paper-1.21.jar", "old-jars/Paper-1.21.jar"], // not a paper-*.jar
    ["paper-1.21.JAR", "old-jars/paper-1.21.JAR"],
    ["paper-1.21.jar ", "old-jars/paper-1.21.jar "],
    ["paper-.jar", "old-jars/paper-.jar"],
    ["server.jar", "old-jars/server.jar"], // non-paper jars stay in the root
    ["spigot-1.21.jar", "old-jars-1.17.1/spigot-1.21.jar"],
    ["old-jars/paper-1.21.jar", "paper-1.21.jar"], // never into the root
    ["old-jars-1.17.1/paper-1.17.jar", "paper-1.17.jar"],
    ["plugins/x.jar", "x.jar"],
    ["plugins/paper-1.21.jar", "old-jars/paper-1.21.jar"],
  ]) {
    assert.throws(() => checkJarMove(from, to), /Refused|Invalid path|control/, `${from} -> ${to}`);
  }
});

test("send_command allows only group-level LuckPerms commands, rebuilt from validated arguments", () => {
  const allowed: Array<[string, string]> = [
    ["lp listgroups", "lp listgroups"],
    ["/LP LISTGROUPS", "lp listgroups"],
    ["luckperms listtracks", "lp listtracks"],
    ["luckperms:lp track staff info", "lp track staff info"],
    ["lp search essentials.fly", "lp search essentials.fly"],
    ["lp search group.admin", "lp search group.admin"],
    ["lp group builder info", "lp group builder info"],
    ["lp group builder permission info", "lp group builder permission info"],
    ["lp group builder permission check worldedit.wand", "lp group builder permission check worldedit.wand"],
    ["lp group builder permission check worldedit.wand world=nether", "lp group builder permission check worldedit.wand world=nether"],
    ["lp group builder permission set worldedit.wand", "lp group builder permission set worldedit.wand true"],
    ["lp group builder permission set essentials.fly false world=lobby", "lp group builder permission set essentials.fly false world=lobby"],
    ["lp group builder permission unset essentials.fly", "lp group builder permission unset essentials.fly"],
    ["lp group builder permission settemp essentials.fly true 2h", "lp group builder permission settemp essentials.fly true 2h"],
    ["lp group builder permission settemp essentials.fly true 1d12h accumulate world=w", "lp group builder permission settemp essentials.fly true 1d12h accumulate world=w"],
    ["lp group builder permission unsettemp essentials.fly", "lp group builder permission unsettemp essentials.fly"],
    ["lp group builder meta info", "lp group builder meta info"],
    ['lp group builder meta setprefix 100 "&a[Builder] "', 'lp group builder meta setprefix 100 "&a[Builder] "'],
    ["lp group builder meta setsuffix 5 &7*", "lp group builder meta setsuffix 5 &7*"],
    ["lp group builder meta removeprefix 100", "lp group builder meta removeprefix 100"],
    ["lp group builder meta removesuffix 5 &7*", "lp group builder meta removesuffix 5 &7*"],
    ['lp group builder meta set color "dark green"', 'lp group builder meta set color "dark green"'],
    ["lp group builder meta unset color", "lp group builder meta unset color"],
  ];
  for (const [input, expected] of allowed) assert.equal(checkSendCommand(input), expected, input);

  const refused = [
    "lp", "lp user Steve info", "lp user Steve parent set admin", "luckperms user Steve permission set x",
    "lp group builder parent add admin", "lp group builder parent info", "lp track staff insert admin 1", "lp track staff remove admin",
    "lp track staff append admin", "lp promote Steve staff", "lp demote Steve staff", "lp creategroup x", "lp deletegroup x",
    "lp group builder setweight 100", "lp group builder rename x", "lp group builder clone x", "lp editor", "lp import x", "lp export x",
    "lp bulkupdate all delete", "lp sync", "lp verbose on", "lp tree", "lp networksync", "lp group builder clear",
    // Rank-granting nodes, via set and settemp.
    "lp group default permission set *", "lp group default permission set essentials.*", "lp group default permission set luckperms.user.parent.set",
    "lp group default permission settemp luckperms.group.admin.parent.add true 1h", "lp group default permission set minecraft.command.op",
    "lp group default permission set bukkit.command.op true", "lp group default permission set group.admin", "lp group default permission settemp group.admin true 1h",
    "lp group default permission set weight.1000", "lp group default permission set meta.weight.10", "lp group default permission unset group.default",
    // Arguments, contexts, and durations.
    "lp group Admin info", "lp group builder permission set a b c", "lp group builder permission set x maybe",
    "lp group builder permission set x true server=lobby", "lp group builder permission set x true world=a world=b",
    "lp group builder permission set x true world=a b", "lp listgroups world=x", "lp group builder permission settemp x true 30s",
    "lp group builder permission settemp x true 31d", "lp group builder permission settemp x true forever", "lp group builder permission settemp x true 1h never",
    // Meta keys and values.
    "lp group builder meta set weight 100", "lp group builder meta set primarygroup admin", "lp group builder meta set group admin",
    "lp group builder meta set rank 1", 'lp group builder meta setprefix 100 "a"b"', "lp group builder meta setprefix high x",
    'lp group builder meta setprefix 100 "' + "x".repeat(129) + '"', "lp group builder meta set",
  ];
  for (const input of refused) assert.throws(() => checkSendCommand(input), /Refused|Invalid/, input);

  // The word check is not loosened for anything else.
  for (const input of ["say lp group builder info", "execute run lp group builder info", "op Steve", "say please promote me"]) {
    assert.throws(() => checkSendCommand(input), /Refused/, input);
  }
  assert.ok(isBlockedMetaKey("Weight") && !isBlockedMetaKey("color"));
});
