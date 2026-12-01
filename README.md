# pebblehost-mcp

An [MCP](https://modelcontextprotocol.io) server that lets Claude run a Minecraft server hosted on [PebbleHost](https://pebblehost.com): power, status, console, files, backups, startup settings and server versions, players, and schedules. It was built for a Paper server with plugins such as LuckPerms, EaglercraftXServer, and ViaVersion, but works with any PebbleHost game server.

By default every tool acts only on the one server set in `PEBBLEHOST_SERVER_ID`.

## Tools

Tools marked **destructive** start their description with `DESTRUCTIVE:` and say what can be lost, so Claude and MCP clients that ask for approval treat them with care.

### Power and status

| Tool | What it does |
| --- | --- |
| `get_server_status` | Online state (offline, starting, running, stopping), uptime, CPU, RAM, disk, and network usage against the plan's limits. |
| `set_power` | `start`, `stop`, or `restart`. Stop and restart shut down cleanly, saving the world. |
| `kill_server` | **Destructive.** Ends the process without saving. Only for when stop hangs. |
| `list_servers` | Lists the servers the tools may act on (only the configured one unless all servers are allowed). |

### Console and players

| Tool | What it does |
| --- | --- |
| `read_console` | The most recent console lines, up to a `lines` limit (the node keeps about the last 150), plus anything printed while listening. |
| `list_players` | Online players, by running `list` and reading its output. |

For older output, or when the server is offline, use `read_file` on `logs/latest.log` with `tail_lines`.

| Tool | What it does |
| --- | --- |
| `send_command` | **Destructive.** Sends one console command (a leading `/` is removed) and returns the output printed after it, with secret values redacted. Refuses empty or multi-line input, everything the [rank guard](#rank-guard) refuses (except the group-level LuckPerms commands below), and commands that need the owner: `op`, `deop`, `stop`, `restart`, `reload`/`rl`, `ban-ip`, `pardon-ip`, `whitelist off`, and AuthMe `password`/`unregister`. |

Tools that send a console command (`list_players` and the `lp_*` tools) run one at a time per server, and `read_console` waits for a running one, so outputs never mix. Each returns only its own command's output: console lines printed after it was sent, cut at another command's echo; the `lp_*` tools fall back to only the lines `logs/latest.log` gained while the command ran.

### LuckPerms groups

Each tool runs one fixed command built from validated arguments and returns its console output, or the end of `logs/latest.log` if none comes back. The server must be running.

| Tool | Command |
| --- | --- |
| `lp_list_groups` | `lp listgroups` |
| `lp_group_info` | `lp group G info` |
| `lp_group_permissions` | `lp group G permission info` |
| `lp_group_permission_check` | `lp group G permission check NODE` |
| `lp_group_permission_set` | **Destructive.** `lp group G permission set NODE true\|false [world=W]` |
| `lp_group_permission_unset` | **Destructive.** `lp group G permission unset NODE [world=W]` |
| `lp_group_meta_info` | `lp group G meta info` |
| `lp_group_meta_set` | **Destructive.** `lp group G meta setprefix\|setsuffix PRIORITY VALUE [world=W]` |
| `lp_group_meta_unset` | **Destructive.** `lp group G meta removeprefix\|removesuffix PRIORITY [VALUE] [world=W]` |

`send_command` also accepts these `lp`/`luckperms` commands, parsed strictly and rebuilt from validated arguments: `listgroups`, `listtracks`, `track T info`, `search NODE`, and `group G` `info`, `permission info|check|set|unset|settemp|unsettemp`, `meta info|set|unset|setprefix|setsuffix|removeprefix|removesuffix`. Everything else is refused: users, `parent`, track edits, `promote`/`demote`, `creategroup`/`deletegroup`, `setweight`/`rename`/`clone`, `editor`, `import`/`export`, `bulkupdate`, `sync`, `verbose`, `tree`, `networksync`. Temporary permissions last 1 minute to 30 days. Meta keys starting with `weight`, `primarygroup`, `group`, `parent`, `inherit`, `track`, `rank`, or `luckperms` are refused, and meta values are one line of up to 128 characters without double quotes.

Groups must match `^[a-z0-9_-]{1,36}$`, nodes `^[A-Za-z0-9_.:-]{1,120}$`, and worlds `^[A-Za-z0-9_.-]{1,64}$`; `world=` is the only context. `set`, `unset`, `settemp`, and `unsettemp` refuse any node containing `*`, any node starting with `luckperms.`, `group.`, `weight.` (the group's rank weight), or `meta.`, `minecraft.command.op`, and `bukkit.command.op`, for every group.

### Rank guard

Claude can never assign ranks or op:

- `send_command` and `create_schedule` command steps are checked, and any word that is a LuckPerms command (`lp`, `luckperms`, `perm(s)`, `permission(s)`, `lpv`, `lpb`, also as `/lp` or `luckperms:lp`), `op`, `deop`, `parent`, `promote`, `demote`, a track command, or a command that runs other commands (`execute`, `function`, `sudo`) is refused, so a step like `say no permission` is refused too.
- The panel's player op endpoints aren't used.
- File tools refuse to write, edit, move, delete, restore, or download into `ops.json`, `permissions.yml`, or `bukkit.yml` at the root, any `LuckPerms` folder, or any `datapacks` folder (a datapack load function could run `op`). Downloads into the root folder need an explicit `filename`. Archives can't be extracted, since their contents can't be checked first.
- No tool creates or overwrites archives or executable code: names with any of `.zip .tar .gz .tgz .xz .txz .bz2 .tbz2 .zst .7z .rar .war .ear .jar .sh .bash .py .js .mjs .cjs .bat .cmd .ps1 .exe .so .class` as an extension anywhere in the name (so `x.tar.gz` and `x.jar.yml` too) are refused for writing, editing, moving or renaming to, restoring, downloading, and uploading. Names are checked lowercased, percent-decoded, and with trailing dots and spaces removed; control characters (such as a decoded `%00`) are refused.
- To disable or re-enable a plugin, `move_file` can move a plain `NAME.jar` (letters, digits, and version parts like `-5.0.3`; no double extensions), keeping its name, between top-level `plugins/` and `plugins/disabled/` (created if missing) or `old-jars-1.17.1/`. Every other jar move is refused.
- Inside `plugins/`, only config files (`.yml .yaml .json .properties .conf .toml`) can be written, moved in, or restored, and the `plugins` folder itself can't be replaced.
- `upload_file_from_url` always needs a `filename`, so the download can't name itself.
- Plugin jars and archives need `PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES=true` (off by default). It allows `NAME.jar` directly in `plugins/` through `upload_file_from_url` and `upload_local_file`, and turns on `compress_files` (which can only make archives, and not in `plugins/` or a protected folder). A plugin jar runs arbitrary code, which could grant ranks, so leave it off unless you need it.
- Still possible, so watch for it: `restore_backup` brings back older `ops.json` and LuckPerms data; LuckPerms data in an external database is out of the file tools' reach anyway.

### Secrets

- File tools never read, download, change, move, or restore files that may hold secrets: any path with `secret` in a folder or file name (such as `eagler_forwarding.secret`), databases (`.db`, `.sqlite`, `.h2*`), `plugins/LuckPerms/config.yml`, `plugins/AuthMe/config.yml`, and everything in `plugins/BungeeGuard/`. Names are matched case-insensitively after decoding and normalizing the path. `list_files` still shows the names.
- File, console, and log text (`read_file`, `read_console`, `list_players`, the `lp_*` tools, `velocity_logs`) has the value of every `key=value` or `key: value` line redacted when the key contains `secret`, `password`, `passwd`, `token`, `apikey`, `api-key`, `private`, or `credential`, such as `management-server-secret=[redacted]`. `get_startup_settings` hides the values of startup variables with such names.
- `edit_file` matches against the redacted text, so a guessed value always reads as not found. When content read with redactions is written back with `write_file` or `edit_file`, unchanged redacted lines get their real values; a `[redacted]` line that was changed or added is refused, so the placeholder never overwrites a real value. To set a new value, write it out in full.
- Not covered: backups (`get_backup_download_link` gives the whole server, secrets included) and secrets in multi-line values or under other key names.

### Velocity proxy (VPS)

Only when `VPS_SSH_HOST` is set (see [Velocity VPS tools](#velocity-vps-tools)).

| Tool | What it does |
| --- | --- |
| `velocity_logs` | The last 200 lines of the Velocity container's logs, with IP addresses and long token-like strings redacted. |
| `velocity_restart` | **Destructive.** Restarts the Velocity container, disconnecting every player on the network. |

### Files

| Tool | What it does |
| --- | --- |
| `list_files` | Lists a directory with sizes and modification times. |
| `read_file` | Returns a text file (configs, logs); `tail_lines` reads the end of long logs. Output is cut at 100,000 characters. |
| `write_file` | **Destructive** (replaces the whole file). Creates or overwrites a text file. |
| `edit_file` | Replaces exact text in a file. Writes nothing if the text is missing, or appears more than once without `replace_all`. |
| `upload_file_from_url` | **Destructive** (replaces a file with the same name). Has the server download a public http(s) URL into a folder under a given file name. Loopback, private, and link-local addresses are refused. Plugin jars only with `PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES`. |
| `upload_local_file` | **Destructive** (replaces a file with the same name). Uploads a file from the computer running this MCP server. Stdio only: the HTTP transport leaves it out, so a remote client can't read the server's files or environment. Plugin jars only with `PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES`. |
| `get_file_download_link` | One-time browser download link for a file. |
| `create_folder` | Creates a directory. |
| `move_file` | Renames or moves a file or folder. |
| `delete_files` | **Destructive.** Moves files to PebbleHost's trash (restorable for 24 hours), or deletes permanently with `permanent`. |
| `restore_files` | Restores files deleted to the trash. |
| `compress_files` | **Destructive.** Only with `PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES`. Zips files or folders from one folder into an archive in that folder, not in `plugins/`. |

Files that control ranks or op can be read but not changed; see [Rank guard](#rank-guard).

File paths are relative to the server root, such as `server.properties` or `plugins/LuckPerms/config.yml`. Binary files can't be read or written as text; jars and archives can be deleted but not created, moved, or renamed (see [Rank guard](#rank-guard)).

### Backups

| Tool | What it does |
| --- | --- |
| `list_backups` | Backups with size, export state, and restore fee, plus operations in progress. |
| `create_backup` | Starts a backup. |
| `get_backup_download_link` | Download link for a backup. PebbleHost only serves exported backups, so the first call on an unexported backup starts the export; call again once it finishes. |
| `restore_backup` | **Destructive.** Replaces the current files with the backup, which can bring back old ops or LuckPerms data. If PebbleHost lists a restore fee, it refuses unless `accept_restore_fee` is set. |
| `delete_backup` | **Destructive.** Permanently deletes a backup. |

### Server settings and version

| Tool | What it does |
| --- | --- |
| `get_startup_settings` | Startup variables with current values, allowed options, and rules: on Minecraft servers these include the server jar and, where PebbleHost exposes them, version and Java settings. |
| `set_startup_variable` | **Destructive.** Changes one startup variable (such as the jar file or Java version). Takes effect on restart. |
| `list_server_versions` | Server software PebbleHost can install (such as Paper) and their version IDs. |
| `install_server_version` | **Destructive.** Installs another server software or Minecraft version. |

### Schedules

| Tool | What it does |
| --- | --- |
| `list_schedules` | Scheduled tasks with cron timing, state, and steps. |
| `create_schedule` | Creates a schedule with ordered steps (console commands or power actions with delays), such as a daily 4:00 restart with a warning. |
| `delete_schedule` | Deletes a schedule and its steps. |

## What the PebbleHost API does not support

These parts of the requested feature set are missing or limited because PebbleHost's API ([spec](https://api.pebblehost.com/)) does not offer them:

- **Java version as its own setting.** The API has no endpoint to choose the Java runtime or Docker image. Java can only be changed if PebbleHost exposes it as a startup variable on your server; `get_startup_settings` shows whether it does. Otherwise change it in the panel.
- **Online player list.** The API has no documented endpoint for players currently online. Its `/minecraft/players` endpoint lists players who have ever joined, without a documented format, so `list_players` uses the console `list` command instead and needs the server running. The Minecraft query protocol is not used.
- **Console history.** There is no REST endpoint for console output. The console comes from the node's websocket, which keeps only about the last 150 lines and nothing while the server is offline.
- **Backup options.** Creating a backup takes no name, file exclusions, or lock option. Download needs an export step first.
- **Archives.** Compressing runs in the background with no completion signal, so check with `list_files`. The archive name is chosen by PebbleHost. Extracting is left out (see [Rank guard](#rank-guard)).
- **Binary file editing.** Files are read and written as text; other binary files can only be uploaded, moved, or deleted, and jars and archives only deleted unless `PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES` is set.

### Not yet verified against a live server

The tools were tested against a fake panel built from PebbleHost's API spec, and the live panel was checked to answer auth correctly, but not with a real server. Most likely to need adjustment:

- `upload_local_file` passes the destination folder as a `directory` parameter on the signed upload URL, as the Pterodactyl panel does; PebbleHost's spec does not document it.
- `list_server_versions` shows version fields as PebbleHost returns them, since the spec leaves them unspecified.
- `restore_files` passes the files' original paths; the spec does not say exactly how to name trashed files.

## Setup

Requires Node.js 20 or newer.

```sh
git clone https://github.com/numycode/pebblehost-mcp
cd pebblehost-mcp
npm install
npm run build
```

### Get an API key

1. Sign in to the [PebbleHost game panel](https://panel.pebblehost.com).
2. Open your account settings and generate an API key (PebbleHost's API docs: "visit your dashboard and click Generate API token").
3. Copy the key into your MCP client's config (below).

The key acts as your panel account: it can control every server your account can access, beyond what this MCP server does. Keep it out of the repository and out of chat transcripts, and revoke it in the panel if it leaks. If the panel offers an allowed-IPs field for the key, restrict it to the machine that runs this server.

### Configuration

The server reads its settings from environment variables only; nothing is stored in this repository.

| Variable | Required | Description |
| --- | --- | --- |
| `PEBBLEHOST_API_KEY` | Yes | Your panel API key. |
| `PEBBLEHOST_SERVER_ID` | Yes, for everything except `list_servers` | The server the tools act on: its 8-character identifier or UUID. Run `list_servers` once without it to find the identifier. |
| `PEBBLEHOST_ALLOW_ALL_SERVERS` | No | Set to `true` to let tools act on other servers on the account through their `server` argument. Off by default. |
| `PEBBLEHOST_ALLOW_JARS_AND_ARCHIVES` | No | Set to `true` to allow uploading plugin jars (`NAME.jar` directly in `plugins/`) and to turn on `compress_files`. Off by default; see [Rank guard](#rank-guard). |
| `PEBBLEHOST_PANEL_URL` | No | Panel base URL. Defaults to `https://panel.pebblehost.com`. |

`.env.example` lists them. `.env` files are git-ignored, but this server does not load them itself; your MCP client passes the variables.

### Claude Code

```sh
claude mcp add pebblehost \
  -e PEBBLEHOST_API_KEY=your-key \
  -e PEBBLEHOST_SERVER_ID=5f1680e2 \
  -- node /absolute/path/to/pebblehost-mcp/dist/src/index.js
```

`claude mcp add` stores the key in your local Claude Code config (`~/.claude.json` by default), not in a project file. Avoid `--scope project`, which writes `.mcp.json` into the project you may commit.

### Claude Desktop

Add this to `claude_desktop_config.json` (Settings → Developer → Edit Config) and restart Claude Desktop:

```json
{
  "mcpServers": {
    "pebblehost": {
      "command": "node",
      "args": ["/absolute/path/to/pebblehost-mcp/dist/src/index.js"],
      "env": {
        "PEBBLEHOST_API_KEY": "your-key",
        "PEBBLEHOST_SERVER_ID": "5f1680e2"
      }
    }
  }
}
```

## Remote connector for claude.ai (Streamable HTTP)

With `MCP_TRANSPORT=http` the server speaks MCP's Streamable HTTP transport at `/mcp` instead of stdio, so claude.ai (web, Desktop, and mobile) can use it as a custom connector. The PebbleHost API key stays in the server's environment; Claude never sees it.

### How sign-in works

The server is its own OAuth 2.1 authorization server, built for one owner:

- **One pre-configured client.** You choose a client ID and secret and enter both in claude.ai under "Use your own OAuth client". Dynamic client registration is off and public clients (no secret) are refused, so nobody else can register a client.
- **Owner password.** When you click Connect in claude.ai, the server shows a sign-in page that asks for `MCP_OWNER_PASSWORD`. Only then does it issue an authorization code (S256 PKCE required, single use, 5 minutes) to `https://claude.ai/api/mcp/auth_callback`.
- **Tokens.** Access tokens last 1 hour and refresh tokens 30 days. They are HMAC-signed and bound to this server's `/mcp` URL, so they survive restarts. Changing the client secret or the owner password revokes every token.
- **Refresh tokens rotate.** Each works once; presenting a used one revokes every token from that sign-in, so a stolen refresh token stops working as soon as either party uses it again. The record of used refresh tokens is kept in memory, so it is lost on restart.
- **Password guessing is limited** to 10 failed attempts per address per 15 minutes, and 30 failed attempts per hour from all addresses together. While someone is guessing, that cap can also hold you off for up to an hour.
- **Every `/mcp` request needs a valid access token.** Without one the server answers `401` with a `WWW-Authenticate` header pointing at its OAuth metadata, which is how Claude starts sign-in.

### HTTP configuration

These are in addition to the `PEBBLEHOST_*` variables above.

| Variable | Required | Description |
| --- | --- | --- |
| `MCP_TRANSPORT` | Yes | `http`. Defaults to `stdio`. The Docker image sets it. |
| `MCP_PUBLIC_URL` | Yes | Public HTTPS origin, no path, such as `https://mcp.example.com`. The connector URL is this plus `/mcp`. |
| `MCP_OAUTH_CLIENT_ID` | Yes | Any client ID you choose, such as `claude`. |
| `MCP_OAUTH_CLIENT_SECRET` | Yes | At least 32 characters. Generate with `openssl rand -base64 48`. |
| `MCP_OWNER_PASSWORD` | Yes | At least 12 characters; asked for on the sign-in page. Use a long random one. |
| `HOST`, `PORT` | No | Listen address. Default `127.0.0.1:3000`; the Docker image uses `0.0.0.0:3000`. |
| `MCP_TRUST_PROXY` | No | Comma-separated proxies whose `X-Forwarded-For` is trusted for rate limiting: IP addresses, CIDR ranges, or `loopback`. Set it to `cloudflared`'s address, such as `172.30.0.2` in the Docker setup below, or `loopback` when `cloudflared` runs on the same host. Default: trust no proxy. All requests then share the proxy's limits; nothing breaks, but one guesser can hold you off the sign-in page. |

### Run it with Docker behind a Cloudflare Tunnel

These steps are for a Linux machine at home (such as Fedora) with Docker. The tunnel makes an outbound connection to Cloudflare, so no router ports are opened and the container publishes no ports.

1. **Build the image** in a clone of this repository:

   ```sh
   docker build -t pebblehost-mcp .
   ```

2. **Write an env file outside the repository**, readable only by you:

   ```sh
   mkdir -p ~/.config/pebblehost-mcp
   install -m 600 /dev/null ~/.config/pebblehost-mcp/env
   ```

   Then fill it in:

   ```ini
   PEBBLEHOST_API_KEY=...
   PEBBLEHOST_SERVER_ID=...
   MCP_PUBLIC_URL=https://mcp.example.com
   MCP_OAUTH_CLIENT_ID=claude
   MCP_OAUTH_CLIENT_SECRET=...
   MCP_OWNER_PASSWORD=...
   MCP_TRUST_PROXY=172.30.0.2
   # Only for the Velocity tools; see "Velocity VPS tools" below.
   VPS_SSH_HOST=vps.example.com
   VPS_SSH_USER=ketchupagent
   VPS_SSH_KEY_FILE=/run/secrets/vps_key
   VPS_SSH_KNOWN_HOSTS=/run/secrets/vps_known_hosts
   ```

3. **Create the tunnel** in the Cloudflare dashboard (Zero Trust → Networks → Tunnels → Create a tunnel → Cloudflared). Copy its token. Add a public hostname, such as `mcp.example.com`, with service `http://pebblehost-mcp:3000`.

4. **Run the server and `cloudflared` on one Docker network:**

   ```sh
   docker network create --subnet 172.30.0.0/24 mcp
   docker run -d --name pebblehost-mcp --network mcp --restart unless-stopped \
     --read-only --cap-drop ALL --security-opt no-new-privileges \
     --env-file ~/.config/pebblehost-mcp/env \
     -v ~/.config/pebblehost-mcp/vps_key:/run/secrets/vps_key:ro \
     -v ~/.config/pebblehost-mcp/vps_known_hosts:/run/secrets/vps_known_hosts:ro \
     pebblehost-mcp
   docker run -d --name cloudflared --network mcp --ip 172.30.0.2 --restart unless-stopped \
     cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <tunnel-token>
   ```

5. **Check it:** `curl -i https://mcp.example.com/mcp -X POST` should return `401` with a `WWW-Authenticate: Bearer ... resource_metadata=...` header.

Notes:

- Don't put Cloudflare Access, Bot Fight Mode, or a WAF challenge in front of this hostname. Claude connects from Anthropic's servers (`160.79.104.0/21`) and can't pass a browser challenge. The OAuth sign-in protects it instead. If you add WAF rules, allow that range.
- Rate limits use the client IP from `X-Forwarded-For` only when the request comes from an address in `MCP_TRUST_PROXY`. Giving `cloudflared` a fixed IP (`--ip 172.30.0.2` above) lets you trust exactly that container. Pick another subnet if `172.30.0.0/24` is already in use.
- To revoke Claude's access, change `MCP_OAUTH_CLIENT_SECRET` or `MCP_OWNER_PASSWORD` and restart the container.

### Velocity VPS tools

`velocity_logs` and `velocity_restart` SSH to the VPS that runs the `ketchup-velocity-test` Velocity container. The VPS only lets this key run one script, which accepts `logs` or `restart` and nothing else, and the MCP server sends exactly one of those two words. Leave `VPS_SSH_HOST` unset to turn the tools off; then drop the two `-v` lines above.

| Variable | Required | Description |
| --- | --- | --- |
| `VPS_SSH_HOST` | For these tools | VPS hostname or IP address. |
| `VPS_SSH_USER` | With the host | `ketchupagent`. |
| `VPS_SSH_KEY_FILE` | With the host | Private key path inside the container: `/run/secrets/vps_key`. |
| `VPS_SSH_KNOWN_HOSTS` | With the host | known_hosts file pinning the VPS host key: `/run/secrets/vps_known_hosts`. ssh runs with strict host key checking against this file only. |
| `VPS_SSH_PORT` | No | Default 22. |

1. **Make a key** on the machine that runs the container. It runs as the image's `node` user (uid 1000), so the key must belong to uid 1000 and be readable only by it:

   ```sh
   ssh-keygen -t ed25519 -N "" -C pebblehost-mcp -f ~/.config/pebblehost-mcp/vps_key
   sudo chown 1000:1000 ~/.config/pebblehost-mcp/vps_key && chmod 600 ~/.config/pebblehost-mcp/vps_key
   ```

2. **Set up the VPS** (Debian 13) as root with [`scripts/vps-setup.sh`](scripts/vps-setup.sh), giving the public IP this machine connects from and the public key:

   ```sh
   sh vps-setup.sh 203.0.113.10 "$(cat vps_key.pub)"
   ```

   It creates the `ketchupagent` user (no password, not in the `docker` group), installs `/usr/local/bin/ketchup-vps-cmd`, allows exactly `docker logs --tail 200 ketchup-velocity-test` and `docker restart ketchup-velocity-test` through `/etc/sudoers.d/ketchupagent` (checked with `visudo -c`), and writes and prints the `authorized_keys` line `restrict,from="IP",command="/usr/local/bin/ketchup-vps-cmd" <key>`. Run it again to change the IP or key.

3. **Pin the host key.** On the VPS, print its fingerprint with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`. On this machine, run `ssh-keyscan -t ed25519 vps.example.com > ~/.config/pebblehost-mcp/vps_known_hosts` (add `-p PORT` for another port), then check that `ssh-keygen -lf ~/.config/pebblehost-mcp/vps_known_hosts` shows the same fingerprint.

### Add it in claude.ai

1. Open **Settings → Connectors** (for a Team or Enterprise plan, an Owner uses **Organization settings → Connectors**). Click **Add custom connector**.
2. Enter a name and the URL `https://mcp.example.com/mcp`.
3. Under **Advanced** (or the authentication step), choose **Use your own OAuth client** and enter the client ID and client secret from the env file.
4. Click **Add**, then **Connect**. A page from your server asks for the owner password; enter it and click **Approve**. Claude returns to the connector page, connected.

The connector works the same in Claude Desktop and mobile once added. Claude Code can keep using the stdio setup above.

## How it works

PebbleHost's current game panel exposes a Pterodactyl-style Client API at `https://panel.pebblehost.com/api/client`, documented in PebbleHost's OpenAPI spec at [api.pebblehost.com](https://api.pebblehost.com/) ([`api.yaml`](https://api.pebblehost.com/api.yaml)). Requests authenticate with `Authorization: Bearer <API key>`. Each tool maps to endpoints under `/api/client/servers/{server}/`: `resources`, `power`, `command`, `files/*`, `backups/*`, `startup/*`, `projects/*`, and `schedules/*`.

The console uses `GET /websocket`, which returns a short-lived token and the node's console websocket. `read_console`, `list_players`, and the `lp_*` tools connect to it using the [Pterodactyl Wings console protocol](https://docs.pterodactyl.io/v1/api/client-server/get-console-details): send `auth` with the token, then `send logs` for recent history, and collect `console output` events. The connection sends the panel URL as its `Origin`, as the daemon requires.

`edit_file` reads the file, replaces the text locally, and writes the whole file back, so an edit made in the panel between those two calls would be overwritten.

The older PebbleHost knowledge base article about a Multicraft-based "Game Panel API" (`help.pebblehost.com`) is marked deprecated by PebbleHost and does not apply to the current panel.

## Development

```sh
npm test   # builds, then runs the tests against a fake panel and console websocket, the HTTP transport's OAuth flow, the rank guard, and the VPS tools with a stand-in ssh
```
