# C-chan's server actions (#121)

C-chan has no terminal. For routine server work she has a short fixed list of tools instead of a shell. She reads mail,
posts, web pages and Board text, so the design goal is: whatever a text tricks her into, the worst result is one of these
actions with valid input.

| Tool | Input | What it does |
| --- | --- | --- |
| `server_logs` | `service`: `companion` or `runner`; `lines` 1 to 200 | The last log lines of one of two fixed units, secrets removed |
| `server_add_project` | `projectId`: 32 hex characters | Adds one id to `projects` in the runner's `config.json`, restarts the runner |
| `server_add_repo` | `repo`: a name, `[a-z0-9-]` | Adds `"<repo>": "https://github.com/Blackoutburst/<repo>.git"` to the sandbox's `repos.json` |
| `server_install_package` | `name`: an exact package name | Installs one new package from the Ubuntu repositories |
| `server_restart_runner` | nothing | Restarts the agent runner and reports its health |

Every tool except `server_logs` also takes a `requestId`: the same key never runs twice, it shows the result. No tool takes
a command, a path, a URL, a version or a flag. The owner keeps: deleting, credentials, anything reachable from the internet,
new package sources, restarting the companion, and changing this list.

**Left out on purpose:** `server_add_repo` does not write the repo's merge settings (`merge.repos.<repo>` in `config.json`).
They contain a test *command* and turn on pushes to GitHub with the owner's keys. Work and review runs work without them;
merging in the new repo is refused until the owner adds them ([AGENT-RUNNER.md](AGENT-RUNNER.md), "Other repos", step 4).

## The path of a call

1. **Tool** (`src/server-actions-mcp.mjs`): typed schema, checked with `validInput`.
2. **Companion** (`server.mjs`, `/internal/server-actions`): takes only a token made for one turn, which ends with that turn.
   A token is made in two places only: a chat turn of an agent owner (`COMPANION_AGENT_RUNNER_OWNERS`; app or the owner's
   Discord DM), and that companion's own check-in and follow-up wakes. Heartbeat, Board (also runner events), mail,
   calendar, watch and contact wakes, group chats, Minecraft turns, the chat-only token API and other companions get neither
   the tools nor a token.
3. **Runner** (`src/server-actions.mjs`, `POST /server-actions`): checks the input again. For an own wake (marked by the
   companion, never by the model) `ticketId` must be a ticket in a project with an active standing approval, read from the
   runner's own Board snapshot. One action at a time. Writes the log.
4. **Root helper** (`/usr/local/sbin/cchan-server-action`): started as `sudo -n cchan-server-action <word>`. sudoers allows six
   exact command lines without wildcards. The value goes through stdin and is checked again. Python with fixed argument lists,
   no shell, no caller environment.

The helper does as little as root as it can: it reads the journal and runs `apt-get`. The configuration work is done by
`apply.mjs` (root-owned file, never run as root): as `ubuntu` for `config.json`, as `cchan-agents` inside the sandbox for
`repos.json`, because root should not write in folders those accounts control.

Sandbox agents cannot reach any of this: no sudo and `NoNewPrivileges`, and the runner's socket is under `/home`, which is
hidden from them.

## Each action

**Logs.** Up to 200 lines and 48,000 characters. `redact()` removes authorization and cookie lines, values next to names like
token, secret, password or key, known token shapes, key blocks, logins in URLs, and every run of 32 or more letters and
digits. So commit, project and session ids disappear too. It works on patterns: a password in plain prose
("the password is x") is not recognised. The text is marked as untrusted. The log text itself is not stored.

**Add a project.** Refused while an agent, merge, release or deploy is running. The runner starts nothing new meanwhile;
queued runs wait and survive. `apply.mjs` checks again (no `cchan-agent-*` unit, no deploy guard), writes a backup to
`~/.config/cchan-agent-runner/backups/`, checks that the new file equals the old one plus this id, and replaces it by rename.
Then it restarts the runner. Healthy means: a new process that answers on its socket with the project loaded, a working Board
connection if there was one before (one unreadable project stops the whole Board watch), and the same process 10 seconds
later. Otherwise the backup is restored and the runner restarted once more. If someone edited `config.json` in between, their
version stays and the result says so. Adding a project does not approve it. The file is rewritten with 2-space indentation.

**Add a repo.** Backup in `/var/lib/cchan-agents/backups/`, same check, same rename. The sandbox reads `repos.json` on every
use, so there is no restart and nothing to restore. Without a `repos.json`, the built-in list is written along.

**Install a package.** The helper runs `apt-get --simulate` first and refuses if any step removes, upgrades or downgrades
something, comes from a source that is not labelled `Ubuntu`, cannot be read, or if the exact name is not among the new
packages (virtual names and patterns make apt install something else). Then it installs with `--no-remove`, without recommended
packages, in the unit `cchan-server-package`. It does not run `apt-get update`. If a dependency needs a newer version of an
installed package, it is refused; the owner does that one.

The result lists every added package and every new service, socket or timer. What to know:

- **A package's install scripts run as root**, for the package and all its dependencies. They can create users, change files
  anywhere, and enable and start services. The simulation shows the package names, not what the scripts do. Ubuntu's archive is
  the only thing trusted here.
- **A package can open a network port** (a web, mail or database server) and start it at once. The result shows the new
  units afterwards; it does not prevent it. The firewall is the owner's. C-chan is told to report additions.
- apt can change between the simulation and the install only if someone else uses it in the same seconds; `--no-remove` and apt's
  own refusal to downgrade with `-y` still hold then.
- The `Ubuntu` label comes from the source itself. A third-party source the owner configured and that calls itself `Ubuntu`
  would pass.
- needrestart is suspended for these installs, so it does not restart the runner or the companion.

**Restart the runner.** Same refusals, hold and health check as above, through the existing `cchan-deploy restart-runner`
([MANAGER.md](MANAGER.md#server-deploy-after-a-merge-100)). The deploy guard itself is not reused: it waits for a deployed
commit and rolls releases back.

## Log and off switch

Every action and every refusal by the runner is kept (last 500) in `~/personal-agent-data/agent-runner/server-actions.json` with
time, input, origin (chat or own wake), ticket and result. The Ops app shows the last 50 under "Actions serveur" (web; the
Android tab does not show them yet). `agents_status` shows C-chan the last five. The helper also writes to syslog on its own:
`journalctl -t cchan-server-action`.

Off, at once and for all five tools: `sudo touch /etc/cchan-server-actions.off`. On again: `sudo rm /etc/cchan-server-actions.off`.
The helper checks it itself, so it also holds against the runner.

## Install (Blackout, once)

After the review and the merge, from a clean checkout of the reviewed commit. `ops/sandbox/setup.sh` and
`ops/deploy/install.sh` must have run before; the installer checks.

```sh
less ops/server-actions/cchan-server-action      # the part that runs as root
sudo sh ops/server-actions/install.sh
sudo -l | grep cchan-server-action                # the six allowed lines
echo 'not valid;' | sudo -n /usr/local/sbin/cchan-server-action install-package    # {"ok": false, "code": "INVALID", ...}
sudo -n /usr/local/sbin/cchan-server-action logs-runner | tail -3
```

Then release this version (companion and runner). Before the install the tools answer `NOT_INSTALLED`. Run the installer again
after a merge that changes `ops/server-actions/`; the deploy does not do or announce that.

## Remove

```sh
sudo rm /etc/sudoers.d/cchan-server-action /usr/local/sbin/cchan-server-action
sudo rm -r /usr/local/lib/cchan-server-actions
sudo rm -f /etc/cchan-server-actions.off
```

The tools then answer `NOT_INSTALLED`. Backups, the log and installed packages stay.

## Known limits

- The sudoers file adds only these six lines. If `ubuntu` has wider sudo rights on this server, they are not reduced by it:
  code running as `ubuntu` could use them directly. C-chan's turns have no shell, so she cannot.
- `repos.json` lies in a folder the sandbox user owns, so a sandbox agent can already change it without this feature. Pushes
  do not depend on it (`config.merge` does).
- A tool call waits at most four minutes. After that it says the action is still running; the same `requestId` shows the
  result later.
