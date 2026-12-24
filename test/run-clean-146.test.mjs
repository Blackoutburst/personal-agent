// #146: small leftovers of #141 and #147. The script steps run for real in a temporary folder; the runner parts with stand-ins for sudo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../ops/agent-runner/run-workspace.sh', import.meta.url).pathname, text = readFileSync(SCRIPT, 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).trim();

// A: the check and the move in aside() are two steps. mktemp is what aside() runs between them, so a stand-in for it on the PATH adds
// the delay: every call that makes an aside.* folder waits first. Two saves that end together must still never hide a branch.
test('two saves that end together never hide a branch, also with a delay between the check and the move (#146 A)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-146-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), origin = join(dir, 'origin'); mkdirSync(bin); mkdirSync(origin);
  writeFileSync(join(bin, 'mktemp'), `#!/bin/sh\ncase "$*" in *aside.*) sleep 0.4;; esac\nexec /usr/bin/mktemp "$@"\n`, { mode: 0o755 });
  git(origin, 'init', '-q', '-b', 'main'); writeFileSync(join(origin, 'f'), 'f'); git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'one');
  const step = (root, path, ...args) => new Promise(done => execFile('/bin/bash', ['-c', text, 'x', ...args.slice(0, 1), root, ...args.slice(1)], { env: { PATH: path, HOME: '/nonexistent' } },
    (error, stdout, stderr) => done({ error, out: stdout.trim().split('\n').at(-1), stderr })));
  for (let round = 0; round < 4; round++) {
    const root = join(dir, `root${round}`), store = join(root, 'repos', 'demo.git'), plain = '/usr/bin:/bin', slow = `${bin}:${plain}`;
    mkdirSync(root);
    const names = ['a', 'b'], heads = {};
    for (const name of names) {
      const id = `u-${name}`, branch = `agent/${name}/t1`, made = JSON.parse((await step(root, plain, 'prepare', id, 'demo', origin, branch, 'main', '-')).out);
      assert.equal(made.ok, true);
      heads[name] = git(join(root, 'runs', id + '.git'), 'commit-tree', '-p', made.head, '-m', name, 'HEAD^{tree}'); git(join(root, 'runs', id + '.git'), 'update-ref', `refs/heads/${branch}`, heads[name]);
    }
    // A file where the folder of both branches must be.
    rmSync(join(store, 'refs/heads/agent'), { recursive: true, force: true }); writeFileSync(join(store, 'refs/heads/agent'), heads.a + '\n');
    const saved = await Promise.all(names.map(name => step(root, slow, 'save', `u-${name}`, 'demo', origin, `agent/${name}/t1`)));
    for (const [i, name] of names.entries()) {
      assert.equal(JSON.parse(saved[i].out).ok, true, saved[i].out + saved[i].stderr);
      assert.equal(readFileSync(join(store, 'refs/heads/agent', name, 't1'), 'utf8').trim(), heads[name], `round ${round}: the branch of ${name} is not where the next run looks`);
    }
    const aside = readdirSync(store).filter(file => file.startsWith('aside.'));
    for (const folder of aside) assert.ok(!execFileSync('find', [join(store, folder), '-name', 't1'], { encoding: 'utf8' }).trim(), `round ${round}: a branch was moved into ${folder}`);
  }
});

// --- B, C, E, F: the real AgentRunner and SandboxOps; sudo and the agent are stand-ins (as in run-address.test.mjs) ---
const { EventEmitter } = await import('node:events'), { PassThrough } = await import('node:stream');
const { AgentRunner } = await import('../src/agent-runner.mjs'), { SandboxOps } = await import('../src/agent-sandbox-ops.mjs');
const HEAD = 'a'.repeat(40), NEXT = 'b'.repeat(40), https = repo => `https://github.com/Blackoutburst/${repo}.git`;

function world(t, { merge = { cloneFrom: https('personal-agent'), origin: 'git@github-x:Blackoutburst/personal-agent.git' }, file = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'clean-146-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  // fails: the steps that answer with an error, by name. steps: every step that ran, with its address.
  const w = { root, steps: [], logs: [], saved: [], fails: new Set(), file: file ?? join(root, 'runs.json'), merge };
  const execImpl = (binary, args, _options, done) => {
    if (args[0] === 'is-active') return done(Object.assign(new Error('inactive'), { stdout: 'inactive\n' }), 'inactive\n', '');
    if (!args.includes('run-workspace')) return done(null, '', '');
    const [step, , ...rest] = args.slice(args.indexOf('run-workspace') + 1); w.steps.push(step === 'save' ? `save ${rest[2]}` : step);
    if (w.fails.has(step)) return done(null, JSON.stringify({ ok: false, code: step === 'save' ? 'NOT_SAVED' : 'FAILED', error: `${step} fails`, kept: NEXT }) + '\n', '');
    return done(null, JSON.stringify({ ok: true, resumed: false, head: step === 'prepare' ? HEAD : NEXT, commits: 1 }) + '\n', '');
  };
  const spawnImpl = () => {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.resume();
    setImmediate(() => { child.stdout.end(JSON.stringify({ type: 'result', subtype: 'success', result: w.review ? 'VERDICT: approve\nSUMMARY: fine\nEVIDENCE: none' : 'OUTCOME: done\nEVIDENCE: none' }) + '\n'); setImmediate(() => setImmediate(() => child.emit('close', 0))); });
    return child;
  };
  const ticket = async () => ({ number: 7, title: 'T', description: '', acceptanceCriteria: '' });
  const reporter = { begin: ticket, beginReview: ticket, started: async () => {}, heartbeat: async () => null, finish: async () => {}, saved: async run => { w.saved.push(run.id); } };
  w.ops = new SandboxOps({ execImpl, spawnImpl, root, tmpWait: 1 });
  w.runner = () => { const r = new AgentRunner({ file: w.file, ops: w.ops, reporter, merge: w.merge, log: line => w.logs.push(line) }); t.after(() => r.close()); return r; };
  w.r = w.runner();
  w.launch = (over = {}) => w.r.launch({ agent: 'coder-1', ticketId: 'ticket-1', repo: 'personal-agent', model: 'haiku', ...over });
  w.end = async (id, r = w.r) => { for (const stop = Date.now() + 5000; !r.get(id).endedAt;) { assert.ok(Date.now() < stop, 'timed out'); await new Promise(res => setTimeout(res, 5)); } return r.get(id); };
  return w;
}

test('B: a finished run with unsaved work is never dropped from the list, however many runs come after it (#146 B)', async t => {
  const w = world(t); w.fails.add('save');
  const kept = await w.end(w.launch().id); assert.equal(kept.unsaved.head, NEXT);
  w.r.close();
  // 250 later runs that finished without any trouble, in the state file as the next start reads it.
  const state = JSON.parse(readFileSync(w.file, 'utf8')), at = Date.now();
  for (let i = 0; i < 250; i++) state.runs.push({ id: `later-${i}`, state: 'succeeded', agent: 'a', repo: 'personal-agent', createdAt: at + i, endedAt: at + i + 1 });
  writeFileSync(w.file, JSON.stringify(state));
  const next = w.runner(); w.fails.delete('save');
  assert.ok(next.get(kept.id), 'the run with unsaved work is still known');
  assert.equal((await next.saveKept(kept.id)).unsaved, null);
  // Once saved, it is an ordinary finished run again, and the oldest ones go as before.
  const after = JSON.parse(readFileSync(w.file, 'utf8')); assert.equal(after.runs.filter(run => !['queued', 'preparing', 'running', 'stopping'].includes(run.state)).length <= 200, true);
});

test('E: when the save works and the delete fails, the answer says so, and a second save deletes without saving again (#146 E)', async t => {
  const w = world(t); w.fails.add('save');
  const kept = await w.end(w.launch().id); w.fails.delete('save'); w.fails.add('remove'); w.steps.length = 0;
  await assert.rejects(w.r.saveKept(kept.id), /saved.*could not be deleted|remove fails/i);
  const first = w.r.get(kept.id); assert.equal(first.unsaved, null, 'the work is saved'); assert.equal(first.head, NEXT); assert.equal(first.cleanup.worktreeRemoved, false);
  assert.deepEqual(w.saved, [kept.id], 'the ticket thread is told that the work is saved');
  w.fails.delete('remove'); w.steps.length = 0;
  const second = await w.r.saveKept(kept.id); assert.equal(second.cleanup.worktreeRemoved, true); assert.deepEqual(w.steps, ['remove'], 'only the delete runs again, not a save');
  await assert.rejects(w.r.saveKept(kept.id), { code: 'INVALID' }); assert.deepEqual(w.saved, [kept.id], 'told once');
});

test('C: a review that ends with the store damaged does not leave its repository behind; a work run does (#146 C)', async t => {
  const w = world(t), work = await w.end(w.launch().id); assert.equal(work.state, 'succeeded');
  w.fails.add('save'); w.review = true; w.steps.length = 0;
  const review = await w.end(w.launch({ agent: 'rev-1', mode: 'review' }).id);
  assert.ok(w.steps.includes('remove'), `the repository of the review is deleted: ${w.steps}`); assert.equal(review.cleanup.worktreeRemoved, true); assert.equal(review.unsaved ?? null, null);
  w.review = false; w.steps.length = 0;
  const other = await w.end(w.launch({ agent: 'coder-2', ticketId: 'ticket-2' }).id);
  assert.ok(!w.steps.includes('remove'), 'the work of a work run is kept'); assert.equal(other.cleanup.worktreeRemoved, false); assert.equal(other.unsaved.code, 'NOT_SAVED');
});

test('F: a save needs no address: it works when cloneFrom is gone after the run, and the delete follows (#146 F)', async t => {
  const merge = { origin: 'git@github-x:Blackoutburst/uhcos.git', repos: { uhcos: { origin: 'git@github-x:Blackoutburst/uhcos.git', cloneFrom: https('uhcos') } } };
  const w = world(t, { merge }); w.fails.add('save');
  const kept = await w.end(w.launch({ repo: 'uhcos' }).id); assert.equal(kept.unsaved.head, NEXT);
  w.fails.delete('save'); delete merge.repos.uhcos.cloneFrom; w.r.close(); const next = w.runner(); w.steps.length = 0; // removed during the run, and the runner restarted
  assert.throws(() => w.ops.address('uhcos', { cloneFrom: null, listed: false }), { code: 'NO_ADDRESS' }, 'a run would be refused');
  const saved = await next.saveKept(kept.id); assert.equal(saved.unsaved, null); assert.equal(saved.head, NEXT);
  assert.equal(w.steps.filter(step => step.startsWith('save')).length, 1); assert.equal(w.steps.at(-1), 'remove');
});

// --- D: the "saved now" message on the ticket thread ---
const { BoardReporter } = await import('../src/agent-runner-board.mjs');
const board = (fail = null) => { const calls = []; return { calls, async call(name, args) { calls.push([name, args]); if (fail && name === 'post_message') throw Object.assign(new Error('Board is down'), { code: fail }); return {}; } }; };

test('D: the thread says the work is saved, once, and a Board that is down does not undo the save (#146 D)', async t => {
  const run = { id: 'r9', branch: 'agent/a/t7', head: 'c'.repeat(40), board: { threadId: 'TH' } };
  const client = board(), reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
  await reporter.saved(run);
  assert.deepEqual(client.calls, [['post_message', { thread_id: 'TH', idempotency_key: 'r9-saved',
    body: `The work of run r9 is saved now: agent/a/t7 is at ${'c'.repeat(40)}. New runs on this ticket can start.` }]]);
  await new BoardReporter({ client: board(), projects: ['P'], ownerId: 'o' }).saved({ ...run, board: null }); // no thread: nothing to say, no error
  // The Board is unreachable: no error from the reporter, the failure is in the log.
  const logs = [], down = board('UNREACHABLE'); await new BoardReporter({ client: down, projects: ['P'], ownerId: 'o', log: line => logs.push(line) }).saved(run);
  assert.equal(down.calls.length, 1); assert.deepEqual(logs, ['post for r9 failed: UNREACHABLE']);
  // Through the runner: /save answers with the saved run, and the kept repository is gone, although the post failed.
  const w = world(t); w.fails.add('save'); const kept = await w.end(w.launch().id); w.fails.delete('save');
  const real = new BoardReporter({ client: board('UNREACHABLE'), projects: ['P'], ownerId: 'o' }), thread = { ...kept, board: { threadId: 'TH' } };
  await assert.doesNotReject(real.saved(thread));
  const saved = await w.r.saveKept(kept.id); assert.equal(saved.unsaved, null); assert.deepEqual(w.saved, [kept.id]);
});

// --- G: the lines of the #141/#147 steps in docs/AGENT-REACH.md ---
test('G: the documented cloneFrom lines make valid JSON where the docs say to put them (#146 G)', () => {
  const doc = readFileSync(new URL('../docs/AGENT-REACH.md', import.meta.url), 'utf8'), start = doc.indexOf('**Before the deploy: tell the runner where runs fetch'), part = doc.slice(start, doc.indexOf('3. Check it.', start));
  const lines = [...part.matchAll(/\| `"cloneFrom": "(https:[^"]+)",` \|/g)].map(match => `"cloneFrom": "${match[1]}",`); assert.equal(lines.length, 3);
  assert.match(part, /first line inside its block/);
  // The blocks as they are on the server: other entries follow. The line first: valid. The line last, as the old text allowed: not.
  const block = (line, last) => `{ ${last ? '"origin": "x",' : ''}${line}${last ? '' : ' "origin": "x"'} }`;
  for (const line of lines) { JSON.parse(block(line, false)); assert.throws(() => JSON.parse(block(line, true))); }
  // The example block of the docs, in full.
  const example = /```json\n([\s\S]*?)```/.exec(part)?.[1].replace(/^ {3}/gm, ''); assert.ok(example, 'the example'); const merge = JSON.parse(example).merge;
  assert.deepEqual([merge.cloneFrom, merge.repos.uhcos.cloneFrom], [lines[0], lines[1]].map(line => /"(https[^"]+)"/.exec(line)[1]));
});
