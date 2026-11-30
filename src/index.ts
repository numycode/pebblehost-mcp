#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createHttpApp, loadHttpConfig } from "./http.js";
import { loadConfig, PebbleHostClient } from "./pebblehost.js";
import { createMcpServer } from "./server.js";

const transport = (process.env.MCP_TRANSPORT?.trim() || "stdio").toLowerCase();

try {
  const client = new PebbleHostClient(loadConfig());
  if (transport === "http") {
    const config = loadHttpConfig();
    createHttpApp(config, client).listen(config.port, config.host, () => {
      console.error(`PebbleHost MCP listening on http://${config.host}:${config.port}; connector URL ${config.mcpUrl.href}`);
    });
  } else if (transport === "stdio") {
    await createMcpServer(client).connect(new StdioServerTransport());
  } else {
    throw new Error(`MCP_TRANSPORT must be "stdio" or "http", not "${transport}".`);
  }
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
