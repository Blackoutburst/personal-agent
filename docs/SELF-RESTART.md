# C-chan restarts herself, with a countdown (#122)

Like "keep these display settings?": C-chan restarts her own service and then has a limited time (3 minutes by default) to
confirm, in a real model turn, that she works. Without that, the last state that worked comes back by itself. Restart only:
releasing a version keeps its own rules ([OPERATIONS.md](OPERATIONS.md)).

**State: built and tested against a fake service. Never installed, never run for real.** The server steps are under
[Install](#install-blackout-once-never-run-for-real).

## Parts

| Part | Runs as | Does |
| --- | --- | --- |
| Tool `server_restart_companion` | C-chan's turn | Asks for the restart, through the same path as every server action ([SERVER-ACTIONS.md](SERVER-ACTIONS.md)): companion, runner, `sudo -n cchan-server-action restart-companion` |
| `cchan-companion-restart` (`ops/server-actions/`) | root, in its own unit `cchan-companion-restart.service` | Saves the state, **holds the countdown**, restarts, rolls back |
| `src/self-restart.mjs` | the companion | Holds new messages, runs the confirmation turn, passes the code on, tells the owner how it ended |

The countdown is in a separate systemd unit, so it does not matter whether the companion starts, hangs or loops. The unit is
enabled: after a reboot it starts again and continues from its state file. It is Python with the standard library, like the
root helper, so a broken Node install does not break it.

## What is saved where

`/var/lib/cchan-self-restart/` (root, 0700):

| Path | Content |
| --- | --- |
| `state.json` | Where the restart is, its deadline, the hash of the code (never the code) |
| `saved/` | The last working state |
| `next/` | The state being tried; becomes `saved/` when confirmed, otherwise removed |
| `failed/` | What a rollback replaced, so an edit is not lost |

A state is: the release `~/personal-agent/current` points to, `~/personal-agent-config/pilot.json`,
`~/.config/personal-agent/owners.json`, the unit file `personal-agent-account.service` and its drop-ins (`.service.d/*.conf`).
Copies keep the owner and mode of the original; the folder above them is closed to everyone but root. Contents are never
logged; messages name files only. There is never more than one of each folder: `saved/` is replaced by the next restart,
`failed/` by the next rollback, and `failed/` is removed by the next confirmed restart.

**Not saved and never rolled back:** conversations, memory, everything else in `~/personal-agent-data`, and logins and keys.
A login that is put back could be an expired one. So an expired login is noticed and reported, but a rollback cannot repair it.

`~/personal-agent-data/self-restart/` (the owner account, 0600) is how the guard and the companion talk: `wake.json` (the
code, removed at the end), `confirm.json`, `report.json` (why a turn failed), `status.json` (no secrets).

### Which state counts as working

Often the configuration was edited just before the restart. Copying it at that moment would save the mistake. So:

1. No file changed since the running service started: what is on disk is what works. It is saved.
2. Something changed, and `saved/` belongs to the running process (it was confirmed or rolled back with it): `saved/` is kept.
3. Something changed and there is no such copy: refused with `NO_WORKING_STATE` and the names of the changed files. The owner
   restarts once by hand. This happens when a file is edited after a deploy or a manual restart and before the first restart
   by C-chan.

## The sequence

1. Checks: no other restart, at least 10 minutes since the last one ended, the companion is running, no release in progress. The
   release tool's own lock (`~/personal-agent/.release-lock`) is taken until the end, so a deploy in between is refused with `LOCKED`.
2. The state is saved, the code and `state.json` are written, the guard's unit is started. **Armed.**
3. The companion holds new messages: they are stored and wait. The guard waits at most 2 minutes until no turn is running
   (C-chan's own turn has to end too). Otherwise nothing is restarted (`TURN_RUNNING`).
4. `daemon-reload`, restart. The countdown starts: 180 seconds, or `confirmSeconds` from 60 to 600.
5. The new process reads the code when it starts and runs a turn with C-chan's normal model, login and tools, before any waiting message.
   It calls `confirm_restart` with the code. The guard compares it with the hash. A failed turn is tried again until time is up.
6. Confirmed: `next/` becomes `saved/`. Waiting messages are answered. The owner gets one message.

**Who can confirm.** The guard accepts only the right code. The companion takes a code only from the tool, with a token that
exists only while the confirmation turn runs. The health check and the failure report have no way to stop the countdown. Limit: the server puts
the code into the prompt, so it holds it for a moment; this protects against a broken setup, not against hostile server code.

## How each failure ends

| What happens | End |
| --- | --- |
| Never starts, crash loop, hangs, no answer, wrong code, an old code | Rollback when the time is up |
| `systemctl restart` fails | Rollback at once |
| Usage limit or provider outage | **Rollback too**, but the message says so and that the new setup was not proven wrong |
| Reboot before the confirmation | The boot counts as the restart, and one full new countdown starts. A second reboot: rollback |
| Reboot during a rollback | The rollback is finished |
| The guard itself is killed | systemd starts it again; same deadline |
| Rollback fails (files cannot be restored, or not healthy within 60 s) | It stops there: one restart, no further try. `rollback_failed` |

**Rollback** is: copy what is there to `failed/`, restore `saved/`, `daemon-reload`, one restart, health check (`/api/status`).

**Why an outage also rolls back.** The report of an outage comes from server code, and server code must not be able to stop the
countdown. The old state is known to work once the provider is back; the new one is not. Told apart are: usage limit, provider not
reachable or overloaded, not signed in, and everything else. This goes by the provider's error text, so an unknown wording counts as "everything else".

**When the rollback fails, nobody is told automatically.** Every message to the owner (app, push, Discord) is sent by the
companion, and there is no other route today. What is left: the app does not answer, `journalctl -u cchan-companion-restart`,
`status.json`, and the runner's log. If the companion comes up later, it sends the message then.

**The owner's messages.** Messages sent while the server is up are stored and answered after the end, by whichever version won.
While the process is really down (seconds), the app shows an error and keeps the text to send again.

## By hand (plain terminal, needs nothing but Python)

```sh
sudo cchan-companion-restart restore
```

It ends a running countdown, restores the last working state, restarts once and checks the health. `sudo cchan-companion-restart status`
shows where things are.
