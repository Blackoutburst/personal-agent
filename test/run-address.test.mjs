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

const SECRET = 'fake-token-147';
const nothing = (w, repo) => { // a refused launch left nothing behind and shows no address
  assert.deepEqual([w.r.list(), w.steps, w.board, w.commands], [[], [], [], []], repo);
};
const refusal = (w, repo, over) => { let error; assert.throws(() => w.launch(repo, over), e => { error = e; return e.code === 'FORBIDDEN'; }); assert.doesNotMatch(error.message, new RegExp(`${SECRET}|github-blackoutburst`)); assert.ok(error.message.length <= 300); return error.message; };

test("today's server config, without cloneFrom: the built-in list covers personal-agent, the others are refused by name of the setting (#147)", async t => {
  // repos.json names both: agents can write it, so it does not stand in for the setting of a repo the owner configured.
  const w = world(t, config({ cloneFrom: false }), { list: { uhcos: https('uhcos'), 'pixel-starship': https('pixel-starship') } });
  for (const repo of ['uhcos', 'pixel-starship']) for (const over of [{}, { agent: 'rev-1', mode: 'review', reviewBranch: 'agent/coder-1/t7' }]) {
    assert.match(refusal(w, repo, over), new RegExp(`config\\.merge\\.repos\\.${repo}\\.cloneFrom .*docs/AGENT-RUNNER\\.md`)); nothing(w, repo);
  }
  assert.equal((await w.end(w.launch('personal-agent').id)).state, 'succeeded'); assert.deepEqual([...new Set(w.urls.map(([, url]) => url))], [https('personal-agent')]);
});

test('every address that is not plain https is refused before anything is created, and is not shown (#147)', t => {
  for (const bad of [ssh('uhcos'), 'ssh://git@github.com/a/b.git', 'http://github.com/a/b.git', 'git://github.com/a/b.git', 'file:///srv/b.git', '/srv/b.git', './b', 'ext::sh -c id', 'HTTPS://github.com/a/b.git',
    `https://${SECRET}@github.com/a/b.git`, `https://user:${SECRET}@github.com/a/b.git`, `https://github.com/a/b.git?token=${SECRET}`, `https://github.com/a/b.git#${SECRET}`, `https://user%3A${SECRET}%40github.com/a/b.git`,
    'https://github.com', 'https:///a/b.git', 'https://github.com/a b.git', 'https://github.com/a/b.git\nx', '--upload-pack=id', '', ' ', 7, {}, [https('uhcos')], false]) {
    // As the owner's setting (also for a built-in repo: no silent fall-back), and in repos.json.
    const merge = config(); merge.cloneFrom = bad; merge.repos.uhcos.cloneFrom = bad;
    const w = world(t, merge); assert.match(refusal(w, 'uhcos'), /^config\.merge\.repos\.uhcos\.cloneFrom is not a plain https address/); assert.match(refusal(w, 'personal-agent'), /^config\.merge\.cloneFrom is not/); nothing(w, String(bad));
    const listed = world(t, config(), { list: { other: bad } }); assert.match(refusal(listed, 'other'), /other/); nothing(listed, String(bad));
    assert.doesNotMatch(readFileSync(w.file, { encoding: 'utf8', flag: 'a+' }) + w.logs.join('\n'), new RegExp(SECRET));
  }
});

test('repos.json still serves a repo without an entry in the merge settings; one in no list is refused (#147)', async t => {
  for (const merge of [config(), null]) {
    const w = world(t, merge, { list: { other: https('other') } });
    assert.match(refusal(w, 'nowhere'), /config\.merge\.repos\.nowhere\.cloneFrom/); assert.match(refusal(w, 'constructor'), /cloneFrom/); nothing(w);
    assert.equal((await w.end(w.launch('other').id)).state, 'succeeded'); assert.deepEqual([...new Set(w.urls.map(([, url]) => url))], [https('other')]);
  }
});

test('a run that waited in the queue is refused before the ticket is claimed when its address is gone (#147)', async t => {
  const merge = config(), w = world(t, merge), { id } = w.launch('uhcos'); delete merge.repos.uhcos.cloneFrom; // the queue starts after this turn
  const run = await w.end(id); assert.equal(run.state, 'failed'); assert.match(run.error, /config\.merge\.repos\.uhcos\.cloneFrom/);
  assert.deepEqual(w.steps, []); assert.ok(!w.board.some(([what]) => what === 'begin')); assert.deepEqual(run.cleanup, { unitGone: true, worktreeRemoved: true });
});

test('local addresses work only with the tests\' own option, never with the real root, and the service does not pass it (#147)', t => {
  const local = { cloneFrom: '/srv/b.git', listed: true, where: 'x' };
  assert.equal(world(t, null, { ops: { localAddresses: true } }).ops.address('b', local), '/srv/b.git');
  for (const ops of [{}, { localAddresses: 'yes' }]) assert.throws(() => world(t, null, { ops }).ops.address('b', local), { code: 'NO_ADDRESS' });
  for (const root of [undefined, '/var/lib/cchan-agents/', '/var/lib/../lib/cchan-agents']) assert.throws(() => new SandboxOps({ root, localAddresses: true }), /for tests/);
  const service = readFileSync(new URL('../ops/agent-runner/runner-service.mjs', import.meta.url), 'utf8');
  assert.deepEqual(service.match(/new SandboxOps\([^)]*\)/g), ['new SandboxOps()']);
});

test('the example config gives every repo in it an address (#147)', t => {
  const { merge } = JSON.parse(readFileSync(new URL('../ops/agent-runner/config.example.json', import.meta.url), 'utf8')), w = world(t, merge);
  for (const repo of ['personal-agent', ...Object.keys(merge.repos)]) { w.launch(repo, { agent: `a-${repo}`, ticketId: `t-${repo}` }); assert.equal((repo === 'personal-agent' ? merge : merge.repos[repo]).cloneFrom, https(repo)); }
});

test('the merge clones from and pushes to the SSH address, as the owner (#147)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'merge-147-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const remote = join(dir, 'Blackoutburst', 'uhcos.git'), work = join(dir, 'work'), log = join(dir, 'ssh.log'), fake = join(dir, 'ssh'); mkdirSync(remote, { recursive: true });
  git(dir, 'init', '-q', '--bare', '-b', 'network', remote); git(dir, 'init', '-q', '-b', 'network', work);
  git(work, 'commit', '-q', '--allow-empty', '-m', 'one'); git(work, 'push', '-q', remote, 'network');
  git(work, 'checkout', '-q', '-b', 'agent/coder-1/t7'); writeFileSync(join(work, 'f'), 'f'); git(work, 'add', 'f'); git(work, 'commit', '-qm', 'two');
  // Plays ssh with the owner's alias: runs the asked git command in the folder that stands in for GitHub.
  writeFileSync(fake, `#!/bin/sh\necho "$*" >> '${log}'\nfor last; do :; done\ncd '${dir}' && exec sh -c "$last"\n`, { mode: 0o755 });
  const before = { command: process.env.GIT_SSH_COMMAND, variant: process.env.GIT_SSH_VARIANT };
  t.after(() => { for (const [key, value] of [['GIT_SSH_COMMAND', before.command], ['GIT_SSH_VARIANT', before.variant]]) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  process.env.GIT_SSH_COMMAND = fake; process.env.GIT_SSH_VARIANT = 'simple';
  const { origin, branch: base } = mergeSettingsFor(config(), 'uhcos').settings;
  const result = await mergeAccepted({ origin, source: join(work, '.git'), branch: 'agent/coder-1/t7', base, expectedHead: git(work, 'rev-parse', 'HEAD'), ticketNumber: 7, testCommand: ['true'], tmp: join(dir, 'tmp') });
  assert.equal(result.status, 'merged', result.output); assert.equal(git(remote, 'rev-parse', 'network'), result.mergeCommit);
  const calls = readFileSync(log, 'utf8'); assert.match(calls, /git@github-blackoutburst git-upload-pack 'Blackoutburst\/uhcos\.git'/); assert.match(calls, /git@github-blackoutburst git-receive-pack 'Blackoutburst\/uhcos\.git'/);
});
