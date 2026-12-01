// LuckPerms group permissions. Each tool builds one fixed command from validated arguments (see
// guard.ts); nothing here can assign a player a rank or op.
import { z } from "zod";
import { luckperms } from "../guard.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

const groupArg = z.string().describe('LuckPerms group name, such as "default" or "builder": 1-36 of a-z, 0-9, _ and -.');
const nodeArg = z.string().describe('Permission node, such as "essentials.home". Wildcards, luckperms.*, group.*, and op nodes are refused.');
const worldArg = z.string().optional().describe("Only in this world (the world=NAME context). Omit for every world.");

export function registerLuckPermsTools({ server, client }: ToolContext) {
  /**
   * Runs one LuckPerms command, one console command at a time per server, and returns only its own
   * output: from the console, or else the lines logs/latest.log gained while it ran.
   */
  async function run(arg: string | undefined, command: string) {
    const id = client.resolveServer(arg);
    const { lines, source } = await client.runConsoleCommand(id, command, { waitMs: 3000, maxLines: 200, logFallback: true });
    if (source === "log") return text(`> ${command}\nNo console output came back; from logs/latest.log:\n${lines.join("\n")}`);
    return text(`> ${command}\n${lines.join("\n") || "(no output in the console or logs/latest.log within 3 seconds)"}`);
  }

  server.registerTool(
    "lp_list_groups",
    {
      title: "List LuckPerms groups",
      description: "Runs `lp listgroups` and returns the LuckPerms groups with their weights. The server must be running.",
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => run(arg, luckperms.listGroups()),
  );

  server.registerTool(
    "lp_group_info",
    {
      title: "Show a LuckPerms group",
      description: "Runs `lp group G info`: the group's display name, weight, and parent groups.",
      inputSchema: { server: serverArg, group: groupArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, group }) => run(arg, luckperms.groupInfo(group)),
  );

  server.registerTool(
    "lp_group_permissions",
    {
      title: "List a LuckPerms group's permissions",
      description: "Runs `lp group G permission info`: the permission nodes set directly on the group.",
      inputSchema: { server: serverArg, group: groupArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, group }) => run(arg, luckperms.permissionInfo(group)),
  );

  server.registerTool(
    "lp_group_permission_check",
    {
      title: "Check a LuckPerms group permission",
      description: "Runs `lp group G permission check NODE`: whether the group has the node, and where it comes from.",
      inputSchema: { server: serverArg, group: groupArg, node: nodeArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, group, node }) => run(arg, luckperms.permissionCheck(group, node)),
  );

  server.registerTool(
    "lp_group_permission_set",
    {
      title: "Set a LuckPerms group permission",
      description:
        `${DESTRUCTIVE} changes what everyone in the group may do. Runs \`lp group G permission set NODE true|false [world=W]\`, giving or denying one permission node to the group. Assigning players to groups, ranks, and op is never possible.`,
      inputSchema: {
        server: serverArg,
        group: groupArg,
        node: nodeArg,
        value: z.boolean().describe("true grants the node, false explicitly denies it."),
        world: worldArg,
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, group, node, value, world }) => run(arg, luckperms.permissionSet(group, node, value, world)),
  );

  server.registerTool(
    "lp_group_permission_unset",
    {
      title: "Remove a LuckPerms group permission",
      description: `${DESTRUCTIVE} changes what everyone in the group may do. Runs \`lp group G permission unset NODE [world=W]\`, removing a node set directly on the group.`,
      inputSchema: { server: serverArg, group: groupArg, node: nodeArg, world: worldArg },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, group, node, world }) => run(arg, luckperms.permissionUnset(group, node, world)),
  );

  server.registerTool(
    "lp_group_meta_info",
    {
      title: "Show a LuckPerms group's meta",
      description: "Runs `lp group G meta info`: the group's prefixes, suffixes, and meta values.",
      inputSchema: { server: serverArg, group: groupArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, group }) => run(arg, luckperms.metaInfo(group)),
  );

  const affixArgs = {
    server: serverArg,
    group: groupArg,
    kind: z.enum(["prefix", "suffix"]),
    priority: z.number().int().min(0).max(999999).describe("Higher priority wins when a player has several."),
    world: worldArg,
  };

  server.registerTool(
    "lp_group_meta_set",
    {
      title: "Set a LuckPerms group prefix or suffix",
      description: `${DESTRUCTIVE} changes the chat prefix or suffix everyone in the group shows. Runs \`lp group G meta setprefix|setsuffix PRIORITY VALUE [world=W]\`.`,
      inputSchema: { ...affixArgs, value: z.string().describe('The prefix or suffix, such as "&a[Builder] ": up to 128 characters, no double quotes.') },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, group, kind, priority, value, world }) => run(arg, luckperms.setAffix(group, kind, priority, value, world)),
  );

  server.registerTool(
    "lp_group_meta_unset",
    {
      title: "Remove a LuckPerms group prefix or suffix",
      description: `${DESTRUCTIVE} changes the chat prefix or suffix everyone in the group shows. Runs \`lp group G meta removeprefix|removesuffix PRIORITY [VALUE] [world=W]\`.`,
      inputSchema: { ...affixArgs, value: z.string().optional().describe("Only remove this exact value; omit to remove any at that priority.") },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, group, kind, priority, value, world }) => run(arg, luckperms.removeAffix(group, kind, priority, value, world)),
  );
}
