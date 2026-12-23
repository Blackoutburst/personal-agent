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
`failed/` by the next rollback, and `failed/` is removed by the next confirmed restart. Until then they stay, without a time limit.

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
   release tool's own lock (`~/personal-agent/.release-lock`) is taken until the end, so a deploy in between fails with `LOCKED` and has to be repeated.
2. The guard's unit is started; it waits for the arming process to end. The state is saved, the code and `state.json` are written.
   **Armed.** If the arming process is killed in between, the unit calls the restart off and gives the release lock back.
3. The companion holds new messages: they are stored and wait. The guard waits at most 2 minutes until no turn is running
   (C-chan's own turn has to end too). Otherwise nothing is restarted (`TURN_RUNNING`).
4. `daemon-reload`, restart. The countdown starts: 180 seconds, or `confirmSeconds` from 60 to 600.
5. The new process reads the code when it starts and runs a turn with C-chan's normal model, login and tools, before any waiting message.
   It calls `confirm_restart` with the code. The guard compares it with the hash. A failed turn is tried again until time is up.
6. The right code came: the same process has to keep running for 15 more seconds, also past the deadline. A new start or a stop in
   that time is a rollback. Crashes before the confirmation do not count.
7. Confirmed: `next/` becomes `saved/`. Waiting messages are answered. The owner gets one message.

**Who can confirm.** The guard accepts only the right code. The companion takes a code only from the tool, with a token that
exists only while the confirmation turn runs. The health check and the failure report have no way to stop the countdown. Limit: the server puts
the code into the prompt, so it holds it for a moment; this protects against a broken setup, not against hostile server code.

## How each failure ends

| What happens | End |
| --- | --- |
| Never starts, crash loop, hangs, no answer, wrong code, an old code | Rollback when the time is up |
| `systemctl restart` fails | Rollback at once |
| Confirmed, then crashed or stopped within 15 seconds | Rollback at once (`UNSTABLE`). A crash later than that is not noticed |
| Usage limit or provider outage | **Rollback too**, but the message says so and that the new setup was not proven wrong |
| Reboot before the confirmation, or in the 15 seconds after it | The boot counts as the restart, and one full new countdown starts. A second reboot: rollback |
| Reboot during a rollback | The rollback is finished |
| The guard itself is killed, by any signal, or crashes | systemd starts it again after 3 s, as often as needed; same deadline. Only `systemctl stop` ends it (until the next boot) |
| Rollback fails (files cannot be restored, or not healthy within 60 s) | It stops there: one restart, no further try. `rollback_failed` |

**Rollback** is: copy what is there to `failed/`, restore `saved/`, `daemon-reload`, one restart, health check (`/api/status`).

**Why an outage also rolls back.** The report of an outage comes from server code, and server code must not be able to stop the
countdown. The old state is known to work once the provider is back; the new one is not. Told apart are: usage limit, provider not
reachable or overloaded, not signed in, and everything else. This goes by the provider's error text, so an unknown wording counts as "everything else".

**When the rollback fails, nobody is told automatically.** Every message to the owner (app, push, Discord) is sent by the
companion, and there is no other route today. What is left: the app does not answer, `journalctl -u cchan-companion-restart`,
`status.json`, and the runner's log. If the companion comes up later, it sends the message then.

**The final result** is written to `status.json` again when the guard ends and at every later start of its unit, so a failed write or a
kill at that moment does not lose it. If the folder stays unusable the guard gives up after 10 minutes, until the next boot.

**The owner's messages.** Messages sent while the server is up are stored and answered after the end, by whichever version won, or
after 15 minutes without a result. The result is still told when it comes later.
While the process is really down (seconds), the app shows an error and keeps the
text to send again; Discord messages from that time are read afterwards, also after a restore by hand. If that restore follows a failed
rollback, they are read from the start of the whole outage, and the owner gets one message for both. A group chat or game turn in the new process is not held and can
delay the confirmation turn.

## By hand (plain terminal, needs nothing but Python)

```sh
sudo cchan-companion-restart restore
```

It ends a running countdown, restores the last working state, restarts once and checks the health. It first prints the saved release and
its date. `sudo cchan-companion-restart status` shows where things are.

**The saved state can be old.** Only C-chan's own restarts renew it, not a release and not a restart by hand. If a newer release or
configuration runs since then, the command changes and stops nothing and answers `OLD_STATE`, with the saved release and its date. To go back to it anyway:

```sh
sudo cchan-companion-restart restore old
```

No extra word is needed during a countdown, when the saved state belongs to the running process or is exactly what is on disk, and
after a failed rollback as long as nothing was changed since. The last one also holds when the link `~/personal-agent/current` is missing or broken: the restore makes it again. To undo only a release, `ops/release.mjs rollback` is the right command.

If it answers `NO_SPACE`, the disk is full: **free some space, then run the same command again.** Before it changes anything it tries out
whether everything fits. What happened depends on whether a restart was in progress; the answer says which:

- No restart in progress: nothing was changed, the service was not touched, and no lock is left. Nothing goes on by itself.
- During a countdown: the countdown has ended and the restore is noted, so the new setup can no longer be confirmed. Nothing was restarted yet.
  As soon as there is space the unit finishes the restore by itself; the same command does it too. If the unit could not be started, the
  answer says so: nothing goes on by itself then, and the same command is the way. If not even that could be noted, the
  answer is the first one and the countdown goes on.

If the disk fills up in the moment after that check, the command says so and waits for space.

**Closed terminal (SIGHUP), Ctrl-C or a stop (SIGTERM) during a restore by hand.** It makes no difference whether the signal reaches only the
command or, as from a terminal, also the `systemctl` it started. The command ends without an answer. What else happens depends on when it comes:

| When | What happens |
| --- | --- |
| It waits: for `systemctl`, for another restore by hand (which can wait for disk space without a limit), or for the lock of a restart that is just being asked for | Ends at once. Nothing was changed; a countdown goes on with the same deadline |
| It checks the space | **Cannot be stopped at once:** the signal is noted until the check is over. That is normally a moment, but as long as the disk takes if it hangs. Then it ends, nothing was changed, no release lock is left; a countdown goes on and keeps its own lock |
| The restore is noted | Ends as soon as the note is written. The unit finishes the restore, with the same release lock, and gives the lock back at the end. The same command finishes it too |

- Several signals during the check count as one: the first decides how the command ends.
- A signal that was ignored when the command started (`nohup sudo cchan-companion-restart restore`) stays ignored; the restore goes on
  when the terminal closes.
- A restore that is **suspended** (Ctrl-Z) during a countdown holds the lock: the new process of the unit waits behind it, so no rollback runs, however late it gets, until `fg`
  continues the restore or it is killed. Do not leave it suspended.
- If the unit could not be started, the command says so at the start: nothing finishes the restore then if it is cut off. Leave it running, or run the same command again.

This works because the command never stops the unit, it only restarts it: the new process of the unit waits until the command has ended, however
that happens, and then goes on with what is noted. So a countdown is never without its unit, only paused; its deadline does not move.
If the command takes longer than the deadline and is then stopped before the restore is noted, the countdown ends with its rollback right away.

If it answers `NOT_STOPPED`, `systemctl` failed and the countdown could not be interrupted. Nothing was changed and the countdown goes on. Run the same command
again. If that does not help: `sudo systemctl stop cchan-companion-restart.service`, then the same command again. After that `stop` the countdown stands still until the
command has restored, the unit is started again, or the next boot.

If it answers `RELEASE_RUNNING` and no release is running, a lock was left behind: `rmdir ~/personal-agent/.release-lock`, then again.
Before the first restart by C-chan there is no saved state (`NO_WORKING_STATE`); use `ops/release.mjs rollback` then.

## Install (Blackout, once; never run for real)

After the review and the merge, from a clean checkout of the reviewed commit. Steps 1 to 3 change nothing about the running companion.

```sh
less ops/server-actions/cchan-companion-restart                    # 1. runs as root
sudo sh ops/server-actions/install.sh                              # 2. also puts the #121 files in place again
systemctl is-enabled cchan-companion-restart                       # 3. enabled
systemctl show personal-agent-account -p InvocationID -p ExecMainStartTimestampMonotonic     # both have a value
sudo cchan-companion-restart status                                # {"restart": {...null}, "saved": null}
```

4. Release this version as usual (companion and runner). Without it the companion does not know the confirmation, and every restart would roll back.
5. Compare the paths in `class Conf` of the script with the installed unit (`systemctl cat personal-agent-account`): the
   configuration files, the data folder, the port. They are fixed in the script; another path there means it saves the wrong file.
6. First real try, at a quiet moment with a terminal open: ask C-chan to restart herself, and watch `journalctl -fu cchan-companion-restart`.
   Expected: `armed`, `restarting`, `waiting`, `confirming`, `confirmed`, and her message.
7. The rollback, at least 10 minutes after step 6: put a model name that does not exist in `owners.json`, ask her to restart, and wait. Expected after about 3 minutes:
   the old `owners.json` is back and she says why. Do this within the same run of the service as step 6, or it is refused with `NO_WORKING_STATE`.
8. The reboot: only if a reboot is planned anyway, during step 6.

Off: `sudo touch /etc/cchan-server-actions.off` stops new restarts; one in progress still finishes. Remove: [SERVER-ACTIONS.md](SERVER-ACTIONS.md#remove).

## Known limits

- **Full disk.** The countdown goes on: its small files are overwritten in place, which needs no new space. Restoring does need space
  (new copies of the configuration files). So free space first; the guard tries again every 10 seconds, without an end, and
  then does its one restart. Until then the tried setup stays, releases answer `LOCKED`, and the journal says that the disk is full. A confirmation
  needs a little space too, because the companion has to write a file. The copy in `failed/` is left out if it is what does not fit for more than a minute.
- **A step that cannot be stored at all** (for example a read-only disk): the guard goes on from memory. Only if it is also killed just then
  could the rollback restart happen twice. A restore by hand that is stopped then is not finished by the unit: run it again, after removing the lock if it answers `RELEASE_RUNNING`.
- After 30 minutes without an end (a disk that stays full) the runner's log says `UNCONFIRMED`; the guard goes on and the owner is still told.
- If the arming process is killed in the instant between taking the release lock and noting it, the lock stays: see `RELEASE_RUNNING` above.
  The same holds for a restore by hand without a restart in progress that is killed without a chance to tidy up (`kill -9`, power loss) between taking
  the lock and noting the restore, which is as long as the space check takes. A countdown goes on also after `kill -9`, but if a child of the restore (for example the
  space check) still hangs on the disk, only when that child ends: the lock is held as long as any process has it open.
  Ctrl-C, a closed terminal and a plain `kill` leave the lock only if the restore could not be noted at all (the read-only disk above).
- Discord messages are read afterwards up to 100 per outage. If the companion went down by itself, without a restart of hers, a restore by
  hand only reads those from the moment of the restore.
- On her own wakes the tool needs a ticket in an approved project, like the other server actions.

## Not covered by the tests

They use a fake systemd, clock, provider and Discord; the signals during a restore by hand are tried with real processes and a fake `systemctl`. Not tried: root dropping to the companion's account, real `systemctl` and its
unit (also its new start after a signal), a disk that is really full, a real reboot, a real model turn.
