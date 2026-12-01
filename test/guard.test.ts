// The rank guard: console blocklist, LuckPerms command builders, node blocklist, and protected files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkConsoleCommand, GROUP, isBlockedNode, isProtectedPath, isSecretPath, luckperms, NODE, redactSecrets, restoreRedacted } from "../src/guard.js";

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
