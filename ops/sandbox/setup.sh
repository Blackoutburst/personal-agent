#!/bin/bash
# Install or update C-chan's agent sandbox (#71, docs/SANDBOX.md). Idempotent; run as root from a checkout:
#   sudo ops/sandbox/setup.sh
# Creates the cchan-agents user and /var/lib/cchan-agents, installs the slice, the run wrapper, the hardening list,
# the worktree tool, and root-owned copies of node and claude (agents cannot replace their own tools).
# Never copies any credential: the sandbox's Claude login (CLAUDE_CONFIG_DIR=/var/lib/cchan-agents/claude) is made by
# the owner signing in once (#72).
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run as root" >&2; exit 1; }
SRC=$(cd "$(dirname "$0")/../.." && pwd)
U=cchan-agents R=/var/lib/cchan-agents LIB=/usr/local/lib/cchan-sandbox
NODE=${CCHAN_NODE:-/opt/blackoutburst-platform-runtime/node-v24.22.1}
CLAUDE=${CCHAN_CLAUDE:-$(readlink -f /home/ubuntu/.local/bin/claude)}

# $R belongs to the agents, so an agent can put a link to a system folder in place of an entry. Refuse before changing anything.
# A link can still appear after this look, so below root never opens an entry by name without knowing what it got.
for p in $R $R/{home,repos,worktrees,claude,logs,bin}; do
  [ ! -L "$p" ] || { echo "refused: $p is a symbolic link; look who made it and where it points" >&2; exit 1; }
done

getent group $U >/dev/null || groupadd --system $U
id -u $U >/dev/null 2>&1 || useradd --system --gid $U --home-dir $R/home --no-create-home \
  --shell /usr/sbin/nologin --comment "C-chan agent sandbox (#71)" $U
passwd -l $U >/dev/null

install -d -o $U -g $U -m 0750 $R
# As the agents' user: behind a link there is nothing it could change that it could not change anyway.
for d in home repos worktrees claude logs; do runuser -u $U -- install -d -m 0750 $R/$d; done
# bin is root's. Enter it, look where we really are, and work on "." only: swapping the name afterwards changes nothing.
# Once it is root's no agent can add a link in it; -T keeps an older link to a folder from being followed.
mkdir -m 0755 $R/bin 2>/dev/null || true
(
  cd -P $R/bin && [ "$(/bin/pwd -P)" = "$R/bin" ] || { echo "refused: $R/bin is not a folder of its own" >&2; exit 1; }
  chown root:root .
  chmod 0755 .
  install -T -o root -g root -m 0755 "$NODE" ./node
  install -T -o root -g root -m 0755 "$CLAUDE" ./claude
)

install -d -o root -g root -m 0755 $LIB $LIB/src $LIB/ops/sandbox $LIB/bin
# The merge check (#128) has its own node, outside the agents' folder. Its user is made by systemd per check.
install -o root -g root -m 0755 "$NODE" $LIB/bin/node
install -o root -g root -m 0644 "$SRC/ops/sandbox/properties-merge" $LIB/properties-merge
install -o root -g root -m 0755 "$SRC/ops/sandbox/merge-check.sh" $LIB/merge-check.sh
install -o root -g root -m 0644 "$SRC/src/sandbox.mjs" $LIB/src/sandbox.mjs
install -o root -g root -m 0644 "$SRC/ops/sandbox/worktree.mjs" $LIB/ops/sandbox/worktree.mjs
install -o root -g root -m 0644 "$SRC/ops/sandbox/properties" $LIB/properties
install -o root -g root -m 0755 "$SRC/ops/sandbox/verify.sh" $LIB/verify.sh
install -o root -g root -m 0755 "$SRC/ops/sandbox/cchan-sandbox-run" /usr/local/sbin/cchan-sandbox-run
install -o root -g root -m 0644 "$SRC/ops/sandbox/cchan-agents.slice" /etc/systemd/system/cchan-agents.slice
systemctl daemon-reload

# Agents commit under their own name; publishing to GitHub happens outside the sandbox (docs/SANDBOX.md).
gitcfg() { runuser -u $U -- env HOME=$R/home git config --global "$@"; }
gitcfg user.name "C-chan agents"
gitcfg user.email "cchan-agents@blackoutburst.dev"
gitcfg init.defaultBranch main

# The owner account reads results (branches, logs) through the group, without sudo.
id -nG ubuntu | tr ' ' '\n' | grep -qx $U || usermod -aG $U ubuntu
echo "cchan sandbox installed: user $U, root $R, slice cchan-agents.slice"
