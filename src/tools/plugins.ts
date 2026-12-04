// Plugin updater: only with PEBBLEHOST_ENABLE_PLUGIN_UPDATER, for the plugins in src/plugin-sources.ts.
import { z } from "zod";
import { PluginUpdater } from "../plugin-updater.js";
import { PLUGIN_SOURCES } from "../plugin-sources.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

export function registerPluginUpdaterTools({ server, client }: ToolContext) {
  const updater = new PluginUpdater(client, { minAgeHours: client.pluginMinAgeHours });
  const jars = PLUGIN_SOURCES.map((e) => e.jar).join(", ");

  server.registerTool(
    "plugin_updates_check",
    {
      title: "Check plugin updates",
      description: `Read-only. For each plugin in the pinned source registry (${jars}), reads the installed version from the jar's plugin.yml and finds the newest candidate: a release build for Paper/Bukkit/Spigot/Purpur, declared for the server's Minecraft version (GitHub sources: unverified), at least ${client.pluginMinAgeHours} hours old, newer than installed, with a published hash. Reports why newer builds were skipped and any major update the owner must do. Other plugins are updated by hand.`,
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => text(await updater.check(client.resolveServer(arg))),
  );

  server.registerTool(
    "plugin_update",
    {
      title: "Update registry plugins",
      description: `${DESTRUCTIVE} replaces plugin jars on the live server and can restart it. For each named registry jar, downloads the plugin_updates_check candidate from its pinned source, verifies the published hash, plugin name, version, and hard dependencies, moves the old jar to old-jars/plugins/<jar>.<UTC timestamp>, uploads the new one under the same file name, and verifies it by downloading it again. Refuses major version changes (the owner does those) and anything not in the registry. With restart true and 0 players online, restarts and checks each plugin's enable line, rolling a failed plugin back to its old jar. Otherwise the jars load at the next restart. Never deletes anything.`,
      inputSchema: {
        server: serverArg,
        jars: z.array(z.string().min(1)).min(1).max(PLUGIN_SOURCES.length).describe(`Installed jar file names from the registry, such as "LuckPerms.jar".`),
        restart: z.boolean().describe("Restart after staging, only if 0 players are online. false leaves the jars for the next restart."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, jars: names, restart }) => text(await updater.update(client.resolveServer(arg), names, restart)),
  );
}
