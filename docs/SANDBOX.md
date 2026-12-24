# C-chan's agent sandbox (#71)

Super agent plan, part 1/7. C-chan dispatches Board work to sub-agents she creates (#73), launched by the runner
(#72). Those agents run here, isolated from the owners' credentials, production services and the other companions'
data. The server is small (8 cores, 16 GB RAM, GTX 1060), so everything they run shares one resource ceiling.

## What it is

- **User** `cchan-agents` (system user, locked password, `nologin` shell, no sudo). The owner account `ubuntu` is in
  its group, so it can read results (branches, logs) without sudo.
- **Root** `/var/lib/cchan-agents` (0750, owned by the sandbox user):
  - `home/`: `HOME` of the helper commands. Agent runs have their own, in their unit's `/tmp` ([#141](AGENT-REACH.md#each-run-starts-clean-141)).
  - `claude/`: the sandbox's own Claude Code login; the rest of the config is new for each run. It is empty until the owner signs in once
    (#72). No owner credential is ever copied in. With the login relay on it holds no login
    ([AGENT-REACH.md](AGENT-REACH.md#the-login-relay-129)).
  - `repos/<repo>.git`: bare clones of the allowed repos over public HTTPS. The allowlist is `repos.json`
    (`{"name": "url"}`) when present, else `personal-agent` and `agent-board`.
  - `runs/<unit>.git`: the Git repository of an active run, deleted when it ends. `worktrees/` is used only by the manual commands below.
  - `logs/`: run logs (#72).
- **Programs** `/usr/local/lib/cchan-sandbox/bin/`: root-owned `node` and `claude`, outside the root above, because agents own that
  folder and could rename what is in it ([AGENT-REACH.md](AGENT-REACH.md#the-programs-of-later-runs-130)).
- **Slice** `cchan-agents.slice`: CPUQuota 400 % (4 of 8 cores), MemoryHigh 5 G, MemoryMax 6 G, TasksMax 1024, for
  all agents together.
- **Hardening** `ops/sandbox/properties` (installed at `/usr/local/lib/cchan-sandbox/properties`), applied to every
  sandbox process:
  - `ProtectHome=yes`: `/home`, `/root` and `/run/user` are empty.
  - `TemporaryFileSystem` over `/var/lib`, `/opt`, `/srv`, `/mnt` and `/media`, with only `/var/lib/cchan-agents`
    bound back. Other services' data (TheScreamer's agent host, agent pool, lead, mail, Postgres, Let's Encrypt,
    Forma, IBKR) does not exist in there.
  - `InaccessiblePaths` for logs, mail, spools, backups, caches and TLS keys.
  - `ProtectSystem=strict`: everything is read-only except the sandbox root.
  - `ProtectProc=invisible`: other users' processes (and their command lines and environments) are hidden.
  - `PrivateTmp`, `PrivateDevices`, `NoNewPrivileges` (no sudo/setuid), no capabilities, `RestrictNamespaces`, and
    the kernel/cgroup/clock protections.
  - Network: allowed (GitHub, npm, the model API).

## Adding a repo

1. Write `/var/lib/cchan-agents/repos.json` with ALL repos (look at the current one first; once it exists it replaces the
   built-in list completely, so an entry you leave out is removed). Write it as the sandbox user, never as root: agents own that
   folder and could put a link there that root would write through. `server_add_repo` ([SERVER-ACTIONS.md](SERVER-ACTIONS.md)) does the same.
   ```sh
   sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- sh -c 'cat > repos.json.new && mv -fT repos.json.new repos.json' <<'EOF'
   {
     "personal-agent": "https://github.com/Blackoutburst/personal-agent.git",
     "agent-board": "https://github.com/Blackoutburst/agent-board.git",
     "uhcos": "https://github.com/Blackoutburst/uhcos.git"
   }
   EOF
   ```
   Public HTTPS URLs only; the sandbox holds no credentials.
2. Clone it: `sudo cchan-sandbox-run -- /usr/local/lib/cchan-sandbox/bin/node /usr/local/lib/cchan-sandbox/ops/sandbox/worktree.mjs sync --repo uhcos` (creates `repos/uhcos.git`; a work launch would also do it).
3. Install the repo's build tools for everyone, as root, since the sandbox user has no sudo and a read-only system. For
   uhcos (network branch): `sudo apt-get install -y build-essential make clang lld xorriso mtools gdisk curl git qemu-system-x86`
   (the reason for each package is in [AGENT-RUNNER.md](AGENT-RUNNER.md), "Other repos"). QEMU runs inside the sandbox
   (no KVM needed: it runs under TCG, slower); `make all` itself does not start it.
   uhcos also needs the separate `unholyc` tool on the sandbox PATH. The sandbox hides `/home` and `/opt`, so install it
   system-wide, not under a home directory: the steps are in AGENT-RUNNER.md, step 5.
4. Set its merge target and `cloneFrom`, the https address for runs, in the runner config (`config.merge.repos.uhcos`): see
   [AGENT-RUNNER.md](AGENT-RUNNER.md), "Other repos".

## How to run something in it

Always go through systemd. The Unix permissions alone are not the boundary: `/home/ubuntu` is traversable (0711),
and other services keep world-readable files.

```sh
sudo cchan-sandbox-run [--cwd DIR] [--max-seconds N] [--unit NAME] -- command args...
```

Each call is its own transient unit inside `cchan-agents.slice`. It gets the hardening above, a working directory
under the sandbox root and a hard deadline (`RuntimeMaxSec`, default 1 h). Stopping the unit kills everything the
command started. stdin, stdout and stderr pass through, and the exit status is the command's.

Worktrees (JSON out, exit 2 on refusal):

```sh
W="sudo cchan-sandbox-run -- /usr/local/lib/cchan-sandbox/bin/node /usr/local/lib/cchan-sandbox/ops/sandbox/worktree.mjs"
$W create --repo personal-agent --agent coder-1 --ticket 72 [--base main]   # fetch, then a new worktree/branch
$W remove --repo personal-agent --agent coder-1 --ticket 72 [--delete-branch]
$W list
$W sync --repo personal-agent
```

A worktree whose branch already exists (a resumed run) checks that branch out again. Removing a worktree discards
uncommitted files but keeps the branch for review, unless `--delete-branch` is passed.

## How the runner (#72) uses it

1. For a launch request (agent X, ticket Y, model Z): the `prepare` step of `ops/agent-runner/run-workspace.sh` makes the run's repository.
2. The run is one unit, `cchan-agent-<run id>`: the `start` step makes HOME, config and checkout in the unit's private `/tmp` and becomes
   `claude -p ...`. The unit's name is its handle: `systemctl is-active` is its status, `systemctl stop` stops it and every child process.
3. When the run ends: confirm the unit is gone, then the `save` step puts the branch in the store and, once the runner recorded it, `remove` deletes the repository; report cleanup to the Board.
4. Publishing: the sandbox holds no GitHub or SSH credentials. The finished branch stays in
   `/var/lib/cchan-agents/repos/<repo>.git`. Review and integration (rebase, tests, push as Blackoutburst) happen
   outside the sandbox, by the reviewer flow (#76) or the server agent.

`cchan-sandbox-run` needs root (systemd-run on the system manager). The companion service runs with
`NoNewPrivileges` and cannot use sudo. The runner therefore runs as its own small service (#72) rather than inside
the companion process.

## Tests and the verification browser in a checkout (#78)

A fresh checkout has no `node_modules`. Run `node ops/sandbox/install-deps.mjs` once: it installs the lock file's pinned
packages into `./node_modules`, so `node --test` passes. The
browser used to operate the app is set up by `node ops/verify/verify.mjs setup`; see [VERIFICATION.md](VERIFICATION.md).

## Install, update and verify

```sh
sudo ops/sandbox/setup.sh                                    # idempotent; also refreshes node/claude/tools
sudo cchan-sandbox-run -- /usr/local/lib/cchan-sandbox/verify.sh
sudo cchan-sandbox-run --merge -- /usr/local/lib/cchan-sandbox/merge-check.sh --self-check   # the merge check's own unit (#128)
```

`--merge` is a second profile (`properties-merge`) for the merge check only, with its own user and no access to
`/var/lib/cchan-agents`: [AGENT-REACH.md](AGENT-REACH.md#the-merge-check-128).

`verify.sh` prints one line per check, never any file content. It checks that the owners' homes and credentials,
other services' data, TLS keys, logs, mail, `/root`, `/etc/shadow` and other users' processes are unreadable. It also
checks that the sandbox can write its root, has no sudo, can run node, claude, git and reach GitHub, and that only root can
replace those programs (#130).

## Known limits

- Loopback services (the companion on 4318, Postgres, Dovecot, game servers) are reachable over TCP. Agents need
  loopback for their own test servers. Each of those services requires its own login.
- World-readable system config under `/etc` (for example Postfix's `main.cf`) stays visible, as on any Linux host.
  Secrets there are root-only and stay unreadable.
- `claude` is a copy of the server's current version. Re-run `setup.sh` to update it (`DISABLE_AUTOUPDATER=1` inside).
  Only the owner can run it. The `opus` alias (Claude Opus 5.6) needs 2.1.354 or later.
