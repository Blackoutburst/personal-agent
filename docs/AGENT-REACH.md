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
same time. Once a year, or when runs fail with `NOT_SIGNED_IN`, the owner repeats steps 5 and 6. A missing or refused login ends
a run in seconds with that code. If the relay is down, the CLI retries for about 3 minutes and then fails with "Connection
refused" (`PROVIDER_ERROR`).

### What it does not protect against

- **Using the login.** A command in the sandbox can send model requests through the relay and spend the plan's usage, as it can
  today (gap 2). The relay allows 64 requests at once and has no budget. An agent could also fill those 64 places and slow the
  others down.
- **Other data.** Worktrees, transcripts and prompts are still readable by every agent, and the network is still open.
- **Root or the owner's account.** Both can read the login or change the relay.
- **The provider repeating the login in an answer.** The relay does not search answers for it.

### Steps for the owner

No agent runs these. Run them from an up-to-date checkout of `main`. Until step 7 nothing changes for agent runs. Do them when
no agent is running (`agents_status`).

1. Install the files (starts nothing): `sudo ops/login-relay/install.sh`
2. Stop new runs, then sign the old sandbox login out. Agents could have read it, so it must stop being valid:
   ```sh
   sudo systemctl stop cchan-agent-runner
   sudo -u cchan-agents env HOME=/var/lib/cchan-agents/home CLAUDE_CONFIG_DIR=/var/lib/cchan-agents/claude \
     /var/lib/cchan-agents/bin/claude auth logout
   sudo test ! -e /var/lib/cchan-agents/claude/.credentials.json && echo "old login gone"
   ```
   The documentation says a logout revokes the credential for Console sign-ins; for a subscription login that is an assumption.
   Check in the Claude account's settings that this old session is gone, and end it there if it is not.
3. Check the separation with a **fake** login first:
   ```sh
   L=/usr/local/lib/cchan-login-relay
   $L/node $L/probe.mjs --print-fake | sudo install -m 0600 /dev/stdin /etc/cchan-login-relay/login
   sudo systemctl start cchan-login-relay
   sudo journalctl -u cchan-login-relay -n 1 -o cat      # listening on 127.0.0.1:879 ... login present
   curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:879/v1/messages      # as yourself: 403
   sudo cchan-sandbox-run -- /var/lib/cchan-agents/bin/node $L/probe.mjs; echo "exit $?"
   ```
   The probe must print `"leaks":[]` and `exit 0`, and `looked` must contain `the relay`. If not, stop and undo.
   One harmless exception: a transcript under `claude/projects` of an agent that printed the fake login while testing.
4. The log must show `401` lines for the probe's requests: the relay reached the provider and the fake login was refused.
5. Make the real token. The temporary folder keeps your own login out of it: `CLAUDE_CONFIG_DIR=$(mktemp -d) claude setup-token`
6. Store it (typed hidden, not in the shell history) and restart:
   ```sh
   sudo bash -c 'umask 077; read -rsp "Token: " t; printf %s "$t" > /etc/cchan-login-relay/login'
   sudo systemctl enable cchan-login-relay && sudo systemctl restart cchan-login-relay
   ```
7. Put `"loginRelay": true` in `~/.config/cchan-agent-runner/config.json`, then `sudo systemctl start cchan-agent-runner`.
8. Launch one small run each on haiku, sonnet and opus. Check that they finish and that `agents_status` shows new usage readings.

A server release does not update the relay. After a change in `ops/login-relay/`, run step 1 again and restart the relay.

**Undo:** set `"loginRelay": false`, sign the sandbox in again (AGENT-RUNNER.md, Setup step 4), then:

```sh
sudo systemctl restart cchan-agent-runner
sudo systemctl disable --now cchan-login-relay
sudo rm -r /etc/cchan-login-relay /usr/local/lib/cchan-login-relay /etc/systemd/system/cchan-login-relay.service
sudo systemctl daemon-reload
```

Then end the `setup-token` session in the Claude account's settings.

### Checked, and not checked

- **Checked here**, with fake logins and a local fake provider, with the real CLI 2.1.356 (`test/login-relay.test.mjs`): runs on
  haiku, sonnet and opus finish and report usage; a command inside the run finds the login in no environment, process, open file
  handle, file, CLI command or relay answer; the same probe does find it when the CLI holds the login itself; a lost login gives
  `NOT_SIGNED_IN`. The kernel refused to let a command read the CLI's memory.
- **Not checked here**, because it needs root or a real login: the separation between the two users and the unit file on this
  server (step 3 does that), a real model answer through the relay, and the provider accepting and reporting usage for a
  `setup-token` login (step 8).
