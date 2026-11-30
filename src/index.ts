#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, PebbleHostClient } from "./pebblehost.js";
import { registerBackupTools } from "./tools/backups.js";
import { registerFileTools } from "./tools/files.js";
import { registerScheduleTools } from "./tools/schedules.js";
import { registerServerTools } from "./tools/server.js";
import { registerSettingsTools } from "./tools/settings.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

const context = {
  server: new McpServer({ name: "pebblehost", version: "0.2.0" }),
  client: new PebbleHostClient(config),
};
registerServerTools(context);
registerFileTools(context);
registerBackupTools(context);
registerSettingsTools(context);
registerScheduleTools(context);

await context.server.connect(new StdioServerTransport());
