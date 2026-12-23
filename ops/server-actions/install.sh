#!/bin/sh
# One-time install of the server actions helper (#121), run by Blackout from a reviewed checkout:
#   sudo sh ops/server-actions/install.sh
# Needs ops/sandbox/setup.sh (cchan-sandbox-run) and ops/deploy/install.sh (cchan-deploy restart-runner) to have run.
# Copies, owned by root and not writable by anyone else:
#   /usr/local/sbin/cchan-server-action               0755  the root helper
#   /usr/local/lib/cchan-server-actions/apply.mjs     0644  configuration change and restart (runs as ubuntu or cchan-agents)
#   /usr/local/sbin/cchan-companion-restart           0755  the companion's restart with a countdown (docs/SELF-RESTART.md)
#   /etc/systemd/system/cchan-companion-restart.service  0644  its unit, enabled so that it continues after a reboot
#   /etc/sudoers.d/cchan-server-action                0440  checked with visudo -cf before it is put in place
# Re-run it after a merge that changes ops/server-actions/. Remove: docs/SERVER-ACTIONS.md.
set -eu
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
for need in /usr/local/sbin/cchan-sandbox-run /usr/local/sbin/cchan-deploy /usr/local/lib/cchan-sandbox/bin/node /usr/bin/python3; do
  [ -x "$need" ] || { echo "missing: $need" >&2; exit 1; }
done
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
cp "$here/cchan-server-action.sudoers" "$tmp"
visudo -cf "$tmp"
install -d -o root -g root -m 0755 /usr/local/lib/cchan-server-actions
install -o root -g root -m 0644 "$here/apply.mjs" /usr/local/lib/cchan-server-actions/apply.mjs
install -o root -g root -m 0755 "$here/cchan-server-action" /usr/local/sbin/cchan-server-action
install -o root -g root -m 0755 "$here/cchan-companion-restart" /usr/local/sbin/cchan-companion-restart
install -o root -g root -m 0644 "$here/cchan-companion-restart.service" /etc/systemd/system/cchan-companion-restart.service
systemctl daemon-reload
systemctl enable cchan-companion-restart.service
install -o root -g root -m 0440 "$tmp" /etc/sudoers.d/cchan-server-action
echo "installed: /usr/local/sbin/cchan-server-action, /usr/local/lib/cchan-server-actions/, /usr/local/sbin/cchan-companion-restart and its unit, /etc/sudoers.d/cchan-server-action"
