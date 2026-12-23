#!/bin/bash
# Install or update the login relay's files (#129, docs/AGENT-REACH.md). Run as root by the owner: sudo ops/login-relay/install.sh
# It starts nothing and touches no login. node is copied from the server's own runtime, never from the sandbox's bin/
# (the sandbox user owns the folder above it and could swap it).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
SRC=$(cd "$(dirname "$0")" && pwd) LIB=/usr/local/lib/cchan-login-relay
NODE=${CCHAN_NODE:-/opt/blackoutburst-platform-runtime/node-v24.22.1}
install -d -o root -g root -m 0755 $LIB
install -d -o root -g root -m 0700 /etc/cchan-login-relay
install -o root -g root -m 0755 "$NODE" $LIB/node
install -o root -g root -m 0644 "$SRC/relay.mjs" "$SRC/probe.mjs" $LIB/
install -o root -g root -m 0644 "$SRC/cchan-login-relay.service" /etc/systemd/system/
systemctl daemon-reload
echo "installed in $LIB; not started. Next steps: docs/AGENT-REACH.md, The login relay"
