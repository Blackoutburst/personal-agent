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
| `server_restart_companion` | `confirmSeconds`: 60 to 600, optional | Restarts C-chan herself with a countdown: without her confirmation the last working state comes back ([SELF-RESTART.md](SELF-RESTART.md)) |

Every tool except `server_logs` also takes a `requestId`: the same key never runs twice, it shows the result. No tool takes
a command, a path, a URL, a version or a flag. The owner keeps: deleting, credentials, anything reachable from the internet,
new package sources, and changing this list.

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
4. **Root helper** (`/usr/local/sbin/cchan-server-action`): started as `sudo -n cchan-server-action <word>`. sudoers allows seven
   exact command lines without wildcards. The value goes through stdin and is checked again. Python with fixed argument lists,
   no shell, no caller environment.

The helper does as little as root as it can: it reads the journal and runs `apt-get`. The configuration work is done by
`apply.mjs` (root-owned file, never run as root): as `ubuntu` for `config.json`, as `cchan-agents` inside the sandbox for
`repos.json`, because root should not write in folders those accounts control.

Sandbox agents cannot reach any of this: no sudo and `NoNewPrivileges`, and the runner's socket is under `/home`, which is
hidden from them.

## Each action

**Logs.** Up to 200 lines and 48,000 characters. `redact()` removes too much rather than too little:

- After a name like token, secret, password, api key, authorization, cookie, credential or bearer, the **rest of the line** goes,
  with or without `=` or `:`. After words that are also ordinary (key, session, auth, signature, pass, pin, hash) it goes when a
  separator follows. So "Board token expired" is shown as "Board token [removed]".
- A value that goes on over the next lines goes too: an open quote or bracket (at most 20 lines), a value that starts on the
  next line, and single words right after a removed value.
- Without a name: known token shapes, key blocks, logins in URLs, values in a URL's query, UUIDs, runs of 32 or more letters and digits
  (20 if they mix both), and long mixed runs, also when the end of a line cuts one in two. Commit, project and session ids
  disappear with them.

It works on patterns. A secret in plain words that neither names it nor looks like one ("I use hunter2") is not recognised, nor
is a value with spaces that is wrapped onto the next line without a quote. The text is marked as untrusted. The log text itself is
not stored.

**Add a project.** Refused while an agent, merge, release or deploy is running. The runner starts nothing new meanwhile;
queued runs wait and survive. `apply.mjs` checks again (no `cchan-agent-*` unit, no deploy guard), writes a backup to
`~/.config/cchan-agent-runner/backups/`, checks that the new file equals the old one plus this id, and replaces it by rename.
Then it restarts the runner. Healthy means: a new process that answers on its socket with the project loaded, a working Board
connection if there was one before, on which the runner can read the new project, and the same process 10 seconds
later. Otherwise the backup is restored and the runner restarted once more. If someone edited `config.json` in between, their
version stays and the result says so. Adding a project does not approve it. The file is rewritten with 2-space indentation.

**Add a repo.** Backup in `/var/lib/cchan-agents/backups/`, same check, same rename. The sandbox reads `repos.json` on every
use, so there is no restart and nothing to restore. Without a `repos.json`, the built-in list is written along.

**Install a package.** The helper starts the unit `cchan-server-package` and returns. In that unit the helper
(as `package-unit`, which sudoers does not allow anyone to call) runs `apt-get --simulate` first and refuses if any step removes, upgrades or downgrades
something, comes from a source that is not labelled `Ubuntu`, cannot be read, or if the exact name is not among the new
packages (virtual names and patterns make apt install something else). Then it installs with `--no-remove`, without recommended
packages. It does not run `apt-get update`. If a dependency needs a newer version of an
installed package, it is refused; the owner does that one.

Nothing connects the unit to the runner, so an install goes on when the runner stops or restarts. The unit writes its result to
`/var/lib/cchan-server-actions/package.json` (root-owned, the last install only) with the id of the runner's record; the runner,
or the one started after it, reads it from there. While the unit runs, every other change is refused with `BUSY`. If the unit is gone
without a result (a reboot, for example), the action ends as `INTERRUPTED` (see [Recovery](#recovery-blackout)).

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

Two files in `~/personal-agent-data/agent-runner/`, both with time, input, origin (chat or own wake), ticket and result:

- `server-actions.json`: every change that reached the helper. Nothing is ever dropped from it, because it is also what makes a
  `requestId` run only once and what says that an action is still running. If it is damaged, all tools answer `LOG_UNREADABLE` until
  the owner has looked at it (see [Recovery](#recovery-blackout)). Removing it makes every old `requestId` usable again.
- `server-actions-reads.json`: log reads and refusals by the runner, the last 500.

The Ops app shows the last 50 of each in one list by time, under "Actions serveur" (web; the Android tab does not show them
yet). `agents_status` shows C-chan the last five of each. The helper also writes to syslog on its own:
`journalctl -t cchan-server-action`.

Off, for all tools: `sudo touch /etc/cchan-server-actions.off`. On again: `sudo rm /etc/cchan-server-actions.off`.
The helper checks it itself, so it also holds against the runner. An install that is already running stops at its last look,
right before `apt-get install` (after the simulation); once `apt-get install` has started, the switch cannot stop it. It also cannot stop a project change or a runner restart whose unit has already started. The
package switch below works the same way. If the helper cannot look a switch up for any reason other than "file not found", it
answers `SWITCH_UNREADABLE` and does nothing.

Off for package installs only: `sudo touch /etc/cchan-server-actions.no-packages` (on again: remove the file).
`server_install_package` then answers `NO_PACKAGES`; the other tools work. The helper checks this too, and running the installer
again keeps it. Taking the line out of the sudoers file is not enough on a server where the runner's account has wider sudo rights.

**Decision (2026-12-23, #135): Blackout wants the helper without package installs, so this switch stays on** until a new decision
from Blackout.

## Install (Blackout, once)

After the review and the merge, from a clean checkout of the reviewed commit. `ops/sandbox/setup.sh` and
`ops/deploy/install.sh` must have run before; the installer checks.

```sh
less ops/server-actions/cchan-server-action      # the parts that run as root
less ops/server-actions/cchan-companion-restart
sudo touch /etc/cchan-server-actions.no-packages  # first, if package installs are not wanted
sudo sh ops/server-actions/install.sh
sudo -l | grep cchan-server-action                # the seven allowed lines
echo 'not valid;' | sudo -n /usr/local/sbin/cchan-server-action install-package    # {"ok": false, "code": "INVALID", ...}
                                                  # with the package switch on, the answer is "NO_PACKAGES" instead
sudo -n /usr/local/sbin/cchan-server-action logs-runner | tail -3
```

Then release this version (companion and runner). Before the install the tools answer `NOT_INSTALLED`. Run the installer again
after a merge that changes `ops/server-actions/`; the deploy does not do or announce that.

## Check on the server (needs root, not covered by the tests)

The tests use fake `systemd-run`, `apt-get` and `systemctl`. With the package switch on (`/etc/cchan-server-actions.no-packages`),
skip the live install check below: the helper refuses every install, so there is nothing to watch. Instead check once that
`echo 'jq' | sudo -n /usr/local/sbin/cchan-server-action install-package` answers `NO_PACKAGES`. Without the switch, after the
install, once: ask C-chan for a small package that is not
installed yet, run `sudo systemctl restart cchan-agent-runner` while it installs, and check that Ops shows the install as done and
`dpkg --audit` prints nothing.

## Recovery (Blackout)

**An install never reports a result.** Look first whether it still runs:

```sh
systemctl status cchan-server-package
sudo tail -n 50 /var/log/apt/term.log                 # what apt and the install scripts printed
```

- **It is still active.** Every other change answers `BUSY` until it ends; there is no time limit. If apt or an install script
  really hangs, `sudo systemctl stop cchan-server-package` ends it. That can cut dpkg off halfway, so do the next step too.
- **It is gone** (after a reboot, or stopped). The runner ends the action as `INTERRUPTED` within seconds, also when it starts
  again later. That only says there is no result: the package can be missing, half installed or complete. Check and repair:

```sh
sudo dpkg --audit                                     # prints nothing when no package is half installed
sudo dpkg --configure -a                              # finishes what was cut off
sudo apt-get check
dpkg -s <package> | grep Status                       # "install ok installed" when it is there
```

  If `dpkg --audit` still prints something, repair that before the next install. If the package is missing, C-chan can ask
  again with a new `requestId`; the old one only shows `INTERRUPTED`. The new services of a cut-off install were not reported:
  look at `systemctl list-unit-files` and `ss -tlnp` yourself.

**The tools answer `LOG_UNREADABLE`.** `server-actions.json` exists but cannot be read, is not a JSON list, or has an
entry in it that is not an action's record. Nothing runs, not even `server_logs`. The runner reads the file only when it starts, so a repair counts after a restart.

```sh
cd ~/personal-agent-data/agent-runner
systemctl is-active cchan-server-package cchan-server-change      # wait until neither is active
ls -l server-actions.json                             # must be readable by ubuntu
python3 -m json.tool server-actions.json > /dev/null  # says where the JSON is damaged
```

1. Wrong owner or mode: `sudo chown ubuntu: server-actions.json && chmod 600 server-actions.json`.
2. Damaged: copy it, then repair the original by hand into a valid list (`[...]`). If `json.tool` finds nothing, look for an entry
   without `id`, `requestId`, `at`, `action`, `input` or `state`. This keeps every `requestId`.
3. Beyond repair: `mv server-actions.json server-actions.json.damaged`. The log then starts empty and every old `requestId` can
   run again, so tell C-chan to check what is already done before she repeats an action.
4. When no agent is running (a restart interrupts them): `sudo systemctl restart cchan-agent-runner`. Ops then shows the actions
   as on.

## Remove

```sh
sudo systemctl disable --now cchan-companion-restart  # not while a restart is in progress: cchan-companion-restart status
sudo rm /usr/local/sbin/cchan-companion-restart /etc/systemd/system/cchan-companion-restart.service
sudo rm -rf /var/lib/cchan-self-restart               # holds copies of configuration files
sudo systemctl daemon-reload
sudo rm /etc/sudoers.d/cchan-server-action /usr/local/sbin/cchan-server-action
sudo rm -r /usr/local/lib/cchan-server-actions
sudo rm -rf /var/lib/cchan-server-actions             # the last install's result
sudo rm -f /etc/cchan-server-actions.off /etc/cchan-server-actions.no-packages
```

Not while an install runs (`systemctl is-active cchan-server-package`). The tools then answer `NOT_INSTALLED`. Backups, the log and installed packages stay.

## Known limits

- The sudoers file adds only these seven lines. If `ubuntu` has wider sudo rights on this server, they are not reduced by it:
  code running as `ubuntu` could use them directly. C-chan's turns have no shell, so she cannot.
- `repos.json` lies in a folder the sandbox user owns, so a sandbox agent can already change it without this feature. Pushes
  do not depend on it (`config.merge` does).
- Log redaction does not see through combining marks (accents that attach to the letter before them). Inside a secret's name
  or inside the secret itself they can hide it, and it then reaches C-chan's log text.
- A tool call waits at most four minutes. After that it says the action is still running; the same `requestId` shows the
  result later.
