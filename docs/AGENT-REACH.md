# What an agent in the sandbox can reach (#120)

#120 removed the hard-limit word check from work and review launches in a project the owner approved
([ESCALATION.md](ESCALATION.md)). The gate now sits on actions, not on the words that describe the work. This page lists
what an agent can really reach and what stops each of the five hard limits. It is written from the code and the
configuration in this repository (`ops/sandbox/properties`, `ops/sandbox/cchan-sandbox-run`, `src/agent-providers.mjs`,
`src/agent-sandbox-ops.mjs`, `src/sandbox.mjs`, `src/agent-merge.mjs`, `src/server-deploy.mjs`,
`ops/agent-runner/config.example.json`). **Not checked:** the state of the live host (the installed `properties` file, the
contents of `/var/lib/cchan-agents`, firewall rules). `ops/sandbox/verify.sh` is the check for that; run it as the sandbox user
after any change to this page's assumptions.

## What the sandbox gives an agent

One headless `claude` per run, as user `cchan-agents`, in its own transient systemd unit inside `cchan-agents.slice`.

| Reach | What the code and configuration say |
|---|---|
| Files | `ProtectSystem=strict`, `ProtectHome=yes`, `TemporaryFileSystem=/var/lib:ro /opt:ro /srv:ro /mnt:ro /media:ro`, `InaccessiblePaths` for logs, mail, backups, `/root`, `/etc/letsencrypt` and `/etc/ssl/private`. The one writable tree is `BindPaths=/var/lib/cchan-agents`. It holds the branch stores (`repos/*.git`), the repository of every active run (`runs/`), `home`, old `deps`, `merge` (test copies of merges, only while the isolated merge check is off), `release` and `claude` (the login file). Each run has its HOME, Claude config and checkout in its unit's private `/tmp` ([#141](#each-run-starts-clean-141)). All agents share one Unix user, so one agent can read and write the repository of another active run and any store. The owner's home is not visible. |
| Network | `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6` and nothing else: **unrestricted outbound TCP and UDP**, including loopback. There is no `IPAddressDeny`, no `PrivateNetwork`. `docs/SANDBOX.md` says so ("Network: allowed") and lists the loopback services (companion on 4318, Postgres, Dovecot, game servers) as reachable, each behind its own login. |
| Credentials | None are written into the sandbox for GitHub, SSH, the Board or the owner (`docs/SANDBOX.md`: "the sandbox holds no credentials"; bare clones use public HTTPS; the agent gets no MCP servers: `--strict-mcp-config` with `{"mcpServers":{}}`). The prompt tells the agent not to look for credentials, but that is a prompt, not a mechanism. The sandbox's **own Claude login** is in `/var/lib/cchan-agents/claude`, inside the writable tree, readable by every agent, **until the login relay is turned on** (#129, below). With the relay on, no login is inside the sandbox. |
| Privilege | `NoNewPrivileges=yes`, empty `CapabilityBoundingSet`, `RestrictSUIDSGID`, `RestrictNamespaces`, no sudo. C-chan's server actions ([SERVER-ACTIONS.md](SERVER-ACTIONS.md)) are out of reach too: they need sudo or the runner's socket under `/home`. |
| Tools | `--permission-mode bypassPermissions`: the sandbox is the only boundary. Review and read-only agents get `Edit,MultiEdit,Write,NotebookEdit` denied, but their Bash is not restricted (the runner checks afterwards that the branch did not change). |
| Resources | The slice caps CPU (400%), memory (6 GB), tasks (1024); each run has `maxTurns` and `maxSeconds` (config limits). |

## What stops each hard limit now

| Limit | Stopped by | Holds? |
|---|---|---|
| **Deployment** | Agents have no GitHub or server credentials and no sudo. Only the runner merges and pushes (owner-side, with the owner's identity, `src/agent-merge.mjs`) after the merge gate: an `accept` decision that cites an independent reviewer's approval of the exact head, a test run of the merge, and a push to `config.merge.origin` (never the sandbox's clone). Deploy runs only when `config.deploy.server === true` (`src/agent-runner.mjs`), the desktop release only when `config.release.desktop` is on; the example config has both off. Tests: `server-deploy.test.mjs` "with config.deploy off ..."; `agent-merge.test.mjs` merge gate tests. | Yes for the agent itself. **Gap 1** below for what a merged change can do once deploy is on. |
| **Spending** | The weekly usage gate: no Opus or Fable launch at or above 80% (`manager.checkLaunch`; test `agent-manager.test.mjs` "budget"; #120 keeps it on waived launches). No payment credentials exist in the sandbox. | Partly. **Gap 2**. |
| **Deleting things** | Worktrees are the agent's own; `docs/SANDBOX.md` says the sandbox cannot write outside its root. Nothing outside `/var/lib/cchan-agents` is writable. The remote is public HTTPS without credentials, so a force-push or branch delete on GitHub is impossible from the sandbox. Merge refuses a head that is not the reviewed one. | Partly. **Gap 3**. |
| **Credentials** | None are stored for GitHub/SSH/Board/the owner. The Board is reached only by the runner. The agent's own prompt forbids using them. | Mostly. **Gap 4**: the sandbox's Claude login, closed once the login relay is on; loopback services stay reachable. |
| **Security** | The sandbox properties above; the merge gate (review plus tests) before anything reaches `main`; the roster still refuses hard-limit words in an agent's standing instructions and skills (`agent-roster.test.mjs`); C-chan never answers a hard-limit Needs-you. | Partly. **Gap 5**. |

What did **not** change: a launch in a project that is not approved, withdrawn, or whose project the runner cannot read from the
Board keeps the word check and the owner's Needs-you; merge launches keep it; an agent that needs one of the five limits ends
with `BLOCKED:` and the owner gets a Needs-you; every prompt still carries `AGENT_HARD_LIMITS`.

## Gaps found (reported, not fixed here)

1. **Merged code reaches production without a human when deploy is on.** The merge gate is an AI reviewer's approval plus the
   test run. A change to the deploy path, the runner, the hard-limit list or the gate itself needs no owner step in an approved
   project. With `deploy.server` on, a merge of runner or server code is deployed (and the runner restarted) by the runner. The
   word check never covered this either (the instruction words are not the diff), but it was a speed bump on the instructions.
   Suggested follow-up: a path list (`src/escalation.mjs`, `src/agent-runner*.mjs`, `src/agent-merge.mjs`, `src/server-deploy.mjs`,
   `ops/`) that needs the owner's approval in the merge gate.
2. **Spending inside a run is not capped.** The usage gate is checked at launch only. An agent has an open network and the
   sandbox's Claude login, so it can start its own `claude` runs; only `maxTurns`/`maxSeconds` of the parent bound its time.
   No money other than the Claude plan is reachable (no payment credentials), so the loss is quota, not cash.
3. **Agents can destroy each other's and shared state.** One Unix user owns all active runs and the bare clones, so an agent can
   delete or rewrite another agent's branch or a bare clone's refs. The merge step guards the reviewed head (it merges only that
   exact commit, and `origin` is fetched fresh), so tampering is detected as a refusal, not silently merged, but the data loss
   itself is not prevented. Per-agent users or read-only bind mounts would fix it.
4. **The sandbox's Claude login and loopback.** `/var/lib/cchan-agents/claude` is readable by every agent and the network is
   open, so a hostile or injected agent can send that login anywhere. **#129 built the fix, the login relay below. It is off
   until the owner does the steps there; until then this gap is open.** Loopback services are reachable and rely on their
   own logins; #129 does not change that.
5. **Prompt injection is the remaining path for "security".** Ticket text is context for the agent, and the agent runs with
   `bypassPermissions`. What an injected agent can do is bounded by the table above (it cannot push, deploy or reach the
   owner's files), not by anything it is told.
6. **Agents could swap the `claude` and `node` of later runs (found in #129, fixed in #130, closed once the owner has run the
   steps).** See [The programs of later runs](#the-programs-of-later-runs-130) below.
   **The same ownership made `setup.sh` dangerous (fixed in #128).** It ran `install -d -o cchan-agents` as root on `home`, `repos`,
   `worktrees`, `claude` and `logs`, so an agent that put a link to a system folder there would have been given that folder; and root
   wrote `node` and `claude` through `bin`. **Now** it refuses, before it changes anything, if `/var/lib/cchan-agents` or one of these
   entries is a symbolic link. For a link that appears after that look: the five folders are made as `cchan-agents`. Since #130 root
   no longer touches `bin` there at all. If it says `refused: ...`, find out who made
   the link before you remove it. Tested without root (`test/sandbox-setup.test.mjs`); a run as root was not tried.
7. **Agents could influence the check that decides a merge (found in #120, built in #128, closed once the owner turns it on).**
   See [The merge check](#the-merge-check-128) below.
8. **A queued launch re-checks the waiver at start (#128).** A work or review launch that skipped the word check (#120) is
   asked again right before it starts: the Board must still say the ticket is in that project and the manager must still hold
   the approval. If not, or if the Board cannot be read, today's check applies: an owner's "yes" on the ticket admits the run and is
   spent; otherwise it fails with `HARD_LIMIT` and a Needs-you is raised. The error says which of the two it was, and whether the
   Needs-you could be raised. No owner step.
9. **Git ran as the owner inside the agents' clone (found and fixed in #128).** The runner read branch heads with `git rev-list`
   in `repos/<repo>.git` as the owner account. Agents can write that clone's `config`, and git runs commands named there: with
   the server's git 2.34.1, a "promisor remote" with a missing commit made that `rev-list` run a command of the agent's choice.
   Tried on throw-away repositories, not on the server's. The owner account holds the push credentials. **Now** these reads run
   as the sandbox user, and the reviewed branch reaches the merge as a bundle that user makes; the owner's git only reads the
   bundle, and the reviewed commit's hash decides whether the content is right. No owner step. By hand: do not run git as
   yourself in `/var/lib/cchan-agents/repos/` or in a worktree, and not as `cchan-agents` outside the sandbox either: a fetch can run commands
   named in that clone's config. The tickets no longer carry a `git fetch` line that did this (#141). To get a branch
   out, use [the store by hand](#the-store-by-hand).
10. **The desktop release build still runs as the agents' user (seen in #128, not changed).** `src/desktop-release.mjs` builds the
   installer in `/var/lib/cchan-agents/release` with the agents' HOME and npm cache, so gap 7's routes exist there too. It is off
   by default (`config.release.desktop`). Suggested follow-up: the same kind of unit.

## The merge check (#128)

**State: built and tested without the real unit, off by default. The owner turns it on with the steps below.**

The merge check makes a copy of the merge result, installs its packages, runs its tests, and so decides whether it is pushed.
Until #128 it did that as `cchan-agents`, in the agents' folders.

**With `config.merge.isolated: true`** each check is one systemd unit (`cchan-sandbox-run --merge`, `ops/sandbox/properties-merge`,
`ops/sandbox/merge-check.sh`):

- It has a user of its own that systemd makes for this unit and drops afterwards (`DynamicUser`, as for the login relay).
- It can write only its private `/tmp` and `/var/tmp`. They start empty, other users cannot enter them, and they are deleted with
  the unit. HOME, the npm cache, the copy and `node_modules` are all in there, so every check installs from nothing and leaves
  nothing for the next one.
- `/var/lib/cchan-agents`, `/home` (push credentials) and `/dev/shm` do not exist or cannot be opened in there.
- `node` and the script are root-owned copies in `/usr/local/lib/cchan-sandbox`. **The check no longer depends on
  `/var/lib/cchan-agents/bin`** (gap 6, #130); `config.merge.nodePath` is ignored.
- The merged commit comes in on stdin from the runner. The script looks at its own isolation before any merged code runs and stops
  if it is not isolated. A pass needs exit 0 **and** a line with a random word made for this check.

| Route for an agent | With isolation |
|---|---|
| Shared `deps/` cache, npm download cache | Not visible; installed from the lock file with an empty cache |
| `node_modules` in a folder above the copy, or in HOME | The folders above are root's or the unit's own, and empty |
| `.npmrc`, `.gitconfig` (hooks) in HOME | HOME is new and empty |
| Editing the copy during the run | Another user, a folder the agents cannot enter |
| Replacing `bin/node` | Not used |
| Config or hooks in the agents' bare clone | Read only by the sandbox user; the content is checked by commit hash (gap 9) |
| Something left behind by an earlier merge | Deleted with its unit; a folder that is not empty is refused |

**Off (the state until the steps are done):** merges work as before, and the merge result, the ticket thread and the runner log say
`CHECK NOT ISOLATED`. **On:** if the unit, the user, the script or the profile is missing or broken, the merge is refused
(`MERGE_ERROR`, "Check refused: ..." and "Refused: the isolated merge check could not run" with the reason) and the ticket stays in
review. `Check isolated` appears only after the script confirmed its isolation and came to a result. It never falls back.

**What stays open with isolation on:**

- The network is shared, because npm needs it. An agent can listen on a loopback port, so a test that talks to a *fixed* local port
  could meet an agent's server. It can also occupy the CPU and memory both share (one slice), which can fail a check, not pass it.
- The unit also shares abstract Unix sockets (names without a file) with the agents, because it shares their network. A test that
  connects to a *fixed* abstract name could meet an agent's server. Sockets that are files are not visible.
- The tests are the branch's own. A branch whose tests always pass gets past any check; that is what the review is for.

**Time added per merge: about 5 s, more under load.** Measured with an empty npm cache: 4.6 to 5.7 s for the install, and once 10 s
under light load. Linking the old cache took under 0.1 s.

## The programs of later runs (#130)

**State: built and tested without root. Closed on the server after the [steps for #130](#steps-for-the-owner-130).**

**The gap, confirmed in a temporary copy of the layout:** `bin/`, `bin/node` and `bin/claude` belonged to root, but the folder above,
`/var/lib/cchan-agents`, belongs to the agents. Writing into the programs was refused; renaming `bin` and putting another folder or a
link there worked, and the next start ran the swapped program.

**The rule now:** programs and all folders above them belong to root; agents write only in their own folder. `node` and `claude` are in
`/usr/local/lib/cchan-sandbox/bin`, next to the merge check's script. Runs, reviews, worktree steps, merges and `server_add_repo` start
them there by absolute path, and that folder is first on the sandbox's PATH. `setup.sh` no longer writes programs into the agents' folder.

- **Until the owner has run the new `setup.sh`**, the runner still starts the old copies, so a deploy does not stop the runs, and its log
  says `agent programs NOT protected`. Agents cannot bring that state back: they cannot remove root's files.
- **Who updates the Claude CLI, and how:** only the owner. Update the server's own `claude`, then run `setup.sh` again (step 2). It copies
  the new version and puts it in place with a rename. The CLI's own updater is off in the sandbox and could not write there.

### Other things that runs share

Until #141 all runs used one HOME, one Claude config folder and one clone. That is replaced by the next section.

### Checked, and not checked (#130)

- **Checked here** (`test/sandbox-programs.test.mjs`, `test/sandbox-setup.test.mjs`): eight ways to write, delete, rename or replace a
  program or a folder above it, in a temporary copy. Three of them work on the old layout (one of these, renaming the
  agents' whole folder, only in the copy: on the server `/var/lib` is root's); all eight are refused on the new one. The
  real `setup.sh` with stand-ins for the root commands: programs land in the new place as `root root` and by a rename, a second run
  replaces them, and root does nothing inside the agents' folder. `verify.sh` refuses a program when any folder above it is not root's
  (with a stand-in for `stat`). The real CLI, version 2.1.357, with planted settings, variables and memory, against local fake
  providers with a fake login, as a work run and as a review.
- **Not checked here**, because it needs root: that the installed files and folders really belong to root (in the test a folder without
  write permission stands in for them; step 3 checks it on the server), and a real run, review and merge from the new place (steps 4
  and 5). A later CLI version may treat these variables differently; the tests use the installed one. The sign-in and sign-out through `cchan-sandbox-run` were not tried either.

## Each run starts clean (#141)

**The rule:** a run reads nothing that a run which **ended before it was prepared** could have written, except the work on its own branch (or
the branch it reviews) as the runner recorded it, and data that is checked or never run. **The rule does not hold between runs that are
active at the same moment**, and what a hostile run changes then can stay: a commit it puts on the other run's branch is recorded as that
run's work, and later runs on that ticket and its review read it. `maxConcurrent: 1` closes this until each run has its own Unix user
([below](#every-route-that-was-open)).
**State: works as soon as the release is live; nothing has to be installed.** What stays open: runs that are active at the same moment, the
shared login file, what a branch's own commits contain, and `/dev/shm` (all in the table below).

| Part of a run | Where it is now | Who could have written there before |
|---|---|---|
| HOME, Claude config, checkout, npm/Maven/Gradle/browser downloads | The unit's own `/tmp` (`/tmp/home`, `/tmp/claude`, `/tmp/<agent>-t<number>`) | Nobody: systemd makes it empty for this unit and deletes it with the unit, also after a timeout, a stop or a restart of the runner |
| Git repository | `/var/lib/cchan-agents/runs/<unit>.git`, new for each run, deleted by the cleanup | Nobody: `origin` is fetched from the https address in the owner's config or the built-in list (#147; `repos.json` only for a repo in neither, see the table of routes), agent branches from the store |
| The steps that make all this | `ops/agent-runner/run-workspace.sh`, passed as text from the runner's release under `/home` | Only the owner |
| Agent branches | `/var/lib/cchan-agents/repos/<repo>.git`, now only a store | Earlier runs. Git never runs in it: see [How the store is read](#how-the-store-is-read-and-written). A branch is continued or reviewed only at the head the runner recorded, see [below](#which-branch-a-run-may-continue) |
| Login | One file, `/var/lib/cchan-agents/claude/.credentials.json` | Earlier runs, see below |

A run does not start when its `/tmp` is not empty or not private, or when the checkout is not the prepared commit. Cleanup counts as
confirmed only when the unit, its repository and its `/tmp` are gone. If the branch cannot be saved (`NOT_SAVED` in the runner's log), the
run's repository is kept and cleanup is not confirmed. That covers a damaged repository, a missing branch and a store that cannot be used. If
the repository is gone altogether (`GONE`), the work of that run is lost. If a link is in its place (`LINK`), the link is not followed. In
all three cases the ticket thread says `WORK NOT SAVED`, and what to do: see [Work that was not saved](#work-that-was-not-saved).

### How the store is read and written

Git follows many files in a repository to other places: `config`, `hooks`, `commondir`, `objects/info/alternates` and more. A store with a planted
`commondir` ran a planted hook in later runs, although its config was written new each time (tried, #141). So git runs neither in the
store nor in a run's repository after that run:

- **Reading** (start of a run, a review, the branch's head and commit count, the merge's bundle): the step makes a new, empty repository
  in its own private `/tmp` and copies only objects, packs with their index, and the `agent/<agent>/<name>` and `origin/*` refs into it, by the exact
  form of their names. A name that git refuses, such as the `t1.lock` that a killed git leaves, is left out. Git reads that copy. Everything else in the store is ignored, whatever it is called.
- **Links and other special files** among the objects and refs are not followed. The step stops with `STORE_DAMAGED` and changes nothing.
- **Writing:** new packs, then the ref, as plain files that are put in place with a rename. A file or folder that is in the way of
  a ref is moved to `aside.*` in the store, and the runner runs the steps that write one store (prepare, save, remove-old) one after the other, per repo, inside its own process (#146; `QUEUE_TIMEOUT` below). So two runs that end together cannot move each other's new folder there. There is no lock file: every run can write next to the store. Only the runner runs these steps; a merge only reads the store, and the agents' own writes there are what the store check and `aside.*` are for. [Recovering from `aside.*`](#recovering-from-aside) says what to do with what is in one. Nothing in the store is deleted or repacked by the runner, so an existing store keeps all its branches, also those of the release before #141. It grows by about one small pack per run.
- **Saving at the end of a run:** the branch is read from the run's repository in the same way, and then read back whole into another
  empty repository. Only after that the runner records the head, and only after the record the run's repository is deleted. If
  the runner is stopped between these steps, the next one goes on from there: no false loss, no unrecorded branch.

- **One damaged commit on any branch in the store can stop all saves of that repo**, also those of other tickets, because git looks at the other
  branches when it takes a new one. The runs then end with `NOT_SAVED`, and their work is kept. [The store by hand](#the-store-by-hand) shows how to find that branch.

One step on this repository's own history took 0.05 to 0.7 s (measured once).

### Which branch a run may continue

Every run can write to the branch store, so a branch name there proves nothing. When a run ends, the runner reads the head from that run's
own repository and records it in its state file under `/home`, which agents cannot see. The record is one line per branch and is **not**
pruned with the old runs.

| Branch in the store | Work run | Review of it |
|---|---|---|
| At the recorded head | Resumed | Reviewed |
| At another head | Refused: `BRANCH_CHANGED`, with both commits | Refused: `BRANCH_CHANGED` |
| Recorded, but gone, or its commit is | Refused: `BRANCH_GONE`, with the last commit | Refused: `NO_BRANCH` |
| There, but never recorded | Not used. The run starts from the base branch, and the found one is kept as `agent/<agent>/t<number>-found-<commit>`. The ticket thread and the runner's log name it | Refused: `NOT_RECORDED` |

- **Branches from before this change:** at its first start the runner takes the heads from the finished runs in its state file. Those are
  trusted as they are. A branch whose run was already pruned then counts as never recorded: it is set aside, not lost.
- **After a refusal** nothing was changed. Launch an agent with another name on the ticket; it can look at the old branch, and at the
  commit in the message if it is still in the store. Whether to take work from there is a decision for C-chan or the owner: that branch may be planted.
- **A runner stopped during the cleanup** goes on with it at its next start, as above. If that is not possible because the run's repository was
  deleted before the record was written, the run is not confirmed as cleaned up.

**What changes in use:** a branch reaches the store when its run ends, not while it works. Transcripts are deleted with the run; turn
counts, usage and reports are not affected, the runner reads those from the output. Packages cost about 6 s per run and the
verification browser about 19 s and 320 MB of disk while the run lasts (measured once each).

### Every route that was open

| Route | Now |
|---|---|
| `env` in `.claude.json`, settings, hooks, skills, agents, commands, `CLAUDE.md` and memory in the config folder | Closed: new folder |
| `rm-guard`, `shell-snapshots`, `session-env`, transcripts | Closed: in the new folder |
| `CLAUDE.md`, `.claude/` and `node_modules` in folders above the checkout | Closed: above it are only the run's `/tmp` and `/` |
| `home/.gitconfig`, `.npmrc`, `.bashrc`, `.npm` | Closed: new HOME |
| `home/.m2`, `.gradle`, `.ssh` (Maven, Gradle and ssh ignore HOME) | Closed for these three by `MAVEN_OPTS`, `GRADLE_USER_HOME` and `ssh -F /dev/null`. **Open** for another program that ignores HOME, or a repo script that sets `MAVEN_OPTS` itself. Only the variables were checked, Maven and Gradle were not run |
| Config, hooks, `commondir`, alternates and anything else in the shared clone that steers git; tags or branches named like `origin/main` | Closed: git does not run in the store, see above. **By hand** it still does: the owner's `cchan-sandbox-run -- git -C .../repos/<repo>.git` commands and the older worktree tool run what is planted there, as the sandbox user in their own unit. Use them when no agent is running, and never outside the sandbox (gap 9). [The store by hand](#the-store-by-hand) does not run it |
| `deps/`, `verify/` | Closed for this repo: its tools no longer use them. **Open** for a repo whose own scripts name a folder there, such as `browser/` (Pixel Starship). A root-owned copy, as for its merge check (#136), closes it |
| `repos.json` | Not used for repos with an entry in the runner's merge config, nor for the built-in two. **Open** for others: an agent could change where they come from. Give each repo its entry with `cloneFrom` |
| A branch planted or rewritten in the store by a run on another ticket | Closed for a run that ended before the other one was prepared: only the recorded head is used, see above. **Open** for one that is active at the same moment: it can put a commit on the other run's branch in `runs/`, and the runner records that as the other run's work (next section). Any run can still damage the store, which stops work or loses it (gap 3) |
| What a branch's own commits contain | **Open** on purpose: `CLAUDE.md` and `.claude/` committed by a run are read when the same agent resumes that ticket, and by the review of that branch. They are the work itself. The pins below limit an `env` block there; hooks and text are not limited. A reviewer's approval of a branch with changes in those files deserves a second look |
| Other agents' branches | Each run gets a copy to look at, as they are in the store. None is checked out, so the CLI does not load anything from them. A run that reads one should treat it as unchecked text |
| `/dev/shm` | **Open:** writable, shared by all units, and not emptied after a run. The runner, its script and the CLI's settings read nothing there, so files left there do nothing by themselves. A program that opens a *fixed* name there could meet one an earlier run left; and full, it takes memory from everybody. An own empty one per unit (`TemporaryFileSystem=/dev/shm` in `ops/sandbox/properties`) would close it; that is a change to the sandbox for the owner to decide, not made or tried here |
| The login file | **Open**, see below |
| Runs that are active at the same moment | **Open**, and what they change on a branch stays, see below |
| The merge check, the desktop release (gap 10) | Not changed |

**Runs at the same moment.** They have the same Unix user. The kernel lets processes of one user open each other's files through
`/proc/<pid>/root`, so a hostile run can write into the fresh `/tmp` of a run that is active at that moment, and into its repository in
`runs/`, also while that run is being prepared or cleaned up. This was read, not tried. **The access ends with the hostile run; its effect
may not.** What it put into the other run's `/tmp` is deleted with that unit. But a commit it put on the other run's branch is saved, and the
runner records that head as the other run's work, because it cannot tell the two apart. Later runs on that ticket continue from it
and read its `CLAUDE.md` and `.claude/`, and so does the review of that branch. Closing this needs a Unix user per run, which is not built.
Until then **`maxConcurrent: 1` closes it** (step 2 below): no other run is then active while one is prepared, works or is cleaned up.

**The login file.** It stays shared on purpose. The CLI renews it and keeps the lock for that in the same folder (tried: two runs with their
own config folders used the lock there), so runs do not fight over a renewal, and no copy is left behind. An earlier run can read it (gap 4), and can replace it with another account's login: later runs
then work on that account. The address stays pinned to the provider. Whether other entries in that file do something was not tried. The
login relay closes this; it is off by Blackout's decision (#131).

### The pinned variables stay, as a second layer

`pinnedEnv` in `src/agent-providers.mjs` (#130) is no longer what keeps earlier runs out: the new config folder does that, also for names
nobody thought of. The pins stay because they cost nothing, are tested, and still cover two cases: a run that is active at the same moment
and writes this run's `.claude.json`, and an `env` block in the branch's own `.claude/settings.json`. The list does not have to be complete
any more. No login is in these arguments, because other processes can see them.

### Steps for the owner (#141)

**Before the deploy: tell the runner where runs fetch each repo from (#147).** `origin` in the merge settings is the push address. On
this server it is an SSH alias from the owner's own SSH config, which the sandbox does not have, so runs never use it. They need `cloneFrom`, an https address.
Without it `uhcos` and `pixel-starship` launches are refused; `personal-agent` would still work, from the built-in list.
As `ubuntu`, in `/home/ubuntu/.config/cchan-agent-runner/config.json`:

1. Keep a copy: `cp -p ~/.config/cchan-agent-runner/config.json ~/.config/cchan-agent-runner/config.json.before-147`
2. Add one line in each of three places, **as the first line inside its block, right after the `{`**: each line ends in a comma, which is only right when another entry follows it, and one placed last in its block makes the file invalid JSON. Leave every `origin` and everything else as it is:

   | Inside | Add |
   |---|---|
   | `"merge"` (next to its own `"origin"`) | `"cloneFrom": "https://github.com/Blackoutburst/personal-agent.git",` |
   | `"merge"` → `"repos"` → `"uhcos"` | `"cloneFrom": "https://github.com/Blackoutburst/uhcos.git",` |
   | `"merge"` → `"repos"` → `"pixel-starship"` | `"cloneFrom": "https://github.com/Blackoutburst/pixel-starship.git",` |

   If `"repos"` has a `"personal-agent"` entry of its own, its line goes there instead.
   For example, with these entries only, the file reads (yours has more in it; the new lines stay first in their blocks):
   ```json
   {
     "merge": {
       "cloneFrom": "https://github.com/Blackoutburst/personal-agent.git",
       "origin": "git@github-blackoutburst:Blackoutburst/personal-agent.git",
       "repos": {
         "uhcos": {
           "cloneFrom": "https://github.com/Blackoutburst/uhcos.git",
           "origin": "git@github-blackoutburst:Blackoutburst/uhcos.git"
         }
       }
     }
   }
   ```
3. Check it. This shows only the new setting, and must print the three https addresses:
   ```sh
   python3 -c 'import json,os; m=json.load(open(os.path.expanduser("~/.config/cchan-agent-runner/config.json")))["merge"]; r=m.get("repos",{}); print(r.get("personal-agent",m).get("cloneFrom"), r["uhcos"].get("cloneFrom"), r["pixel-starship"].get("cloneFrom"), sep="\n")'
   ```
4. Deploy. The runner reads the file when it starts, and the older release ignores the setting, so no extra restart is needed before the deploy.

*Undo:* go back to the older release first ("Undo #141" below). It does not read `cloneFrom`, so the lines can stay. To remove them too, delete the
three lines (or put the copy back, if nothing else in the file changed since) and restart the runner when no agent is running: `sudo systemctl restart cchan-agent-runner`.
Without the lines, this release refuses runs on `uhcos` and `pixel-starship`.

Nothing else is needed to turn #141 on. As `ubuntu`, after the deploy:

1. **Look at one work run and one review.** Both must finish, and their ticket threads must say `cleanup confirmed`. If they say `cleanup NOT
   confirmed`, look what is left and send it to C-chan:
   ```sh
   sudo ls /var/lib/cchan-agents/runs; sudo find /tmp /var/tmp -maxdepth 1 -name 'systemd-private-*-cchan-agent-*'
   ```
   Do not delete a `runs/*.git` that is left: it holds work that is [not in the store](#work-that-was-not-saved), unless it is the one of a review (see there). If the runner's log or a run says `STORE_DAMAGED`, look
   for the cause with this, which only reads; it lists what is not a real file or folder, and what cannot be read:
   ```sh
   sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- find repos '(' -not -type f -not -type d -o ! -readable ')' -ls
   ```
   If it lists nothing, a file is damaged inside: see [the store by hand](#the-store-by-hand).
   Without active runs only `cchan-agent-runner.service`, the runner's own folder, may be in the second list.
2. **Optional: one run at a time.** This closes "runs at the same moment", and runs wait longer. In
   `/home/ubuntu/.config/cchan-agent-runner/config.json` set `"maxConcurrent": 1` inside `"limits"`; note the old number. Then, when no agent
   is running: `sudo systemctl restart cchan-agent-runner`. *Undo:* put the old number back and restart.
3. **Optional: move the old shared folders aside**, when no agent is running. Nothing in this repo uses them now; other repos' scripts might.
   The login stays where it is.
   ```sh
   sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- bash -c 'mkdir -p old-141/claude old-141/home && find claude -mindepth 1 -maxdepth 1 ! -name .credentials.json -exec mv -t old-141/claude {} + && find home -mindepth 1 -maxdepth 1 ! -name .gitconfig -exec mv -t old-141/home {} +; for d in deps verify; do [ ! -e $d ] || mv $d old-141/; done; ls -A claude home'
   ```
   You see `.credentials.json` under `claude` and `.gitconfig` under `home`. *Undo:*
   ```sh
   sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- bash -c 'cp -an old-141/claude/. claude/; cp -an old-141/home/. home/; for d in deps verify; do [ ! -e old-141/$d ] || mv old-141/$d .; done'
   ```

**Undo #141:** go back to the release before it ([OPERATIONS.md](OPERATIONS.md#release-tool)), when no agent is running. It finds the stores as
it left them, with the newer branches in them. If you did step 3, undo that too. The older release drops the recorded heads; a later return to this one takes them from the
run records again, as at the first start.

### Work that was not saved

The ticket thread says `WORK NOT SAVED` with the run, the reason and the place. Start no new run on that ticket first: it would begin without this work,
and then the kept work is refused, because it would replace the newer work. Nothing blocks such a launch; it is a rule for C-chan and the owner.

1. **Remove the cause.** `STORE_DAMAGED` or a message about the branch store: step 1 above. "could not be saved": look for a damaged
   branch with [the store by hand](#the-store-by-hand). `UNIT_ACTIVE`: `sudo systemctl stop cchan-agent-<run>`.
2. **Save it**, as `ubuntu`, with the runner running. Put the run from the thread in the place of `RUN`:
   ```sh
   curl -s --unix-socket /home/ubuntu/personal-agent-data/agent-runner/runner.sock -X POST http://localhost/runs/RUN/save
   ```
   The answer has the run with `"unsaved":null` and its `head`; the thread says that the work is saved, and the next run continues from it. An
   `error` means that nothing changed for this run and the repository is still there; fix what it says and do it again.
3. **Only if the answer says `expected is unknown`:** the runner could not read the commit when the run ended, and since then other runs could
   write to that repository. The answer names the commit that is there now. Take it only if you know it from the agent's report on the thread:
   ```sh
   curl -s --unix-socket /home/ubuntu/personal-agent-data/agent-runner/runner.sock -X POST -d '{"commit":"COMMIT"}' http://localhost/runs/RUN/save
   ```

- **The answer says the work is saved, but the repository could not be deleted** (#146): the work is on the branch, the thread says so, and the run is kept in the runner's list
  with the delete still to do. Run the same `save` again: it only deletes, it does not save a second time. A run with unsaved work, or with this delete still to do, is never dropped from the runner's list.
- **No address is needed** to save (#146). A `cloneFrom` that was removed or broken since the run no longer stops it, so `NO_ADDRESS` cannot appear on a save; it still stops a new run on that repo.
- **`QUEUE_TIMEOUT`** (#146): a prepare or save waited more than 15 minutes for an earlier step on the same repo's store and was not started; nothing was changed. A step that hangs ends by itself after 5 minutes, so this means several long steps in a row. A save then keeps its repository as any failed save does: save it again, as described above.
- **A review** that ends while the store is damaged has no work of its own: its `runs/*.git` is deleted, the runner's log says why (`the save of review ... failed`), and the review keeps its verdict and takes no head from the store. If you see a `runs/*.git` left of a review from before #146, it can go: `sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- rm -rf runs/<unit>.git` (a work run's never).

**Why this is safe:** it is the runner's normal save. No git runs in the kept repository or the store; hooks and config planted there do nothing. Only the
commit that the runner saw at the end of the run is taken, and a commit id covers all of its content and history. The branch still needs its review.
Do not copy the repository or fetch from it by hand. *Undo:* there is none and none is needed: the branch only got the commits its run made.

With `GONE` there is nothing to save. With `LINK`, look where it points with `sudo ls -l /var/lib/cchan-agents/runs`; do not follow it as root, and send it to C-chan.

### The store by hand

These read a store without running git in it, so nothing planted there runs. As `ubuntu`, in one shell:

```sh
step() { sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- /usr/bin/env HOME=/nonexistent GIT_CONFIG_GLOBAL=/dev/null GIT_NO_REPLACE_OBJECTS=1 /bin/bash -c "$(cat /home/ubuntu/personal-agent/current/ops/agent-runner/run-workspace.sh)" run-workspace "$1" /var/lib/cchan-agents by-hand "${@:2}"; }
step check personal-agent
step bundle personal-agent agent/coder-1/t7 > /tmp/t7.bundle
```

- `check` prints `damaged: <branch> <commit>` for every branch that cannot be read whole, and then how many it read. A damaged commit that several
  branches share names all of them. Send the output to C-chan before you change anything: the damaged object can come from
  another copy of that branch, or the branch has to leave the store.
- `bundle` writes one branch to a file. Fetch from that file in your own clone: `git fetch /tmp/t7.bundle agent/coder-1/t7`.

### Recovering from aside

`repos/<repo>.git/aside.XXXXXX/` holds what the runner moved out of the way of a ref: a file where a folder had to be (say a ref `refs/heads/agent`), or a
folder where a file had to be. Nothing is deleted there, and the commits of such a ref are still in the store's packs. Before #146 two saves that ended together could,
rarely, move the folder the other one had just made into an `aside.*`; the save said `ok` and the branch was then missing. Since then the runner never runs two writing steps on one store at once. To look, as `ubuntu`, with no agent running:

```sh
sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- find repos/personal-agent.git -path '*/aside.*' -type f -exec sh -c 'echo "$1: $(cat "$1")"' x {} \;
```

Each line is a file that was a ref; its content is the commit. The path inside `aside.XXXXXX` starts with the last part of the old place, so
`aside.XXXXXX/agent/coder-1/t7` was `refs/heads/agent/coder-1/t7`. A branch that a run needs and that is missing is put back, only where nothing is now:

```sh
sudo cchan-sandbox-run --cwd /var/lib/cchan-agents -- sh -c 'mkdir -p repos/personal-agent.git/refs/heads/agent/coder-1 && cp -n repos/personal-agent.git/aside.XXXXXX/agent/coder-1/t7 repos/personal-agent.git/refs/heads/agent/coder-1/t7'
```

`cp -n` never overwrites; if the branch is there already, the aside copy is an older one and can stay. Do not delete an `aside.*`. A branch that comes back this way is
still "never recorded" for the runner unless a run ended on it, so it is not continued or reviewed: see [Which branch a run may continue](#which-branch-a-run-may-continue).

### Checked, and not checked (#141)

- **Checked** (`test/run-workspace.test.mjs`) with the real runner code, script and CLI 2.1.357, a local fake provider and a fake login: a run
  plants settings, `env`, hooks, memory, agents, commands, skills, rules, snapshots, shell and npm files and modules in ten places, and
  hooks, config, attributes, tags and replaced commits in the store. A later work run, a review and a resumed run on the same branch see
  none of it. Three runs at once; a stop, a timeout and a runner restart; the login in one file and in no argument, log or leftover. Putting
  the shared config, HOME, store tags, store config or a login copy back makes these tests fail.
- **Checked** the same way: a run on ticket 1 pushes a commit with a `SessionStart` hook and a changed `CLAUDE.md` to the branch of ticket 2,
  once before its first run and once between two runs. The hook does not run and the text reaches no prompt; the first is set aside, the
  second refused, also for a review. Without the head check these tests fail. Also: a pruned record, a state file without heads.
- **Checked** the same way: a store whose `commondir` and alternates name a planted folder with hooks, a planted remote and refs without
  commits. Before the change a hook from there ran in the hostile run's own cleanup, a later work run, a resumed run and a review; now nothing
  runs in these, nor in `branchInfo` and the merge's read. Without a runner, on the script's steps: links and a pipe in seven places of the
  store, a store and a cut-off run as the older release leaves them (and back to that release), a damaged file, a run's repository
  that is gone, damaged, a link, or full of planted config. The runner stopped before the save, after it, and after the deletion. Taking
  each of eight protections out makes a test fail.
- **Checked** on the script's steps: leftover `.lock` refs, every kind of name that git refuses, names that are in each other's way, and files or folders
  in the place of a ref, for save and prepare; a damaged commit on another branch, and that `check` names it. With the real CLI: a run whose work could not be
  saved, and the two `curl` lines above, taken from this page, against the runner's API on a socket, with hooks, config and another commit planted in the kept repository.
- **Not checked, because it needs root:** a stand-in played systemd. That `/tmp` is private was seen in a live run on this server; that systemd deletes it is
  its documented behaviour, and the runner looks after every run (step 1 shows it). A run through the real `sudo` and wrapper was not tried.
- **Not checked:** a real renewal of a login (only the lock), the relay on the server, and the other repos' own scripts.

## The login relay (#129)

**State: built and tested with fake logins, off by default. #129 did not install it; the owner does (steps below).**

**Decision (2026-12-23, #131): Blackout leaves it off for now. It is not installed, so gap 4 stays open by choice.** Do not install
or switch it on without a new decision from Blackout.

```
agent run (user cchan-agents)                    relay (its own systemd user)          provider
claude + every command it starts   -- HTTP -->   127.0.0.1:879, holds the login  -->   https://api.anthropic.com
holds only a placeholder                         swaps the placeholder for it
```

`ops/login-relay/relay.mjs` is one small service. With `"loginRelay": true` in the runner config, the runner starts the CLI with
`ANTHROPIC_BASE_URL=http://127.0.0.1:879` and a placeholder in `CLAUDE_CODE_OAUTH_TOKEN`. The relay:

- accepts only connections whose other end belongs to `cchan-agents` in the kernel's connection table (`/proc/self/net/tcp`);
- passes on only `POST /v1/messages` and `POST /v1/messages/count_tokens`, only to `https://api.anthropic.com`, and follows no
  redirect. In particular an agent cannot ask the account to create another key or token;
- drops the client's own credentials and cookies, and logs only method, path and status (`journalctl -u cchan-login-relay`);
- takes the login out of every answer in which the provider repeats it: a response header with it is left out, and in a normal,
  error or streamed body each copy becomes `*` characters, also when it is split over chunks. It asks for uncompressed answers and
  refuses a compressed one (`502`), because it cannot search that. Streaming is not held up: only the end of a chunk that could
  be the start of the login waits for the next chunk. What it cannot recognise is listed below;
- reads the login from systemd (`LoadCredential`). The file `/etc/cchan-login-relay/login` is readable by root only, and the
  service runs as a user systemd makes for it (`DynamicUser`), so agents cannot read its files, memory or environment;
- listens below port 1024, so no agent can take the port and pose as the relay while it is down.

### Options compared

| Option | Closes the gap? | Verdict |
|---|---|---|
| **Relay that adds the login outside the sandbox** | Yes: the login is not in the sandbox at all, whatever a command, hook, git config or swapped CLI does. | **Chosen.** Anthropic's guide for securing agents recommends this pattern ("run a proxy outside the agent's security boundary that injects credentials") and names `ANTHROPIC_BASE_URL` for it. See "Terms" below for the open point. |
| Claude Code's own Bash sandbox (bubblewrap) hiding the file | No. The documentation says it "isn't a security boundary": the Read tool, hooks and the CLI's own git commands run outside it. It also needs bubblewrap, socat and user namespaces, which our unit forbids. | Rejected |
| CLI and commands as two Unix users (`CLAUDE_CODE_SHELL_PREFIX`) | No. The prefix covers shell commands only. Read and the CLI's git commands still run as the user that holds the login, and the unit forbids changing user. | Rejected |
| Outbound network limited to a list of hosts | No. The login stays readable, and an allowed host (GitHub, or the provider with someone else's key) can carry it out. | Rejected; still useful later for other data |
| `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, file permissions | No. Same user, so the file stays readable. | Rejected |

### Terms: the owner must decide this

- **Documented:** a proxy that adds the credential; `ANTHROPIC_BASE_URL` with a subscription login behind it (the gateway must
  forward the OAuth header, which this relay does); `claude setup-token` for scripts. The CLI here is unmodified and the sign-in
  goes through Anthropic's own flow.
- **Doubtful:** no page describes a proxy that adds a *subscription* login; the gateway pages assume an API key there. The
  [legal page](https://code.claude.com/docs/en/legal-and-compliance) says developers may not "collect, store, or intermediate
  Claude.ai credentials or session tokens". The context is products that serve other users, and here the owner uses their own
  login for their own agents on their own server, but the sentence can be read more widely.
- **To be certain:** ask Anthropic, or use an API key. That is the clearly documented form, but it is billed per request. The
  relay refuses API keys today, so that nobody starts paying by accident. Accepting one is a small change (send `x-api-key`; give
  the CLI `ANTHROPIC_AUTH_TOKEN`), but the weekly usage readings would then probably stop.

### Renewal

The relay holds a one-year token from `claude setup-token`. Nothing renews it automatically, so two runs can never renew at the
same time. Once a year, or when runs fail with `NOT_SIGNED_IN`, the owner repeats steps 5 and 6. An empty or refused login ends
a run in seconds with that code. If the relay is down, the CLI retries for about 3 minutes and then fails with "Connection
refused" (`PROVIDER_ERROR`). A login file that is missing altogether counts as down: the service does not start without it.

### What it does not protect against

- **Using the login.** A command in the sandbox can send model requests through the relay and spend the plan's usage, as it can
  today (gap 2). The relay allows 64 requests at once and has no budget. An agent could also fill those 64 places and slow the
  others down.
- **Other data.** Worktrees, transcripts and prompts are still readable by every agent, and the network is still open.
- **Root or the owner's account.** Both can read the login or change the relay.
- **A changed copy of the login in an answer.** The relay finds exact copies only. If the provider sent the login back encoded
  (base64, JSON `\u` escapes), cut short, with other text in between, or spread over several streamed events (as a model writes
  text, a few characters per event), it would pass. The login travels only in the `Authorization` header, which is not part of
  what the model is given to read, so this needs a fault at the provider.
- **Spending when usage readings stop.** The budget guard allows Opus and Fable when it has no weekly reading
  (`usage()` in `src/agent-manager.mjs`), and the last reading counts only until its week resets. It is **not verified** that a
  real `setup-token` login still delivers the readings. If it does not, the guard is off without any message. Step 9 checks this.

### Steps for the owner

No agent runs these. Do them as `ubuntu`, not in a root shell; `sudo` is written where root is needed. Do them in this order, when
no agent is running (`agents_status`). Agents cannot start from step 3 until step 7. The old login keeps working until
step 8, so up to there going back is easy ("Undo").

1. **The release with #129 must be live.** The runner runs from `/home/ubuntu/personal-agent/current`, not from a checkout, so a
   merge to `main` alone changes nothing. Check:
   ```sh
   grep -c loginRelay /home/ubuntu/personal-agent/current/src/agent-runner.mjs
   ```
   A number above 0: go on. `0`: the release is older. With `"deploy": { "server": true }` in the runner config the runner
   releases a merge itself and restarts itself; wait for its report on the ticket. Otherwise release `main` by hand from
   `~/src/personal-agent` ([OPERATIONS.md](OPERATIONS.md#release-tool)). That restarts the companion, **not** the runner; here
   steps 3 and 7 do that.

   *If you skip this:* an older runner ignores `"loginRelay": true` without any message. Runs keep using the old login, and after
   step 8 they all fail with `NOT_SIGNED_IN`.
2. **Install the relay's files** from that same release (starts nothing):
   ```sh
   sudo bash /home/ubuntu/personal-agent/current/ops/login-relay/install.sh
   ```
   You see `installed in /usr/local/lib/cchan-login-relay; not started.`
3. **Stop the runner:** `sudo systemctl stop cchan-agent-runner`. No output. A run that is still active would be cut off.
4. **Check the separation with a fake login:**
   ```sh
   L=/usr/local/lib/cchan-login-relay
   $L/node $L/probe.mjs --print-fake | sudo install -m 0600 /dev/stdin /etc/cchan-login-relay/login
   sudo systemctl restart cchan-login-relay; sleep 2
   sudo journalctl -u cchan-login-relay -n 5 -o cat
   curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:879/v1/messages
   sudo cchan-sandbox-run -- /usr/local/lib/cchan-sandbox/bin/node $L/probe.mjs; echo "exit $?"
   sudo journalctl -u cchan-login-relay -n 40 -o cat | grep -c ' 401 '
   ```
   You see, in this order:
   - a line `listening on 127.0.0.1:879 for uid ...; login present`;
   - `403`: you are not the sandbox user, so the relay refuses you;
   - a `PROBE` line with `"leaks":[]` and with `"the relay"` under `looked`, then `exit 0`;
   - a number above 0: the relay reached the provider, which refused the fake login.

   Anything else: stop here and undo. One harmless exception: `exit 1` where every leak is a `files:` path under
   `claude/projects`, the transcript of an agent that printed the fake login while testing. The probe also opens the old login
   file, only to compare it with the fake one; it prints file names, never contents.
5. **Make the real token.** The temporary folder keeps your own login out of it:
   ```sh
   T=$(mktemp -d); CLAUDE_CONFIG_DIR=$T /home/ubuntu/.local/bin/claude setup-token; rm -r "$T"
   ```
   Sign in as it asks. It prints a token that starts with `sk-ant-oat`. Copy it, and clear the terminal after step 6.
6. **Store it** (typed hidden, not in the shell history) and restart the relay:
   ```sh
   sudo bash -c 'umask 077; read -rsp "Token: " t; printf %s "$t" > /etc/cchan-login-relay/login'
   sudo systemctl enable cchan-login-relay; sudo systemctl restart cchan-login-relay; sleep 2
   sudo journalctl -u cchan-login-relay -n 5 -o cat
   ```
   The last `listening` line must end with `login present`. `MISSING OR NOT A setup-token LOGIN` means a wrong paste: repeat.
   `read` keeps only the first line, so if the terminal broke the token over two lines, paste it again as one line; a shortened token
   can look fine here and then fails in step 7 with `NOT_SIGNED_IN`.
7. **Turn it on.** In `/home/ubuntu/.config/cchan-agent-runner/config.json` add `"loginRelay": true,` at the top level (next to
   `"projects"`). Then:
   ```sh
   python3 -m json.tool /home/ubuntu/.config/cchan-agent-runner/config.json > /dev/null && echo "config ok"
   sudo systemctl start cchan-agent-runner; sleep 3
   sudo journalctl -u cchan-agent-runner --since -1min -o cat | grep -o 'login relay.*'
   ```
   You see `config ok` and `login relay on`. `login relay off`: the setting is not in the right place. Nothing: the runner is an
   older release (step 1) or did not start (`systemctl status cchan-agent-runner`). Do not go on without `login relay on`.
   Then let C-chan launch one small run on haiku. It must finish, and
   `sudo journalctl -u cchan-login-relay -n 5 -o cat` must show `POST /v1/messages?beta=true 200`.
8. **Sign the old sandbox login out.** Agents could have read it, so it must stop being valid. The gap is closed only after this:
   ```sh
   sudo cchan-sandbox-run -- env HOME=/tmp CLAUDE_CONFIG_DIR=/tmp/claude CLAUDE_SECURESTORAGE_CONFIG_DIR=/var/lib/cchan-agents/claude /usr/local/lib/cchan-sandbox/bin/claude auth logout
   sudo test ! -e /var/lib/cchan-agents/claude/.credentials.json && echo "old login gone"
   ```
   You see `old login gone`. If the CLI says that Anthropic did not confirm the revocation, the old login may still work: end it at
   https://claude.ai/settings/claude-code. Look there in any case, and leave the new token's entry alone.
9. **Check the models and the usage readings.** Launch one small run each on haiku, sonnet and opus. All must finish. **After each
   one**, run:
   ```sh
   curl -s --unix-socket /home/ubuntu/personal-agent-data/agent-runner/runner.sock http://localhost/status | python3 -c \
     'import json,sys,time; w=json.load(sys.stdin)["manager"]["usage"]["weekly"]; print(w and (w["utilization"], time.ctime(w["at"]/1000)))'
   ```
   You see the weekly usage as a fraction and the time of the reading. That time must be **later than the start of the run**. An
   older time or `None` means readings no longer arrive, and then nothing stops Opus at 80%: launch no Opus or Fable agents until
   that is solved, or undo.

Later releases:

- A server release does not update the relay. After a change in `ops/login-relay/`, run step 2 again and
  `sudo systemctl restart cchan-login-relay`.
- Rolling the server back to a release from before #129 makes the runner ignore the setting. Runs then fail with `NOT_SIGNED_IN`
  until a newer release is live again or the sandbox is signed in.

### Undo

Do this when no agent is running.

1. `sudo systemctl stop cchan-agent-runner`
2. Set `"loginRelay": false` in `/home/ubuntu/.config/cchan-agent-runner/config.json`, or remove the line.
3. Only if you did step 8: sign the sandbox in again with the command in [AGENT-RUNNER.md](AGENT-RUNNER.md#setup-once), Setup step 4.
4. `sudo systemctl start cchan-agent-runner`. The check from step 7 now shows `login relay off`. One small run must finish.
5. Remove the relay:
   ```sh
   sudo systemctl disable --now cchan-login-relay
   sudo rm -r /etc/cchan-login-relay /usr/local/lib/cchan-login-relay /etc/systemd/system/cchan-login-relay.service
   sudo systemctl daemon-reload
   ```
6. If you did step 5 above, end the new token at https://claude.ai/settings/claude-code.

The sandbox then holds a login that agents can read again: gap 4 is open.

### Checked, and not checked

- **Checked here**, with fake logins and a local fake provider, with the real CLI 2.1.356 (`test/login-relay.test.mjs`): runs on
  haiku, sonnet and opus finish and report usage; a command inside the run finds the login in no environment, process, open file
  handle, file, CLI command or relay answer; the same probe does find it when the CLI holds the login itself; a lost login gives
  `NOT_SIGNED_IN`. With a provider that repeats the login in headers, a normal, error, split, compressed or streamed answer, it
  does not come back, and streamed events arrive one by one. The CLI uses the placeholder even while an old login is still stored
  (steps 7 and 8). `auth logout` removes the login file. The kernel refused to let a command read the CLI's memory.
- **Not checked here**, because it needs root or a real login: the separation between the two users and the unit file on this
  server (step 4 does that), a real model answer through the relay (step 7), and the provider accepting and reporting usage for a
  `setup-token` login (step 9). The steps were checked against the code, the deploy scripts and the installed runner unit, but
  not run as a whole.

## Steps for the owner (#130)

As `ubuntu` on the server, when no agent is running (`agents_status`), after this is merged and deployed. Safe on a server that is already
set up, also with the isolated merge check on, and safe to repeat. Runs keep working before, between and after the steps.

1. **Check that the new release is live:**
   ```sh
   ls /home/ubuntu/personal-agent/current/src/sandbox-programs.mjs
   ```
   You see the path. `No such file`: deploy first.
2. **Install the programs in their new place.** This is the normal sandbox setup; it needs about 0.5 GB on `/usr/local`.
   ```sh
   sudo bash /home/ubuntu/personal-agent/current/ops/sandbox/setup.sh
   ```
   You see `cchan sandbox installed: ... programs /usr/local/lib/cchan-sandbox/bin`, and that `/var/lib/cchan-agents/bin` is no longer used.
3. **Check it as the agents' user, and the merge check again:**
   ```sh
   sudo cchan-sandbox-run -- /usr/local/lib/cchan-sandbox/verify.sh | grep -E 'root|runs|result'
   sudo cchan-sandbox-run --merge -- /usr/local/lib/cchan-sandbox/merge-check.sh --self-check
   ```
   You see `ok` before each `only root can replace ...`, `... on PATH is root's` and `... runs`, then `result: PASS`, and
   `merge check: isolation PASS`. A `FAILED` line: do not go on; undo or send it to C-chan.
4. **Restart the runner and look at one run:**
   ```sh
   sudo systemctl restart cchan-agent-runner; sleep 3
   sudo journalctl -u cchan-agent-runner --since -1min -o cat | grep -o 'merge check.*'
   ```
   You see `merge check isolated; agent programs protected`. Then let C-chan launch one small run and one review. Both must finish.
5. **Look at the next merge.** Its ticket thread says `Check isolated: ...` as before.
6. **Update the server actions helper**, only if it is installed (`ls /usr/local/sbin/cchan-server-action`). It still starts `node` from
   the old place, as the agents' user in the sandbox. This keeps its switches, also the one for package installs:
   ```sh
   sudo sh /home/ubuntu/personal-agent/current/ops/server-actions/install.sh
   ```
7. **Later, optional: remove the old copies**, when you are sure you will not go back to a release from before #130 (it cannot start any
   agent without them), and after step 6:
   ```sh
   sudo rm -r /var/lib/cchan-agents/bin
   ```

If you skip all of this, everything works as before, the log says `agent programs NOT protected`, and gap 6 stays open.

To update the Claude CLI later: update the server's own `claude`, then steps 2 and 3.

### Undo (#130)

When no agent is running.

1. Go back to the release from before #130 ([OPERATIONS.md](OPERATIONS.md#release-tool)) and run **its** `setup.sh`:
   `sudo bash /home/ubuntu/personal-agent/current/ops/sandbox/setup.sh`. It puts the programs in the old place again, also after step 7.
   If you did step 6, also run its `ops/server-actions/install.sh`.
2. `sudo systemctl restart cchan-agent-runner`. One small run must finish. Gap 6 is open again.

Do not remove `/usr/local/lib/cchan-sandbox/bin`: the isolated merge check needs its `node`, and from #130 on every run needs both programs.

## Steps for the owner (#128)

As `ubuntu` on the server, when no agent is running, after this is merged and deployed. The order matters: the setting comes last.

1. **Check that the new release is live:**
   ```sh
   ls /home/ubuntu/personal-agent/current/ops/sandbox/merge-check.sh
   ```
   You see the path. `No such file`: deploy first.
2. **Install.** This is the normal sandbox setup. It also refreshes the agents' `node` and `claude` with the server's current ones.
   ```sh
   sudo bash /home/ubuntu/personal-agent/current/ops/sandbox/setup.sh
   ls -l /usr/local/lib/cchan-sandbox/{bin/node,merge-check.sh,properties-merge}
   ```
   You see `cchan sandbox installed: ...`, then three files that belong to `root root`.
3. **Check the isolation:**
   ```sh
   sudo -n /usr/local/sbin/cchan-sandbox-run --merge -- /usr/local/lib/cchan-sandbox/merge-check.sh --self-check; echo "exit $?"
   ```
   You see `merge check: isolated as run-u...` (the name and number differ each time), the node version,
   `merge check: isolation PASS` and `exit 0`. Anything else: stop here. Nothing has changed for merges yet.
4. **Check that npm works in there:**
   ```sh
   sudo -n /usr/local/sbin/cchan-sandbox-run --merge -- sh -c 'NODE_PATH=/usr/share/nodejs npm --version && NODE_PATH=/usr/share/nodejs npm view mineflayer@4.39.0 version'
   ```
   You see npm's version and `4.39.0`.
5. **Turn it on.** In `/home/ubuntu/.config/cchan-agent-runner/config.json`, inside `"merge"`: add `"isolated": true,` and set
   `"prepareCommand": ["node", "ops/sandbox/install-deps.mjs", "--fresh"]` and `"testCommand": ["node", "--test"]`. An older
   `testCommand` can name a program in the agents' folder; the isolated check hides that folder, so every merge would be refused.

   A repo that needs a browser or Maven needs its own root-owned copy and settings, because the check sees neither the agents' folder
   nor any HOME. On this server (#136) Pixel Starship uses `/usr/local/lib/cchan-merge-browser` (root-owned, Playwright 1.49.0) through
   the variables `BROWSER_DIR` and `CHROMIUM`, and `MAVEN_OPTS=-Duser.home=/tmp/home`, so that Maven writes in the check's own HOME.
   Variables go into that repo's `prepareCommand` and `testCommand` in `merge.repos.<repo>`, in front of the command:
   `["env", "NAME=value", "<command>", ...]`.

   Then:
   ```sh
   python3 -m json.tool /home/ubuntu/.config/cchan-agent-runner/config.json > /dev/null && echo "config ok"
   sudo systemctl restart cchan-agent-runner; sleep 3
   sudo journalctl -u cchan-agent-runner --since -1min -o cat | grep -o 'merge check.*'
   ```
   You see `config ok` and `merge check isolated`. `NOT isolated`: the setting is not inside `"merge"`.
6. **Check the first merge.** Its ticket thread says `Check isolated: ...`. If it says `Check refused: ...`, nothing was merged; send the
   text to C-chan or undo. The switch covers every repo, so look at the first `uhcos` merge as well: its `make all` was not
   tried in this unit.

If you skip all of this, merges keep working and say `CHECK NOT ISOLATED`. Setting `--fresh` alone (step 5) already closes the
shared `deps/` cache, but none of the other routes.

Later: a server release does not update these root-owned files. After a change in `ops/sandbox/` run steps 2 and 3 again. Rolling the
server back to a release from before #128 makes the runner ignore the setting: merges then run without isolation and do not say so.

### Undo (#128)

1. In the runner config set `"isolated": false` inside `"merge"`, or remove the line. `--fresh` can stay.
2. `sudo systemctl restart cchan-agent-runner`. The check from step 5 now shows `merge check NOT isolated`.
3. Optional: `sudo rm /usr/local/lib/cchan-sandbox/{merge-check.sh,properties-merge}`. There is no user to remove.
   **Leave `/usr/local/lib/cchan-sandbox/bin` alone:** since #130 every run and review starts its `claude` and `node` there. Without it
   the runner goes back to the copies in the agents' folder, so gap 6 is open again (only its log says so), or, if those
   were removed (step 7 for #130), no run can start. Removed by accident: run `setup.sh` again (step 2 for #130).

### Checked, and not checked (#128)

- **Checked here** (`test/merge-check.test.mjs`), with the real `merge-check.sh` in a stand-in for the unit (clean environment, new
  empty temp folder, same Unix user): each route in the table except the `bin/node` swap and the shared `deps/` link was tried
  against the old check, where it works, and against the new one, where it does not. The `deps/` link has its own test
  (`test/install-deps.test.mjs`). Also: every refusal, two checks at once, the wrapper's `--merge` profile with a fake `systemd-run`,
  the clone-config attack, and the whole suite
  inside the script, as four checks at once. In that run three Minecraft timing tests (`t70`) failed from load; that file passes on
  its own in the script, and two of the three also fail on the old `main` when eight copies run at once.
- **Not checked here**, because the sandbox has no root and no second user: that systemd starts `properties-merge` on this server
  (step 3); that the running copy cannot be opened by `cchan-agents`, that `/home` and `/var/lib/cchan-agents` are gone and that
  `/tmp` is deleted afterwards (systemd's documented behaviour; step 3 checks the first two from the inside, nothing checks the
  deletion except that the next check refuses a folder that is not empty); npm's download from inside the unit (step 4); that the
  owner's sudo rule accepts `--merge` (step 3); a real isolated merge with its push (step 6).
