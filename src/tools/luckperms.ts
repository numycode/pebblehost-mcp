// LuckPerms group permissions. Each tool builds one fixed command from validated arguments (see
// guard.ts); nothing here can assign a player a rank or op.
import { z } from "zod";
import { luckperms } from "../guard.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

const LOG_TAIL_LINES = 30;

const groupArg = z.string().describe('LuckPerms group name, such as "default" or "builder": 1-36 of a-z, 0-9, _ and -.');
const nodeArg = z.string().describe('Permission node, such as "essentials.home". Wildcards, luckperms.*, group.*, and op nodes are refused.');
const worldArg = z.string().optional().describe("Only in this world (the world=NAME context). Omit for every world.");

export function registerLuckPermsTools({ server, client }: ToolContext) {
  /** Runs one LuckPerms command and returns its console output, or the end of logs/latest.log if none came back. */
  async function run(arg: string | undefined, command: string) {
    const id = client.resolveServer(arg);
    const capture = await client.captureConsole(id, { command, history: false, waitMs: 3000, maxLines: 200 });
    if (capture.lines.length) return text(`> ${command}\n${capture.lines.join("\n")}`);
    const log = await client.readFile(id, "logs/latest.log");
    const tail = log.split("\n").slice(-LOG_TAIL_LINES).join("\n");
    return text(`> ${command}\nNo console output came back; the last ${LOG_TAIL_LINES} lines of logs/latest.log:\n${tail}`);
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
}
