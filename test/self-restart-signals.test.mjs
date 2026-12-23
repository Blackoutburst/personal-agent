// Signals during `cchan-companion-restart restore old` (#137, docs/SELF-RESTART.md), with real processes: the command itself, a systemctl that really
// starts and stops the countdown's process (test/fixtures/fake-systemctl.py), and signals to the command alone or, like a terminal, to its whole
// process group. Every moment is reached by waiting for it, not by timing. Nothing here restarts or reads anything real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)), SCRIPT = join(HERE, '..', 'ops', 'server-actions', 'cchan-companion-restart');
const UNIT = 'personal-agent-account.service', DRIVE = 'cchan-companion-restart.service', GOOD = 'good', BAD = 'bad', CODE = 'c'.repeat(32), sha = text => createHash('sha256').update(text).digest('hex');
const read = path => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const alive = pid => { const stat = read(`/proc/${pid}/stat`); return Boolean(stat) && !/^\d+ \(.*\) Z/s.test(stat); };
async function until(what, label, ms = 30_000) {
  for (const end = Date.now() + ms; !what(); await new Promise(done => setTimeout(done, 5))) if (Date.now() > end) assert.fail(`not reached: ${label}`);
}

/** A machine with a saved state; `countdown`: a restart waits for its confirmation, and its unit really runs. */
async function machine(t, countdown) {
  const dir = mkdtempSync(join(tmpdir(), 'self-restart-signals-')), at = (...names) => join(dir, ...names), release = `releases/${'a'.repeat(40)}`, own = [], pipes = [];
  for (const name of ['state/saved', 'data/self-restart', 'units', 'config', `release/${release}`]) mkdirSync(at(name), { recursive: true, mode: 0o700 });
  const web = createServer((req, res) => res.end(JSON.stringify({ service: { mode: 'account' }, storage: { state: 'ready' } }))); await new Promise(done => web.listen(0, '127.0.0.1', done));
  t.after(async () => {
    for (const pipe of pipes) closeSync(pipe);
    for (const child of own) if (child.exitCode === null && child.signalCode === null) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    writeFileSync(at('go'), ''); const unit = Number(read(at('unit'))); if (unit && alive(unit)) process.kill(unit, 'SIGKILL');
    web.closeAllConnections(); await new Promise(done => web.close(done)); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  });
  writeFileSync(at('release', release, 'server.mjs'), ''); symlinkSync(release, at('release', 'current')); writeFileSync(at('run'), 'x'); writeFileSync(at('boot'), 'boot-1');
  writeFileSync(at('config', 'owners.json'), BAD, { mode: 0o600 }); writeFileSync(at('units', UNIT), 'unit', { mode: 0o644 }); chmodSync(at('units', UNIT), 0o644);
  const { uid, gid } = userInfo(), files = [[at('config', 'owners.json'), GOOD, 0o600, false], [at('units', UNIT), 'unit', 0o644, true]];
  files.forEach(([, text], index) => writeFileSync(at('state', 'saved', String(index)), text));
  writeFileSync(at('state', 'saved', 'manifest.json'), JSON.stringify({ release, invocation: null, savedAt: 1, files: files.map(([path, text, mode, system]) => ({ path, uid, gid, mode, system, sha256: sha(text) })) }));
  const conf = { owner: userInfo().username, root: at('state'), release_root: at('release'), data: at('data'), files: [at('config', 'owners.json')], units: at('units'), systemctl: at('systemctl'), boot_id: at('boot'),
    health: `http://127.0.0.1:${web.address().port}/`, guard: DRIVE, poll: 0.02, stay: 0.05 };
  writeFileSync(at('conf.json'), JSON.stringify({ ...conf, script: SCRIPT })); copyFileSync(join(HERE, 'fixtures', 'fake-systemctl.py'), at('systemctl')); chmodSync(at('systemctl'), 0o755);
  writeFileSync(at('state', 'state.json'), JSON.stringify(countdown
    ? { id: 'job', state: 'waiting', seconds: 600, boot: 'boot-1', code: sha(CODE), before: 'run-0', deadline: 1e12, downSince: 1 }
    : { id: 'job', state: 'confirmed', seconds: 600, boot: 'boot-1', endedAt: 1 }));
  const m = {
    at, own, state: () => JSON.parse(read(at('state', 'state.json'))).state, lock: () => existsSync(at('release', '.release-lock')), config: () => read(at('config', 'owners.json')),
    unit: () => alive(Number(read(at('unit'))) || 2 ** 30),
    pause: (verb, unit, when) => writeFileSync(at('pause'), JSON.stringify({ verb, unit, when })),
    restore(ignore) {
      const [file, args] = ignore ? ['/bin/sh', ['-c', `trap '' ${ignore}; exec "$0" restore old`, SCRIPT]] : [SCRIPT, ['restore', 'old']];
      const child = spawn(file, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: '/usr/bin:/bin', CCHAN_RESTART_TEST: JSON.stringify(conf) } }); own.push(child);
      child.out = child.err = ''; child.stdout.on('data', data => { child.out += data; }); child.stderr.on('data', data => { child.err += data; });
      child.ended = () => child.exitCode !== null || child.signalCode !== null;
      child.waits = () => /lock/.test(read(`/proc/${child.pid}/wchan`)); // the kernel function it sleeps in: the wait for a lock
      return child;
    },
    // The space check hangs on this pipe until somebody reads it.
    block: () => assert.equal(spawnSync('mkfifo', [at('config', 'owners.json.space')]).status, 0),
    checking: () => existsSync(at('release', 'current.space')),
    unblock: () => pipes.push(openSync(at('config', 'owners.json.space'), constants.O_RDONLY | constants.O_NONBLOCK)), // stays open: the check may still be on its way there
    /** The countdown is alive: it takes the confirmation and ends. */
    async confirms(label) {
      await until(m.unit, `${label}: the countdown has its unit`); assert.deepEqual([m.state(), m.lock(), m.config()], ['waiting', true, BAD], label);
      writeFileSync(at('data', 'self-restart', 'confirm.json'), JSON.stringify({ id: 'job', code: CODE, attempt: 'a' }), { mode: 0o600 });
      await until(() => m.state() === 'confirmed', `${label}: the countdown goes on`); assert.deepEqual([m.lock(), m.config()], [false, BAD], label);
    },
    async finished(label) { await until(() => m.state() === 'rolled_back', `${label}: the restore is finished`); assert.deepEqual([m.lock(), m.config()], [false, GOOD], label); },
  };
  if (countdown) { mkdirSync(at('release', '.release-lock')); spawnSync(at('systemctl'), ['start', '--no-block', DRIVE]); await until(m.unit, 'the countdown runs'); await until(() => held(at('state', 'lock')), 'it has its lock'); }
  return m;
}
const held = path => spawnSync('flock', ['-n', path, 'true']).status === 1;
const WHO = [false, true].flatMap(group => ['SIGINT', 'SIGHUP', 'SIGTERM'].map(name => [group, name])), all = (cases, run) => Promise.all(cases.map(run));
const send = (child, group, name) => process.kill(group ? -child.pid : child.pid, name);

/** Moments before anything is changed. Each brings a restore there and returns it, with what has to happen after the signal. */
const CANCELLED = {
  'the request to restart the unit is not passed on': async m => { m.pause('restart', DRIVE, 'before'); const child = m.restore(); await until(() => existsSync(m.at('reached')), 'request'); return { child }; },
  'the request is passed on': async m => { m.pause('restart', DRIVE, 'after'); const child = m.restore(); await until(() => existsSync(m.at('reached')), 'request'); return { child }; },
  'another restore is not finished': async m => {
    m.block(); const first = m.restore(); await until(m.checking, 'the first is in its check'); const child = m.restore(); await until(child.waits, 'the second waits');
    return { child, after: async () => { assert.ok(!first.ended(), 'the first is not touched'); assert.equal(m.lock(), true, 'nor its lock'); send(first, false, 'SIGTERM'); m.unblock(); await until(first.ended, 'the first ends'); } };
  },
  'another process has the lock': async m => {
    m.pause('restart', DRIVE, 'after'); const child = m.restore(); await until(() => existsSync(m.at('reached')), 'request');
    const holder = spawn('flock', [m.at('state', 'lock'), 'sh', '-c', 'echo; read x'], { detached: true, stdio: ['pipe', 'pipe', 'ignore'] }); m.own.push(holder); await new Promise(done => holder.stdout.once('data', done)); // the old unit is gone, the new one waits
    writeFileSync(m.at('go'), ''); await until(child.waits, 'waits for the lock');
    return { child, after: async () => { holder.stdin.end(); await new Promise(done => holder.once('close', done)); } };
  },
  'the space check': async m => { m.block(); const child = m.restore(); await until(m.checking, 'check'); return { child, held: true }; },
};

for (const countdown of [false, true]) for (const [moment, reach] of Object.entries(CANCELLED)) {
  test(`${countdown ? 'countdown' : 'idle'}, ${moment}: a signal ends the command, nothing is changed${countdown ? ' and the countdown goes on' : ''}`, async t => {
    await all(WHO, async ([group, name]) => {
      const label = `${name} to the ${group ? 'group' : 'process'}`, m = await machine(t, countdown), { child, after, held: noted } = await reach(m);
      send(child, group, name);
      if (noted) { await new Promise(done => setTimeout(done, 50)); assert.ok(!child.ended(), `${label}: noted until the check is over`); m.unblock(); }
      await until(child.ended, `${label}: the command ends`, 10_000); await after?.();
      if (name === 'SIGINT') assert.match(child.err, /KeyboardInterrupt/, label); else assert.equal(child.signalCode, name, label);
      assert.equal(child.out, '', label); writeFileSync(m.at('go'), '');
      if (countdown) return m.confirms(label);
      assert.deepEqual([m.state(), m.lock(), m.config()], ['confirmed', false, BAD], label);
      const again = m.restore(); await until(again.ended, `${label}: again`); assert.deepEqual(JSON.parse(again.out), { ok: true, state: 'rolled_back' }, label); await m.finished(label);
    });
  });

  test(`${countdown ? 'countdown' : 'idle'}, ${moment}: a closed terminal changes nothing for a command that ignores it (nohup)`, async t => {
    await all([false, true], async group => {
      const m = await machine(t, countdown), restore = m.restore; m.restore = () => restore('HUP'); const { child, after, held: noted } = await reach(m);
      send(child, group, 'SIGHUP'); await new Promise(done => setTimeout(done, 50)); assert.ok(!child.ended());
      if (noted) m.unblock(); await after?.(); writeFileSync(m.at('go'), '');
      await until(child.ended, 'it ends'); assert.deepEqual(JSON.parse(child.out), { ok: true, state: 'rolled_back' }); await m.finished(`nohup, group ${group}`);
    });
  });
}

for (const countdown of [false, true]) test(`${countdown ? 'countdown' : 'idle'}, the restore is noted: a signal ends the command, and the unit finishes the restore with the same lock`, async t => {
  for (const when of ['before', 'after']) await all(WHO, async ([group, name]) => {
    const label = `${when}, ${name} to the ${group ? 'group' : 'process'}`, m = await machine(t, countdown);
    m.pause('restart', UNIT, when); const child = m.restore(); await until(() => existsSync(m.at('reached')), label); assert.equal(m.lock(), true, label); assert.equal(m.state(), 'checking', label);
    send(child, group, name); await until(child.ended, `${label}: the command ends`, 10_000); await m.finished(label);
  });
});

// The folder lock (`by_hand or drive` in the script) only matters when the new unit really is at it: the tests above let the command go on at once. Here the command
// waits 1.5 seconds after the unit has started, long enough for a new unit without that lock to take the countdown's lock first.
test('countdown, a restore by hand: the new unit waits behind the folder lock for 1.5 seconds and the restore still takes over', async t => {
  const m = await machine(t, true), old = Number(read(m.at('unit')));
  m.pause('restart', DRIVE, 'after'); const child = m.restore(); await until(() => existsSync(m.at('reached')), 'the request is passed on');
  await until(() => Number(read(m.at('unit'))) !== old && m.unit(), 'the new unit runs'); await new Promise(done => setTimeout(done, 1500));
  writeFileSync(m.at('go'), ''); await until(child.ended, 'the restore ends', 10_000);
  assert.deepEqual(JSON.parse(child.out), { ok: true, state: 'rolled_back' }); await m.finished('after the wait');
});

test('the unit cannot be restarted: a countdown that runs goes on and the answer says what to do; without one the restore works and says that nothing would finish it', async t => {
  for (const countdown of [true, false]) {
    const m = await machine(t, countdown), real = read(m.at('systemctl')); writeFileSync(m.at('systemctl'), real.replace("pause('before')\n", "if unit == conf['guard'] and verb in ('start', 'restart'):\n    sys.exit(1)\npause('before')\n"));
    const child = m.restore(); await until(child.ended, 'it ends'); const answer = JSON.parse(child.out);
    if (countdown) {
      assert.equal(answer.code, 'NOT_STOPPED'); assert.match(answer.message, /Nothing was changed, and it goes on\. Run the same command again\. .*sudo systemctl stop cchan-companion-restart\.service, then the same command again/);
      assert.equal(m.state(), 'waiting');
      spawnSync(m.at('systemctl'), ['stop', DRIVE]); const again = m.restore(); await until(again.ended, 'it ends'); assert.equal(JSON.parse(again.out).state, 'rolled_back', 'what the answer says works'); await m.finished('by hand');
    } else { assert.deepEqual(answer, { ok: true, state: 'rolled_back' }); assert.match(child.err, /could not be started: leave this running.*run the same command again/); await m.finished('idle'); }
  }
});
