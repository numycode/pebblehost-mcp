import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PebbleHostClient } from "./pebblehost.js";
import { registerBackupTools } from "./tools/backups.js";
import { registerFileTools } from "./tools/files.js";
import { registerScheduleTools } from "./tools/schedules.js";
import { registerServerTools } from "./tools/server.js";
import { registerSettingsTools } from "./tools/settings.js";

export const VERSION = "0.3.0";

/** Builds an MCP server with every PebbleHost tool registered. */
export function createMcpServer(client: PebbleHostClient): McpServer {
  const context = { server: new McpServer({ name: "pebblehost", version: VERSION }), client };
  registerServerTools(context);
  registerFileTools(context);
  registerBackupTools(context);
  registerSettingsTools(context);
  registerScheduleTools(context);
  return context.server;
}
