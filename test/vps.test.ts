// VPS tools: config validation, the exact ssh invocation, and log redaction. A stand-in ssh script
// records its arguments; no real host is contacted.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { loadVpsConfig, redactLogs, runVpsCommand, type VpsConfig } from "../src/vps.js";

const env = {
  VPS_SSH_HOST: "vps.example.com",
  VPS_SSH_USER: "ketchupagent",
  VPS_SSH_KEY_FILE: "/run/secrets/vps_key",
  VPS_SSH_KNOWN_HOSTS: "/run/secrets/vps_known_hosts",
};

let dir = "";
let fakeSsh = "";
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "vps-test-"));
  fakeSsh = join(dir, "ssh");
  // Records argv and its environment, prints log-like output, and exits with FAKE_EXIT from a file.
  await writeFile(
    fakeSsh,
    `#!/bin/sh
printf '%s\\n' "$@" > "${dir}/argv"
env > "${dir}/env"
echo "[12:00:01 INFO]: Steve (/203.0.113.7:51234) connected, session eyJhbGciOiJIUzI1NiJ9abcdef0123456789xyz"
echo "[12:00:02 INFO]: backend at [2001:db8::42]:25565 ok"
exit $(cat "${dir}/exit" 2>/dev/null || echo 0)
`,
  );
  await chmod(fakeSsh, 0o755);
});
after(() => rm(dir, { recursive: true, force: true }));

test("VPS tools are off without VPS_SSH_HOST, and a partial or unsafe config is refused", () => {
  assert.equal(loadVpsConfig({}), undefined);
  assert.deepEqual(loadVpsConfig(env), { host: "vps.example.com", user: "ketchupagent", port: 22, keyFile: env.VPS_SSH_KEY_FILE, knownHostsFile: env.VPS_SSH_KNOWN_HOSTS });
  assert.equal(loadVpsConfig({ ...env, VPS_SSH_HOST: "2001:db8::1", VPS_SSH_PORT: "2222" })?.port, 2222);
  for (const bad of [
    { VPS_SSH_HOST: "-oProxyCommand=sh" },
    { VPS_SSH_HOST: "vps example" },
    { VPS_SSH_USER: "" },
    { VPS_SSH_USER: "-l root" },
    { VPS_SSH_KEY_FILE: "" },
    { VPS_SSH_KEY_FILE: "key" },
    { VPS_SSH_KNOWN_HOSTS: "" },
    { VPS_SSH_PORT: "0" },
  ]) {
    assert.throws(() => loadVpsConfig({ ...env, ...bad }), /VPS SSH is not configured/, JSON.stringify(bad));
  }
});

test("ssh gets strict host key checking, the pinned known_hosts, only the key, and exactly the one-word command", async () => {
  const config = loadVpsConfig(env) as VpsConfig;
  for (const command of ["logs", "restart"] as const) {
    await runVpsCommand(config, command, fakeSsh);
    const argv = (await readFile(join(dir, "argv"), "utf8")).trimEnd().split("\n");
    assert.deepEqual(argv.slice(-3), ["--", "vps.example.com", command], "the command is one word after the host");
    const options = argv.filter((_, i) => argv[i - 1] === "-o");
    for (const option of [
      "BatchMode=yes",
      "StrictHostKeyChecking=yes",
      "UserKnownHostsFile=/run/secrets/vps_known_hosts",
      "GlobalKnownHostsFile=/dev/null",
      "IdentitiesOnly=yes",
      "PasswordAuthentication=no",
    ]) {
      assert.ok(options.includes(option), option);
    }
    assert.equal(argv[argv.indexOf("-F") + 1], "/dev/null", "no ssh config file");
    assert.equal(argv[argv.indexOf("-i") + 1], "/run/secrets/vps_key");
    assert.equal(argv[argv.indexOf("-l") + 1], "ketchupagent");
  }
  // The ssh process doesn't inherit this server's secrets.
  process.env.PEBBLEHOST_API_KEY = "fake-secret-key";
  await runVpsCommand(config, "logs", fakeSsh);
  delete process.env.PEBBLEHOST_API_KEY;
  assert.ok(!(await readFile(join(dir, "env"), "utf8")).includes("fake-secret-key"));
  await assert.rejects(runVpsCommand(config, "logs; reboot" as never, fakeSsh), /Unknown VPS command/);
});

test("output comes back redacted, and a failure reports the exit code", async () => {
  const config = loadVpsConfig(env) as VpsConfig;
  const out = await runVpsCommand(config, "logs", fakeSsh);
  assert.equal(out, "[12:00:01 INFO]: Steve (/[ip]:51234) connected, session [redacted]\n[12:00:02 INFO]: backend at [[ip]]:25565 ok");
  await writeFile(join(dir, "exit"), "255");
  await assert.rejects(runVpsCommand(config, "restart", fakeSsh), /VPS restart failed \(exit 255\): .*\[ip\]/);
  await rm(join(dir, "exit"));
});

test("redaction removes IP addresses and long tokens but keeps times, class names, and separators", () => {
  const cases: Array<[string, string]> = [
    ["from 10.0.0.5 and 192.168.1.20:25577", "from [ip] and [ip]:25577"],
    ["v6 2001:0db8:85a3:0000:0000:8a2e:0370:7334 fe80::1%eth0 ::1 end", "v6 [ip] [ip]%eth0 [ip] end"],
    ["[23:59:59 INFO] at 2026-11-30T12:00:01.123Z", "[23:59:59 INFO] at 2026-11-30T12:00:01.123Z"],
    ["uuid 069a79f4-44e9-4726-a5be-fca90e38aaf5 joined", "uuid [redacted] joined"],
    ["key ghp_abcdefghijklmnopqrstuvwxyz0123456789", "key [redacted]"],
    ["---------------------------------------------", "---------------------------------------------"],
    ["at com.velocitypowered.proxy.connection.MinecraftConnection.handle(MinecraftConnection.java:42)", "at com.velocitypowered.proxy.connection.MinecraftConnection.handle(MinecraftConnection.java:42)"],
    ["\u001b[32mgreen\u001b[0m", "green"],
  ];
  for (const [input, expected] of cases) assert.equal(redactLogs(input), expected, input);
});
