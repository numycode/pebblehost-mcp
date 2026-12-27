// Server overview, power, console, and players.
import { z } from "zod";
import type { ServerAttributes } from "../pebblehost.js";
import { checkSendCommand } from "../guard.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

function summarizeServer(s: ServerAttributes) {
  const allocations = s.relationships?.allocations?.data ?? [];
  const main = (allocations.find((a) => a.attributes.is_default) ?? allocations[0])?.attributes;
  return {
    identifier: s.identifier,
    uuid: s.uuid,
    name: s.name,
    game: s.egg_name ?? null,
    address: main ? `${main.ip_alias || main.ip}:${main.port}` : null,
    subdomain: s.subdomain ?? null,
    panel_status: s.status ?? null,
    panel_status_reason: s.status_reason ?? null,
    node: s.node ? { name: s.node.name, location: s.node.location, status_page: s.node.status_link } : null,
  };
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

export function registerServerTools({ server, client }: ToolContext) {
  server.registerTool(
    "list_servers",
    {
      title: "List PebbleHost servers",
      description:
        "Lists the servers this MCP server may manage, with identifiers and addresses. When PEBBLEHOST_SERVER_ID is set, only that server is listed.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => {
      const { data } = await client.listServers();
      const servers = data.map((d) => d.attributes).filter((s) => client.isAllowed(s));
      return text({ servers: servers.map(summarizeServer) });
    },
  );

  server.registerTool(
    "get_server_status",
    {
      title: "Get server status",
      description:
        "Returns whether the server is online (power state offline, starting, running, or stopping), uptime, and CPU, RAM, disk, and network usage against the plan's limits. The panel caches usage for up to 20 seconds.",
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      const [{ attributes: details }, { attributes: stats }] = await Promise.all([
        client.getServer(id),
        client.getResources(id),
      ]);
      const r = stats.resources;
      return text({
        ...summarizeServer(details),
        state: stats.state,
        online: stats.state === "running",
        uptime_seconds: Math.round(r.uptime / 1000),
        cpu_percent: Math.round(r.cpu_absolute * 10) / 10,
        cpu_limit_percent: details.limits?.cpu || null,
        memory_mb: mb(r.memory_bytes),
        memory_limit_mb: details.limits?.memory || null,
        disk_mb: mb(r.disk_bytes),
        disk_limit_mb: details.limits?.disk || null,
        network_rx_mb: mb(r.network_rx_bytes),
        network_tx_mb: mb(r.network_tx_bytes),
      });
    },
  );

  server.registerTool(
    "set_power",
    {
      title: "Start, stop, or restart the server",
      description:
        "Starts, stops, or restarts the server. stop and restart run the normal shutdown, which saves the world. The action runs in the background: check get_server_status or read_console afterwards.",
      inputSchema: { server: serverArg, action: z.enum(["start", "stop", "restart"]) },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, action }) => {
      const id = client.resolveServer(arg);
      client.checkPowerFree(id);
      await client.setPower(id, action);
      return text(`Sent "${action}" to server ${id}.`);
    },
  );

  // Left out with PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS.
  if (!client.destructiveToolsDisabled) server.registerTool(
    "kill_server",
    {
      title: "Force-kill the server process",
      description: `${DESTRUCTIVE} ends the server process immediately without saving. Players lose progress since the last save and worlds or plugin data can be corrupted. Use only when set_power stop has hung.`,
      inputSchema: { server: serverArg },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      client.checkPowerFree(id);
      await client.setPower(id, "kill");
      return text(`Sent "kill" to server ${id}.`);
    },
  );


  server.registerTool(
    "send_command",
    {
      title: "Run a console command",
      description: `${DESTRUCTIVE} runs a command on the live server as the console. Sends one console command (a leading slash is removed) and returns the console output printed after it, with secret values redacted. Refused: anything that assigns ranks or op (every LuckPerms command, op, deop, parent, promote, demote, track, execute, function, sudo; use the lp_* tools for group permissions), and commands that need the owner (stop, restart, reload/rl, ban-ip, pardon-ip, whitelist off, authme password/unregister). Use set_power to start, stop, or restart.`,
      inputSchema: {
        server: serverArg,
        command: z.string().describe('One console command, such as "plugins" or "viaversion list".'),
        wait_seconds: z.number().min(1).max(30).default(3).describe("Seconds to collect output after sending."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, command, wait_seconds }) => {
      const id = client.resolveServer(arg);
      const checked = checkSendCommand(command);
      const { lines, source } = await client.runConsoleCommand(id, checked, {
        waitMs: wait_seconds * 1000,
        maxLines: 500,
        logFallback: true,
      });
      const from = source === "log" ? " (from logs/latest.log)" : "";
      return text(`> ${checked}${from}\n${lines.join("\n") || `(no output within ${wait_seconds} seconds)`}`);
    },
  );

  server.registerTool(
    "read_console",
    {
      title: "Read console output",
      description:
        "Returns the most recent console lines of a running server (the node keeps about the last 150), plus anything printed while listening. For older output or an offline server, read_file logs/latest.log with tail_lines.",
      inputSchema: {
        server: serverArg,
        lines: z.number().int().min(1).max(1000).default(100).describe("Maximum number of lines to return, newest last."),
        wait_seconds: z
          .number()
          .min(0)
          .max(30)
          .default(2)
          .describe("Seconds to listen for history and new output before returning."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, lines, wait_seconds }) => {
      const id = client.resolveServer(arg);
      // Waits for any running console command, so this doesn't show half of its output.
      const capture = await client.withConsoleLock(id, () =>
        client.captureConsole(id, { history: true, waitMs: Math.max(wait_seconds * 1000, 500), maxLines: lines }),
      );
      const header = `Server ${id} state: ${capture.state ?? "unknown"}`;
      if (!capture.lines.length) {
        return text(`${header}\n(no console output${capture.state === "offline" ? "; the server is offline" : ""})`);
      }
      return text(`${header}\n${capture.lines.join("\n")}`);
    },
  );

  server.registerTool(
    "list_players",
    {
      title: "List online players",
      description:
        'Returns the players currently online, by running the Minecraft "list" command and reading its console output. The server must be running.',
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      const { lines } = await client.runConsoleCommand(id, "list", { waitMs: 2000, maxLines: 50 });
      const output = lines.join("\n");
      return text(output || 'The server printed nothing for "list" within 2 seconds. Try read_console.');
    },
  );
}
