import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PebbleHostClient } from "./pebblehost.js";
import { registerBackupTools } from "./tools/backups.js";
import { registerConfigTools } from "./tools/config.js";
import { registerFileTools } from "./tools/files.js";
import { registerLuckPermsTools } from "./tools/luckperms.js";
import { registerModUpdaterTools } from "./tools/mods.js";
import { registerPluginUpdaterTools } from "./tools/plugins.js";
import { registerScheduleTools } from "./tools/schedules.js";
import { registerServerTools } from "./tools/server.js";
import { registerSettingsTools } from "./tools/settings.js";
import { registerVpsTools } from "./tools/vps.js";
import type { VpsConfig } from "./vps.js";

export const VERSION = "0.3.0";

export interface McpServerOptions {
  /** Register upload_local_file, which reads files on this machine. Off for remote (HTTP) clients. */
  localFiles?: boolean;
  /** SSH settings for the Velocity VPS; registers velocity_logs and velocity_restart when set. */
  vps?: VpsConfig;
}

/** Builds an MCP server with every PebbleHost tool registered. */
export function createMcpServer(client: PebbleHostClient, { localFiles = true, vps }: McpServerOptions = {}): McpServer {
  const context = { server: new McpServer({ name: "pebblehost", version: VERSION }), client };
  registerServerTools(context);
  registerFileTools(context, { localFiles });
  registerConfigTools(context);
  registerBackupTools(context);
  registerSettingsTools(context);
  registerScheduleTools(context);
  registerLuckPermsTools(context);
  // Only with PEBBLEHOST_ENABLE_PLUGIN_UPDATER.
  if (client.pluginUpdaterEnabled) registerPluginUpdaterTools(context);
  // Only with PEBBLEHOST_ENABLE_MOD_UPDATER.
  if (client.modUpdaterEnabled) registerModUpdaterTools(context);
  if (vps) registerVpsTools(context, vps);
  return context.server;
}
