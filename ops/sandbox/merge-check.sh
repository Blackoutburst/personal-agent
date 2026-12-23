#!/bin/bash
# The merge check (#128, docs/AGENT-REACH.md): copy, install and test one merge result inside one throw-away unit.
# Installed root-owned in /usr/local/lib/cchan-sandbox and started only through `cchan-sandbox-run --merge`:
#   merge-check.sh NONCE COMMIT STEP_SECONDS PREPARE_WORDS [prepare command...] test command...   < bundle of COMMIT
#   merge-check.sh --self-check        only look whether the unit is isolated (the owner's check after setup.sh)
# It looks at its own isolation first and refuses (97) before any merged code runs. Exit: 0 passed, 94 the test command
# failed, 95 the prepare step failed, 96 no usable copy or node, 97 not isolated. Everything else means it did not run.
# On success it prints "merge-check NONCE passed": exit 0 alone is not taken as a pass (src/agent-merge.mjs).
set -u
AGENTS=cchan-agents
OWNER=ubuntu
AGENTS_ROOT=/var/lib/cchan-agents
HOMES=/home
TMP=/tmp
VARTMP=/var/tmp
SHM=/dev/shm
NODE=/usr/local/lib/cchan-sandbox/bin/node

stop() { local code=$1; shift; echo "merge check: $*"; exit "$code"; }
filled() { [ -n "$(ls -A "$1" 2>/dev/null)" ]; }

self_check() {
  local uid other gid
  uid=$(id -u)
  [ "$uid" != 0 ] || stop 97 "not isolated: running as root"
  for other in "$AGENTS" "$OWNER"; do
    [ "$uid" != "$(id -u "$other" 2>/dev/null)" ] || stop 97 "not isolated: running as $other"
  done
  gid=$(getent group "$AGENTS" | cut -d: -f3)
  [ -z "$gid" ] || ! id -G | tr ' ' '\n' | grep -qx "$gid" || stop 97 "not isolated: in the group $AGENTS"
  [ ! -e "$AGENTS_ROOT" ] || stop 97 "not isolated: $AGENTS_ROOT is visible"
  ! filled "$HOMES" || stop 97 "not isolated: $HOMES is visible"
  ! filled "$TMP" || stop 97 "not isolated: $TMP is not empty"
  ! filled "$VARTMP" || stop 97 "not isolated: $VARTMP is not empty"
  [ ! -w "$SHM" ] || stop 97 "not isolated: $SHM is shared with other users"
  [ ! -w / ] || stop 97 "not isolated: / is writable"
  [ "${HOME:-}" = "$TMP/home" ] || stop 97 "not isolated: HOME is ${HOME:-empty}"
  [ "$(command -v node)" = "$NODE" ] && [ ! -w "$NODE" ] || stop 97 "not isolated: node is $(command -v node || echo missing), not the root-owned $NODE"
}

self_check
echo "merge check: isolated as $(id -un 2>/dev/null) (uid $(id -u))"
if [ "${1:-}" = --self-check ]; then node --version || stop 96 "node does not run"; echo "merge check: isolation PASS"; exit 0; fi

[ $# -ge 5 ] || stop 96 "bad arguments"
nonce=$1 commit=$2 seconds=$3 words=$4; shift 4
prepare=("${@:1:words}"); shift "$words"

mkdir -m 0700 "$HOME" || stop 96 "no HOME"
# The same git defaults setup.sh gives the agents' user: tests that commit need an identity.
git config --global user.name "C-chan agents"
git config --global user.email "cchan-agents@blackoutburst.dev"
git config --global init.defaultBranch main
cat > "$TMP/merged.bundle"
git clone --quiet --no-checkout "$TMP/merged.bundle" "$TMP/repo" 2>&1 && cd "$TMP/repo" \
  && git checkout --quiet --detach "$commit" 2>&1 && [ "$(git rev-parse HEAD)" = "$commit" ] || stop 96 "could not make the test copy"
rm -f "$TMP/merged.bundle"

node -e '
let range = ""; try { range = JSON.parse(require("fs").readFileSync("package.json", "utf8")).engines.node || ""; } catch {}
const min = /(?:^|\s)>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(range), have = process.versions.node.split(".").map(Number);
const need = min ? [min[1], min[2] || 0, min[3] || 0].map(Number) : [0, 0, 0];
const i = [0, 1, 2].find(i => have[i] !== need[i]);
if (i !== undefined && have[i] < need[i]) { console.log(`found node ${process.version}, the repository needs ${range} (package.json engines)`); process.exit(1); }
' || stop 96 "the node in $NODE is too old or does not run; the owner runs ops/sandbox/setup.sh again"

if [ ${#prepare[@]} -gt 0 ]; then
  timeout -k 10 "$seconds" "${prepare[@]}" < /dev/null; code=$?
  [ $code = 0 ] || stop 95 "the prepare step exited $code"
fi
timeout -k 10 "$seconds" "$@" < /dev/null; code=$?
case $code in
  0) printf '\nmerge-check %s passed\n' "$nonce" ;; # on a line of its own, also after output without a final newline
  124|137) stop 94 "the test command timed out or was killed (exit $code)" ;;
  *) stop 94 "the test command exited $code" ;;
esac
