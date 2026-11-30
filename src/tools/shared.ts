import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { PebbleHostClient } from "../pebblehost.js";

export interface ToolContext {
  server: McpServer;
  client: PebbleHostClient;
}

export const serverArg = z
  .string()
  .optional()
  .describe(
    "Server identifier or UUID. Omit to use the configured server (PEBBLEHOST_SERVER_ID); other servers are refused unless PEBBLEHOST_ALLOW_ALL_SERVERS is set.",
  );

export const pathArg = (what: string) =>
  z
    .string()
    .min(1)
    .describe(`${what}, relative to the server's root directory, such as "server.properties" or "plugins/LuckPerms/config.yml".`);

export const text = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
});

/** Prefix for the descriptions of tools that can lose data or break the server. */
export const DESTRUCTIVE = "DESTRUCTIVE:";
