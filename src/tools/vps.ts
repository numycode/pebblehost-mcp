// The Velocity proxy on the VPS: read its logs, or restart it.
import { runVpsCommand, type VpsConfig } from "../vps.js";
import { DESTRUCTIVE, text, type ToolContext } from "./shared.js";

export function registerVpsTools({ server }: ToolContext, vps: VpsConfig) {
  server.registerTool(
    "velocity_logs",
    {
      title: "Read Velocity proxy logs",
      description:
        "Returns the last 200 lines of the Velocity proxy's container logs on the VPS. IP addresses and long token-like strings are redacted.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => text((await runVpsCommand(vps, "logs")) || "(no log output)"),
  );

  server.registerTool(
    "velocity_restart",
    {
      title: "Restart the Velocity proxy",
      description: `${DESTRUCTIVE} disconnects every player on the network while the proxy restarts. Restarts the Velocity proxy container on the VPS. Ask the user for approval before calling this.`,
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async () => {
      const output = await runVpsCommand(vps, "restart");
      return text(`Velocity restart requested.${output ? `\n${output}` : ""} Check velocity_logs in a few seconds.`);
    },
  );
}
