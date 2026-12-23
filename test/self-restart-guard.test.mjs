// The countdown of C-chan's self-restart (#122, docs/SELF-RESTART.md): the root-side guard against a fake systemd, companion
// and clock (test/fixtures/self-restart-machine.py). Time moves only when the guard sleeps, so no test depends on how busy
// the machine is. Nothing here restarts or reads anything real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)), GUARD = join(HERE, '..', 'ops', 'server-actions', 'cchan-companion-restart');
const A = 'a'.repeat(40), B = 'b'.repeat(40), UNIT = 'personal-agent-account.service', GOOD = '{"owners":"secret-good"}', BAD = '{"owners":"secret-bad-model"}';
const MINUTE = 60;

function machine(t) {
  const dir = mkdtempSync(join(tmpdir(), 'self-restart-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const p = Object.fromEntries(['state', 'release', 'data', 'config', 'units'].map(name => [name, join(dir, name)]));
  for (const path of Object.values(p)) mkdirSync(path);
  for (const sha of [A, B]) { mkdirSync(join(p.release, 'releases', sha), { recursive: true }); writeFileSync(join(p.release, 'releases', sha, 'server.mjs'), ''); }
  symlinkSync(join('releases', A), join(p.release, 'current'));
  p.pilot = join(p.config, 'pilot.json'); p.owners = join(p.config, 'owners.json'); p.unit = join(p.units, UNIT); p.lock = join(p.release, '.release-lock');
  writeFileSync(p.pilot, '{"pilot":1}', { mode: 0o600 }); writeFileSync(p.owners, GOOD, { mode: 0o640 }); chmodSync(p.owners, 0o640); writeFileSync(p.unit, '[Service]\nModel=1\n');
  writeFileSync(join(p.data, 'conversation.sqlite'), 'before');
  const conf = { owner: userInfo().username, root: p.state, release_root: p.release, data: p.data, files: [p.pilot, p.owners], units: p.units };
  const run = (...steps) => {
    const r = spawnSync('python3', ['-B', join(HERE, 'fixtures', 'self-restart-machine.py')], { input: JSON.stringify({ conf, steps }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    for (const secret of ['secret-good', 'secret-bad']) assert.ok(!r.stderr.includes(secret), 'contents are never logged');
    const out = JSON.parse(r.stdout);
    for (const code of out.at(-1).codes.filter(Boolean)) assert.ok(!r.stderr.includes(code), 'the code is never logged');
    return out;
  };
  const share = name => { try { return JSON.parse(readFileSync(join(p.data, 'self-restart', name), 'utf8')); } catch { return null; } };
  return { p, conf, run, share };
}
const confirm = (after = 20, extra = {}) => ({ do: 'confirm', after, ...extra });
const arm = (plan = {}, extra = {}) => ({ do: 'arm', plan, ...extra });
// First a confirmed restart, so a working state is known, then an edit that breaks something.
const broken = (p, plan, text = BAD) => [arm({ at: [confirm()] }), arm(plan, { later: 11 * MINUTE, edit: { [p.owners]: text } })];

test('confirmed: the right code stops the countdown; one restart; everything is tidied', t => {
  const { p, run, share } = machine(t), [r] = run(arm({ at: [confirm()] }));
  assert.equal(r.state, 'confirmed'); assert.equal(r.restarts, 1); assert.equal(r.waited, 20 + 15);
  assert.deepEqual(r.calls, ['start --no-block cchan-companion-restart.service', 'daemon-reload', `reset-failed ${UNIT}`, `restart ${UNIT}`]);
  assert.equal(share('wake.json'), null); assert.equal(share('status.json').state, 'confirmed'); assert.equal(share('status.json').attempt.ok, true);
  assert.ok(!existsSync(p.lock), 'releases are possible again'); assert.deepEqual(readdirSync(p.state).filter(name => name !== 'state.json'), ['saved']);
  assert.ok(!readFileSync(join(p.state, 'state.json'), 'utf8').includes(r.codes[0]), 'the guard keeps only a hash of the code');
});

test('the saved state: owner and modes kept, closed to others, complete, and no conversation in it', t => {
  const { p, run } = machine(t); run(arm({ at: [confirm()] }));
  const saved = join(p.state, 'saved'), manifest = JSON.parse(readFileSync(join(saved, 'manifest.json'), 'utf8'));
  assert.equal(manifest.release, `releases/${A}`); assert.deepEqual(manifest.files.map(item => item.path), [p.pilot, p.owners, p.unit]);
  assert.equal(statSync(saved).mode & 0o777, 0o700);
  manifest.files.forEach((item, index) => {
    const copy = statSync(join(saved, String(index))), original = statSync(item.path);
    assert.deepEqual([copy.mode, copy.uid, copy.gid], [original.mode, original.uid, original.gid]);
  });
});

test('no answer: after exactly the countdown the last working state is back, with one restart', t => {
  const { p, run, share } = machine(t), r = run(...broken(p, {})).at(-1);
  assert.equal(r.state, 'rolled_back'); assert.equal(r.reason, 'NO_ANSWER'); assert.equal(r.config, GOOD); assert.equal(r.restarts, 2, 'the restart and the one after the rollback');
  assert.equal(statSync(p.owners).mode & 0o777, 0o640); assert.equal(share('status.json').state, 'rolled_back'); assert.equal(share('wake.json'), null); assert.ok(!existsSync(p.lock));
  assert.equal(readFileSync(join(p.state, 'failed', '1'), 'utf8'), BAD, 'the edit is kept aside');
  assert.equal(readFileSync(join(p.data, 'conversation.sqlite'), 'utf8'), 'before');
  // One second before the end still counts, at the end no longer.
  const early = machine(t); assert.equal(early.run(arm({ at: [confirm(175)] }))[0].state, 'confirmed');
  const late = machine(t); assert.equal(late.run(arm({ at: [confirm(180)] }))[0].state, 'rolled_back');
  const long = machine(t); assert.equal(long.run(arm({ at: [confirm(590)] }, { seconds: 600 }))[0].state, 'confirmed');
});

test('never starts, and a crash loop: both end in the rollback', t => {
  for (const plan of [{}, { at: [10, 20, 30, 40].map(after => ({ do: 'crash', after })) }]) {
    const { p, run } = machine(t), r = run(...broken(p, plan, 'dead')).at(-1);
    assert.equal(r.state, 'rolled_back'); assert.equal(r.config, GOOD); assert.equal(r.restarts, 2);
  }
  const { p, run } = machine(t), r = run(...broken(p, { restart_fails: 1 })).at(-1);
  assert.equal(r.reason, 'RESTART_FAILED'); assert.equal(r.state, 'rolled_back'); assert.equal(r.config, GOOD);
});

test('confirmed and then crashed again: rolled back; crashes before the confirmation do not matter once it stays up', t => {
  const crash = after => ({ do: 'crash', after, run: 3 });
  for (const event of [crash(45), { do: 'stop', after: 45, run: 3 }]) {
    const m = machine(t), r = m.run(...broken(m.p, { at: [crash(10), crash(20), crash(30), confirm(40, { run: 3 }), event] })).at(-1);
    assert.deepEqual([r.state, r.reason, r.config, r.restarts], ['rolled_back', 'UNSTABLE', GOOD, 2], event.do);
  }
  const m = machine(t), r = m.run(arm({ at: [10, 20, 30].map(after => ({ do: 'crash', after })).concat(confirm(40)) }))[0]; assert.deepEqual([r.state, r.waited], ['confirmed', 40 + 15]);
  // A reboot in these seconds: she confirms once more.
  const reboot = { do: 'reboot', after: 25, run: 2 };
  assert.equal(machine(t).run(arm({ at: [confirm(), reboot, confirm(60, { run: 3, with: { attempt: 'again' } })] }))[0].state, 'confirmed');
  assert.deepEqual(machine(t).run(arm({ at: [confirm(), reboot] })).map(step => [step.state, step.reason]), [['rolled_back', 'NO_ANSWER']]);
});

test('the countdown does not need the companion\'s folder: unusable after arming, it still ends in the rollback', t => {
  const m = machine(t), r = m.run(arm({ at: [confirm()] }), arm({ lose_folder: true }, { later: 11 * MINUTE, edit: { [m.p.owners]: BAD } })).at(-1);
  assert.deepEqual([r.state, r.reason, r.config, r.restarts, r.cuts], ['rolled_back', 'NO_ANSWER', GOOD, 2, undefined]);
});

test('a wrong code, the code of an earlier restart, or another id does not confirm; the right one still can', t => {
  for (const wrong of [{ code: 'f'.repeat(32) }, { code: '' }, { code: 7 }, { code: null }, { id: 'x' }]) {
    const m = machine(t), r = m.run(arm({ at: [confirm(20, { with: wrong })] }))[0];
    assert.equal(r.state, 'rolled_back', JSON.stringify(wrong)); assert.equal(m.share('status.json').attempt.ok, false);
  }
  const m = machine(t); assert.equal(m.run(arm({ at: [confirm(20, { with: { code: 'no' } }), confirm(40)] }))[0].state, 'confirmed');
  const again = machine(t), r = again.run(arm({ at: [confirm()] }), arm({ at: [confirm(20, { run: 3, reuse: true })] }, { later: 11 * MINUTE }));
  assert.equal(r[1].state, 'rolled_back', 'the code of the restart before'); assert.equal(again.share('status.json').attempt.ok, false); assert.notEqual(r[1].codes[0], r[1].codes[1]);
});

test('reports from the companion only change the reason, never the outcome', t => {
  for (const [code, reason] of [['USAGE_LIMIT', 'USAGE_LIMIT'], ['PROVIDER_DOWN', 'PROVIDER_DOWN'], ['NOT_SIGNED_IN', 'NOT_SIGNED_IN'], ['confirmed', 'NO_ANSWER'], [{ a: 1 }, 'NO_ANSWER']]) {
    const { run } = machine(t), r = run(arm({ at: [{ do: 'report', after: 10, code }] }))[0];
    assert.deepEqual([r.state, r.reason], ['rolled_back', reason]);
  }
});

test('a reboot in the middle: one full new countdown, then the same endings; a second reboot rolls back', t => {
  const reboot = (after, run = 2) => ({ do: 'reboot', after, run });
  const ok = machine(t).run(arm({ at: [reboot(100), confirm(170, { run: 3 })] }))[0];
  assert.equal(ok.state, 'confirmed'); assert.equal(ok.cuts, 1); assert.equal(ok.restarts, 1, 'the boot is the restart');
  const m = machine(t), silent = m.run(...broken(m.p, { at: [reboot(100, 3)] })).at(-1);
  assert.deepEqual([silent.state, silent.reason, silent.config, silent.cuts], ['rolled_back', 'NO_ANSWER', GOOD, 1]);
  const twice = machine(t).run(arm({ at: [reboot(100), reboot(50, 3)] }))[0];
  assert.deepEqual([twice.state, twice.reason, twice.cuts], ['rolled_back', 'REBOOTED', 2]);
});

test('the guard is killed: same deadline, and a restart that happened is not repeated', t => {
  const m = machine(t), r = m.run(...broken(m.p, { at: [{ do: 'kill_guard', after: 100 }] })).at(-1);
  assert.equal(r.state, 'rolled_back'); assert.equal(r.cuts, 1); assert.equal(r.restarts, 2);
  const forward = machine(t).run(arm({ cut_after_restart: 1, at: [confirm()] }))[0];
  assert.equal(forward.state, 'confirmed'); assert.equal(forward.cuts, 1); assert.equal(forward.restarts, 1);
  const n = machine(t), back = n.run(...broken(n.p, { cut_after_restart: 2 })).at(-1);
  assert.equal(back.state, 'rolled_back'); assert.equal(back.cuts, 1); assert.equal(back.restarts, 2); assert.equal(back.config, GOOD);
  assert.equal(readFileSync(join(n.p.state, 'failed', '1'), 'utf8'), BAD);
});

const fault = (kind, after, run = 3) => ({ do: 'fault', fault: kind, after, run });
test('a full disk at the deadline: short or for hours, also with the guard killed meanwhile, it still ends in one rollback restart', t => {
  for (const [events, waited] of [[[fault('full', 150), fault(null, 220)], '40 s'], [[fault('full', 10), fault(null, 3 * 60 * MINUTE)], '3 hours'],
    [[fault('full', 150), { do: 'kill_guard', after: 200, run: 3 }, fault(null, 400)], 'killed']]) {
    const m = machine(t), r = m.run(...broken(m.p, { at: events })).at(-1);
    assert.deepEqual([r.state, r.reason, r.config, r.restarts], ['rolled_back', 'NO_ANSWER', GOOD, 2], waited);
    assert.equal(readFileSync(join(m.p.state, 'failed', '1'), 'utf8'), BAD, waited); assert.ok(!existsSync(m.p.lock)); assert.equal(m.share('status.json').state, 'rolled_back');
  }
  // Confirming needs no space either.
  const m = machine(t), r = m.run(...broken(m.p, { at: [confirm(20), fault('full', 20), fault(null, 9000)] })).at(-1);
  assert.deepEqual([r.state, r.restarts, r.config], ['confirmed', 1, BAD]); assert.ok(r.waited < MINUTE, 'stored in place, not after the shortage'); assert.equal(m.share('status.json').state, 'confirmed'); assert.equal(readFileSync(join(m.p.state, 'saved', '1'), 'utf8'), BAD);
});

test('steps that cannot be stored at all: the guard goes on from memory and ends once the last one is on disk', t => {
  const m = machine(t), r = m.run(...broken(m.p, { at: [fault('broken', 100), fault(null, 300, 4)] })).at(-1);
  assert.deepEqual([r.state, r.config, r.restarts], ['rolled_back', GOOD, 2]);
});

test('the final result reaches the companion: its write failed, or the guard was killed just before it', t => {
  for (const plan of [{ final_status_fails: 4 }, { cut_before_final_status: true }]) {
    const m = machine(t), [r, again] = m.run(arm({ at: [confirm()], ...plan }), { do: 'drive', later: 3 * MINUTE }), stored = JSON.parse(readFileSync(join(m.p.state, 'state.json'), 'utf8'));
    assert.deepEqual([r.state, r.restarts, again.restarts], ['confirmed', 1, 0]); assert.equal(r.cuts, plan.cut_before_final_status && 1);
    assert.equal(m.share('status.json').state, 'confirmed'); assert.equal(m.share('status.json').at, stored.endedAt, 'the same time on every write: one message to the owner');
  }
});

test('arm is killed: the unit, started before anything is taken, gives the lock back; the next restart is possible at once', t => {
  for (const at of ['manifest.json', 'wake.json']) {
    const m = machine(t), [r, next] = m.run(arm({ kill_arm_at: at }), arm({ at: [confirm()] }));
    assert.deepEqual([r.killed, r.state, r.reason, r.restarts], [true, 'refused', 'NOT_STARTED', 0], at); assert.equal(next.state, 'confirmed');
    assert.ok(!existsSync(m.p.lock)); assert.equal(m.share('wake.json'), null);
  }
  // Killed as its last step: everything is stored and the unit is there, so the restart simply goes on.
  const m = machine(t), [r] = m.run(arm({ kill_arm_at: 'status.json', at: [confirm()] })); assert.deepEqual([r.killed, r.state], [true, 'confirmed']);
});

test('a full disk before the restart: nothing is restarted', t => {
  const m = machine(t), [, r] = m.run(arm({ at: [confirm()] }), arm({ full_when_armed: true }, { later: 11 * MINUTE }));
  assert.deepEqual([r.state, r.reason, r.restarts], ['refused', 'FILES', 0]); assert.ok(!existsSync(m.p.lock));
});

const unitFile = readFileSync(join(HERE, '..', 'ops', 'server-actions', 'cchan-companion-restart.service'), 'utf8');
test('the unit: no start limit may end the countdown', () => {
  assert.match(unitFile, /^\[Unit\][^[]*^StartLimitIntervalSec=0$/m); assert.doesNotMatch(unitFile, /^StartLimitBurst=/m); assert.match(unitFile, /^Restart=on-failure$/m);
});
test('the unit: a signal does not end the countdown, a deliberate stop does', () => {
  const forced = /^RestartForceExitStatus=(.*)$/m.exec(unitFile)[1].split(' ');
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGPIPE']) assert.ok(forced.includes(signal), signal); // Restart=on-failure takes these four for a clean end
  assert.doesNotMatch(unitFile, /^(RestartPreventExitStatus|SuccessExitStatus|ExecStop|RefuseManualStop)=/m); assert.match(unitFile, /^RestartSec=3$/m);
});

test('a rollback that fails stops there: not healthy, not startable, or a damaged copy', t => {
  const sick = machine(t), r = sick.run(...broken(sick.p, { never_healthy: true })).at(-1);
  assert.equal(r.state, 'rollback_failed'); assert.equal(r.restarts, 2); assert.equal(r.waited, 60); assert.equal(sick.share('status.json').state, 'rollback_failed'); assert.ok(!existsSync(sick.p.lock));
  const stuck = machine(t), s = stuck.run(...broken(stuck.p, { restart_fails: 9 })).at(-1);
  assert.equal(s.state, 'rollback_failed'); assert.equal(s.restarts, 2, 'one try forward, one back, no loop');
  const damaged = machine(t), d = damaged.run(arm({ at: [confirm()] }), arm({}, { later: 11 * MINUTE, edit: { [damaged.p.owners]: BAD }, edit_after_arm: { [join(damaged.p.state, 'saved', '1')]: 'x' } })).at(-1);
  assert.equal(d.state, 'rollback_failed'); assert.equal(d.restarts, 1); assert.equal(d.config, BAD, 'nothing was half restored');
});

test('which state is the working one: an edit without a known good copy is refused by name, before anything happens', t => {
  const { p, run } = machine(t), [r] = run(arm({}, { edit: { [p.owners]: BAD } }));
  assert.equal(r.refused, 'NO_WORKING_STATE'); assert.match(r.message, /owners\.json/); assert.ok(!r.message.includes('secret')); assert.equal(r.restarts, 0); assert.equal(r.state, null, 'no trace of the refused one'); assert.ok(!existsSync(p.lock));
  // After a rollback the running process belongs to the saved state again, so the next edit is covered too.
  const m = machine(t), steps = m.run(...broken(m.p, {}), arm({}, { later: 11 * MINUTE, edit: { [m.p.owners]: BAD } }));
  assert.deepEqual(steps.map(step => step.state), ['confirmed', 'rolled_back', 'rolled_back']); assert.equal(steps[2].config, GOOD);
  // Confirmed with the edit: that is the new working state.
  const n = machine(t), kept = n.run(...broken(n.p, { at: [confirm()] }));
  assert.equal(kept[1].state, 'confirmed'); assert.equal(kept[1].config, BAD); assert.equal(readFileSync(join(n.p.state, 'saved', '1'), 'utf8'), BAD);
});

test('the unit file, its drop-ins and the release link go back too', t => {
  const { p, run } = machine(t); mkdirSync(`${p.unit}.d`);
  writeFileSync(join(`${p.unit}.d`, 'good.conf'), 'good');
  const r = run(arm({ at: [confirm()] }), arm({}, { later: 11 * MINUTE, edit: { [p.unit]: 'broken', [join(`${p.unit}.d`, 'new.conf')]: 'new' } })).at(-1);
  assert.equal(r.state, 'rolled_back'); assert.equal(readFileSync(p.unit, 'utf8'), '[Service]\nModel=1\n'); assert.deepEqual(readdirSync(`${p.unit}.d`), ['good.conf']);
  assert.equal(readFileSync(join(p.state, 'failed', '3'), 'utf8') + readFileSync(join(p.state, 'failed', '4'), 'utf8'), 'goodnew');
  rmSync(join(p.release, 'current')); symlinkSync(join('releases', B), join(p.release, 'current'));
  assert.equal(run({ do: 'restore', old: true })[0].state, 'rolled_back'); assert.equal(readlinkSync(join(p.release, 'current')), `releases/${A}`);
});

test('refused: a second restart, too soon, a release in progress, a companion that is down, links instead of files', t => {
  const soon = machine(t).run(arm({ at: [confirm()] }), arm({}, { later: 9 * MINUTE }), arm({ at: [confirm()] }, { later: 2 * MINUTE }));
  assert.deepEqual([soon[1].refused, soon[1].restarts, soon[2].state], ['TOO_SOON', 0, 'confirmed']);
  const { p, run, conf } = machine(t); mkdirSync(p.lock);
  assert.equal(run(arm())[0].refused, 'RELEASE_RUNNING'); assert.ok(existsSync(p.lock), 'someone else\'s lock stays'); rmSync(p.lock, { recursive: true });
  const notStarted = machine(t), n = notStarted.run(arm({ guard_starts: false }))[0];
  assert.equal(n.refused, 'NOT_STARTED'); assert.equal(n.restarts, 0); assert.equal(notStarted.share('wake.json'), null); assert.ok(!existsSync(notStarted.p.lock));
  rmSync(p.pilot); symlinkSync('/etc/passwd', p.pilot);
  assert.equal(run(arm())[0].refused, 'UNSAFE'); assert.ok(lstatSync(p.pilot).isSymbolicLink());
  // A state in progress on disk, through the real command line.
  writeFileSync(join(p.state, 'state.json'), JSON.stringify({ id: 'x', state: 'waiting' }));
  const cli = spawnSync(GUARD, ['arm', '180', '0f8fad5b-d9cb-469f-a165-70867728950e'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', CCHAN_RESTART_TEST: JSON.stringify(conf) } });
  assert.equal(cli.status, 2); assert.equal(JSON.parse(cli.stdout).code, 'BUSY');
});

test('a running turn: nothing is restarted while it lasts, and after two minutes the restart is called off', t => {
  const { p, run } = machine(t), note = join(p.data, 'companion-activity.json');
  writeFileSync(note, JSON.stringify({ busy: 1, pid: process.pid }), { mode: 0o600 });
  const [r] = run(arm());
  assert.deepEqual([r.state, r.reason, r.restarts], ['refused', 'TURN_RUNNING', 0]); assert.ok(!existsSync(p.lock));
  writeFileSync(note, JSON.stringify({ busy: 1, pid: 2 ** 30 }));
  assert.equal(run(arm({ at: [confirm()] }))[0].state, 'confirmed', 'a note of a process that is gone does not count; a called-off restart costs no waiting time');
});

test('restore by hand: a saved state from another time is named with its release and date and needs an extra word', t => {
  const DAY = 86_400, m = machine(t), look = () => [m.share('status.json').state, readlinkSync(join(m.p.release, 'current')), readFileSync(m.p.owners, 'utf8'), readFileSync(m.p.unit, 'utf8')];
  const newer = { do: 'deploy', sha: B, later: DAY, edit: { [m.p.owners]: '{"owners":"newer"}', [m.p.unit]: 'newer unit' } };
  const [, , refused] = m.run(arm({ at: [confirm()] }), newer, { do: 'restore', later: 30 * DAY });
  assert.equal(refused.refused, 'OLD_STATE'); assert.match(refused.message, /release a{12}, saved 15 Jan 2027 \d\d:\d\d UTC.*restore old/); assert.ok(!refused.message.includes('newer'));
  assert.deepEqual(refused.calls, [], 'also a countdown would not be stopped'); assert.deepEqual(look(), ['confirmed', `releases/${B}`, '{"owners":"newer"}', 'newer unit']); assert.ok(!existsSync(m.p.lock));
  const [done] = m.run({ do: 'restore', old: true }); assert.equal(done.state, 'rolled_back'); assert.equal(done.restarts, 1);
  assert.deepEqual(look(), ['rolled_back', `releases/${A}`, GOOD, '[Service]\nModel=1\n']);
  // No extra word: the state that runs, the same files after another start, and a rollback that just failed.
  const n = machine(t), good = n.run(arm({ at: [confirm()] }), { do: 'restore' }, { do: 'deploy', sha: A }, { do: 'restore' });
  assert.deepEqual(good.map(step => step.state), ['confirmed', 'rolled_back', 'rolled_back', 'rolled_back']);
  const f = machine(t), tried = f.run(...broken(f.p, { never_healthy: true }), { do: 'deploy', sha: B }, { do: 'restore' });
  assert.equal(tried[1].state, 'rollback_failed'); assert.equal(tried[3].state, 'rolled_back');
  const g = machine(t); g.run(...broken(g.p, { never_healthy: true })); const file = join(g.p.state, 'state.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), endedAt: 1 })); // everything changed after it ended
  assert.equal(g.run({ do: 'deploy', sha: B }, { do: 'deploy', sha: B }, { do: 'restore' })[2].refused, 'OLD_STATE');
});

test('restore by hand right after a failed rollback works without the extra word, also when `current` is missing or broken', t => {
  const link = m => join(m.p.release, 'current');
  for (const [how, put] of [['missing', () => {}], ['dangling', m => symlinkSync(`releases/${'c'.repeat(40)}`, link(m))], ['no release', m => symlinkSync(m.p.config, link(m))], ['a file', m => writeFileSync(link(m), 'x')]]) {
    const m = machine(t); m.run(...broken(m.p, { never_healthy: true })); rmSync(link(m)); put(m); writeFileSync(m.p.owners, BAD);
    const [r] = m.run({ do: 'restore' }); assert.deepEqual([r.refused, r.state, r.restarts, r.config], [undefined, 'rolled_back', 1, GOOD], how);
    assert.equal(readlinkSync(link(m)), `releases/${A}`, how); assert.equal(readFileSync(join(m.p.state, 'failed', '1'), 'utf8'), BAD, 'the edit is kept aside, ' + how); assert.ok(!existsSync(m.p.lock));
  }
  // Repaired by hand since then: that is not thrown away without the extra word, and the answer has the exact command.
  const m = machine(t); m.run(...broken(m.p, { never_healthy: true })); const file = join(m.p.state, 'state.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), endedAt: 1 })); rmSync(link(m));
  const [no, yes] = m.run({ do: 'restore' }, { do: 'restore', old: true });
  assert.equal(no.refused, 'OLD_STATE'); assert.match(no.message, /sudo cchan-companion-restart restore old$/); assert.deepEqual([yes.state, readlinkSync(link(m))], ['rolled_back', `releases/${A}`]);
});

// The fault 'disk' fails at the file calls themselves, wherever the guard makes them, after `room` more that still work.
test('restore by hand on a full disk, no restart in progress: it works, or nothing at all is changed', t => {
  const names = m => [m.p.release, m.p.config, m.p.units, m.p.state].map(dir => readdirSync(dir)), seen = [];
  const plain = machine(t); plain.run(arm({ at: [confirm()] })); const before = names(plain);
  for (let n = 0; n < 50; n++) {
    const kind = n % 2 ? 'disk late' : 'disk', room = n >> 1;
    const m = machine(t), at = [fault(null, 60, 1)]; // when it waits for space, there is some after a while
    const r = m.run(arm({ at: [confirm()] }), { do: 'restore', fault: kind, room, edit: { [m.p.owners]: BAD }, plan: { at } })[1];
    seen.push(r.refused ?? r.state);
    if (!r.refused) { assert.deepEqual([r.state, r.restarts, r.config], ['rolled_back', 1, GOOD], `${kind}, room ${room}`); assert.ok(!existsSync(m.p.lock)); continue; }
    assert.match(r.message, /nothing was changed or restarted\. Free some space, then run the same command again/);
    assert.deepEqual([r.state, r.restarts, r.config, r.calls], ['confirmed', 0, BAD, ['start --no-block cchan-companion-restart.service']], `${kind}, room ${room}`);
    assert.deepEqual(names(m), before, `no lock and no other file is left, ${kind}, room ${room}`);
    const [idle, again] = m.run({ do: 'drive' }, { do: 'restore', old: true });
    assert.deepEqual([idle.state, idle.restarts, idle.config], ['confirmed', 0, BAD], 'nothing goes on by itself'); assert.deepEqual([again.state, again.config], ['rolled_back', GOOD]);
  }
  assert.deepEqual([...new Set(seen)], ['NO_SPACE', 'rolled_back']); assert.equal(seen[0], 'NO_SPACE'); assert.equal(seen.at(-1), 'rolled_back');
  // Taking the lock needs room for one directory; refusing with more room than that is the space check's doing, and without it these would go on to restore.
  assert.ok(seen.indexOf('rolled_back') > 4, 'the space check refuses, not only the lock');
});

test('restore by hand interrupted during the space check: nothing is changed and no release lock is left', t => {
  const m = machine(t);
  m.run(arm({ at: [confirm()] }));
  const [r, again] = m.run({ do: 'restore', old: true, interrupt: true, edit: { [m.p.owners]: BAD } }, { do: 'restore', old: true });
  assert.deepEqual([r.interrupted, r.state, r.restarts, r.config], [true, 'confirmed', 0, BAD]); assert.ok(!existsSync(m.p.lock), 'no lock is left');
  assert.deepEqual([again.refused, again.state, again.config], [undefined, 'rolled_back', GOOD], 'the next try is not answered with RELEASE_RUNNING');
  // During a countdown the lock is the countdown's own: the interrupt leaves it, and the countdown goes on to its end.
  const c = machine(t), [, , cut, end] = c.run(...broken(c.p, { at: [{ do: 'kill_guard', after: 20, run: 3 }], stays_stopped: true }), { do: 'restore', interrupt: true }, { do: 'drive' });
  assert.deepEqual([cut.interrupted, cut.state, cut.restarts], [true, 'waiting', 0]);
  assert.deepEqual([end.state, end.reason, end.config], ['rolled_back', 'NO_ANSWER', GOOD]); assert.ok(!existsSync(c.p.lock));
});

// Signals during a restore by hand (#137): held from before the first change; before the check is over they cancel (no change, no lock), after that
// the restore is noted and the unit finishes it. Either way no lock is left without an owner. Each moment is a point in the real code, see `point` in the fixture.
const CANCELS = ['before_lock', 'lock', 'check'], NOTED = ['after_check', 'noted', 'released'];
const SETS = [['HUP'], ['TERM'], ['INT'], ['HUP', 'HUP'], ['HUP', 'TERM'], ['TERM', 'INT'], ['INT', 'HUP']];
function signalled(t, at, names, extra = {}, count = 1) {
  const m = machine(t); m.run(arm({ at: [confirm()] }));
  return { m, steps: m.run({ do: 'restore', old: true, signals: { at, names }, edit: { [m.p.owners]: BAD }, ...extra }, { do: 'restore', old: true }).slice(0, 2) };
}

test('restore by hand, SIGHUP, SIGTERM, Ctrl-C and pairs of them at every moment: cancelled with nothing changed, or noted and finished; never a stale lock', t => {
  for (const at of [...CANCELS, ...NOTED]) for (const names of SETS) {
    const label = `${at} ${names}`, { m, steps: [r, again] } = signalled(t, at, names);
    assert.equal(names[0] === 'INT' ? r.interrupted : r.signalled, names[0] === 'INT' ? true : 'SIG' + names[0], label); // the first signal decides how the process ends
    if (CANCELS.includes(at)) {
      assert.deepEqual([r.state, r.restarts, r.calls.filter(call => call === `restart ${UNIT}`).length], ['confirmed', 0, 0], label);
      assert.deepEqual([again.refused, again.state, again.config], [undefined, 'rolled_back', GOOD], `${label}: the next try is not answered with RELEASE_RUNNING`);
    } else {
      assert.deepEqual([r.state, r.lock], ['rolling_back', true], `${label}: noted, and the lock is the restore's until it ends`);
      assert.deepEqual([again.refused, again.state, again.config], [undefined, 'rolled_back', GOOD], `${label}: the same command goes on with it`);
    }
    assert.ok(!existsSync(m.p.lock), `${label}: no lock at the end`);
  }
});

test('restore by hand: a signal after the space check refused leaves no lock, and during a countdown it leaves the countdown\'s own', t => {
  const hit = [];
  for (let room = 0; room < 14; room++) for (const names of [['HUP'], ['TERM', 'HUP']]) {
    const m = machine(t), r = m.run(arm({ at: [confirm()] }), { do: 'restore', old: true, fault: 'disk', room, plan: { at: [fault(null, 60, 1)] }, signals: { at: 'unlocked', names }, edit: { [m.p.owners]: BAD } })[1];
    if (r.signalled) hit.push(room);
    assert.ok(!existsSync(m.p.lock), `room ${room}: no lock`); if (r.signalled) assert.deepEqual([r.state, r.config], ['confirmed', BAD], `room ${room}: nothing changed`);
  }
  assert.ok(hit.length > 0, 'the moment after a refused check was reached');
  for (const at of ['before_lock', 'check']) { // a countdown takes no lock of its own
    const c = machine(t), [, , cut, end] = c.run(...broken(c.p, { at: [{ do: 'kill_guard', after: 20, run: 3 }], stays_stopped: true }), { do: 'restore', signals: { at, names: ['HUP', 'TERM'] } }, { do: 'drive' });
    assert.deepEqual([cut.signalled, cut.state, cut.restarts], ['SIGHUP', 'waiting', 0], at); assert.deepEqual([end.state, end.reason, end.config], ['rolled_back', 'NO_ANSWER', GOOD], at); assert.ok(!existsSync(c.p.lock));
  }
});

test('restore by hand under nohup: a signal that was ignored at the start stays ignored', t => {
  for (const at of [...CANCELS, ...NOTED]) {
    const { m, steps: [r] } = signalled(t, at, ['HUP'], { ignored: ['HUP'] });
    assert.deepEqual([r.signalled, r.interrupted, r.state, r.config], [undefined, undefined, 'rolled_back', GOOD], at); assert.ok(!existsSync(m.p.lock));
  }
  // Ignoring one does not ignore the other.
  const { steps: [r] } = signalled(t, 'check', ['HUP', 'TERM'], { ignored: ['HUP'] }); assert.deepEqual([r.signalled, r.state], ['SIGTERM', 'confirmed']);
});

test('restore by hand while the state is armed: the saved state comes back, one restart, no lock left', t => {
  const m = machine(t), busy = join(m.p.data, 'companion-activity.json'); // a running turn keeps the restart waiting
  const [, armed, done] = m.run(arm({ at: [confirm()] }), arm({ at: [{ do: 'kill_guard', after: 0, run: 2 }], stays_stopped: true }, { later: 11 * MINUTE, edit: { [m.p.owners]: BAD, [busy]: JSON.stringify({ busy: 1, pid: process.pid }) } }), { do: 'restore' });
  assert.deepEqual([armed.state, armed.config, armed.restarts], ['armed', BAD, 0]);
  assert.deepEqual([done.refused, done.state, done.reason, done.restarts, done.config], [undefined, 'rolled_back', 'BY_HAND', 1, GOOD]);
  assert.ok(!existsSync(m.p.lock)); assert.equal(readlinkSync(join(m.p.release, 'current')), `releases/${A}`); assert.equal(readFileSync(join(m.p.state, 'failed', '1'), 'utf8'), BAD, 'the edit is kept aside');
});

test('restore by hand on a full disk during a countdown: the countdown ends, and the restore goes on by itself or with the same command', t => {
  for (const next of [{ do: 'drive', fault: null }, { do: 'restore', fault: null }]) {
    const m = machine(t), r = m.run(...broken(m.p, { at: [{ do: 'kill_guard', after: 20, run: 3 }], stays_stopped: true }), { do: 'restore', fault: 'disk' }, next);
    assert.equal(r[1].state, 'waiting'); assert.deepEqual([r[2].refused, r[2].state, r[2].restarts, r[2].config], ['NO_SPACE', 'rolling_back', 0, BAD]);
    assert.match(r[2].message, /nothing was restarted yet.*Free some space: the restore then goes on by itself, or run the same command again/);
    assert.deepEqual([r[3].state, r[3].reason, r[3].restarts, r[3].config], ['rolled_back', 'BY_HAND', 1, GOOD]); assert.ok(m.share('status.json').downSince); assert.ok(!existsSync(m.p.lock));
    assert.equal(readFileSync(join(m.p.state, 'failed', '1'), 'utf8'), BAD, 'the edit is kept aside');
  }
});

test('restore by hand on a full disk during a countdown, and the unit cannot be started: the answer says nothing goes on by itself', t => {
  const m = machine(t), r = m.run(...broken(m.p, { at: [{ do: 'kill_guard', after: 20, run: 3 }], stays_stopped: true }), { do: 'restore', fault: 'disk', plan: { guard_starts: false } })[2];
  assert.deepEqual([r.refused, r.state, r.restarts, r.config], ['NO_SPACE', 'rolling_back', 0, BAD]); assert.deepEqual(r.calls, ['start --no-block cchan-companion-restart.service']);
  assert.match(r.message, /could not be started, so nothing goes on by itself\. Free some space, then run the same command again/); assert.ok(!r.message.includes('goes on by itself,'));
});

test('command line: restore by hand with a real process; bounds; nothing without root', t => {
  const { p, conf, run } = machine(t), bin = join(p.config, 'systemctl'), log = join(p.config, 'calls'); run(arm({ at: [confirm()] }));
  writeFileSync(bin, `#!/bin/sh\necho "$@" >> ${log}\n[ "$1" != show ] || printf 'ActiveState=active\\nInvocationID=x\\nExecMainStartTimestampMonotonic=1\\n'\n`); chmodSync(bin, 0o755);
  const cliEnv = { PATH: '/usr/bin:/bin', CCHAN_RESTART_TEST: JSON.stringify({ ...conf, systemctl: bin, boot_id: p.pilot, health: 'http://127.0.0.1:1/', health_wait: 0 }) };
  const cli = (...args) => spawnSync(GUARD, args, { encoding: 'utf8', env: cliEnv });
  writeFileSync(p.owners, BAD);
  assert.equal(JSON.parse(cli('restore').stdout).code, 'OLD_STATE'); assert.equal(readFileSync(p.owners, 'utf8'), BAD);
  const r = cli('restore', 'old'); assert.match(r.stderr, /putting back: release a{12}, saved/);
  assert.equal(r.stderr.includes('Traceback'), false, r.stderr);
  assert.equal(readFileSync(p.owners, 'utf8'), GOOD); assert.deepEqual(JSON.parse(r.stdout), { ok: false, state: 'rollback_failed' }, 'no server answers here'); assert.equal(r.status, 2);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').filter(line => !line.startsWith('show')), ['stop cchan-companion-restart.service', 'start --no-block cchan-companion-restart.service', 'daemon-reload', `reset-failed ${UNIT}`, `restart ${UNIT}`]);
  assert.equal(JSON.parse(cli('status').stdout).saved.release, `releases/${A}`);
  // While an arm holds the lock, restore waits for it: it has just stopped the unit that the arm counts on.
  const holder = 'import fcntl,subprocess,sys,time\nf=open(sys.argv[1],"w");fcntl.flock(f,2)\np=subprocess.Popen(sys.argv[2:],stdout=subprocess.PIPE,text=True,close_fds=True)\ntime.sleep(.5);print(p.poll());f.close();print(p.communicate()[0])';
  const waits = spawnSync('python3', ['-c', holder, join(p.state, 'lock'), GUARD, 'restore', 'old'], { encoding: 'utf8', env: cliEnv }); assert.match(waits.stdout, /^None\n.*"rollback_failed"/);
  for (const args of [[], ['arm'], ['arm', '59', 'x'], ['arm', '59', '0f8fad5b-d9cb-469f-a165-70867728950e'], ['arm', '601', '0f8fad5b-d9cb-469f-a165-70867728950e'], ['arm', '180', '../x'], ['restart'], ['restore', 'x']]) assert.equal(JSON.parse(cli(...args).stdout).code, 'UNKNOWN', args.join(' '));
  assert.match(spawnSync(GUARD, ['restore'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).stderr, /sudo/);
});
