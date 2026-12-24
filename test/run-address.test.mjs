// #147: runs fetch from an https address of their own; `origin` in the merge settings is the owner's push address, on the server an
// alias in the owner's SSH config that the sandbox does not have. The real AgentRunner and SandboxOps; sudo and the agent are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { AgentRunner } from '../src/agent-runner.mjs';
import { mergeAccepted, mergeSettingsFor } from '../src/agent-merge.mjs';
import { SandboxOps } from '../src/agent-sandbox-ops.mjs';

const HEAD = 'a'.repeat(40), NEXT = 'b'.repeat(40);
const ssh = repo => `git@github-blackoutburst:Blackoutburst/${repo}.git`, https = repo => `https://github.com/Blackoutburst/${repo}.git`;
const REPOS = ['personal-agent', 'uhcos', 'pixel-starship'];
// The shape of the server's config; cloneFrom: with the setting the docs tell the owner to add.
const config = ({ cloneFrom = true } = {}) => {
  const entry = repo => ({ origin: ssh(repo), ...(cloneFrom ? { cloneFrom: https(repo) } : {}) });
  return { ...entry('personal-agent'), testCommand: ['node', '--test'],
    repos: { uhcos: { ...entry('uhcos'), branch: 'network', testCommand: ['make', 'all'] }, 'pixel-starship': { ...entry('pixel-starship'), testCommand: ['make', 'check'] } } };
};

function world(t, merge, { list = null, ops: options = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'address-147-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  if (list) writeFileSync(join(root, 'repos.json'), JSON.stringify(list));
  const w = { root, steps: [], urls: [], board: [], logs: [], commands: [], saveFails: false, file: join(root, 'runs.json') };
  // The place of the address in each step of run-workspace.sh.
  const note = args => {
    const [step, , ...rest] = args.slice(args.indexOf('run-workspace') + 1); w.steps.push(step);
    const at = { prepare: 2, save: 2, start: 5 }[step]; if (at !== undefined) w.urls.push([step, rest[at]]);
    return step;
  };
  const execImpl = (binary, args, _options, done) => {
    w.commands.push([binary, ...args].join(' '));
    if (args[0] === 'is-active') return done(Object.assign(new Error('inactive'), { stdout: 'inactive\n' }), 'inactive\n', '');
    if (!args.includes('run-workspace')) return done(null, '', '');
    const step = note(args);
    if (step === 'save' && w.saveFails) return done(null, JSON.stringify({ ok: false, code: 'NOT_SAVED', error: 'no', kept: NEXT }) + '\n', '');
    return done(null, JSON.stringify({ ok: true, resumed: false, head: step === 'prepare' ? HEAD : w.review ? HEAD : NEXT, commits: 1 }) + '\n', '');
  };
  const spawnImpl = (_binary, args) => {
    note(args);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    child.stdin.resume();
    setImmediate(() => { child.stdout.end(JSON.stringify({ type: 'result', subtype: 'success', result: w.review ? 'VERDICT: approve\nSUMMARY: fine\nEVIDENCE: none' : 'OUTCOME: done\nEVIDENCE: none' }) + '\n'); setImmediate(() => setImmediate(() => child.emit('close', 0))); });
    return child;
  };
  const ticket = async run => { w.board.push(['begin', run.id]); return { number: 7, title: 'T', description: '', acceptanceCriteria: '' }; };
  const reporter = { begin: ticket, beginReview: ticket, started: async () => {}, heartbeat: async () => null, finish: async run => { w.board.push(['finish', run.error]); } };
  w.ops = new SandboxOps({ execImpl, spawnImpl, root, tmpWait: 1, ...options });
  w.r = new AgentRunner({ file: w.file, ops: w.ops, reporter, merge, log: line => w.logs.push(line) }); t.after(() => w.r.close());
  w.launch = (repo, over = {}) => w.r.launch({ agent: 'coder-1', ticketId: 'ticket-1', repo, model: 'haiku', ...over });
  w.end = async id => { for (const stop = Date.now() + 5000; !w.r.get(id).endedAt;) { assert.ok(Date.now() < stop, 'timed out'); await new Promise(r => setTimeout(r, 5)); } return w.r.get(id); };
  return w;
}

for (const repo of REPOS) test(`with an SSH origin, work, review, save and kept-work save of ${repo} use the https address (#147)`, async t => {
  const w = world(t, config());
  const work = await w.end(w.launch(repo).id); assert.equal(work.state, 'succeeded', work.error);
  assert.deepEqual(w.urls, [['prepare', https(repo)], ['start', https(repo)], ['save', https(repo)]]);
  w.urls.length = 0; w.review = true;
  const review = await w.end(w.launch(repo, { agent: 'rev-1', mode: 'review' }).id); assert.equal(review.state, 'succeeded', review.error);
  assert.deepEqual(w.urls, [['prepare', https(repo)], ['start', https(repo)], ['save', https(repo)]]);
  w.review = false; w.saveFails = true;
  const kept = await w.end(w.launch(repo, { agent: 'coder-2' }).id); assert.equal(kept.unsaved.head, NEXT);
  w.saveFails = false; w.urls.length = 0;
  assert.equal((await w.r.saveKept(kept.id)).unsaved, null); assert.deepEqual(w.urls, [['save', https(repo)]]);
  assert.doesNotMatch(w.commands.join('\n'), /github-blackoutburst/, 'the sandbox never sees the push address');
  assert.equal(mergeSettingsFor(config(), repo).settings.origin, ssh(repo), 'the merge keeps the push address');
});
