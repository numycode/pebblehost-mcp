// The pinned source registry for plugin_updates_check and plugin_update. It lives in the code, not
// on the server, so nothing with file-tool access can change where plugin jars are downloaded from.
// To add a plugin, add an entry here, rebuild, and redeploy (see README, "Plugin updater").

export type PluginSource =
  /** A Modrinth project, by its permanent project ID (not the slug, which the owner can change). */
  | { type: "modrinth"; projectId: string; file?: RegExp }
  /** A Hangar project, by owner and slug; only its PAPER downloads are used. */
  | { type: "hangar"; owner: string; slug: string }
  /** GitHub releases of owner/repo; asset is matched against each release asset's name. */
  | { type: "github"; owner: string; repo: string; asset: RegExp };

export interface PluginSourceEntry {
  /** The installed jar's file name directly in plugins/. The update keeps this exact name. */
  jar: string;
  /** The `name` the jar's plugin.yml (or paper-plugin.yml) must have, before and after the update. */
  name: string;
  /**
   * Exactly one source: the plugin's own official project. For Modrinth, the version's primary file
   * (or its only file) is always the one used; file (optional) must match its name, or the version
   * is skipped. It never selects another file of the version.
   */
  source: PluginSource;
}

// Every source below was checked to be published by the plugin's own author or organization (the
// Modrinth or Hangar project's owner, or the GitHub repository the project links as its source),
// and every name was read from the plugin.yml of a published jar.
export const PLUGIN_SOURCES: readonly PluginSourceEntry[] = [
  { jar: "BanManager.jar", name: "BanManager", source: { type: "github", owner: "BanManagement", repo: "BanManager", asset: /^BanManagerBukkit\.jar$/ } },
  { jar: "BungeeGuard.jar", name: "BungeeGuard", source: { type: "github", owner: "lucko", repo: "BungeeGuard", asset: /^BungeeGuard\.jar$/ } },
  { jar: "CoreProtect.jar", name: "CoreProtect", source: { type: "modrinth", projectId: "Lu3KuzdV" } },
  { jar: "EconomyShopGUI.jar", name: "EconomyShopGUI", source: { type: "modrinth", projectId: "khsXZqla" } },
  // FAWE publishes a Paper and a Bukkit (Spigot-mapped) build of the same version; only the Paper build is used.
  { jar: "FastAsyncWorldEdit.jar", name: "FastAsyncWorldEdit", source: { type: "modrinth", projectId: "z4HZZnLr", file: /^FastAsyncWorldEdit-Paper-[0-9.]+\.jar$/ } },
  // GravesX moved from 4.9.x to 2026.x version numbers; from an installed 4.x, plugin_update refuses
  // that as a major change and the owner updates it once by hand.
  { jar: "GravesX.jar", name: "GravesX", source: { type: "modrinth", projectId: "vCFaodCy", file: /^GravesX-[0-9.]+\.jar$/ } },
  { jar: "grimac-bukkit-2.3.74.jar", name: "GrimAC", source: { type: "modrinth", projectId: "LJNGWSvH", file: /^grimac-bukkit-[0-9.]+\.jar$/ } },
  { jar: "GSit.jar", name: "GSit", source: { type: "modrinth", projectId: "GOHbQGyX" } },
  { jar: "LuckPerms.jar", name: "LuckPerms", source: { type: "modrinth", projectId: "Vebnzrzj", file: /^LuckPerms-Bukkit-[0-9.]+\.jar$/ } },
  { jar: "multiverse-core-5.8.1.jar", name: "Multiverse-Core", source: { type: "modrinth", projectId: "3wmN97b8" } },
  { jar: "multiverse-inventories-5.3.6.jar", name: "Multiverse-Inventories", source: { type: "modrinth", projectId: "qvdtDX3s" } },
  { jar: "multiverse-netherportals-5.1.0.jar", name: "Multiverse-NetherPortals", source: { type: "modrinth", projectId: "vtawPsTo" } },
  { jar: "multiverse-portals-5.3.0.jar", name: "Multiverse-Portals", source: { type: "modrinth", projectId: "8VMk6P0I" } },
  { jar: "OpenInv.jar", name: "OpenInv", source: { type: "modrinth", projectId: "1UlvXbzL", file: /^OpenInv\.jar$/ } },
  { jar: "PacketEvents.jar", name: "packetevents", source: { type: "modrinth", projectId: "HYKaKraK", file: /^packetevents-spigot-[0-9.]+\.jar$/ } },
  { jar: "PlaceholderAPI.jar", name: "PlaceholderAPI", source: { type: "hangar", owner: "HelpChat", slug: "PlaceholderAPI" } },
  { jar: "SimpleClaimSystem-1.13.1.jar", name: "SimpleClaimSystem", source: { type: "modrinth", projectId: "80Ke0mYG" } },
  { jar: "SkinsRestorer.jar", name: "SkinsRestorer", source: { type: "modrinth", projectId: "TsLS8Py5" } },
  // TAB also publishes a build for Paper 1.20.5 to 1.21.4 under the same version; only the main jar is used.
  { jar: "TAB.jar", name: "TAB", source: { type: "modrinth", projectId: "gG7VFbG0", file: /^TAB v[0-9.]+\.jar$/ } },
  // VaultUnlocked keeps Vault's plugin name; its Java 8 build is a separate file and never used.
  { jar: "VaultUnlocked.jar", name: "Vault", source: { type: "modrinth", projectId: "ayRaM8J7", file: /^VaultUnlocked-[0-9.]+\.jar$/ } },
  { jar: "ViaBackwards.jar", name: "ViaBackwards", source: { type: "hangar", owner: "ViaVersion", slug: "ViaBackwards" } },
  { jar: "ViaRewind.jar", name: "ViaRewind", source: { type: "hangar", owner: "ViaVersion", slug: "ViaRewind" } },
  { jar: "ViaVersion.jar", name: "ViaVersion", source: { type: "hangar", owner: "ViaVersion", slug: "ViaVersion" } },
];

/** The registry entry for a jar file name in plugins/, matched exactly. */
export function findPluginSource(jar: string): PluginSourceEntry | undefined {
  return PLUGIN_SOURCES.find((e) => e.jar === jar);
}
