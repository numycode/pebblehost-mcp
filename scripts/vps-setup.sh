#!/bin/sh
# Sets up the restricted SSH account the PebbleHost MCP server uses to read the logs of, or
# restart, the ketchup-velocity-test container. Run as root on Debian 13:
#
#   sh vps-setup.sh <source-ip> '<ssh public key>'
#
# <source-ip> is the address the MCP server connects from (an IP or CIDR range); <ssh public key>
# is the one line of its .pub file. Safe to run again, for example to change the key or address.
# Touches only the ketchupagent user, /usr/local/bin/ketchup-vps-cmd, and /etc/sudoers.d/ketchupagent.
set -eu

AGENT=ketchupagent
CONTAINER=ketchup-velocity-test
CMD=/usr/local/bin/ketchup-vps-cmd
SUDOERS=/etc/sudoers.d/ketchupagent
DOCKER=/usr/bin/docker

die() {
  echo "vps-setup: $*" >&2
  exit 1
}

[ "$#" -eq 2 ] || die "usage: $0 <source-ip> '<ssh public key>'"
[ "$(id -u)" -eq 0 ] || die "run this as root"
SOURCE_IP=$1
PUBKEY=$2

# The address goes inside from="..." and the key after the options, so both are checked strictly.
printf '%s' "$SOURCE_IP" | grep -Eq '^([0-9]{1,3}\.){3}[0-9]{1,3}(/[0-9]{1,2})?$|^[0-9A-Fa-f:]*:[0-9A-Fa-f:]*(/[0-9]{1,3})?$' ||
  die "source IP must be an IPv4 or IPv6 address or CIDR range, not '$SOURCE_IP'"
printf '%s' "$PUBKEY" | grep -Eq '^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]+={0,3}( [^"]*)?$' ||
  die "the public key must be one line such as 'ssh-ed25519 AAAA... comment'"
[ "$(printf '%s' "$PUBKEY" | wc -l)" -eq 0 ] || die "the public key must be a single line"

command -v visudo >/dev/null 2>&1 || {
  echo "Installing sudo..."
  apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq sudo >/dev/null
}
[ -x "$DOCKER" ] || echo "vps-setup: warning: $DOCKER not found; the commands will fail until Docker is installed" >&2

# 1. The user: no password login, a normal shell (sshd runs the forced command through it), not in docker.
if ! id "$AGENT" >/dev/null 2>&1; then
  useradd --create-home --shell /bin/sh --comment "PebbleHost MCP Velocity agent" "$AGENT"
  echo "Created user $AGENT."
fi
# "*" means no password can ever match. Not "!": sshd treats that as locked when UsePAM is off.
usermod -p '*' "$AGENT"
if id -nG "$AGENT" | tr ' ' '\n' | grep -qx docker; then
  gpasswd -d "$AGENT" docker >/dev/null
  echo "Removed $AGENT from the docker group."
fi

# 2. The forced command: only "logs" or "restart", each one fixed sudo command.
TMP=$(mktemp)
trap 'rm -f "$TMP"' EXIT
cat >"$TMP" <<EOF
#!/bin/sh
# Installed by vps-setup.sh. sshd runs this for every login of the MCP server's key
# (command="..." in authorized_keys); SSH_ORIGINAL_COMMAND is what the client asked to run.
case "\${SSH_ORIGINAL_COMMAND-}" in
  logs) exec sudo -n $DOCKER logs --tail 200 $CONTAINER 2>&1 ;;
  restart) exec sudo -n $DOCKER restart $CONTAINER ;;
  *)
    echo "ketchup-vps-cmd: only 'logs' or 'restart' are allowed" >&2
    exit 1
    ;;
esac
EOF
install -m 0755 -o root -g root "$TMP" "$CMD"
echo "Installed $CMD."

# 3. sudo: exactly those two commands, as root, without a password. Checked before it goes live.
cat >"$TMP" <<EOF
# Installed by vps-setup.sh: $AGENT may run exactly these two commands.
$AGENT ALL=(root) NOPASSWD: $DOCKER logs --tail 200 $CONTAINER, $DOCKER restart $CONTAINER
EOF
visudo -cqf "$TMP" || die "the sudoers rule failed visudo -c; nothing was installed"
install -m 0440 -o root -g root "$TMP" "$SUDOERS"
visudo -cq || die "visudo -c fails with $SUDOERS installed; check /etc/sudoers"
echo "Installed $SUDOERS."

# 4. authorized_keys: only this key, only from this address, only the forced command.
LINE="restrict,from=\"$SOURCE_IP\",command=\"$CMD\" $PUBKEY"
HOME_DIR=$(getent passwd "$AGENT" | cut -d: -f6)
install -d -m 0700 -o "$AGENT" -g "$AGENT" "$HOME_DIR/.ssh"
printf '%s\n' "$LINE" >"$TMP"
install -m 0600 -o "$AGENT" -g "$AGENT" "$TMP" "$HOME_DIR/.ssh/authorized_keys"
echo "Wrote $HOME_DIR/.ssh/authorized_keys with this line:"
echo
echo "$LINE"
