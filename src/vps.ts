// SSH to the Velocity VPS. The VPS forces every login of this key to one command script, which
// accepts only "logs" or "restart"; this side sends exactly one of those two words and nothing else.
import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { redactSecrets } from "./guard.js";
import { cleanConsoleLine } from "./pebblehost.js";

export type VpsCommand = "logs" | "restart";

export interface VpsConfig {
  host: string;
  user: string;
  port: number;
  /** Private key file, mounted read-only. */
  keyFile: string;
  /** known_hosts file pinning the VPS's host key. */
  knownHostsFile: string;
}

/** Reads VPS_SSH_* settings. Returns undefined when VPS_SSH_HOST is unset (no VPS tools). */
export function loadVpsConfig(env: NodeJS.ProcessEnv = process.env): VpsConfig | undefined {
  const get = (name: string) => env[name]?.trim() ?? "";
  const host = get("VPS_SSH_HOST");
  if (!host) return undefined;
  const problems: string[] = [];
  const user = get("VPS_SSH_USER");
  const keyFile = get("VPS_SSH_KEY_FILE");
  const knownHostsFile = get("VPS_SSH_KNOWN_HOSTS");
  const port = Number(get("VPS_SSH_PORT") || 22);
  // Values become ssh arguments, so none may look like an option.
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host) && isIP(host) !== 6) problems.push("VPS_SSH_HOST must be a hostname or IP address.");
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(user)) problems.push("VPS_SSH_USER must be a Unix user name, such as ketchupagent.");
  if (!keyFile.startsWith("/")) problems.push("VPS_SSH_KEY_FILE must be the absolute path of the private key file.");
  if (!knownHostsFile.startsWith("/")) problems.push("VPS_SSH_KNOWN_HOSTS must be the absolute path of a known_hosts file.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) problems.push("VPS_SSH_PORT must be a port number.");
  if (problems.length) throw new Error(`VPS SSH is not configured:\n- ${problems.join("\n- ")}`);
  return { host, user, port, keyFile, knownHostsFile };
}

/** The ssh arguments: strict host key checking against the pinned file only, this key only, no config files. */
export function sshArgs(config: VpsConfig, command: VpsCommand): string[] {
  const options = [
    "BatchMode=yes",
    "StrictHostKeyChecking=yes",
    `UserKnownHostsFile=${config.knownHostsFile}`,
    "GlobalKnownHostsFile=/dev/null",
    "UpdateHostKeys=no",
    "IdentitiesOnly=yes",
    "IdentityAgent=none",
    "PasswordAuthentication=no",
    "KbdInteractiveAuthentication=no",
    "ConnectTimeout=10",
    "ServerAliveInterval=10",
    "ServerAliveCountMax=3",
    "LogLevel=ERROR",
  ];
  return [
    "-F", "/dev/null",
    "-T",
    ...options.flatMap((o) => ["-o", o]),
    "-i", config.keyFile,
    "-p", String(config.port),
    "-l", config.user,
    "--",
    config.host,
    command,
  ];
}

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6_CANDIDATE = /(?<![\w:.])[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}(?![\w:])/g;
const TOKEN_LIKE = /[A-Za-z0-9_\-+/=]{32,}/g;

/** Removes ANSI colors, secret key=value values, IP addresses, and long token-like strings (keys, JWT parts, UUIDs) from log text. */
export function redactLogs(text: string): string {
  return text
    .split("\n")
    .map((line) => redactSecrets(cleanConsoleLine(line)))
    .join("\n")
    .replace(IPV4, "[ip]")
    .replace(IPV6_CANDIDATE, (m) => (isIP(m) === 6 ? "[ip]" : m))
    .replace(TOKEN_LIKE, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? "[redacted]" : m));
}

/** Runs "logs" or "restart" on the VPS and returns the redacted output. */
export function runVpsCommand(config: VpsConfig, command: VpsCommand, sshBinary = "ssh"): Promise<string> {
  if (command !== "logs" && command !== "restart") return Promise.reject(new Error(`Unknown VPS command ${String(command)}.`));
  return new Promise((resolve, reject) => {
    execFile(
      sshBinary,
      sshArgs(config, command),
      // Only PATH and HOME: the child never sees this server's secrets.
      { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/" }, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const output = redactLogs(`${stdout}${stderr}`).trim();
        if (error) {
          const reason = error.killed ? "timed out" : `failed (exit ${error.code ?? "?"})`;
          reject(new Error(`VPS ${command} ${reason}${output ? `: ${output.slice(-1000)}` : "."}`));
        } else {
          resolve(output);
        }
      },
    );
  });
}
