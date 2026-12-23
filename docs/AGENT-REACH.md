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
| Credentials | None are written into the sandbox for GitHub, SSH, the Board or the owner (`docs/SANDBOX.md`: "the sandbox holds no credentials"; bare clones use public HTTPS; the agent gets no MCP servers: `--strict-mcp-config` with `{"mcpServers":{}}`). The prompt tells the agent not to look for credentials, but that is a prompt, not a mechanism. The sandbox's **own Claude login** is under `CLAUDE_CONFIG_DIR=/var/lib/cchan-agents/claude`, inside the writable tree, readable by every agent. |
| Privilege | `NoNewPrivileges=yes`, empty `CapabilityBoundingSet`, `RestrictSUIDSGID`, `RestrictNamespaces`, no sudo. C-chan's server actions ([SERVER-ACTIONS.md](SERVER-ACTIONS.md)) are out of reach too: they need sudo or the runner's socket under `/home`. |
| Tools | `--permission-mode bypassPermissions`: the sandbox is the only boundary. Review and read-only agents get `Edit,MultiEdit,Write,NotebookEdit` denied, but their Bash is not restricted (the runner checks afterwards that the branch did not change). |
| Resources | The slice caps CPU (400%), memory (6 GB), tasks (1024); each run has `maxTurns` and `maxSeconds` (config limits). |

## What stops each hard limit now

| Limit | Stopped by | Holds? |
|---|---|---|
| **Deployment** | Agents have no GitHub or server credentials and no sudo. Only the runner merges and pushes (owner-side, with the owner's identity, `src/agent-merge.mjs`) after the merge gate: an `accept` decision that cites an independent reviewer's approval of the exact head, a test run of the merge, and a push to `config.merge.origin` (never the sandbox's clone). Deploy runs only when `config.deploy.server === true` (`src/agent-runner.mjs`), the desktop release only when `config.release.desktop` is on; the example config has both off. Tests: `server-deploy.test.mjs` "with config.deploy off ..."; `agent-merge.test.mjs` merge gate tests. | Yes for the agent itself. **Gap 1** below for what a merged change can do once deploy is on. |
| **Spending** | The weekly usage gate: no Opus or Fable launch at or above 80% (`manager.checkLaunch`; test `agent-manager.test.mjs` "budget"; #120 keeps it on waived launches). No payment credentials exist in the sandbox. | Partly. **Gap 2**. |
| **Deleting things** | Worktrees are the agent's own; `docs/SANDBOX.md` says the sandbox cannot write outside its root. Nothing outside `/var/lib/cchan-agents` is writable. The remote is public HTTPS without credentials, so a force-push or branch delete on GitHub is impossible from the sandbox. Merge refuses a head that is not the reviewed one. | Partly. **Gap 3**. |
| **Credentials** | None are stored for GitHub/SSH/Board/the owner. The Board is reached only by the runner. The agent's own prompt forbids using them. | Mostly. **Gap 4** (the sandbox's Claude login; loopback services). |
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
   open, so a hostile or injected agent can send that login anywhere. Loopback services are reachable and rely on their own
   logins. The fix would be an egress allow-list (GitHub, npm, the model API) and `IPAddressDeny` for local services.
5. **Prompt injection is the remaining path for "security".** Ticket text is context for the agent, and the agent runs with
   `bypassPermissions`. What an injected agent can do is bounded by the table above (it cannot push, deploy or reach the
   owner's files), not by anything it is told.
