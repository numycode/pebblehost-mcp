// Secret-safe plugin config reading and editing, for the files in config-policy.ts only.
import { z } from "zod";
import { CONFIG_POLICIES } from "../config-policy.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

const MAX_CHARS = 100_000;
const supported = CONFIG_POLICIES.map((p) => p.path).join(", ");
const configPathArg = z.string().min(1).describe(`Config file path. Supported: ${supported}.`);
const keyArg = z.string().min(1).max(500);

export function registerConfigTools({ server, client }: ToolContext) {
  server.registerTool(
    "config_get",
    {
      title: "Read a plugin config with secrets masked",
      description: `Returns a supported plugin config (${supported}) as YAML, the whole file or the section at key, with every secret value (passwords, keys, licence keys, client IDs, user names, mail accounts and addresses) replaced by [redacted]. Use this instead of read_file for these configs, which read_file refuses.`,
      inputSchema: {
        server: serverArg,
        path: configPathArg,
        key: keyArg.optional().describe('Dotted key of a section or value, such as "settings.sessions". Omit for the whole file.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, path, key }) => {
      const id = client.resolveServer(arg);
      const { path: real, yaml } = await client.configGet(id, path, key);
      const body = yaml.length > MAX_CHARS ? `${yaml.slice(0, MAX_CHARS)}\n[Truncated: pass key to read one section.]` : yaml;
      return text(`# ${real}${key ? ` at ${key}` : ""} (secrets redacted)\n${body}`);
    },
  );

  server.registerTool(
    "config_set",
    {
      title: "Change one value in a plugin config",
      description: `${DESTRUCTIVE} changes a live plugin config. Sets one existing value in a supported config (${supported}). value is JSON of the same type as the current value: true/false, a number, a one-line string, or an array of one scalar type, which replaces the whole list. Only allowlisted sections are writable; secret values, new keys, and whole sections are refused. The original file is snapshotted first; the result has old_value and new_value, so undo is another config_set. The plugin reads the change only after a reload, such as send_command "authme reload".`,
      inputSchema: {
        server: serverArg,
        path: configPathArg,
        key: keyArg.describe('Dotted key of an existing value, such as "settings.sessions.enabled".'),
        value: z.string().min(1).max(20_000).describe('The new value as JSON, such as true, 5, "\\"Lobby\\"", or "[\\"/login\\", \\"/register\\"]".'),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, path, key, value }) => {
      const id = client.resolveServer(arg);
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        throw new Error('value must be JSON, such as true, 5, "\\"text\\"", or ["a", "b"].');
      }
      const result = await client.configSet(id, path, key, parsed);
      return text({ ...result, note: "Saved. The plugin reads it after a reload, such as send_command \"authme reload\"." });
    },
  );
}
