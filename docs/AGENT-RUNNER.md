# C-chan's agent runner (#72) and roster (#73)

Super agent plan, part 2/7. C-chan launches sub-agents on Board tickets: "agent X on ticket Y with model Z". Each
run works the ticket headless in the sandbox from #71 ([SANDBOX.md](SANDBOX.md)). The runner enforces the limits,
reports to the Board and confirms cleanup.

## Pieces

| Piece | File | Runs as |
| --- | --- | --- |
| Runner service | `ops/agent-runner/runner-service.mjs`, unit `cchan-agent-runner.service` | `ubuntu` (needs `sudo cchan-sandbox-run`) |
| Run lifecycle, limits | `src/agent-runner.mjs` | in the runner |
| Agent roster (agents, teams, policy) | `src/agent-roster.mjs`, state `~/personal-agent-data/agent-runner/roster.json` | in the runner |
| Providers | `src/agent-providers.mjs` | in the runner |
| Sandbox operations | `src/agent-sandbox-ops.mjs` | in the runner, through `sudo cchan-sandbox-run` |
| Board reporting and watch | `src/agent-runner-board.mjs` | in the runner, with its own Board worker identity |
| C-chan's tools and wakes | `src/agent-runner-client.mjs`, `agents_*` tools in `src/scheduler-mcp.mjs` | in the companion |

The runner is its own service because the companion runs with `NoNewPrivileges` and cannot use sudo. It listens
only on a Unix socket, `~/personal-agent-data/agent-runner/runner.sock` (0600). The companion can reach it. Sandboxed
agents cannot see it, because `ProtectHome` hides `/home`.

## A run

1. **Launch.** C-chan calls `agents_launch` with `agent`, `ticketId`, `repo`, `model` (`haiku`, `sonnet`, `opus` or
   `fable`), optional `instructions`, `base`, `maxTurns`, `maxMinutes` and a `requestId`. A retry with the same
   `requestId` returns the same run. One run at a time per ticket and per agent name. Extra launches wait in a FIFO
   queue.
2. **Claim.** The runner reads the ticket and refuses projects outside its config. Then it claims the ticket with its
   own Board identity.
3. **Workspace.** It makes a new Git repository for this run (`runs/<unit>.git`) on branch `agent/<agent>/t<number>`. An existing
   branch is resumed at the head the runner recorded for it, and refused or set aside otherwise
   ([which branch a run may continue](AGENT-REACH.md#which-branch-a-run-may-continue)). The recorded head also covers a commit that another
   run, active at the same moment, put on this branch; `maxConcurrent: 1` closes that
   ([why](AGENT-REACH.md#every-route-that-was-open)). HOME, the Claude config and the checkout (`/tmp/<agent>-t<number>`) are made in the unit's private `/tmp`
   ([AGENT-REACH.md](AGENT-REACH.md#each-run-starts-clean-141)).
4. **Runtime execution.** `reserve_execution` and `start_execution` record the run on the Board, which then shows
   capacity and heartbeats. If the Board refuses this (the profile has no Runtime grant), the run continues with lease
   renewals and thread posts, and `run.board.executionError` says why.
5. **Agent.** The runner starts `claude -p --model <id> --max-turns N` as unit `cchan-agent-<run id>` with
   `--max-seconds` (the deadline, as systemd's `RuntimeMaxSec`). The agent gets no MCP servers and no Board access.
   Its prompt is the ticket (description, acceptance criteria) plus C-chan's instructions. It works, tests and commits
   on its branch. Its final message ends with `OUTCOME:` / `EVIDENCE:`, or `BLOCKED:` with one question.
6. **Heartbeats.** Every minute the runner sends `heartbeat_execution`; if the Board says `should_stop`, the run is
   stopped. Every fifth minute it sends `renew_ticket` with a progress line (turn count). If the claim is lost, the
   run stops.
7. **Cleanup.** When the process ends: check the unit is gone (stop it if not), save the branch in the store (`repos/<repo>.git`) and read it back, record its head,
   delete the run's repository, count the commits. A branch that cannot be saved is `NOT_SAVED`, `GONE` or `LINK` in the log, `WORK NOT SAVED` on the ticket thread, and cleanup is not confirmed; no new run should start on that ticket before the owner [saved it](AGENT-REACH.md#work-that-was-not-saved). Cleanup is *confirmed* only when the unit, that repository and the
   unit's `/tmp` are gone.
   `finish_execution` reports `cleanup_confirmed` to the Board accordingly.
8. **Board result.**
   - Success: the ticket goes to **review** with the agent's outcome and evidence, plus the runner's summary (model,
     turns, minutes, branch @ head, commits, cleanup). There is no `git fetch` line: git in the store would run what an agent planted there. A
     review run gets the branch by itself; to get it out by hand, see [the store by hand](AGENT-REACH.md#the-store-by-hand).
   - Blocked: a **Needs-you** question goes to the owner.
   - Failure, timeout or stop: the ticket goes back to **todo** with the reason, and the claim is released.
   - Every step is also posted on the ticket's thread.

Run states: `queued`, `preparing`, `running`, `stopping`, then `succeeded`, `blocked`, `failed` (`errorCode`
`MAX_TURNS`, `USAGE_LIMIT`, `RATE_LIMITED`, `NOT_SIGNED_IN`, `PROVIDER_ERROR`, `WORKSPACE` (its folders were not new or not private), `BRANCH_CHANGED`, `BRANCH_GONE`, `NOT_RECORDED` (its branch is not as the runner recorded it), `STORE_DAMAGED` (a link, an unreadable or a damaged file in the branch store, [what to do](AGENT-REACH.md#steps-for-the-owner-141)), `RUNNER_ERROR`), `timeout`, `stopped`,
`cancelled` or `interrupted`.

`USAGE_LIMIT` (the subscription quota is used up) and `RATE_LIMITED` (a transient API rate limit or overload, such as
429 or 529) are not code failures. The run carries `retryAt` when the provider said when the quota resets. The
`run.ended` event carries `errorCode` and `retryAt`, and C-chan's wake says to pause and relaunch after that time
instead of treating it as the agent's fault. The Board execution ends with `quota_or_rate_limit`. After a runner restart, a run that was mid-flight has lost its output pipe. The runner stops its unit,
cleans up and reports it `interrupted`. Committed work stays on the branch, and C-chan may relaunch the run, which
resumes the branch.

## Roster (#73)

C-chan does not have one static agent. She keeps a roster of the agents she needs, and every launch must name one of
them. The runner stores the roster and enforces it.

| Field | Meaning |
| --- | --- |
| `name` | `coder-1`, `rev-1`, ...; also the branch name `agent/<name>/t<number>` |
| `role` | `coder` (actions `work` + `commit`), `reviewer` (action `review`) or `merger` (action `merge`, #85) |
| `kind` | `standing` (kept; can be in one team) or `task` (one `ticketId`; archived when that ticket is done) |
| `model` | `haiku`, `sonnet`, `opus` or `fable`. A launch runs on this model. To escalate a stuck ticket, give its agent a bigger model. |
| `actions` | `work` (claim, then move to review), `commit` (edit and commit), `review` (review another branch), `merge` (land an accepted branch on main, #85) |
| `repos` | the sandbox repos it may work in (`[]` = any) |
| `skills`, `instructions` | short rules and standing instructions added to its prompt (hard limits from #74 are refused here too) |
| `maxTurns`, `maxMinutes` | its own limits, never above the runner's |
| `status` | `active`, `paused` (launches refused) or `archived` |

Teams group standing agents, for example `web-team` with three Haiku coders and one Opus reviewer. Every agent and
team has a `version`, and an update must give the version it read.

**Enforced at launch.** The agent must exist and be active. The mode (`work`, `review` or `merge`) must be one of its actions,
the repo one of its repos, and a task agent's ticket its own ticket. A `model` passed with the launch must match the
agent's model. A plain launch with an unknown name and a model still works: it creates a per-task coder for that
ticket (`createdBy: launch`).

**Enforced after the run.** An agent without `commit` runs with no file-editing tools (`--disallowedTools
Edit,MultiEdit,Write,NotebookEdit`). Its Bash can still write files, so the runner also checks the branch when the run
ends. A no-commit work run must leave no commits, and a review run must leave the reviewed head unchanged. Otherwise
the run fails with `POLICY`, whatever the agent reported.

**Review runs.** `agents_launch` with `mode: review` and a reviewer agent:

- The runner reads the ticket but does not claim it, so the ticket stays in review.
- The reviewer's workspace starts at `reviewBranch` (default: the last successful work branch on the ticket).
- The reviewer reads the diff, runs the tests and checks each acceptance criterion. It ends with `VERDICT: approve |
  changes_requested`, `FINDINGS:` and `EVIDENCE:`. Without a verdict, the run fails with `NO_VERDICT`.

  See "How a report is read" below for how the runner reads it.

- The report is posted on the ticket's thread, and the ticket is not changed. The `run.ended` event carries `mode` and
  `verdict`. C-chan accepts the work or returns it (#76), based on that independent report, never on the author's "done".

**How a report is read (#149).** `parseReport` in `src/agent-runner.mjs` follows these rules and no others. Change both together.

1. **The whole message is read** (very long ones: rule 7). A header is `VERDICT:`, `FINDINGS:`, `EVIDENCE:`, `OUTCOME:` or `BLOCKED:` in capitals at the start of a
   line. The first header of each name in the report starts that field, in any order. Every other header is text of the field it stands in.
2. **The last report counts.** A new report starts at a `VERDICT:` (coder: `OUTCOME:`) line that comes after an `EVIDENCE:` and has its
   own `FINDINGS:` (coder: `EVIDENCE:`) after it.
3. **Fences.** A header outside code fences goes before one inside. If a name only appears inside a fence, that one counts, so a report in a
   fence is read like any other. A fence that is never closed is not a fence.
4. **Verdict.** A review is an approval only if every verdict in the whole message is a plain `approve` or `approved`, alone on the rest
   of its line. A verdict is the word VERDICT with a colon after it, in any case and markup, anywhere: quoted, in a fence, inside a
   sentence. The word alone on its line, or directly followed by a refusal, counts too. If nothing follows it, the next line with text
   is its value. Everything else, also `approve with nits` and `approve | changes_requested`, makes the review `changes_requested`.
   Without any plain `VERDICT:` line that names a verdict, the run fails with `NO_VERDICT`. A coder's report has no verdict.
5. **Questions.** A `BLOCKED:` line with text, in or after the report, wins over the report. A question at the end of the message is always
   asked, also in a fence. If only a `CHOICES:` line follows that fence, the question is asked with those choices. It is only a quote when
   it stands in a fence that opens and closes inside one field, with any other text or a header after that fence; or, outside a fence,
   in FINDINGS or EVIDENCE with another header outside a fence after it. If a fence of that field is never closed, it is unclear what is
   fenced, and nothing in it counts as fenced. Above the report a question is overtaken. In doubt it is asked.
6. **Nothing disappears.** All text outside the fields goes in `before`, without its secrets. If a question wins, that includes the report.
7. **Very long messages.** Of a message over 200000 characters, the first and the last 100000 are read (up to 2000 more, to start at a
   whole line). It is never an approval, and nothing in it counts as fenced for rule 5, so a question at its end is asked. `unread` is the
   number of characters not read; the other counts do not include it, and the Board post names it. `before` leaves out the 10000 characters
   on each side of the unread part (counted in `beforeCut`), because a secret cut in two there would not be recognized.

| Kept in the result | Limit (characters) | Missing characters |
| --- | --- | --- |
| `findings` | 14000 | `findingsCut` |
| `evidence` | 8000 | `evidenceCut` |
| `outcome` | 8000 (6000, the end, if there was no block) | `outcomeCut` |
| `question` | 2000 | `questionCut` |
| `before` | 6000 (the start and the end, the count between them) | `beforeCut` |

A count is only there when something was cut, so older saved results still post. Secrets are removed from `before` and from the last words
of a run without a block, before the cut (their counts are of the text without secrets); the fields of a report are not redacted here.
The Board post says how much is missing. It has at most 19000 characters: the top line and the `Runner:` line always stay, then FINDINGS,
EVIDENCE and the text before the report get the room, in that order. What is cut again for the post is added to the same count.

**Merge runs (#85).** After an accepted review, C-chan lands the branch on `main` herself: `agents_merge` (or
`POST /runs` with `mode: merge`, `agent`, `ticketId`, `repo`, `branch`) with an agent that has the `merge` action (role
`merger`). A merge run uses no model, no unit and no worktree (so no model budget applies). The runner enforces:

- the gate, at launch: `config.merge` is set; C-chan's latest decision on the ticket is an `accept` (no `return` after
  it) citing a review run that is independent, approving and on the latest work (`NO_ACCEPT`, `NO_REVIEW`,
  `NOT_INDEPENDENT`, `STALE_REVIEW`, `VERDICT_MISMATCH`); `branch` is exactly the reviewed branch; the reviewed head was
  not merged already (`ALREADY_MERGED`);
- the head, when the run starts and again on the fetched copy: if the branch is not at the reviewed head commit, nothing
  is merged (`BRANCH_MOVED`);
- the steps (`src/agent-merge.mjs`), in a throw-away clone of origin: merge the branch into the current `origin/main`
  (`--no-ff`, one merge commit), run `node --test` on that result, and only then push the merge commit to `origin` as a
  plain fast-forward (never forced; if `main` moved meanwhile it starts again, up to 3 times). The merge commit uses the
  configured identity (default `Blackoutburst <github@blackoutburst.dev>`), and git uses the keys already set up for the
  owner on this server; the push goes to `config.merge.origin` (the GitHub URL), never to the remote of the sandbox's
  bare clone, which the sandbox user could rewrite. Without `origin` a merge launch is refused (`FORBIDDEN`). The suite
  runs as the sandbox user (own `HOME`, no owner keys, no ssh agent).
- three separate repositories: the owner's clone (merge, `0700`, in the runner's private `/tmp`, never touched by
  reviewed code); a throw-away copy of the merge result where the prepare step and the suite run; and a fresh bare
  repository that receives only the merged commit from the owner's clone and pushes it to the origin URL directly (no
  remote name). The sandbox user makes the test copy itself, in `/var/lib/cchan-agents/merge/cchan-merge-test-*`
  (inside its own root; it creates `merge/` on first use), from a git bundle of the merged commit passed on stdin, and
  removes it afterwards. So the owner never writes into a directory the sandbox controls, and no directory has to be
  set up for it (the runner runs as `ubuntu`, which can only read `/var/lib/cchan-agents`). Whatever the tested code writes into its copy (`.git/config` pushurl or
  `insteadOf`, hooks, refs, extra commits) cannot redirect or change the push.
- success: the ticket is claimed, set to **done** with the merge commit as evidence, a message is posted, and the
  ticket's per-task agents are archived.
- conflict (`MERGE_CONFLICT`) or failing suite (`TESTS_FAILED`): no merge, no push. The ticket goes back to **todo**
  with the output on its thread, and C-chan gets a `manager.attention` line (`merge_refused`) to relaunch a coder.
- anything else (moved branch, clone/fetch/push failure, interrupted): no merge, the ticket stays in review, the
  thread says why, and the Manager line is `merge_failed`. Retrying after an interruption is safe: a head that is
  already part of `main` is reported as merged.

**Two addresses per repo (#147).** `origin` is the push address and belongs to the owner: an SSH alias from the owner's SSH config is fine.
`cloneFrom`, next to it in the same entry, is where runs fetch from, inside the sandbox, which has no SSH config and no keys.

| Step | Runs as | Address |
|---|---|---|
| Work run, review: prepare (the only fetch), start | sandbox | `cloneFrom` |
| Save at the end of a run, and saving kept work by hand | sandbox | `cloneFrom` (written in the repository's config; nothing is fetched from it) |
| Merge: its own clone of the target branch, fetching it again, and the push | owner | `origin` |
| Desktop release and server deploy after a merge | owner | `origin` |

Runs look for the address in this order: `cloneFrom` (`config.merge.cloneFrom` for `personal-agent`, `config.merge.repos.<repo>.cloneFrom` for
others); the built-in list (`personal-agent`, `agent-board`); `repos.json`, only for a repo with no entry in `config.merge.repos`, because agents can
change that file. It must be `https://host/path`: no other protocol, no user name, token or query. Otherwise the launch is refused
(`FORBIDDEN`) before a run or an agent is made or the ticket is claimed. The refusal names the setting and never shows the address. A wrong
`cloneFrom` is refused too, not skipped for the next in the order. A merge does not need `cloneFrom`.

**On this server, before the deploy of #141**, add these; every `origin` stays as it is:

- in `merge`: `"cloneFrom": "https://github.com/Blackoutburst/personal-agent.git"`
- in `merge.repos.uhcos`: `"cloneFrom": "https://github.com/Blackoutburst/uhcos.git"`
- in `merge.repos.pixel-starship`: `"cloneFrom": "https://github.com/Blackoutburst/pixel-starship.git"`

The steps, a check and the undo are in [AGENT-REACH.md](AGENT-REACH.md#steps-for-the-owner-141).

**Other repos (#116).** The top-level `config.merge` (`origin`, `cloneFrom`, `prepareCommand`, `testCommand`, optional `branch`, default
`main`) is the settings of `personal-agent` and works unchanged. Every other repo needs its own entry,
`config.merge.repos.<repo>`: `origin` (required), `cloneFrom` (required for runs on it, see above), `testCommand` (required; no `node --test` default for another repo),
`branch` (the target branch, default `main`) and `prepareCommand` (optional). `identity`, `nodePath` and `isolated` are shared from
`config.merge`; an `isolated` in a repo's own entry is refused. A repo with no entry of its own is refused (`FORBIDDEN`, with the reason) and never falls back to the
`personal-agent` origin. The merge, the push and the `base` of its work and review launches use that repo's target branch
(an explicit `base` on a work launch still wins); `main` is not touched when another branch is configured. The server
deploy and the desktop release after a merge only ever run for `personal-agent`.

C-chan can add a project id, or a repo to `repos.json` (step 1 below), herself: [SERVER-ACTIONS.md](SERVER-ACTIONS.md).

**Add a repo (example: uhcos, UnholyC OS, on branch `network`).** The owner runs these once; agents never get GitHub credentials.

1. Allow it in the sandbox (see [SANDBOX.md](SANDBOX.md#adding-a-repo)). Write `/var/lib/cchan-agents/repos.json`
   as the sandbox user, never as root (agents could put a link there), with ALL repos, because a `repos.json` that exists replaces the built-in list completely (`loadRepos` in `src/sandbox.mjs`),
   so an entry left out is no longer allowed:
   ```sh
   sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- sh -c 'cat > repos.json.new && mv -fT repos.json.new repos.json' <<'EOF'
   {
     "personal-agent": "https://github.com/Blackoutburst/personal-agent.git",
     "agent-board": "https://github.com/Blackoutburst/agent-board.git",
     "uhcos": "https://github.com/Blackoutburst/uhcos.git"
   }
   EOF
   ```
   Then clone it with the `sync --repo uhcos` command from SANDBOX.md.
2. Create the target branch on GitHub if it does not exist: `git push origin origin/main:refs/heads/network` from a clone of uhcos,
   then fetch it into the sandbox clone (`sudo cchan-sandbox-run -- git -C /var/lib/cchan-agents/repos/uhcos.git fetch origin`; never git outside the sandbox there, not even as `cchan-agents`: a fetch can run commands named in that clone's config).
3. As root, install what its build and tests need, system-wide (the sandbox user has no sudo and no writable system).
   The list comes from what the `network` branch uses (`GNUmakefile`, `kernel/get-deps`, `sdk/unholy-cc`):
   `sudo apt-get install -y build-essential make clang lld xorriso mtools gdisk curl git qemu-system-x86`
   `build-essential`/`make`: GNU make and the host C compiler (`HOST_CC := cc`, builds `limine`); nasm is not needed (the `network` branch has no `.asm` files). `clang` and `lld`: `sdk/unholy-cc` (`CC=clang`, `LD=ld.lld`); `xorriso`: the ISO; `mtools`: `mformat`/`mcopy`
   for the disk images; `gdisk`: `sgdisk` for the `.hdd`; `curl`: downloads of limine and the OVMF firmware; `git`:
   `kernel/get-deps` clones its helper repos. `qemu-system-x86` is not needed by `make all`; it is there for the headless
   boot test that is coming (`make run` also uses it). The build downloads from GitHub, which the sandbox network allows.
   Measured on this server (Ubuntu 22.04, `network` @ e16d653): with the default `cc` the build fails (see `CC=gcc` below); with `CC=gcc CXX=g++`, or `TOOLCHAIN=llvm`, it builds and merges. The ISO builds in about 45 s and boots in QEMU without KVM, stopping at "no FAT32 disk found" because no data disk was attached.
4. On the Board, give the runner's Board profile (`Home Server · C-chan agents`) access to the new project. Only then put the
   project's id in `"projects"` of the runner config. A project the profile cannot read is skipped, logged once with its id
   and the reason, and shown in `agents_status` (`board.unreadableProjects`); the others keep working. It is read again on
   every poll, so granting access needs no restart.
   Add the entry to the runner config (`~/.config/cchan-agent-runner/config.json`; see `config.example.json`):
   `"merge": { ..., "repos": { "uhcos": { "origin": "git@github-blackoutburst:Blackoutburst/uhcos.git", "cloneFrom": "https://github.com/Blackoutburst/uhcos.git", "branch": "network", "testCommand": ["make", "all", "CC=gcc", "CXX=g++"] } } }`.
   `CC=gcc CXX=g++` is needed on Ubuntu 22.04: there `cc`/`c++` are GCC 10.5, which rejects the kernel's
   general-regs-only attribute, while `gcc`/`g++` are 11.4. The build needs GCC 11 or newer, or clang (use
   `["make","all","TOOLCHAIN=llvm"]` instead). Installing `build-essential` alone does not change the default `cc`.
   `make all` only builds (the network branch has no `test` target). Once uhcos has a headless boot test, change
   `testCommand` to that target. Add `"prepareCommand": [...]` only if the repo needs a step before its tests.
5. **unholyc must be on the sandbox PATH.** It is a separate repo (https://github.com/Blackoutburst/unholyc), not part of
   uhcos, and `sdk/unholy-cc` dies with "unholyc not found in PATH" for `.uhc` sources without it (the uhcos programs and `make sdk` use `.uhc` files). `make all` itself needs it too: `kernel/GNUmakefile` always runs
   it and stops with "unholyc failed" without it. The sandbox hides `/home` and `/opt`, and its root is `/var/lib/cchan-agents`,
   so an install under your home (the installer's default, `$HOME/.local`) is invisible there. Build it as yourself and
   install it into a root-owned prefix that is on the sandbox PATH, e.g. `/usr/local` (the sandbox sees the system `/usr`):
   `git clone https://github.com/Blackoutburst/unholyc.git /tmp/unholyc && cd /tmp/unholyc && bash build-all.sh && sudo bash install.sh /usr/local`
   (needs `g++`/`c++` and `ar`, both from `build-essential`; its stdlib is found in `/usr/local`, one of the places
   `unholyc` searches). `install.sh` also appends to your own shell profile when the prefix is not on your PATH; that is harmless.
   Check as the sandbox user: `sudo cchan-sandbox-run -- sh -c 'command -v unholyc && unholyc --version'`.
   Measured: unholyc @ 34e2fab builds with `build-all.sh`; `install.sh` works with a temporary prefix; `/usr/local` is visible in the
   sandbox and `/usr/local/bin` is on its PATH. Not verified: `install.sh /usr/local` run as root, a merge through the real
   sudo wrapper, and a real push to GitHub.
6. Restart the runner (`sudo systemctl restart cchan-agent-runner`), then check with a work launch on `uhcos`: its
   worktree should be based on `origin/network`.
7. Make sure the agents' roster entries allow the repo (merger and coders have no repo limit by default).

`config.merge` (see `ops/agent-runner/config.example.json`): `identity`, `nodePath` (optional; the node binary that runs a leading `node` in `prepareCommand`/`testCommand`. Default: `/usr/local/lib/cchan-sandbox/bin/node` (the root-owned node that is also first on the sandbox PATH; the old default `/var/lib/cchan-agents/bin/node` means the same, #130), passed as an explicit argv word through `cchan-sandbox-run`, so a bare `node` is never used, and `null`/empty in the config means the default, not bare `node` (#92). It must be visible inside the sandbox: `ops/sandbox/properties` hides `/opt` (and the rest of `/var/lib` except the bound `/var/lib/cchan-agents`), so the runner's own `process.execPath` under `/opt/...` does not work there; a custom path must be visible there, executable by the sandbox user, and root-owned with all folders above it, so not under `/var/lib/cchan-agents`. Before any step the merge runs `node --version` in the test copy and refuses with a readable `MERGE_ERROR` naming the version found if it is older than `package.json` `engines.node`, or cannot be run), `testCommand` (default `["node","--test"]`),
`prepareCommand` (runs before the tests; the example config uses `["node","ops/sandbox/install-deps.mjs","--fresh"]` to install
`node_modules` from the lock file; its failure is `MERGE_ERROR`, not a test failure. Without it, a test run that cannot start because
packages are missing is also `MERGE_ERROR`), and `origin` (required: the push target, in the example
`https://github.com/Blackoutburst/personal-agent.git`). Git runs as the owner; making the test copy, the prepare step
and the test run go through `sudo cchan-sandbox-run` like agent units. With `isolated: true` (#128, off by default, needs
`setup.sh`) they run in one throw-away unit with its own user instead, out of the agents' reach, and `nodePath` is not used:
[AGENT-REACH.md](AGENT-REACH.md#the-merge-check-128). Releasing the server (restart, rollout) is not
part of the merge itself. With `config.deploy.server` (#100, off by default) the runner deploys the merge commit
afterwards through `ops/release.mjs`, restarts the companion and, when runner code changed, itself via a guard in a
transient unit, with health checks and automatic rollback: [MANAGER.md](MANAGER.md#server-deploy-after-a-merge-100).
The deploy's only root access is the fixed-verb `/usr/local/sbin/cchan-deploy` (`ops/deploy/`).

**On the Board.** Each roster agent is mirrored as a managed agent profile named `C-chan · <name>`, with role, model,
skills, the runner's projects and its status. Creating, updating and archiving the agent does the same to the profile.
These profiles are unbound: no device, no session, no credential and no permissions. The runner does every run's Board
work with its own identity, and the roster in the runner stays the source of truth. The mirror needs the owner's
**agent profile management** grant on the runner's Board profile (`Home Server · C-chan agents`). Until the owner turns
it on, each sync is refused. The roster records `board.error`, keeps working and retries every 10 minutes from the
Board poll.

`GET /status` carries a `roster` summary (`Roster.summary()`): `agents` (`active`, `paused`, `archived`, each with a
`total` and a count per role, `coder` and `reviewer`), `teams` (number of active teams) and `board` (`mirrored`
agents, `pending` ones not yet mirrored, and the latest mirror `error` or `null`). Archiving is mirrored to the Board
too, so archived agents count in `mirrored`, `pending` and `error` like the others. Agents with an unknown status are
not counted.

C-chan's tools: `agents_roster`, `agents_save_agent` (create, or update with `expectedVersion`),
`agents_archive_agent`, `agents_save_team`, `agents_archive_team`. As with launch and stop, C-chan's own proactive
wakes cannot use the write tools.

## Manager mode (#76)

C-chan manages Blackout's approved projects on her own: see [MANAGER.md](MANAGER.md). The runner adds:

- the budget: no Opus or Fable launch at or above 80% weekly usage (`BUDGET`), read from the runs' rate events;
- the decision log: accept and return checked against an independent review run;
- a sweep after every Board poll that raises `manager.attention` wake events (ready and idle, needs a review, verdict
  ready, failing, quota reset, stuck) and `manager.unbacked` (done with no backed accept).

## Hard-limit words on launches (#120)

A work or review launch on a ticket in a project the owner approved in manager mode skips the word check on its
instructions. The runner reads the ticket's project from the Board itself (`BoardReporter.projectOf`) and asks the manager
for the owner's recorded approval; neither comes from the launch input. Unapproved, withdrawn or unreadable: the check
(and the Needs-you) stays. The skipped launches are logged and carry `waivedLimit`. Every prompt still carries the hard
limits and `BLOCKED` still raises a Needs-you. See [ESCALATION.md](ESCALATION.md) and [AGENT-REACH.md](AGENT-REACH.md).

## Limits

Set in the runner config (`limits`) and capped in code:

| Limit | Default | Hard cap |
| --- | --- | --- |
| `maxConcurrent` (runs at once) | 2 (live config: 5) | 8 |
| `maxTurns` (per run) | 80 | 400 |
| `maxSeconds` (deadline per run) | 3600 | 14400 |
| `maxQueued` | 20 | 100 |
| `heartbeatSeconds` | 60 | |

A launch may ask for fewer turns or a shorter deadline, never more. All runs together also stay under the sandbox
slice: 4 CPUs, 6 GB RAM, 1024 tasks.

## Event-driven

C-chan is never woken on a timer for this:

- The runner logs events: `run.queued`, `run.started` and `run.ended` (state, `cleanupConfirmed`, `errorCode`,
  `retryAt`).
- A model-free Board watch lists the allowed projects every 20 s (`watchSeconds`). It adds `board.ready` (a ticket's
  dependencies are delivered), `board.review`, `board.done`, `board.blocked` and `board.needs_you`.
- The companion long-polls `GET /events` (`AgentEvents`) and wakes as soon as an event lands. Each batch of `run.ended`
  and `board.*` events becomes one Board wake for C-chan. The wake prompt carries only ids, numbers and states; titles
  stay on the Board. Board wakes keep a 30 s spacing, so the next agent starts within seconds of a run ending or a
  dependency finishing.
- Board wakes and owner chats may use `agents_launch` and `agents_stop`. C-chan's own proactive wakes may not.
- Runner wakes (`agents-…`) start even during the owner's quiet hours, so agents chain at night too. A message C-chan
  writes to the owner from such a wake still waits until quiet hours end.

## Providers

`src/agent-providers.mjs` defines the interface:

```js
{ name, available, models: { alias: modelId },
  command({ model, maxTurns, systemPrompt }) -> { binary, args, env },   // prompt goes on stdin
  parseLine(line) -> [{ type: 'turn'|'tool'|'rate'|'done'|'error', ... }] }
```

- **Claude** (enabled): `/usr/local/lib/cchan-sandbox/bin/claude -p --output-format stream-json`. It uses the sandbox's own
  login (the file in `/var/lib/cchan-agents/claude`; everything else in the config is new for each run), or with `"loginRelay": true` in the runner config no login at all: the
  login relay outside the sandbox adds it ([AGENT-REACH.md](AGENT-REACH.md#the-login-relay-129)). It runs in `bypassPermissions` mode, because the sandbox
  unit is the boundary. It has no MCP servers. It loads only the repo's own settings, and a read-only run (every review) none.
  The runner fixes the variables that could redirect a run and turns auto memory off, with `--settings`
  ([AGENT-REACH.md](AGENT-REACH.md#the-pinned-variables-stay-as-a-second-layer)).
- **Codex** (slot, #77): `available: false`, so a launch with it is refused with `PROVIDER_UNAVAILABLE`. Enabling it
  means:
  - filling in `command` (`codex exec --json` with a sandbox `CODEX_HOME` login);
  - filling in `parseLine` (Codex JSON events to the same event types);
  - adding its models.

  Nothing else changes.

## Runner API (Unix socket, JSON)

| Request | What |
| --- | --- |
| `GET /status` | limits, running/queued counts, Board watch state, projects, `roster` (see below) |
| `GET /runs[?active=1]` | runs (instructions are not returned) |
| `GET /runs/<id>` | one run |
| `POST /runs` | launch (body as above, plus `mode` and `reviewBranch`; `maxSeconds` instead of `maxMinutes`) |
| `POST /runs/<id>/stop` | stop: the unit and every child process |
| `GET /events?after=N&wait=S` | events after seq N, waiting up to S ≤ 30 s |
| `GET /roster[?archived=1]` | agents and teams |
| `POST /roster/agents` | create an agent |
| `POST /roster/agents/<name>` | update it (`expectedVersion` + changes) |
| `POST /roster/agents/<name>/archive` | archive it (`expectedVersion`) |
| `POST /roster/teams` | create or update a team (`expectedVersion` to update) |
| `POST /roster/teams/<name>/archive` | archive it (`expectedVersion`, `archiveMembers`) |
| `POST /server-actions` | one of the fixed server actions (#121, [SERVER-ACTIONS.md](SERVER-ACTIONS.md)) |
| `GET /server-actions/<requestId>` | its record |
| `GET /manager` | manager mode (#76): approvals, weekly budget, attention findings, recent decisions |
| `POST /manager/approvals` | a standing approval `{ projectId, direction, requestId }` (owner chat only) |
| `POST /manager/approvals/<project>/revoke` | withdraw it |
| `POST /manager/decisions` | log a decision; accept/return need an independent `reviewRunId` |

Routing is in `src/agent-runner-api.mjs` (`createRunnerApi`), shared by the service and the tests.

## Setup (once)

1. Install the units (root):
   ```sh
   sudo install -m 0644 ops/agent-runner/cchan-agent-runner.service /etc/systemd/system/
   sudo install -m 0644 ops/personal-agent-account.service /etc/systemd/system/
   sudo systemctl daemon-reload
   ```
2. Config: copy `ops/agent-runner/config.example.json` to `~/.config/cchan-agent-runner/config.json` and set the
   projects, the Needs-you owner and the limits.
3. Board identity (owner only):
   - Create a worker agent profile for the runner, for example "C-chan · Agents", on the allowed projects, with work
     permissions (and Runtime execution, if wanted).
   - Pair it with `connect.py` into `~/.config/cchan-agent-runner/board`. The credential stays in that folder, and the
     runner never reads it.
4. Sandbox Claude login (owner only, once). If the login relay (#129) is on, skip this sign-in and follow
   [AGENT-REACH.md](AGENT-REACH.md#steps-for-the-owner) instead:
   ```sh
   sudo cchan-sandbox-run -- env HOME=/tmp CLAUDE_CONFIG_DIR=/tmp/claude CLAUDE_SECURESTORAGE_CONFIG_DIR=/var/lib/cchan-agents/claude /usr/local/lib/cchan-sandbox/bin/claude auth login
   ```
   This runs inside the sandbox, with a new config folder, because agents can write in the old one (#141). The login lands in `/var/lib/cchan-agents/claude`. Signing
   out this way was tried with a fake login, signing in was not (#130): if it
   does not take the code you paste, stop and tell C-chan; do not run it outside the sandbox.
   The aliases map to fixed model ids in `src/agent-providers.mjs`; `opus` is `claude-opus-5-6`, which needs Claude Code
   2.1.354 or later. The sandbox runs its own copy of the CLI, so updating the server's `claude` is not enough: the owner
   refreshes the copy with `sudo ops/sandbox/setup.sh`. Check it with
   `sudo cchan-sandbox-run -- /usr/local/lib/cchan-sandbox/bin/claude --version`.
5. `sudo systemctl enable --now cchan-agent-runner` and restart the companion.
6. Check: C-chan's `agents_status` shows the limits and `board.ok: true`.

## Known limits

- The finished branch stays in the sandbox's bare clone until it is merged: with `config.merge` set, C-chan merges
  accepted work herself (merge runs, #85). Without it, integration happens outside the runner, by the server agent.
- The agent tools are listed to every companion's tool server, but only the owners in
  `COMPANION_AGENT_RUNNER_OWNERS` get them approved and reach the runner. Others are refused.
- A runner restart interrupts running agents rather than reattaching to them.
- A checkout has no `node_modules`. `node ops/sandbox/install-deps.mjs` installs the pinned packages into it (about 6 s, for each run
  again, #141); then `node --test` runs the whole suite.
