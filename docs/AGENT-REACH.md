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
| Files | `ProtectSystem=strict`, `ProtectHome=yes`, `TemporaryFileSystem=/var/lib:ro /opt:ro /srv:ro /mnt:ro /media:ro`, `InaccessiblePaths` for logs, mail, backups, `/root`, `/etc/letsencrypt` and `/etc/ssl/private`. The one writable tree is `BindPaths=/var/lib/cchan-agents`. It holds **every** agent's worktrees, the bare clones (`repos/*.git`), `home`, `deps`, `merge`, `release` and `claude` (the agents' Claude Code config). All agents share one Unix user, so one agent can read and write another's worktree and any bare clone. The owner's home is not visible. |
| Network | `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6` and nothing else: **unrestricted outbound TCP and UDP**, including loopback. There is no `IPAddressDeny`, no `PrivateNetwork`. `docs/SANDBOX.md` says so ("Network: allowed") and lists the loopback services (companion on 4318, Postgres, Dovecot, game servers) as reachable, each behind its own login. |
| Credentials | None are written into the sandbox for GitHub, SSH, the Board or the owner (`docs/SANDBOX.md`: "the sandbox holds no credentials"; bare clones use public HTTPS; the agent gets no MCP servers: `--strict-mcp-config` with `{"mcpServers":{}}`). The prompt tells the agent not to look for credentials, but that is a prompt, not a mechanism. The sandbox's **own Claude login** is under `CLAUDE_CONFIG_DIR=/var/lib/cchan-agents/claude`, inside the writable tree, readable by every agent, **until the login relay is turned on** (#129, below). With the relay on, no login is inside the sandbox. |
| Privilege | `NoNewPrivileges=yes`, empty `CapabilityBoundingSet`, `RestrictSUIDSGID`, `RestrictNamespaces`, no sudo. |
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
3. **Agents can destroy each other's and shared state.** One Unix user owns all worktrees and the bare clones, so an agent can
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
6. **The sandbox's `bin/` is not protected from agents (found in #129).** `bin/`, `bin/node` and `bin/claude` belong to root,
   but the folder above, `/var/lib/cchan-agents`, belongs to `cchan-agents`. Its owner can rename `bin` and put another
   folder in its place, so an agent could swap the `claude` or `node` of later runs. Read from the permissions, not tried.
   With the relay on, a swapped CLI still finds no login, but it can falsify other runs. A fix would make the root folder
   root-owned.
7. **The merge's test run loaded the agents' package cache (found in #120, fixed in #128).** `deps/<lock-sha>/node_modules`
   is writable by the sandbox user and was linked into every worktree and into the merge's test copy, so an agent could change
   a package there and the run that decides a merge would load it. `test/install-deps.test.mjs` shows it. **Now:** the merge
   runs `node ops/sandbox/install-deps.mjs --fresh` as its `prepareCommand`: it deletes any `node_modules` in the throw-away
   test copy and runs `npm ci --ignore-scripts --no-bin-links` from the merged commit's lock file straight into it. The shared
   cache is neither read nor written. npm checks each package against the lock file's integrity hashes, also when it reuses a
   download from its own cache, so a changed cached download is refused. Install scripts do not run. There is no gap between
   check and use, because nothing is checked: the copy is new for each merge attempt. Why not verify the cache: a check leaves
   a window in which an agent can change a file before it is loaded, and hashing 500 MB costs about what an install does.
   **Time added per merge:** about 3.4 s (3.3 to 4.3 s measured, with a warm and an empty npm download cache) on one
   merge; three installs started at once on the busy server took 22 s. Agent worktrees still use the shared cache, which is fine
   for them: their test runs decide nothing. The tampered-cache test is `test/install-deps.test.mjs`.
   **Owner step:** the runner config must say `"prepareCommand": ["node", "ops/sandbox/install-deps.mjs", "--fresh"]`; see
   "Steps for the owner (#128)" below. Until then merges still use the cache and this gap is open.
8. **A queued launch re-checks the waiver at start (#128).** A work or review launch that skipped the word check (#120) is
   asked again right before it starts: the Board must still say the ticket is in that project and the manager must still hold
   the approval. If not, or if the Board cannot be read, today's check applies: the run fails with `HARD_LIMIT` and a Needs-you
   is raised. No owner step.

## The login relay (#129)

**State: built and tested with fake logins, off by default. #129 did not install it; the owner does (steps below).**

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
   sudo cchan-sandbox-run -- /var/lib/cchan-agents/bin/node $L/probe.mjs; echo "exit $?"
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
   sudo -u cchan-agents env -C / HOME=/var/lib/cchan-agents/home CLAUDE_CONFIG_DIR=/var/lib/cchan-agents/claude \
     /var/lib/cchan-agents/bin/claude auth logout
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

## Steps for the owner (#128)

No `setup.sh` run is needed. After this is merged and deployed:

1. Edit `/home/ubuntu/.config/cchan-agent-runner/config.json`: in `merge`, set
   `"prepareCommand": ["node", "ops/sandbox/install-deps.mjs", "--fresh"]` (and in any `merge.repos.<name>` that used
   `install-deps.mjs`). A prepareCommand without `--fresh` keeps the old behaviour.
2. `sudo systemctl restart cchan-agent-runner` when no agent is running.
3. Check: the next merge's log shows `{"ok":true,"fresh":true,...}` from the prepare step.
