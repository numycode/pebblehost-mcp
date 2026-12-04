// File manager: browse, read, write, edit, upload, archive, and delete server files.
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { DESTRUCTIVE, pathArg, serverArg, text, type ToolContext } from "./shared.js";

// Large files would flood the conversation; read_file returns at most this many characters.
const MAX_READ_CHARS = 100_000;

// Shown in the descriptions of tools that create files.
const CODE_FILES_NOTE =
  "Archives and executables (.jar, .zip, .tar.gz, .7z, .sh, .py, .js, .exe, and similar) are refused, and only config files (.yml .yaml .json .properties .conf .toml) can go into plugins/.";

const directoryArg = (what: string) =>
  z.string().default("/").describe(`${what}, relative to the server root, such as "plugins". Defaults to "/".`);

export function registerFileTools({ server, client }: ToolContext, { localFiles }: { localFiles: boolean }) {
  server.registerTool(
    "list_files",
    {
      title: "List files",
      description: "Lists the files and folders in a directory of the server, with sizes and modification times.",
      inputSchema: { server: serverArg, directory: directoryArg("Directory to list") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, directory }) => {
      const id = client.resolveServer(arg);
      const entries = await client.listFiles(id, directory);
      entries.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
      if (!entries.length) return text(`${directory} is empty.`);
      const lines = entries.map((e) =>
        e.type === "directory" ? `${e.name}/` : `${e.name}  (${e.size ?? "?"} bytes, modified ${e.modified ?? "?"})`,
      );
      return text(`Contents of ${directory}:\n${lines.join("\n")}`);
    },
  );

  server.registerTool(
    "read_file",
    {
      title: "Read a file",
      description: `Returns the content of a text file such as server.properties, a plugin config, or logs/latest.log. Output is cut at ${MAX_READ_CHARS} characters; use tail_lines for long logs. Binary files (jars, worlds) cannot be read.`,
      inputSchema: {
        server: serverArg,
        path: pathArg("File path"),
        tail_lines: z.number().int().min(1).optional().describe("Return only the last this many lines, for logs."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, path, tail_lines }) => {
      const id = client.resolveServer(arg);
      let content = await client.readFile(id, path);
      if (tail_lines) content = content.split("\n").slice(-tail_lines).join("\n");
      if (content.length > MAX_READ_CHARS) {
        return text(
          `${content.slice(0, MAX_READ_CHARS)}\n\n[Truncated: showing ${MAX_READ_CHARS} of ${content.length} characters. Use tail_lines to read the end.]`,
        );
      }
      return text(content || `(${path} is empty)`);
    },
  );

  server.registerTool(
    "write_file",
    {
      title: "Create or overwrite a file",
      description: `${DESTRUCTIVE} replaces the file's entire content if it exists. Creates or overwrites a text file. To change part of an existing file, use edit_file instead. Files that control ranks or op (ops.json, permissions.yml, bukkit.yml, LuckPerms and datapacks folders) are refused. ${CODE_FILES_NOTE} The server and plugins usually read config changes only after a reload or restart.`,
      inputSchema: {
        server: serverArg,
        path: pathArg("File path"),
        content: z.string().describe("The complete new content of the file."),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, path, content }) => {
      const id = client.resolveServer(arg);
      await client.writeFile(id, path, content);
      return text(`Wrote ${content.length} characters to ${path}.`);
    },
  );

  server.registerTool(
    "edit_file",
    {
      title: "Edit part of a file",
      description:
        `${CODE_FILES_NOTE} ` +
        "Replaces exact text in a text file and saves it. old_text must match the file exactly, including indentation, and must occur once unless replace_all is set; otherwise nothing is written. Read the file first.",
      inputSchema: {
        server: serverArg,
        path: pathArg("File path"),
        old_text: z.string().min(1).describe("Exact text to replace, with enough surrounding lines to be unique."),
        new_text: z.string().describe("Replacement text."),
        replace_all: z.boolean().default(false).describe("Replace every occurrence instead of requiring a single one."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, path, old_text, new_text, replace_all }) => {
      const id = client.resolveServer(arg);
      const count = await client.editFile(id, path, old_text, new_text, replace_all);
      return text(`Replaced ${count} occurrence${count === 1 ? "" : "s"} in ${path}.`);
    },
  );

  server.registerTool(
    "create_folder",
    {
      title: "Create a folder",
      description: "Creates a directory on the server.",
      inputSchema: { server: serverArg, path: pathArg("Folder path") },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, path }) => {
      const id = client.resolveServer(arg);
      await client.createFolder(id, path);
      return text(`Created folder ${path}.`);
    },
  );

  server.registerTool(
    "move_file",
    {
      title: "Rename or move a file",
      description: `Renames or moves a file or folder. Both paths are relative to the server root. The new path follows the same rules as write_file: ${CODE_FILES_NOTE} The one exception: to disable or re-enable a plugin, a plain NAME.jar can move, keeping its name, between plugins/ and plugins/disabled/ (created if missing) or old-jars-1.17.1/; the plugin changes on the next restart. A server jar in the root named paper-*.jar can also move out, keeping its name, to old-jars-1.17.1/ or old-jars/ (created if missing), never overwriting a file there; no jar moves into the root.`,
      inputSchema: { server: serverArg, from: pathArg("Current path"), to: pathArg("New path") },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, from, to }) => {
      const id = client.resolveServer(arg);
      await client.renameFile(id, from, to);
      return text(`Moved ${from} to ${to}.`);
    },
  );

  // Left out with PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS.
  if (!client.destructiveToolsDisabled) server.registerTool(
    "delete_files",
    {
      title: "Delete files or folders",
      description: `${DESTRUCTIVE} deletes files or folders. By default PebbleHost moves them to a trash bin where restore_files can bring them back within 24 hours; permanent skips the trash and cannot be undone.`,
      inputSchema: {
        server: serverArg,
        paths: z.array(z.string().min(1)).min(1).describe("Paths to delete, relative to the server root."),
        permanent: z.boolean().default(false).describe("Delete permanently instead of moving to the trash."),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, paths, permanent }) => {
      const id = client.resolveServer(arg);
      await client.deleteFiles(id, paths, permanent);
      return text(`${permanent ? "Permanently deleted" : "Moved to trash (restorable for 24 hours)"}: ${paths.join(", ")}.`);
    },
  );

  // Left out with PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS.
  if (!client.destructiveToolsDisabled) server.registerTool(
    "restore_files",
    {
      title: "Restore deleted files",
      description: `Restores files or folders that delete_files moved to the trash in the last 24 hours, back to their original paths. ${CODE_FILES_NOTE}`,
      inputSchema: {
        server: serverArg,
        paths: z.array(z.string().min(1)).min(1).describe("Original paths of the deleted files, relative to the server root."),
      },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, paths }) => {
      const id = client.resolveServer(arg);
      await client.restoreFiles(id, paths);
      return text(`Restored: ${paths.join(", ")}.`);
    },
  );

  server.registerTool(
    "upload_file_from_url",
    {
      title: "Upload a file from a URL",
      description: `${DESTRUCTIVE} replaces a file with the same name. Has the server download a file from a public URL into a folder under the given file name. ${
        client.allowsJarsAndArchives
          ? "A plugin jar (NAME.jar) may go directly into plugins/, and runs as code on the next restart; get the user's approval first. "
          : ""
      }${CODE_FILES_NOTE} Returns once the download finishes.`,
      inputSchema: {
        server: serverArg,
        url: z.string().url().describe("Direct download URL of the file."),
        directory: directoryArg("Destination folder"),
        filename: z.string().min(1).describe("File name to save as, such as \"config.yml\"."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, url, directory, filename }) => {
      const id = client.resolveServer(arg);
      await client.pullFile(id, url, directory, filename);
      return text(`Downloaded ${url} into ${directory} as ${filename}.`);
    },
  );

  // Reads any file this process can, so only local (stdio) clients get it.
  if (localFiles) server.registerTool(
    "upload_local_file",
    {
      title: "Upload a file from this computer",
      description: `${DESTRUCTIVE} replaces a file with the same name. Uploads a file from the computer running this MCP server into a folder on the server.${
        client.allowsJarsAndArchives ? " A plugin jar (NAME.jar) may go directly into plugins/; get the user's approval first." : ""
      } ${CODE_FILES_NOTE}`,
      inputSchema: {
        server: serverArg,
        local_path: z.string().min(1).describe("Absolute path of the file on the computer running this MCP server."),
        directory: directoryArg("Destination folder"),
      },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, local_path, directory }) => {
      const id = client.resolveServer(arg);
      const bytes = await readFile(local_path);
      const name = basename(local_path);
      await client.uploadFile(id, name, bytes, directory);
      return text(`Uploaded ${name} (${bytes.length} bytes) to ${directory}.`);
    },
  );

  server.registerTool(
    "get_file_download_link",
    {
      title: "Get a download link for a file",
      description: "Returns a one-time link to download a file from the server in a browser.",
      inputSchema: { server: serverArg, path: pathArg("File path") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg, path }) => {
      const id = client.resolveServer(arg);
      return text(`One-time download link for ${path}:\n${await client.fileDownloadUrl(id, path)}`);
    },
  );

  // It can only make archives, so it needs the same opt-in as plugin jars.
  if (client.allowsJarsAndArchives) server.registerTool(
    "compress_files",
    {
      title: "Zip files into an archive",
      description:
        `${DESTRUCTIVE} creates an archive file, which could replace one with the same name. Compresses files or folders into an archive created in the same folder. All paths must be in one folder, not in plugins/. Runs in the background; call list_files on that folder to see the archive when it finishes.`,
      inputSchema: {
        server: serverArg,
        paths: z.array(z.string().min(1)).min(1).describe("Files or folders to include, all in the same folder."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, paths }) => {
      const id = client.resolveServer(arg);
      const result = await client.compressFiles(id, paths);
      return text(`Compression started for ${paths.join(", ")}.${result ? `\n${result}` : ""}`);
    },
  );
}
