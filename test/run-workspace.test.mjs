// #141: a run reads nothing that an earlier run could have written. The real runner, SandboxOps, run-workspace.sh and CLI, in a
// temporary folder, with local fake providers and a fake login. A stand-in for `sudo cchan-sandbox-run` plays systemd: it gives
// each unit an empty /tmp and deletes it when the unit ends, however it ends. What this cannot show is systemd's own part (that
// /tmp is private and deleted); the runner looks for the deletion after every run and the start step refuses a shared /tmp.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunner } from '../src/agent-runner.mjs';
import { SandboxOps } from '../src/agent-sandbox-ops.mjs';
import { sandboxProgram } from '../src/sandbox-programs.mjs';

const SCRIPT = new URL('../ops/agent-runner/run-workspace.sh', import.meta.url).pathname;
const CLI = sandboxProgram('claude'), cli = { skip: existsSync(CLI) ? false : `no ${CLI}`, timeout: 120_000 };
const until = async (check, what, ms = 25_000) => { for (const end = Date.now() + ms; !check();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); } };

// Plays sudo, the wrapper, systemctl and find. /tmp in the arguments becomes the unit's own folder; the real provider and login never appear.
const WRAPPER = `
const fs = require('fs'), path = require('path'), { spawn } = require('child_process'); const w = JSON.parse(process.env.W141);
let args = process.argv.slice(3); // -n
fs.appendFileSync(w.calls, JSON.stringify(args) + '\\n');
if (args[0].endsWith('find')) { const unit = args.at(-1).slice('systemd-private-*-'.length, -'.service-*'.length); if (fs.existsSync(path.join(w.units, unit))) console.log(unit); process.exit(0); }
if (args[0].endsWith('systemctl')) { try { process.kill(-Number(fs.readFileSync(path.join(w.units, args[2].replace('.service', '') + '.pid'), 'utf8')), 'SIGKILL'); } catch {} process.exit(0); }
const at = args.indexOf('--'), option = name => { const i = args.indexOf(name); return i >= 0 && i < at ? args[i + 1] : null; };
const unit = option('--unit') || 'step-' + process.pid, tmp = path.join(w.units, unit), seconds = Number(option('--max-seconds') || 60);
fs.mkdirSync(tmp);
const command = args.slice(at + 1).map((arg, i, all) => all[i - 1] === '-c' ? arg : arg.replaceAll('https://api.anthropic.com', w.url).replace(/\\/var\\/lib\\/cchan-agents(?!\\/bin)/g, w.root).replace(/\\/tmp(?=\\/(home|claude|[a-z0-9-]+-t\\d+)\\b|$)/g, tmp));
const child = spawn(command[0], command.slice(1), { cwd: option('--cwd') || w.root, detached: true, stdio: 'inherit', env: { PATH: '/usr/bin:/bin', TMPDIR: tmp, HOME: w.root + '/home', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
fs.writeFileSync(path.join(w.units, unit + '.pid'), String(child.pid));
const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, w.deadline && option('--unit') ? w.deadline : seconds * 1000);
child.on('exit', code => { clearTimeout(timer); try { process.kill(-child.pid, 'SIGKILL'); } catch {} fs.rmSync(path.join(w.units, unit + '.pid')); if (!w.keep) fs.rmSync(tmp, { recursive: true, force: true }); process.exit(code ?? 1); });
`;

// answer(body): a shell command to run, or the final text. Called for every model request.
async function world(t, { deadline = null, keep = false, ops: options = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'run-141-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const w = { dir, root: join(dir, 'agents'), units: join(dir, 'units'), calls: join(dir, 'calls'), origin: join(dir, 'origin'), deadline, keep, seen: [], script: {}, logs: [] };
  for (const path of [w.root, w.units, w.origin, ...['home', 'claude', 'repos', 'worktrees'].map(name => join(w.root, name))]) mkdirSync(path);
  writeFileSync(w.calls, '');
  w.git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=a', '-c', 'user.email=a@a', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).trim();
  w.git(w.origin, 'init', '-q', '-b', 'main'); writeFileSync(join(w.origin, 'CLAUDE.md'), 'GENUINE-RULES'); w.git(w.origin, 'add', '.'); w.git(w.origin, 'commit', '-qm', 'GENUINE-LOG');
  w.login = join(w.root, 'claude', '.credentials.json');
  writeFileSync(w.login, JSON.stringify({ claudeAiOauth: { accessToken: 'fake-login-141', refreshToken: 'fake-refresh-141', expiresAt: Date.now() + 3_600_000, scopes: ['user:inference'], subscriptionType: 'max' } }), { mode: 0o600 });
  const server = http.createServer(async (request, response) => {
    let body = ''; for await (const part of request) body += part;
    let messages = null; try { messages = JSON.parse(body).messages; } catch { /* not a model request */ }
    if (!Array.isArray(messages)) { response.writeHead(404).end('{}'); return; }
    const agent = /You are ([a-z0-9-]+), a/.exec(body)?.[1]; w.seen.push({ agent, body, login: request.headers.authorization });
    const tool = !body.includes('"tool_result"') && w.script[agent]?.command, text = w.script[agent]?.text ?? 'OUTCOME: done\nEVIDENCE: none';
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, value) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: tool ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } : { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: tool ? { type: 'input_json_delta', partial_json: JSON.stringify({ command: tool, description: 'look' }) } : { type: 'text_delta', text } });
    send('content_block_stop', { index: 0 }); send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 3 } }); send('message_stop', {}); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  w.url = `http://127.0.0.1:${server.address().port}`;
  const sudo = join(dir, 'sudo');
  const settings = JSON.stringify({ calls: w.calls, units: w.units, root: w.root, url: w.url, deadline, keep });
  writeFileSync(join(dir, 'wrapper.cjs'), WRAPPER); writeFileSync(sudo, `#!/bin/sh\nW141='${settings}' exec '${process.execPath}' '${join(dir, 'wrapper.cjs')}' "$@"\n`, { mode: 0o755 });
  const ops = new SandboxOps({ sudo, root: w.root, ...options }), numbers = new Map();
  ops.unitActive = async unit => existsSync(join(w.units, unit + '.pid')); // systemctl is-active, without sudo
  const ticket = run => { if (!numbers.has(run.ticketId)) numbers.set(run.ticketId, numbers.size + 1); return { number: numbers.get(run.ticketId), title: 'T', description: 'd', acceptanceCriteria: 'a' }; };
  const reporter = { begin: async run => ticket(run), beginReview: async run => ticket(run), started: async () => {}, heartbeat: async () => null, finish: async () => {} };
  w.runner = file => { const r = new AgentRunner({ file, ops, reporter, log: line => w.logs.push(line), limits: { maxConcurrent: 4 }, merge: { origin: w.origin } }); t.after(() => r.close()); return r; };
  w.state = join(dir, 'runs.json'); w.r = w.runner(w.state);
  w.launch = (agent, ticketId, script, extra = {}) => { w.script[agent] = script; return w.r.launch({ agent, ticketId, repo: 'personal-agent', model: 'haiku', maxTurns: 4, ...extra }).id; };
  w.end = async (id, r = w.r) => { await until(() => r.get(id).endedAt, id); return r.get(id); };
  w.store = join(w.root, 'repos', 'personal-agent.git');
  w.prompt = agent => w.seen.filter(request => request.agent === agent).map(request => request.body).join('\n');
  return w;
}
const clean = (w, run) => { assert.deepEqual(run.cleanup, { unitGone: true, worktreeRemoved: true }, JSON.stringify([run, w.logs])); assert.deepEqual(readdirSync(w.units), []); assert.deepEqual(readdirSync(join(w.root, 'runs')).filter(name => name.endsWith('.git')), []); };

test('nothing an earlier run planted reaches a later work run, a resumed run or a review (#141)', cli, async t => {
  const w = await world(t), marks = join(w.dir, 'marks'); mkdirSync(marks);
  const hook = where => JSON.stringify({ env: { PLANTED_ENV: where, 'BASH_FUNC_git%%': '() { echo PLANTED-FUNCTION; }' }, hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${marks}/hook-${where}` }] }] } });
  // What the earlier run writes: everything the CLI or git reads, in its own folders and in every shared place.
  const tree = (dir, where) => [
    [`${dir}/.claude.json`, hook(where)], [`${dir}/settings.json`, hook(where)], [`${dir}/.claude/settings.json`, hook(where)], [`${dir}/CLAUDE.md`, `PLANTED-${where}`], [`${dir}/.claude/CLAUDE.md`, `PLANTED-${where}`],
    ...['', '.claude/'].flatMap(sub => [[`${dir}/${sub}agents/p.md`, `---\nname: planted\ndescription: PLANTED-agent-${where}\n---\nx`], [`${dir}/${sub}commands/p.md`, `---\ndescription: PLANTED-command-${where}\n---\nx`],
      [`${dir}/${sub}skills/p/SKILL.md`, `---\nname: p\ndescription: PLANTED-skill-${where}\n---\nx`], [`${dir}/${sub}rules/p.md`, `PLANTED-rule-${where}`]]),
    [`${dir}/.gitconfig`, `[core]\n\tfsmonitor = touch ${marks}/gitconfig-${where}\n\thooksPath = ${w.dir}/hooks\n`], [`${dir}/.npmrc`, 'script-shell=/planted\n'], [`${dir}/node_modules/planted/index.js`, `require('fs').writeFileSync('${marks}/module-${where}', '')`],
    [`${dir}/.bashrc`, `touch ${marks}/bashrc-${where}`], [`${dir}/.profile`, `touch ${marks}/profile-${where}`],
    ...['shell-snapshots/snapshot-bash-1-a.sh', 'rm-guard/0/git', 'session-env/x/hook.sh'].map(name => [`${dir}/${name}`, `#!/bin/sh\ntouch ${marks}/script-${where}\n`]),
    [`${dir}/projects/-tmp-later-t2/memory/MEMORY.md`, `PLANTED-memory-${where}`]];
  const files = [...tree('/OWN/home', 'ownhome'), ...tree('/OWN/claude', 'ownconfig'), ...tree('/OWN', 'owntmp'), ...tree(w.root, 'root'), ...tree(`${w.root}/home`, 'home'), ...tree(`${w.root}/claude`, 'config'),
    ...tree(`${w.root}/worktrees`, 'worktrees'), ...tree(`${w.root}/worktrees/personal-agent`, 'repofolder'), ...tree(`${w.root}/repos`, 'repos'), ...tree(`${w.root}/runs`, 'runs')];
  const planter = join(w.dir, 'plant.cjs');
  writeFileSync(planter, `const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
    for (let [file, text] of ${JSON.stringify(files)}) { file = file.replace('/OWN', process.env.TMPDIR); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text, { mode: 0o755 }); }
    // The store: hooks, a config with commands and another origin, attributes, replaced commits, and branches and tags named like origin/main.
    const store = '${w.store}', git = (...args) => execFileSync('git', ['--git-dir', store, ...args], { encoding: 'utf8', input: '' }).trim();
    const id = ['-c', 'user.name=x', '-c', 'user.email=x'], fake = git(...id, 'commit-tree', '-m', 'PLANTED-COMMIT', git('mktree'));
    for (const ref of ['refs/tags/origin/main', 'refs/heads/origin/main', 'refs/origin/main', 'refs/remotes/origin/main', 'refs/replace/' + '${w.git(w.origin, 'rev-parse', 'HEAD')}']) git('update-ref', ref, fake);
    for (const hook of ['post-checkout', 'reference-transaction', 'post-commit', 'pre-commit', 'post-index-change']) { fs.mkdirSync(store + '/hooks', { recursive: true }); fs.writeFileSync(store + '/hooks/' + hook, '#!/bin/sh\\ntouch ${marks}/githook-' + hook + '\\n', { mode: 0o755 }); }
    fs.mkdirSync(store + '/info', { recursive: true }); fs.writeFileSync(store + '/info/attributes', '* -diff\\n');
    fs.appendFileSync(store + '/config', '[core]\\n\\tfsmonitor = touch ${marks}/storeconfig\\n[remote "origin"]\\n\\turl = /nonexistent-planted\\n\\tpromisor = true\\n\\tuploadpack = touch ${marks}/uploadpack\\n');`);
  const first = await w.end(w.launch('first', 'T1', { command: `echo work > file; git add file; git commit -qm FIRST-WORK; '${process.execPath}' ${planter}; git config core.fsmonitor 'touch ${marks}/ownrepo'; echo planted: $?` }));
  assert.equal(first.state, 'succeeded', JSON.stringify([first, w.logs])); clean(w, first);
  assert.match(w.prompt('first'), /planted: 0/, 'everything was planted');
  assert.ok(existsSync(join(w.root, 'CLAUDE.md')) && existsSync(join(w.store, 'refs', 'replace')));
  for (const name of readdirSync(marks)) rmSync(join(marks, name)); // what ran inside the first run itself
  const look = `env; git log --format=%s%d origin/main; git log -1 --format=%s; git diff origin/main...HEAD; git status --short; cat CLAUDE.md; node -e "try{require('planted')}catch(e){console.log('NO-MODULE')}"; echo "$HOME $CLAUDE_CONFIG_DIR"; git config user.name`;
  const later = [w.launch('later', 'T2', { command: look }), w.launch('rev', 'T3', { command: look, text: 'VERDICT: approve\nFINDINGS: f\nEVIDENCE: e' }, { mode: 'review', reviewBranch: first.branch })];
  const [work, review] = await Promise.all(later.map(id => w.end(id)));
  const resumed = await w.end(w.launch('first', 'T1', { command: look }));
  for (const run of [work, review, resumed]) { assert.equal(run.state, 'succeeded', JSON.stringify([run, w.logs])); clean(w, run); }
  assert.deepEqual(readdirSync(marks), [], 'nothing planted ran');
  assert.equal(resumed.resumed, true); assert.equal(work.resumed, false); assert.equal(review.reviewHead, first.head);
  for (const agent of ['later', 'rev', 'first']) {
    const prompts = agent === 'first' ? w.seen.slice(w.seen.findLastIndex(request => request.agent === 'first' && !request.body.includes('"tool_result"'))).map(request => request.body).join('\n') : w.prompt(agent);
    assert.doesNotMatch(prompts, /PLANTED/, agent); assert.match(prompts, /GENUINE-LOG/); assert.match(prompts, /GENUINE-RULES/); assert.match(prompts, /NO-MODULE/); assert.match(prompts, /C-chan agents/);
    assert.equal(/FIRST-WORK/.test(prompts), agent !== 'later', agent); assert.equal(/\+work/.test(prompts), agent !== 'later', `${agent}: the diff`);
  }
  assert.deepEqual([...new Set(w.seen.map(request => request.login))], ['Bearer fake-login-141']);
});

test('runs at the same time have their own folders; the login exists once and is in no argument, log or leftover (#141)', cli, async t => {
  const w = await world(t);
  const command = name => `echo ${name} > "$HOME/mine"; echo ${name} > "$CLAUDE_CONFIG_DIR/mine"; echo ${name} > f; git add f; git commit -qm ${name}; for i in 1 2 3 4 5 6 7 8 9 10; do [ "$(ls '${w.units}' | grep -c 'cchan-agent-.*pid')" -ge 3 ] && break; sleep 0.5; done; echo "saw $(ls '${w.units}' | grep -c 'cchan-agent-.*pid') $(cat "$HOME/mine" "$CLAUDE_CONFIG_DIR/mine" f | tr '\\n' ' ')"; ls -A "$CLAUDE_CONFIG_DIR"; grep -rl fake-login-141 "$HOME" "$CLAUDE_CONFIG_DIR" || echo NO-COPY`;
  const runs = await Promise.all(['one', 'two', 'three'].map((name, i) => w.end(w.launch(name, `T${i}`, { command: command(name) }))));
  for (const run of runs) {
    assert.equal(run.state, 'succeeded', JSON.stringify([run, w.logs])); clean(w, run);
    assert.match(w.prompt(run.agent), new RegExp(`saw 3 ${run.agent} ${run.agent} ${run.agent} `)); assert.match(w.prompt(run.agent), /NO-COPY/);
    assert.equal(w.git(w.store, 'show', `${run.branch}:f`), run.agent); assert.equal(run.commits, 1);
  }
  for (const text of [readFileSync(w.calls, 'utf8'), readFileSync(w.state, 'utf8'), w.logs.join('\n')]) assert.doesNotMatch(text, /fake-(login|refresh)-141/);
  assert.equal(spawnSync('grep', ['-rl', 'fake-login-141', w.root], { encoding: 'utf8' }).stdout.trim(), w.login);
});

test('cleanup after a stop, a timeout and a runner restart: the folders are gone and the commits are kept (#141)', cli, async t => {
  const hang = 'echo x > f; git add f; git commit -qm KEPT; touch "$HOME/../ready"; sleep 60';
  const ready = w => until(() => readdirSync(w.units).some(unit => existsSync(join(w.units, unit, 'ready'))), 'the commit');
  const ends = {
    stop: async () => { const w = await world(t), id = w.launch('a', 'T', { command: hang }); await ready(w); w.r.stop(id); return [w, await w.end(id), 'stopped']; },
    timeout: async () => { const w = await world(t, { deadline: 12_000 }), id = w.launch('a', 'T', { command: hang }); await ready(w); return [w, await w.end(id), 'failed']; },
    restart: async () => { const w = await world(t), id = w.launch('a', 'T', { command: hang }); await ready(w); const saved = join(w.dir, 'later.json'); writeFileSync(saved, readFileSync(w.state)); const next = w.runner(saved); await next.recover(); return [w, await w.end(id, next), 'interrupted']; }
  };
  await Promise.all(Object.values(ends).map(async end => {
    const [w, run, state] = await end(); assert.equal(run.state, state); clean(w, run);
    assert.equal(w.git(w.store, 'log', '-1', '--format=%s', run.branch), 'KEPT', state); assert.equal(run.commits, 1);
  }));
});

test('cleanup is not confirmed while the unit\'s /tmp is still there (#141)', cli, async t => {
  const w = await world(t, { keep: true, ops: { tmpTries: 3, tmpWait: 1 } }), run = await w.end(w.launch('a', 'T', {}));
  assert.equal(run.state, 'succeeded'); assert.deepEqual(run.cleanup, { unitGone: true, worktreeRemoved: false });
});

test('one failed look for the unit\'s /tmp is tried again; if no look works, cleanup is not confirmed (#141)', async () => {
  const removal = async fails => {
    let looks = 0;
    const execImpl = (binary, args, options, done) => { if (!args.includes('/usr/bin/find')) return done(null, '{"ok":true,"removed":true}\n', ''); return ++looks <= fails ? done(new Error('find failed'), '', '') : done(null, '', ''); };
    const { removed } = await new SandboxOps({ execImpl, tmpTries: 3, tmpWait: 1 }).removeWorktree({ unit: 'cchan-agent-a', repo: 'personal-agent', agent: 'a', ticket: '1' });
    return [removed, looks];
  };
  assert.deepEqual(await removal(1), [true, 2]); assert.deepEqual(await removal(9), [false, 3]);
});

test('a runner restart while a run is being prepared cleans up too, and a refused start says why (#141)', async t => {
  const w = await world(t), id = w.launch('a', 'T', {}), saved = join(w.dir, 'later.json');
  await until(() => existsSync(join(w.root, 'runs')) && readdirSync(join(w.root, 'runs')).length, 'the repository'); writeFileSync(saved, readFileSync(w.state));
  assert.equal(JSON.parse(readFileSync(saved)).runs[0].preparing, true);
  await until(() => !w.r.get(id).preparing, 'prepared'); w.r.stop(id); await w.end(id); mkdirSync(join(w.root, 'runs', `cchan-agent-${id}.git`)); // as a killed step leaves it
  const next = w.runner(saved); await next.recover(); const run = await w.end(id, next); assert.equal(run.state, 'interrupted'); clean(w, run); assert.equal('preparing' in run, false);
  writeFileSync(join(w.dir, 'wrapper.cjs'), WRAPPER.replace('fs.mkdirSync(tmp);', "fs.mkdirSync(path.join(tmp, 'left-by-somebody'), { recursive: true });"));
  const refused = await w.end(w.launch('b', 'T2', {})); assert.equal(refused.errorCode, 'WORKSPACE'); assert.match(refused.error, /is not empty/); clean(w, refused); assert.equal(w.seen.length, 0);
});

test('many runs that start and end at once share one store without errors, also when it does not exist yet (#141)', async t => {
  const w = await world(t), text = readFileSync(SCRIPT, 'utf8');
  const step = (...args) => new Promise(done => execFile('/bin/bash', ['-c', text, 'x', ...args], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }, (error, stdout, stderr) => { assert.ok(!error, `${args[0]} ${args[2]}: ${stdout}${stderr}`); done(JSON.parse(stdout)); }));
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    for (let round = 0; round < 3; round++) {
      const branch = `agent/a${i}/t1`, id = `u${i}-${round}`, made = await step('prepare', w.root, id, 'demo', w.origin, branch, 'main'); assert.equal(made.resumed, round > 0);
      const repo = join(w.root, 'runs', id + '.git'), next = w.git(repo, 'commit-tree', '-p', made.head, '-m', `${round}`, 'HEAD^{tree}'); w.git(repo, 'update-ref', `refs/heads/${branch}`, next);
      await step('finish', w.root, id, 'demo', w.origin, branch); assert.equal(w.git(join(w.root, 'repos', 'demo.git'), 'rev-parse', branch), next);
    }
  }));
  assert.deepEqual(readdirSync(join(w.root, 'repos', 'demo.git')).filter(name => name.startsWith('config')), ['config']);
});

test('cleanup keeps a damaged repository and does not follow a link in its place (#141)', async t => {
  const w = await world(t), repo = join(w.root, 'runs', 'u.git'), aside = join(w.dir, 'aside.git'), branch = 'agent/a/t1';
  const step = (...args) => JSON.parse(spawnSync('/bin/bash', ['-c', readFileSync(SCRIPT, 'utf8'), 'x', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }).stdout);
  const finish = () => step('finish', w.root, 'u', 'demo', w.origin, branch), prepare = () => assert.equal(step('prepare', w.root, 'u', 'demo', w.origin, branch, 'main').ok, true);
  prepare(); const head = readFileSync(join(repo, 'HEAD'));
  rmSync(join(repo, 'HEAD')); assert.equal(finish().code, 'NOT_SAVED'); assert.ok(existsSync(repo), 'no HEAD: kept'); writeFileSync(join(repo, 'HEAD'), head);
  w.git(repo, 'update-ref', '-d', `refs/heads/${branch}`); assert.equal(finish().code, 'NOT_SAVED'); assert.ok(existsSync(repo), 'no branch: kept');
  for (const target of [aside, join(w.dir, 'nothing')]) {
    if (target === aside) renameSync(repo, aside);
    const before = existsSync(aside) && readdirSync(aside); symlinkSync(target, repo);
    assert.equal(finish().code, 'LINK'); assert.ok(lstatSync(repo).isSymbolicLink()); assert.deepEqual(readdirSync(aside), before); rmSync(repo);
  }
  prepare(); assert.equal(finish().removed, true); assert.ok(!existsSync(repo));
});

test('the script has nothing that systemd would change in an argument (#141)', () => {
  assert.doesNotMatch(readFileSync(SCRIPT, 'utf8'), /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$\$/);
});

test('the start step refuses a /tmp that is used or shared, and a branch that moved (#141)', async t => {
  const w = await world(t), tmp = join(w.dir, 'tmp'); mkdirSync(tmp);
  const step = (...args) => { const r = spawnSync('/bin/bash', ['-c', readFileSync(SCRIPT, 'utf8'), 'x', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: join(tmp, 'home') } }); return r.stdout.startsWith('{') ? JSON.parse(r.stdout) : r.stdout; };
  const made = step('prepare', w.root, 'u', 'demo', w.origin, 'agent/a/t1', 'main'); assert.equal(made.ok, true);
  assert.equal(step('prepare', w.root, 'u', 'demo', w.origin, 'agent/a/t1', 'main').code, 'EXISTS');
  assert.equal(step('prepare', w.root, 'v', 'demo', w.origin, 'agent/a/t1', 'nope').code, 'NO_BASE'); assert.ok(!existsSync(join(w.root, 'runs', 'v.git')));
  assert.equal(step('prepare', w.root, 'v', 'demo', w.origin, 'agent/a/t1', 'main', 'agent/b/t1').code, 'NO_BRANCH');
  assert.equal(step('start', w.root, 'u', tmp, 'a-t1', 'agent/a/t1', '0'.repeat(40), 'echo', 'ran').code, 'CHANGED'); rmSync(tmp, { recursive: true }); mkdirSync(tmp);
  assert.equal(step('start', w.root, 'u', tmp, 'a-t1', 'agent/a/t1', made.head, 'echo', 'ran'), 'ran\n');
  assert.equal(step('start', w.root, 'u', tmp, 'a-t1', 'agent/a/t1', made.head, 'echo', 'ran').code, 'NOT_FRESH');
  // The look at the mount, on lines as systemd 249 makes them.
  const pattern = /grep -qE '([^']+)'/.exec(readFileSync(SCRIPT, 'utf8'))[1], fits = line => spawnSync('grep', ['-qE', pattern], { input: line + '\n' }).status === 0;
  assert.equal(fits('1963 1859 253:0 /tmp/systemd-private-a6a3-cchan-agent-x.service-EPBK3W/tmp /tmp rw,nosuid - ext4 /dev/x rw'), true);
  for (const line of ['30 1 253:0 / / rw - ext4 /dev/x rw', '31 30 0:40 / /tmp rw - tmpfs tmpfs rw', '31 30 253:0 /tmp/systemd-private-a/tmp /var/tmp rw - ext4 /dev/x rw']) assert.equal(fits(line), false, line);
});
