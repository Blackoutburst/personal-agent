// #146: small leftovers of #141 and #147. The script steps run for real in a temporary folder; the runner parts with stand-ins for sudo.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = new URL('../ops/agent-runner/run-workspace.sh', import.meta.url).pathname, text = readFileSync(SCRIPT, 'utf8');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).trim();

// A: the check and the move in aside() are two steps. The runner (SandboxOps) puts the steps that write one store in a queue per repo, so
// with the real script, run for real, two saves that end together never hide a branch. mktemp is what aside() runs between the check and
// the move: a stand-in for it on the PATH makes the FIRST caller that makes an aside.* folder wait, and the other one not, so the slower
// save always moves after the faster one made its folder (without the queue this fails every time).
const { SandboxOps: RealOps } = await import('../src/agent-sandbox-ops.mjs');
function realSteps(dir, { bin = null } = {}) { // an execImpl that runs the real script where sudo and the wrapper would
  return (binary, args, options, done) => {
    const at = args.indexOf('/usr/bin/env');
    if (at < 0) return done(null, '', '');
    execFile('/usr/bin/env', args.slice(at + 1), { env: { PATH: bin ? `${bin}:/usr/bin:/bin` : '/usr/bin:/bin', HOME: '/nonexistent' } }, (error, stdout, stderr) => done(error, stdout, stderr));
  };
}
test('two saves that end together never hide a branch, with one of them slowed between the check and the move (#146 A)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'run-146-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), origin = join(dir, 'origin'), root = join(dir, 'root'); mkdirSync(bin); mkdirSync(origin); mkdirSync(root);
  writeFileSync(join(bin, 'mktemp'), `#!/bin/sh\ncase "$*" in *aside.*) mkdir ${dir}/first 2>/dev/null && sleep 2;; esac\nexec /usr/bin/mktemp "$@"\n`, { mode: 0o755 });
  git(origin, 'init', '-q', '-b', 'main'); writeFileSync(join(origin, 'f'), 'f'); git(origin, 'add', '.'); git(origin, 'commit', '-qm', 'one');
  const ops = new RealOps({ execImpl: realSteps(dir, { bin }), root, localAddresses: true, tmpWait: 1 }), store = join(root, 'repos', 'demo.git'), heads = {};
  const runs = ['a', 'b'].map(agent => ({ agent, unit: `cchan-agent-${agent}`, repo: 'demo', ticket: '1', source: { cloneFrom: origin, listed: true } }));
  for (const run of runs) {
    const made = await ops.createWorktree({ ...run, base: 'main' }), repo = join(root, 'runs', run.unit + '.git');
    run.worktree = made.path; heads[run.agent] = git(repo, 'commit-tree', '-p', made.head, '-m', run.agent, 'HEAD^{tree}'); git(repo, 'update-ref', `refs/heads/${made.branch}`, heads[run.agent]);
  }
  // A file where the folder of both branches must be.
  rmSync(join(store, 'refs/heads/agent'), { recursive: true, force: true }); writeFileSync(join(store, 'refs/heads/agent'), heads.a + '\n');
  const saved = await Promise.all(runs.map(run => ops.removeWorktree(run)));
  for (const [i, run] of runs.entries()) {
    assert.equal(saved[i].head, heads[run.agent]);
    assert.equal(readFileSync(join(store, 'refs/heads/agent', run.agent, 't1'), 'utf8').trim(), heads[run.agent], `the branch of ${run.agent} is not where the next run looks`);
  }
  for (const folder of readdirSync(store).filter(file => file.startsWith('aside.'))) assert.ok(!execFileSync('find', [join(store, folder), '-name', 't1'], { encoding: 'utf8' }).trim(), `a branch was moved into ${folder}`);
  assert.ok(!/flock/.test(text), 'no lock in the script');
});

// The queue itself, with a stand-in for the steps.
function queued(options = {}) {
  const log = [], gates = new Map(); let live = 0, most = 0;
  const execImpl = (binary, args, _o, done) => {
    if (args.indexOf('run-workspace') < 0) return done(null, '', '');
    const [step, , id] = args.slice(args.indexOf('run-workspace') + 1);
    live++; most = Math.max(most, live); log.push(`${step} ${id}`);
    const end = () => { live--; log.push(`end ${id}`); const ok = !gates.get(id)?.fail; done(null, JSON.stringify(ok ? { ok: true, head: HEAD, resumed: false } : { ok: false, code: 'NOT_SAVED', error: 'no' }) + '\n', ''); };
    const gate = gates.get(id); if (gate?.hold) gate.release = end; else setImmediate(end);
  };
  return { log, gates, most: () => most, ops: new RealOps({ execImpl, root: '/nonexistent-146', tmpWait: 1, tmpTries: 1, ...options }) };
}
const prep = (ops, unit, repo = 'demo') => ops.createWorktree({ unit: `cchan-agent-${unit}`, repo, agent: 'a', ticket: '1', source: { cloneFrom: 'https://github.com/o/r.git' } });
const tick = () => new Promise(resolve => setTimeout(resolve, 20));

test('queue: steps on one repo run one at a time, in order; another repo is not held; one that fails does not stop the next (#146 A)', async () => {
  const q = queued(); q.gates.set('cchan-agent-x', { hold: true }); q.gates.set('cchan-agent-y', { fail: true });
  const first = prep(q.ops, 'x'), second = prep(q.ops, 'y'), third = prep(q.ops, 'z'), other = prep(q.ops, 'w', 'other');
  await tick(); assert.deepEqual(q.log, ['prepare cchan-agent-x', 'prepare cchan-agent-w', 'end cchan-agent-w'], 'only the first of demo has started');
  await other; q.gates.get('cchan-agent-x').release(); await first;
  await assert.rejects(second, { code: 'NOT_SAVED' }); await third;
  assert.equal(q.log.filter(line => line.startsWith('prepare')).join(), 'prepare cchan-agent-x,prepare cchan-agent-w,prepare cchan-agent-y,prepare cchan-agent-z');
  assert.equal(q.most(), 2, 'at most one on demo and one on other');
});

test('queue: a step that waits too long is refused with QUEUE_TIMEOUT and does not run; the queue goes on after the one that holds it (#146 A)', async () => {
  const q = queued({ queueWait: 50 }); q.gates.set('cchan-agent-x', { hold: true });
  const first = prep(q.ops, 'x'), late = prep(q.ops, 'y');
  await assert.rejects(late, error => error.code === 'QUEUE_TIMEOUT' && /not started/.test(error.message));
  assert.ok(!q.log.includes('prepare cchan-agent-y'), 'the late step never ran');
  const next = prep(q.ops, 'z'); await tick(); assert.ok(!q.log.includes('prepare cchan-agent-z'), 'still waits for the one that holds the store');
  q.gates.get('cchan-agent-x').release(); await first; await next; assert.ok(q.log.includes('prepare cchan-agent-z'));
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

test('C2: a review whose save fails keeps its verdict, and takes no head from the store (#146 review)', async t => {
  const w = world(t), work = await w.end(w.launch().id); assert.equal(work.state, 'succeeded');
  w.fails.add('save'); w.review = true; w.steps.length = 0; w.logs.length = 0;
  const review = await w.end(w.launch({ agent: 'rev-1', mode: 'review' }).id);
  assert.equal(review.state, 'succeeded', `${review.error ?? ''}`); assert.equal(review.result.verdict, 'approve'); assert.notEqual(review.errorCode, 'POLICY');
  assert.ok(!w.steps.includes('info'), 'the store was not asked for a head'); assert.ok(!review.head, 'no head from the store');
  assert.ok(w.logs.some(line => /save of review .* failed.*NOT_SAVED: save fails/.test(line)), `the hidden error is logged: ${w.logs}`);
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
