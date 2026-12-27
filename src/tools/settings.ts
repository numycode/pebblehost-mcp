// Startup settings (jar, version, Java, flags) and server software versions.
import { z } from "zod";
import { isSecretKey, REDACTED } from "../guard.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

export function registerSettingsTools({ server, client }: ToolContext) {
  server.registerTool(
    "get_startup_settings",
    {
      title: "Read startup settings",
      description:
        "Lists the server's startup variables with their current values, allowed options, and validation rules. Depending on the server type these include the server jar file, the Minecraft version, and the Java version or startup flags.",
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      const variables = await client.getStartupVariables(id);
      return text(
        variables.map((v) => ({
          key: v.env_variable,
          name: v.name,
          description: v.description,
          value: isSecretKey(v.env_variable) ? REDACTED : (v.server_value ?? v.default_value),
          default: isSecretKey(v.env_variable) ? REDACTED : v.default_value,
          options: v.dropdown_options?.length ? v.dropdown_options : undefined,
          editable: v.is_editable,
          rules: v.rules,
        })),
      );
    },
  );

  server.registerTool(
    "set_startup_variable",
    {
      title: "Change a startup setting",
      description: `${DESTRUCTIVE} changing the server jar, Minecraft version, or Java version can stop the server from starting or upgrade the world irreversibly; plugins such as EaglercraftXServer and ViaVersion only support some versions. Take a backup first. Sets one startup variable from get_startup_settings; it takes effect on the next restart.`,
      inputSchema: {
        server: serverArg,
        key: z.string().min(1).describe('Variable key from get_startup_settings, such as "JARFILE".'),
        value: z.string().describe("New value; must satisfy the variable's rules and options."),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, key, value }) => {
      const id = client.resolveServer(arg);
      const updated = await client.setStartupVariable(id, key, value);
      return text(`Set ${updated.env_variable ?? key} to ${JSON.stringify(updated.server_value ?? value)}. Restart the server to apply it.`);
    },
  );

  server.registerTool(
    "list_server_versions",
    {
      title: "List installable server software",
      description:
        "Lists the server software PebbleHost can install (such as Paper) and their versions, with the version IDs install_server_version takes.",
      inputSchema: {
        server: serverArg,
        software: z.string().optional().describe('Only show software whose name contains this, such as "paper".'),
        max_versions: z.number().int().min(1).max(500).default(20).describe("Maximum versions to list per software."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, software, max_versions }) => {
      const id = client.resolveServer(arg);
      const projects = (await client.listProjects(id)).filter(
        (p) => !software || p.name.toLowerCase().includes(software.toLowerCase()),
      );
      if (!projects.length) return text(software ? `No server software matching "${software}".` : "No installable server software.");
      return text(
        projects.map((p) => {
          const versions = p.relationships?.versions?.data ?? [];
          return {
            software: p.name,
            id: p.id,
            description: p.description ?? null,
            version_count: versions.length,
            versions: versions.slice(0, max_versions).map((v) => v.attributes),
          };
        }),
      );
    },
  );

  server.registerTool(
    "install_server_version",
    {
      title: "Install server software version",
      description: `${DESTRUCTIVE} replaces the server jar with another software or Minecraft version. Downgrading can corrupt worlds and plugins may stop working. Take a backup and stop the server first. Takes a version ID from list_server_versions.`,
      inputSchema: {
        server: serverArg,
        version_id: z.number().int().describe("Version ID from list_server_versions."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, version_id }) => {
      const id = client.resolveServer(arg);
      client.checkPowerFree(id);
      const result = await client.installProjectVersion(id, version_id);
      return text({ message: `Installing version ${version_id}. Check read_console or get_startup_settings.`, result });
    },
  );
}
