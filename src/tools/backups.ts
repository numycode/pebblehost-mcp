// Backups: list, create, download, restore, delete.
import { z } from "zod";
import type { BackupAttributes } from "../pebblehost.js";
import { DESTRUCTIVE, serverArg, text, type ToolContext } from "./shared.js";

const backupArg = z.string().min(1).describe("Backup UUID (or numeric ID) from list_backups.");

function summarizeBackup(b: BackupAttributes) {
  return {
    uuid: b.uuid,
    id: b.id,
    name: b.name,
    type: b.type ?? null,
    created_at: b.created_at,
    completed: b.completed_at !== null,
    successful: b.is_successful,
    locked: b.is_locked,
    exported: b.is_exported,
    size_mb: Math.round(b.bytes / 1024 / 1024),
    restore_fee: b.restore_fee ?? null,
  };
}

/** PebbleHost can charge for restoring some backups; any value other than empty or zero counts as a fee. */
function hasFee(fee: unknown): boolean {
  return fee !== null && fee !== undefined && fee !== "" && fee !== 0 && fee !== "0" && fee !== false;
}

export function registerBackupTools({ server, client }: ToolContext) {
  server.registerTool(
    "list_backups",
    {
      title: "List backups",
      description:
        "Lists the server's backups (newest information from the panel), with size, whether each is exported for download, and any restore fee, plus backup operations still in progress.",
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      const [backups, inProgress] = await Promise.all([client.listBackups(id), client.backupStatus(id)]);
      return text({ backups: backups.map(summarizeBackup), in_progress: inProgress });
    },
  );

  server.registerTool(
    "create_backup",
    {
      title: "Create a backup",
      description:
        "Starts a backup of the server's files. It runs in the background; check list_backups for progress. The plan's backup limit applies.",
      inputSchema: { server: serverArg },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      await client.createBackup(id);
      return text("Backup started. Call list_backups to follow its progress.");
    },
  );

  server.registerTool(
    "get_backup_download_link",
    {
      title: "Get a backup download link",
      description:
        "Returns a link to download a backup. PebbleHost only serves exported backups: if this one is not exported yet, this starts the export, and you call this tool again once list_backups shows it exported.",
      inputSchema: { server: serverArg, backup: backupArg },
      annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, backup }) => {
      const id = client.resolveServer(arg);
      const url = await client.backupDownloadUrl(id, backup);
      return text(
        url
          ? `Download link for backup ${backup}:\n${url}`
          : `Backup ${backup} was not exported yet, so its export has started. Call this tool again once list_backups shows it exported.`,
      );
    },
  );

  // Left out with PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS.
  if (!client.destructiveToolsDisabled) server.registerTool(
    "restore_backup",
    {
      title: "Restore a backup",
      description: `${DESTRUCTIVE} replaces the server's current files with the backup; changes since the backup are lost, and it can bring back old ops (ops.json) or LuckPerms ranks and permissions from when the backup was taken. Consider create_backup first. If list_backups shows a restore fee, set accept_restore_fee only after the user agrees to pay it.`,
      inputSchema: {
        server: serverArg,
        backup: backupArg,
        accept_restore_fee: z
          .boolean()
          .default(false)
          .describe("Must be true to restore a backup that has a restore fee."),
      },
      annotations: { destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, backup, accept_restore_fee }) => {
      const id = client.resolveServer(arg);
      const found = await client.findBackup(id, backup);
      if (hasFee(found.restore_fee) && !accept_restore_fee) {
        throw new Error(
          `Restoring backup ${backup} has a restore fee (${JSON.stringify(found.restore_fee)}). Ask the user, then call again with accept_restore_fee: true.`,
        );
      }
      client.checkPowerFree(id);
      await client.restoreBackup(id, found.uuid);
      return text(`Restore of backup ${found.name ?? found.uuid} started. Check list_backups and get_server_status.`);
    },
  );

  // Left out with PEBBLEHOST_DISABLE_DESTRUCTIVE_TOOLS.
  if (!client.destructiveToolsDisabled) server.registerTool(
    "delete_backup",
    {
      title: "Delete a backup",
      description: `${DESTRUCTIVE} permanently deletes the backup from PebbleHost's storage; it cannot be restored afterwards.`,
      inputSchema: { server: serverArg, backup: backupArg },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, backup }) => {
      const id = client.resolveServer(arg);
      const found = await client.deleteBackup(id, backup);
      return text(`Deleted backup ${found.name ?? found.uuid}.`);
    },
  );
}
