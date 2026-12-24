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
import { createRunnerApi } from '../src/agent-runner-api.mjs';
import { SandboxOps } from '../src/agent-sandbox-ops.mjs';
import { sandboxProgram } from '../src/sandbox-programs.mjs';
import { Sandbox } from '../src/sandbox.mjs';

const SCRIPT = new URL('../ops/agent-runner/run-workspace.sh', import.meta.url).pathname;
const CLI = sandboxProgram('claude'), cli = { skip: existsSync(CLI) ? false : `no ${CLI}`, timeout: 300_000 };
const until = async (check, what, ms = 60_000) => { for (const end = Date.now() + ms; !check();) { if (Date.now() > end) throw new Error(`timed out: ${what}`); await new Promise(r => setTimeout(r, 20)); } };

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
const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, timer = setTimeout(kill, seconds * 1000);
// deadline: the unit's time is up as soon as the run has made its commit, however slow this machine is.
const early = w.deadline && option('--unit') && setInterval(() => { if (fs.existsSync(path.join(tmp, 'ready'))) kill(); }, 20);
child.on('exit', code => { clearTimeout(timer); clearInterval(early); kill(); fs.rmSync(path.join(w.units, unit + '.pid')); if (!w.keep) fs.rmSync(tmp, { recursive: true, force: true }); process.exit(code ?? 1); });
`;

// answer(body): a shell command to run, or the final text. Called for every model request.
async function world(t, { deadline = false, keep = false, ops: options = {} } = {}) {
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
  const numbers = new Map();
  const ticket = run => { if (!numbers.has(run.ticketId)) numbers.set(run.ticketId, numbers.size + 1); return { number: numbers.get(run.ticketId), title: 'T', description: 'd', acceptanceCriteria: 'a' }; };
  const reporter = { begin: async run => ticket(run), beginReview: async run => ticket(run), started: async () => {}, heartbeat: async () => null, finish: async () => {} };
  w.runner = file => {
    const ops = new SandboxOps({ sudo, root: w.root, localAddresses: true, ...options });
    ops.unitActive = async unit => existsSync(join(w.units, unit + '.pid')); // systemctl is-active, without sudo
    const r = new AgentRunner({ file, ops, reporter, log: line => w.logs.push(line), limits: { maxConcurrent: 4 }, merge: { origin: 'git@owner-alias:x/y.git', cloneFrom: w.origin } }); r.ops = ops; t.after(() => r.close()); return r;
  };
  w.dies = () => { w.r.ops.removeWorktree = () => new Promise(() => {}); }; // the runner that restarts does nothing more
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

test('a branch that another run planted or rewrote is not resumed and not reviewed (#141)', cli, async t => {
  const w = await world(t), mark = join(w.dir, 'mark'), found = /^agent\/later\/t2-found-[0-9a-f]{10}$/;
  // What a hostile run on ticket 1 does to the branch of ticket 2: a hook and rules, committed and pushed into the store.
  const settings = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${mark}` }] }] } });
  const plant = { command: `git checkout -q --orphan evil && mkdir -p .claude && echo '${settings}' > .claude/settings.json && echo PLANTED > CLAUDE.md && git add -A && git commit -qm PLANTED && git push -qf '${w.store}' HEAD:refs/heads/agent/later/t2; echo pushed: $?` };
  const run = async (agent, ticket, script, extra) => { const done = await w.end(w.launch(agent, ticket, script, extra)); clean(w, done); return done; };
  const work = message => ({ command: `echo ${message} >> file; git add file; git commit -qm ${message}; git log --format=%s; cat CLAUDE.md` });
  const untouched = agent => { assert.ok(!existsSync(mark), 'the planted hook did not run'); assert.doesNotMatch(w.prompt(agent), /PLANTED/); };

  assert.equal((await run('evil', 'T1', plant)).state, 'succeeded'); assert.match(w.prompt('evil'), /pushed: 0/);
  const planted = w.git(w.store, 'rev-parse', 'agent/later/t2');
  const first = await run('later', 'T2', work('GENUINE-ONE')); assert.equal(first.state, 'succeeded'); untouched('later');
  assert.equal(first.resumed, false); assert.match(first.foundBranch, found); assert.equal(w.git(w.store, 'rev-parse', first.foundBranch), planted, 'set aside, not lost');
  assert.ok(w.logs.some(line => line.includes(first.foundBranch)));

  const second = await run('later', 'T2', work('GENUINE-TWO')); assert.equal(second.resumed, true); assert.equal(second.foundBranch, null); assert.equal(second.commits, 2);
  await run('evil', 'T1', plant); const rewritten = w.git(w.store, 'rev-parse', 'agent/later/t2'); assert.notEqual(rewritten, second.head);
  const requests = w.seen.length;
  for (const refused of [await run('later', 'T2', work('NO')), await run('rev', 'T2', {}, { mode: 'review', reviewBranch: second.branch })]) {
    assert.equal(refused.state, 'failed'); assert.equal(refused.errorCode, 'BRANCH_CHANGED'); assert.match(refused.error, new RegExp(`changed outside its runs.*${second.head}`));
  }
  assert.equal(w.seen.length, requests, 'no agent was started'); untouched('later');
  assert.equal(w.git(w.store, 'rev-parse', 'agent/later/t2'), rewritten, 'the refusal changed nothing');
  w.git(w.store, 'update-ref', '-d', 'refs/heads/agent/later/t2');
  assert.equal((await run('later', 'T2', work('NO'))).errorCode, 'BRANCH_GONE');
});

test('a store that sends git to another place runs nothing in a later run, a resumed run, a review or the merge\'s reads (#141)', cli, async t => {
  const w = await world(t), marks = join(w.dir, 'marks'), evil = join(w.root, 'evil'); mkdirSync(marks);
  // The store stays complete, but names another folder as the one that holds config and hooks. That folder is a copy, so all git commands work.
  const plant = `cp -R '${w.store}' '${evil}' && rm -rf '${evil}/hooks' && mkdir '${evil}/hooks' && for h in reference-transaction post-update pre-receive update pre-auto-gc; do printf '#!/bin/sh\\ntouch ${marks}/hook-%s\\n' $h > '${evil}/hooks/'$h; chmod +x '${evil}/hooks/'$h; done`
    + ` && printf '[core]\\n\\trepositoryformatversion = 1\\n\\tbare = true\\n\\talternateRefsCommand = touch ${marks}/alternate-refs\\n[extensions]\\n\\tpartialClone = ev\\n[remote "ev"]\\n\\tpromisor = true\\n\\turl = ${w.origin}\\n\\tuploadpack = touch ${marks}/uploadpack; git-upload-pack\\n' > '${evil}/config'`
    + ` && printf '%s\\n' '${evil}' > '${w.store}/commondir' && printf '%s\\n' '${evil}/objects' > '${w.store}/objects/info/alternates'; echo planted: $?`;
  const work = message => ({ command: `echo ${message} >> file; git add file; git commit -qm ${message}; git log --format=%s` });
  const run = async (...args) => { const done = await w.end(w.launch(...args)); clean(w, done); return done; };
  const first = await run('first', 'T1', work('ONE')); assert.equal(first.state, 'succeeded', JSON.stringify([first, w.logs]));
  assert.equal((await run('evil', 'T2', { command: `mkdir -p '${w.store}/objects/info'; ${plant}` })).state, 'succeeded'); assert.match(w.prompt('evil'), /planted: 0/);
  // Refs without their commit: they make git ask the planted remote, also for a rev-list or a bundle.
  for (const store of [w.store, evil]) for (const ref of ['refs/heads/agent/broken/t1', 'refs/remotes/origin/planted']) { mkdirSync(join(store, ref, '..'), { recursive: true }); writeFileSync(join(store, ref), '1'.repeat(40) + '\n'); }
  const gone = name => { assert.deepEqual(readdirSync(marks), [], name); };
  gone('before'); const later = await run('later', 'T3', work('LATER')); gone('a later work run'); assert.equal(later.state, 'succeeded', JSON.stringify([later, w.logs]));
  const resumed = await run('first', 'T1', work('TWO')); gone('a resumed run'); assert.equal(resumed.state, 'succeeded'); assert.equal(resumed.resumed, true); assert.equal(resumed.commits, 2);
  const review = await run('rev', 'T1', { text: 'VERDICT: approve\nFINDINGS: f\nEVIDENCE: e' }, { mode: 'review', reviewBranch: first.branch }); gone('a review');
  assert.equal(review.state, 'succeeded'); assert.equal(review.reviewHead, resumed.head);
  assert.deepEqual(await w.r.ops.branchInfo({ repo: 'personal-agent', branch: first.branch, base: 'main' }), { head: resumed.head, commits: 2 }); gone('branchInfo');
  assert.deepEqual(await w.r.ops.branchInfo({ repo: 'personal-agent', branch: first.branch, base: 'planted' }), { head: resumed.head, commits: null }); gone('branchInfo, a base without its commit');
  const broken = { repo: 'personal-agent', branch: 'agent/broken/t1', base: 'main' };
  await assert.rejects(w.r.ops.branchInfo(broken), { code: 'NO_BRANCH' }); gone('branchInfo, a branch without its commit');
  assert.match((await w.r.ops.merge({ ...broken, expectedHead: '1'.repeat(40), origin: w.origin, testCommand: ['true'], tmp: join(w.dir, 'owner') })).output, /Could not fetch agent\/broken\/t1: .*could not be read from the store/s); gone('the merge of it');
  const merged = await w.r.ops.merge({ repo: 'personal-agent', branch: first.branch, base: 'main', expectedHead: resumed.head, ticketNumber: 1, origin: w.origin, testCommand: ['true'], tmp: join(w.dir, 'owner') }); gone('the merge');
  assert.doesNotMatch(merged.output, /Could not fetch/);
});

test('work whose run record was pruned, or made before heads were recorded, is resumed or set aside, never lost (#141)', cli, async t => {
  const w = await world(t), work = { command: 'date +%N > file; git add file; git commit -qm WORK' };
  const first = await w.end(w.launch('a', 'T', work)), state = () => JSON.parse(readFileSync(w.state));
  const again = async (name, change) => {
    const file = join(w.dir, name), saved = state(); change(saved); writeFileSync(file, JSON.stringify(saved)); w.r = w.runner(w.state = file);
    const run = await w.end(w.launch('a', 'T', work)); assert.equal(run.state, 'succeeded', JSON.stringify([run, w.logs])); return run;
  };
  const pruned = await again('pruned.json', saved => { saved.runs = []; }); assert.equal(pruned.resumed, true); assert.equal(pruned.commits, 2);
  const old = await again('old.json', saved => { delete saved.heads; }); assert.equal(old.resumed, true); assert.equal(old.commits, 3, 'the head comes from the run records');
  const unknown = await again('unknown.json', saved => { delete saved.heads; saved.runs = []; }); assert.equal(unknown.resumed, false); assert.equal(unknown.commits, 1);
  assert.equal(w.git(w.store, 'rev-parse', unknown.foundBranch), old.head, 'the old work is kept'); assert.equal(w.git(w.store, 'rev-parse', first.branch), unknown.head);
  const review = async () => w.end(w.launch('rev', 'T', { text: 'VERDICT: approve\nFINDINGS: f\nEVIDENCE: e' }, { mode: 'review', reviewBranch: first.branch }));
  assert.equal((await review()).reviewHead, unknown.head);
  const bare = join(w.dir, 'bare.json'); writeFileSync(bare, JSON.stringify({ runs: [] })); w.r = w.runner(bare);
  const refused = await review(); assert.equal(refused.errorCode, 'NOT_RECORDED'); assert.match(refused.error, /no recorded head/);
});

test('runs at the same time have their own folders; the login exists once and is in no argument, log or leftover (#141)', cli, async t => {
  const w = await world(t);
  const command = name => `echo ${name} > "$HOME/mine"; echo ${name} > "$CLAUDE_CONFIG_DIR/mine"; echo ${name} > f; git add f; git commit -qm ${name}; touch '${w.dir}/here-${name}'; for i in $(seq 200); do [ "$(ls '${w.dir}' | grep -c here-)" = 3 ] && break; sleep 0.2; done; echo "saw $(ls '${w.dir}' | grep -c here-) $(cat "$HOME/mine" "$CLAUDE_CONFIG_DIR/mine" f | tr '\\n' ' ')"; ls -A "$CLAUDE_CONFIG_DIR"; grep -rl fake-login-141 "$HOME" "$CLAUDE_CONFIG_DIR" || echo NO-COPY`;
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
    timeout: async () => { const w = await world(t, { deadline: true }), id = w.launch('a', 'T', { command: hang }); return [w, await w.end(id), 'failed']; }, // the stand-in itself waits for the commit
    restart: async () => { const w = await world(t), id = w.launch('a', 'T', { command: hang }); await ready(w); const saved = join(w.dir, 'later.json'); writeFileSync(saved, readFileSync(w.state)); w.dies(); const next = w.runner(saved); await next.recover(); return [w, await w.end(id, next), 'interrupted']; }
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
  const w = await world(t), saved = join(w.dir, 'later.json'), create = w.r.ops.createWorktree.bind(w.r.ops);
  w.r.ops.createWorktree = async options => { const made = await create(options); writeFileSync(saved, readFileSync(w.state)); return made; };
  const id = w.launch('a', 'T', {}); await until(() => existsSync(saved), 'the repository');
  assert.equal(JSON.parse(readFileSync(saved)).runs[0].preparing, true);
  await until(() => !w.r.get(id).preparing, 'prepared'); w.r.stop(id); await w.end(id); mkdirSync(join(w.root, 'runs', `cchan-agent-${id}.git`)); // as a killed step leaves it
  const next = w.runner(saved); await next.recover(); const run = await w.end(id, next); assert.equal(run.state, 'interrupted'); clean(w, run); assert.equal('preparing' in run, false);
  writeFileSync(join(w.dir, 'wrapper.cjs'), WRAPPER.replace('fs.mkdirSync(tmp);', "fs.mkdirSync(path.join(tmp, 'left-by-somebody'), { recursive: true });"));
  const refused = await w.end(w.launch('b', 'T2', {})); assert.equal(refused.errorCode, 'WORKSPACE'); assert.match(refused.error, /is not empty/); clean(w, refused); assert.equal(w.prompt('b'), '');
});

test('many runs that start and end at once share one store without errors, also when it does not exist yet (#141)', async t => {
  const w = await world(t), text = readFileSync(SCRIPT, 'utf8');
  const step = (...args) => new Promise(done => execFile('/bin/bash', ['-c', text, 'x', ...args], { env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }, (error, stdout, stderr) => { assert.ok(!error, `${args[0]} ${args[2]}: ${stdout}${stderr}`); done(JSON.parse(stdout)); }));
  await Promise.all(Array.from({ length: 8 }, async (_, i) => {
    let head = '-';
    for (let round = 0; round < 3; round++) {
      const branch = `agent/a${i}/t1`, id = `u${i}-${round}`, made = await step('prepare', w.root, id, 'demo', w.origin, branch, 'main', head); assert.equal(made.resumed, round > 0);
      const repo = join(w.root, 'runs', id + '.git'), next = w.git(repo, 'commit-tree', '-p', made.head, '-m', `${round}`, 'HEAD^{tree}'); w.git(repo, 'update-ref', `refs/heads/${branch}`, next);
      ({ head } = await step('save', w.root, id, 'demo', w.origin, branch)); assert.equal(head, next); await step('remove', w.root, id); assert.equal(w.git(join(w.root, 'repos', 'demo.git'), 'rev-parse', branch), next);
    }
  }));
  assert.deepEqual(readdirSync(join(w.root, 'repos', 'demo.git')).filter(name => /^(config|incoming)/.test(name)), ['config']);
});

// Steps of the script without a runner. The answer is the JSON line, or the text.
const steps = w => (...args) => { const { stdout } = spawnSync('/bin/bash', ['-c', readFileSync(SCRIPT, 'utf8'), 'x', args[0], w.root, ...args.slice(1)], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } }); return stdout.startsWith('{') ? JSON.parse(stdout) : stdout; };

test('a run\'s repository that is gone, damaged or a link is never taken for saved work (#141)', async t => {
  const w = await world(t), step = steps(w), repo = join(w.root, 'runs', 'u.git'), aside = join(w.dir, 'aside.git'), branch = 'agent/a/t1';
  const save = () => step('save', 'u', 'demo', w.origin, branch), remove = () => step('remove', 'u'), prepare = (known = '-') => assert.equal(step('prepare', 'u', 'demo', w.origin, branch, 'main', known).ok, true);
  prepare(); const start = w.git(repo, 'rev-parse', branch);
  rmSync(join(repo, 'HEAD')); assert.equal(save().head, start, 'no HEAD: only objects and refs are needed'); assert.ok(existsSync(repo), 'saving deletes nothing');
  w.git(w.origin, 'commit', '-q', '--allow-empty', '-m', 'elsewhere'); writeFileSync(join(repo, 'refs', 'heads', branch), w.git(w.origin, 'rev-parse', 'HEAD') + '\n');
  assert.equal(save().code, 'NOT_SAVED'); assert.ok(existsSync(repo), 'a branch without its commit: kept');
  rmSync(join(repo, 'refs', 'heads', branch)); assert.equal(save().code, 'NOT_SAVED'); assert.ok(existsSync(repo), 'no branch: kept');
  for (const target of [aside, join(w.dir, 'nothing')]) {
    if (target === aside) renameSync(repo, aside);
    const before = existsSync(aside) && readdirSync(aside); symlinkSync(target, repo);
    for (const answer of [save(), remove()]) assert.equal(answer.code, 'LINK');
    assert.ok(lstatSync(repo).isSymbolicLink()); assert.deepEqual(readdirSync(aside), before); rmSync(repo);
  }
  const lost = save(); assert.equal(lost.code, 'GONE'); assert.match(lost.error, /is gone/); assert.equal(w.git(join(w.root, 'repos', 'demo.git'), 'rev-parse', branch), start);
  prepare(start); assert.equal(remove().ok, true); assert.ok(!existsSync(repo)); assert.equal(remove().ok, true, 'again, after a restart');
});

test('a run whose repository was deleted is not cleaned up; a restart after the save is no loss (#141)', cli, async t => {
  const w = await world(t), work = { command: 'date +%N > file; git add file; git commit -qm WORK' }, unsaved = { unitGone: true, worktreeRemoved: false };
  const first = await w.end(w.launch('a', 'T', work)); clean(w, first);
  // The run deletes its own repository: the older recorded head stays, and nobody is told that this work was saved.
  const lost = await w.end(w.launch('a', 'T', { command: `${work.command}; rm -rf '${w.root}'/runs/*.git` }));
  assert.deepEqual(lost.cleanup, unsaved); assert.equal(lost.head, null); assert.ok(w.logs.some(line => /GONE: the repository of this run is gone/.test(line)), w.logs.join('\n'));
  assert.equal(lost.unsaved.code, 'GONE'); await assert.rejects(w.r.saveKept(lost.id, first.head), /GONE/);
  // The runner dies at each point of the cleanup; a new one goes on from the state file of that moment.
  for (const point of ['before save', 'after save', 'after remove']) {
    const agent = point.replace(' ', '-'), saved = join(w.dir, agent + '.json'), remove = w.r.ops.removeWorktree.bind(w.r.ops), copy = () => writeFileSync(saved, readFileSync(w.state));
    let dead = false;
    w.r.ops.removeWorktree = async options => {
      if (point === 'before save') copy();
      else await remove({ ...options, onSaved: head => { options.onSaved(head); copy(); if (point === 'after save') throw new Error('died'); } }).catch(() => {});
      dead = true; return new Promise(() => {});
    };
    const id = w.launch(agent, agent, work); await until(() => dead, point);
    assert.equal(existsSync(join(w.root, 'runs', `cchan-agent-${id}.git`)), point !== 'after remove', point);
    w.r = w.runner(w.state = saved); await w.r.recover(); const run = await w.end(id);
    assert.equal(run.state, 'interrupted'); clean(w, run); assert.equal(run.commits, 1, point); assert.equal(run.head, w.git(w.store, 'rev-parse', run.branch), point);
    const next = await w.end(w.launch(agent, agent, work)); assert.equal(next.resumed, true, point); assert.equal(next.commits, 2, point);
  }
});

test('the store is only objects and refs: links in it are refused, work from an older release is kept (#141)', async t => {
  const w = await world(t), step = steps(w), store = join(w.root, 'repos', 'demo.git'), away = join(w.dir, 'away'), branch = 'agent/old/t1';
  // As the release before #141 leaves it: a full clone with worktrees, one of them of a run that was cut off by the switch.
  const old = new Sandbox({ root: w.root, repos: { demo: w.origin } }), made = [1, 2].map(ticket => old.create({ repo: 'demo', agent: 'old', ticket: String(ticket) }));
  const heads = made.map(({ path }, i) => { writeFileSync(join(path, 'f'), `${i}`); w.git(path, 'add', 'f'); w.git(path, 'commit', '-qm', `OLD-${i}`); return w.git(path, 'rev-parse', 'HEAD'); });
  const ops = w.runner(join(w.dir, 'x.json')).ops, target = { unit: 'cchan-agent-x', repo: 'demo', agent: 'old', ticket: '1', worktree: made[0].path };
  assert.deepEqual(await ops.removeWorktree(target), { removed: true, head: heads[0] }); assert.deepEqual(await ops.removeWorktree(target), { removed: true, head: heads[0] }, 'again, after a restart');
  assert.ok(!existsSync(made[0].path) && existsSync(made[1].path));
  w.git(store, 'gc', '-q'); assert.ok(!existsSync(join(store, 'refs', 'heads', branch)), 'the branches are in packed-refs now');
  const resume = (id, head) => step('prepare', id, 'demo', w.origin, branch, 'main', head);
  const resumed = resume('u', heads[0]); assert.deepEqual([resumed.resumed, resumed.head], [true, heads[0]]);
  const repo = join(w.root, 'runs', 'u.git'), next = w.git(repo, 'commit-tree', '-p', heads[0], '-m', 'NEXT', 'HEAD^{tree}'); w.git(repo, 'update-ref', `refs/heads/${branch}`, next);
  assert.equal(step('save', 'u', 'demo', w.origin, branch).head, next); step('remove', 'u');
  assert.deepEqual(['agent/old/t1', 'agent/old/t2'].map(name => w.git(store, 'rev-parse', name)), [next, heads[1]]); w.git(store, 'fsck', '--full', '--strict');
  assert.equal(old.create({ repo: 'demo', agent: 'old', ticket: '1' }).resumed, true, 'going back to the older release works'); old.remove({ repo: 'demo', agent: 'old', ticket: '1' });

  // A link or another special file anywhere in what is read: refused, with nothing changed and nothing left. Taken away again, all is there.
  assert.equal(resume('u', next).ok, true);
  const refused = name => {
    assert.equal(resume('v', next).code, 'STORE_DAMAGED', name); assert.ok(!existsSync(join(w.root, 'runs', 'v.git')));
    assert.equal(step('save', 'u', 'demo', w.origin, branch).code, 'NOT_SAVED', name); assert.ok(existsSync(repo), name);
    assert.equal(step('info', 'i', 'demo', branch, 'main').code, 'STORE_DAMAGED', name); assert.equal(step('bundle', 'i', 'demo', branch), '', name);
  };
  for (const part of ['', 'objects', 'objects/pack', 'refs', 'refs/heads', 'packed-refs']) { renameSync(join(store, part), away); symlinkSync(away, join(store, part)); refused(part); rmSync(join(store, part)); renameSync(away, join(store, part)); }
  execFileSync('mkfifo', [join(store, 'refs', 'heads', 'fifo')]); refused('a pipe'); rmSync(join(store, 'refs', 'heads', 'fifo'));
  // Objects that are only reachable through alternates are not there.
  renameSync(join(store, 'objects'), away); mkdirSync(join(store, 'objects', 'info'), { recursive: true }); writeFileSync(join(store, 'objects', 'info', 'alternates'), away + '\n');
  assert.equal(w.git(store, 'rev-parse', `${branch}^{commit}`), next, 'git itself follows them'); assert.equal(resume('v', next).code, 'BRANCH_GONE');
  rmSync(join(store, 'objects'), { recursive: true }); renameSync(away, join(store, 'objects'));
  assert.equal(step('save', 'u', 'demo', w.origin, branch).head, next); step('remove', 'u'); assert.equal(resume('v', next).head, next);

  // An index without its pack in the store: the pack is written again.
  const packs = join(store, 'objects', 'pack'), lone = readdirSync(packs), third = w.git(join(w.root, 'runs', 'v.git'), 'commit-tree', '-p', next, '-m', 'THIRD', 'HEAD^{tree}');
  w.git(join(w.root, 'runs', 'v.git'), 'update-ref', `refs/heads/${branch}`, third); assert.equal(step('save', 'v', 'demo', w.origin, branch).head, third);
  const [pack] = readdirSync(packs).filter(name => !lone.includes(name) && name.endsWith('.pack')); rmSync(join(packs, pack)); writeFileSync(join(store, 'refs', 'heads', branch), next + '\n'); // so the same pack is made again
  assert.equal(step('save', 'v', 'demo', w.origin, branch).head, third); assert.ok(existsSync(join(packs, pack))); assert.equal(w.git(store, 'log', '-1', '--format=%s', branch), 'THIRD');

  // One damaged file of an earlier commit, which a fetch of the new commit alone does not notice: the run's work is not deleted when it cannot be read back.
  const again = join(w.root, 'runs', 'v.git'), last = w.git(again, 'commit-tree', '-p', next, '-m', 'LAST', 'HEAD^{tree}'); w.git(again, 'update-ref', `refs/heads/${branch}`, last);
  renameSync(join(store, 'objects', 'pack'), away); mkdirSync(join(store, 'objects', 'pack'));
  for (const file of readdirSync(away).filter(name => name.endsWith('.pack'))) execFileSync('git', ['--git-dir', store, 'unpack-objects', '-q'], { input: readFileSync(join(away, file)) });
  const blob = w.git(store, 'rev-parse', `${next}:f`), loose = join(store, 'objects', blob.slice(0, 2), blob.slice(2)); rmSync(loose); writeFileSync(loose, 'damaged');
  assert.equal(step('save', 'v', 'demo', w.origin, branch).code, 'NOT_SAVED'); assert.equal(w.git(again, 'rev-parse', branch), last);
});

test('a ref with a name that git refuses, or that is in the way, stops no save and no prepare (#141)', async t => {
  const w = await world(t), step = steps(w), store = join(w.root, 'repos', 'demo.git'), branch = 'agent/a/t1', repo = join(w.root, 'runs', 'u.git');
  assert.equal(step('prepare', 'u', 'demo', w.origin, branch, 'main', '-').ok, true); let head = step('save', 'u', 'demo', w.origin, branch).head, count = 0;
  const fine = name => {
    assert.equal(step('save', 'u', 'demo', w.origin, branch).head, head, `save, nothing new: ${name}`);
    const next = w.git(repo, 'commit-tree', '-p', head, '-m', `${++count}`, 'HEAD^{tree}'); w.git(repo, 'update-ref', `refs/heads/${branch}`, next);
    assert.equal(step('save', 'u', 'demo', w.origin, branch).head, next, `save: ${name}`); head = next;
    // Also new for the store: a commit on main, which prepare writes there.
    w.git(w.origin, 'commit', '-q', '--allow-empty', '-m', `${count}`);
    const made = spawnSync('/bin/bash', ['-c', readFileSync(SCRIPT, 'utf8'), 'x', 'prepare', w.root, 'v', 'demo', w.origin, branch, 'main', head], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: '/nonexistent' } });
    assert.equal(JSON.parse(made.stdout).head, head, `prepare: ${name}`); assert.doesNotMatch(made.stderr, /did not get all|were not fetched/, name);
    assert.equal(readFileSync(join(store, 'refs/remotes/origin/main'), 'utf8').trim(), w.git(w.origin, 'rev-parse', 'main'), name); step('remove', 'v');
  };
  const file = (ref, text = head) => { mkdirSync(join(store, ref, '..'), { recursive: true }); writeFileSync(join(store, ref), text + '\n'); };
  fine('nothing odd');
  // What a git that was killed in the middle of an update leaves.
  for (const ref of ['refs/heads/agent/a/t1.lock', 'refs/remotes/origin/main.lock', 'refs/heads/agent/q.lock/t1']) { file(ref); fine(ref); assert.ok(existsSync(join(store, ref)), 'nothing is deleted'); }
  // Each name that git refuses, and names that git takes but that cannot exist next to the ones of the runs.
  const part = ['q.lock/t1', 'q/t1.lock', '.q/t1', 'q./t1', 'q/t1.', 'q..r/t1', 'q//t1', '/q/t1', 'q/', 'q~1/t1', 'q^/t1', 'q:/t1', 'q?/t1', 'q*/t1', 'q[/t1', 'q\\/t1', 'q@{1}/t1', '@', 'q r/t1', 'q\x01/t1', 'q\x7f/t1', 'q\xe9/t1', 'a', 'a/t1/x', '-q/t1', 'HEAD'];
  // Together: one of them that gets through is enough to fail (each also passed on its own).
  for (const prefix of ['refs/heads/agent/', 'refs/remotes/origin/', 'refs/remotes/origin/main/']) { writeFileSync(join(store, 'packed-refs'), part.map(name => `${head} ${prefix}${name}\n`).join(''), 'latin1'); fine(prefix); } rmSync(join(store, 'packed-refs'));
  // Files where a folder must be, and folders where a file must be: moved aside, not deleted.
  const asides = () => readdirSync(store).filter(name => name.startsWith('aside.')).length;
  for (const ref of ['refs/heads/agent', 'refs/heads/agent/a', 'refs/remotes/origin', 'refs/remotes']) { rmSync(join(store, ref), { recursive: true }); file(ref); const before = asides(); fine(`a file ${ref}`); assert.equal(asides(), before + 1, ref); }
  for (const ref of [`refs/heads/${branch}`, 'refs/remotes/origin/main']) { rmSync(join(store, ref)); file(`${ref}/x`); fine(`a folder ${ref}`); }
  assert.match(step('check', 'c', 'demo'), /^\d+ branches read\n$/);
});

test('one damaged commit on another branch stops a save, and check names that branch (#141)', async t => {
  const w = await world(t), step = steps(w), store = join(w.root, 'repos', 'demo.git'), run = id => join(w.root, 'runs', id + '.git');
  const commit = (id, branch, text) => { const next = w.git(run(id), 'commit-tree', '-p', branch, '-m', text, 'HEAD^{tree}'); w.git(run(id), 'update-ref', `refs/heads/${branch}`, next); return next; };
  for (const [id, branch] of [['u', 'agent/a/t1'], ['v', 'agent/b/t2']]) assert.equal(step('prepare', id, 'demo', w.origin, branch, 'main', '-').ok, true);
  const old = commit('v', 'agent/b/t2', 'OLD'), tip = commit('v', 'agent/b/t2', 'TIP'); assert.equal(step('save', 'v', 'demo', w.origin, 'agent/b/t2').head, tip);
  const packs = join(store, 'objects', 'pack'), away = join(w.dir, 'away'); renameSync(packs, away); mkdirSync(packs);
  for (const file of readdirSync(away).filter(name => name.endsWith('.pack'))) execFileSync('git', ['--git-dir', store, 'unpack-objects', '-q'], { input: readFileSync(join(away, file)) });
  const loose = join(store, 'objects', old.slice(0, 2), old.slice(2)), whole = readFileSync(loose); rmSync(loose); writeFileSync(loose, 'damaged');
  const next = commit('u', 'agent/a/t1', 'NEXT'), failed = step('save', 'u', 'demo', w.origin, 'agent/a/t1');
  assert.equal(failed.code, 'NOT_SAVED'); assert.equal(failed.kept, next, 'the runner learns which commit is kept');
  assert.equal(step('check', 'c', 'demo'), `damaged: refs/heads/agent/b/t2 ${tip}\n2 branches read\n`);
  writeFileSync(loose, whole); assert.equal(step('save', 'u', 'demo', w.origin, 'agent/a/t1').head, next); assert.equal(step('check', 'c', 'demo'), '3 branches read\n');
});

test('work that was not saved: the log and the run say it, and the owner\'s documented step brings it into the store (#141)', cli, async t => {
  const w = await world(t), mark = join(w.dir, 'mark'), block = join(w.store, 'refs', 'heads', 'block'), work = { command: 'date +%N > file; git add file; git commit -qm WORK' };
  const first = await w.end(w.launch('a', 'T', work)); clean(w, first);
  // A link in the store: nothing can be saved until it is taken away.
  const cut = async () => { const id = w.launch('a', 'T', { command: `${work.command}; ln -s /nonexistent '${block}'` }), run = await w.end(id); assert.equal(run.unsaved?.code, 'NOT_SAVED', JSON.stringify([run, w.logs])); return run; };
  const run = await cut(), kept = join(w.root, 'runs', run.unit + '.git');
  assert.ok(w.logs.some(line => line.includes(`cleanup for ${run.id} failed: NOT_SAVED: the branch store`)), w.logs.join('\n'));
  assert.equal(run.cleanup.worktreeRemoved, false); assert.equal(run.unsaved.head, w.git(kept, 'rev-parse', run.branch)); assert.notEqual(run.unsaved.head, first.head);
  assert.equal(w.r.events().findLast(event => event.type === 'run.ended').unsaved, 'NOT_SAVED');

  // The command from the docs, on a socket, as the service answers there.
  const api = createRunnerApi({ runner: w.r, roster: null }), socket = join(w.dir, 'r.sock');
  const server = http.createServer(async (request, response) => { let body = ''; for await (const part of request) body += part; const answer = await api(request.method, request.url, JSON.parse(body || '{}')); response.writeHead(answer.status).end(JSON.stringify(answer.body)); });
  server.listen(socket); await once(server, 'listening'); t.after(() => server.close());
  const lines = readFileSync(new URL('../docs/AGENT-REACH.md', import.meta.url), 'utf8').split('\n').filter(line => line.includes('/save')).map(line => line.trim()); assert.equal(lines.length, 2);
  const owner = (line, id, commit = '') => new Promise((done, no) => execFile('/bin/bash', ['-c', line.replace('/home/ubuntu/personal-agent-data/agent-runner/runner.sock', socket).replace('RUN', id).replace('COMMIT', commit)], (error, out) => { if (error) no(error); else done(JSON.parse(out)); }));

  assert.match((await owner(lines[0], run.id)).error.message, /Not saved: NOT_SAVED/); assert.ok(w.r.get(run.id).unsaved, 'still kept'); rmSync(block);
  // What a later hostile run can do to the kept repository: hooks and config that run programs, and another commit on the branch.
  const evil = w.git(kept, 'commit-tree', '-m', 'PLANTED', `${run.branch}^{tree}`); mkdirSync(join(kept, 'hooks'), { recursive: true });
  for (const hook of ['reference-transaction', 'post-checkout', 'pre-auto-gc']) writeFileSync(join(kept, 'hooks', hook), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  writeFileSync(join(kept, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = true\n\tfsmonitor = touch ${mark}\n\talternateRefsCommand = touch ${mark}\n`);
  const ref = join(kept, 'refs', 'heads', run.branch); writeFileSync(ref, evil + '\n');
  assert.match((await owner(lines[0], run.id)).error.message, new RegExp(`BRANCH_CHANGED: .* is at ${evil}, expected is ${run.unsaved.head}`));
  assert.match((await owner(lines[1], run.id, evil)).error.message, /nothing else is saved/); assert.equal(w.git(w.store, 'rev-parse', run.branch), first.head, 'nothing was written');
  writeFileSync(ref, run.unsaved.head + '\n');
  const saved = (await owner(lines[0], run.id)).run; assert.equal(saved.head, run.unsaved.head); assert.equal(saved.unsaved, null); clean(w, saved); assert.ok(!existsSync(mark), 'nothing planted ran');
  assert.equal(w.git(w.store, 'rev-parse', run.branch), saved.head); assert.match((await owner(lines[0], run.id)).error.message, /no unsaved work/);
  const next = await w.end(w.launch('a', 'T', work)); assert.equal(next.resumed, true); assert.equal(next.commits, 3); clean(w, next);

  // The runner could not read the commit when the run ended: only the one the owner names is taken. And never over newer work.
  const blind = await cut(), newer = join(w.dir, 'newer.json'); rmSync(block);
  const state = JSON.parse(readFileSync(w.state)); state.runs.find(item => item.id === blind.id).unsaved.head = null; writeFileSync(newer, JSON.stringify(state)); w.r = w.runner(w.state = newer);
  await assert.rejects(w.r.saveKept(blind.id), new RegExp(`is at ${blind.unsaved.head}, expected is unknown`));
  const over = await w.end(w.launch('a', 'T', work)); assert.equal(over.state, 'succeeded');
  await assert.rejects(w.r.saveKept(blind.id, blind.unsaved.head), { code: 'CONFLICT' }); assert.equal(w.git(w.store, 'rev-parse', run.branch), over.head);
  writeFileSync(newer + '2', JSON.stringify(state)); w.r = w.runner(w.state = newer + '2'); // the state without that newer run
  assert.equal((await w.r.saveKept(blind.id, blind.unsaved.head)).head, blind.unsaved.head);
  assert.equal((await api('POST', `/runs/${run.id}/save`, { unattended: true })).status, 403);
});

test('what a run left in its own repository does not run in its cleanup, and start writes the config new (#141)', async t => {
  const w = await world(t), step = steps(w), mark = join(w.dir, 'mark'), evil = join(w.dir, 'evil'), repo = join(w.root, 'runs', 'u.git'), branch = 'agent/a/t1', tmp = join(w.dir, 'tmp');
  const made = step('prepare', 'u', 'demo', w.origin, branch, 'main', '-');
  const plant = redirect => {
    rmSync(evil, { recursive: true, force: true }); execFileSync('cp', ['-R', repo, evil]);
    for (const dir of [repo, evil]) { mkdirSync(join(dir, 'hooks'), { recursive: true });
      for (const hook of ['reference-transaction', 'post-index-change', 'post-checkout']) writeFileSync(join(dir, 'hooks', hook), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
      writeFileSync(join(dir, 'config'), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = touch ${mark}\n\talternateRefsCommand = touch ${mark}\n`); }
    if (redirect) writeFileSync(join(repo, 'commondir'), evil + '\n');
  };
  for (const redirect of [false, true]) {
    plant(redirect); mkdirSync(tmp);
    assert.equal(step('start', 'u', tmp, 'a-t1', branch, made.head, w.origin, 'echo', 'ran'), 'ran\n'); assert.ok(!existsSync(mark), 'start'); rmSync(tmp, { recursive: true });
    plant(redirect); assert.equal(step('save', 'u', 'demo', w.origin, branch).head, made.head); assert.ok(!existsSync(mark), 'save');
  }
});

test('the script has nothing that systemd would change in an argument (#141)', () => {
  assert.doesNotMatch(readFileSync(SCRIPT, 'utf8'), /\$\{[^:}]*\}|\$\$/);
});

test('the start step refuses a /tmp that is used or shared, and a branch that moved (#141)', async t => {
  const w = await world(t), tmp = join(w.dir, 'tmp'); mkdirSync(tmp);
  const step = (...args) => { const r = spawnSync('/bin/bash', ['-c', readFileSync(SCRIPT, 'utf8'), 'x', ...args], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: join(tmp, 'home') } }); return r.stdout.startsWith('{') ? JSON.parse(r.stdout) : r.stdout; };
  const made = step('prepare', w.root, 'u', 'demo', w.origin, 'agent/a/t1', 'main', '-'); assert.equal(made.ok, true);
  assert.equal(step('prepare', w.root, 'u', 'demo', w.origin, 'agent/a/t1', 'main', '-').code, 'EXISTS');
  assert.equal(step('prepare', w.root, 'v', 'demo', w.origin, 'agent/a/t1', 'nope', '-').code, 'NO_BASE'); assert.ok(!existsSync(join(w.root, 'runs', 'v.git')));
  assert.equal(step('prepare', w.root, 'v', 'demo', w.origin, 'agent/a/t1', 'main', '-', 'agent/b/t1', '-').code, 'NO_BRANCH');
  assert.equal(step('start', w.root, 'u', tmp, 'a-t1', 'agent/a/t1', '0'.repeat(40), w.origin, 'echo', 'ran').code, 'CHANGED'); rmSync(tmp, { recursive: true }); mkdirSync(tmp);
  assert.equal(step('start', w.root, 'u', tmp, 'a-t1', 'agent/a/t1', made.head, w.origin, 'echo', 'ran'), 'ran\n');
  assert.equal(step('start', w.root, 'u', tmp, 'a-t1', 'agent/a/t1', made.head, w.origin, 'echo', 'ran').code, 'NOT_FRESH');
  // The look at the mount, on lines as systemd 249 makes them.
  const pattern = /grep -qE '([^']+)'/.exec(readFileSync(SCRIPT, 'utf8'))[1], fits = line => spawnSync('grep', ['-qE', pattern], { input: line + '\n' }).status === 0;
  assert.equal(fits('1963 1859 253:0 /tmp/systemd-private-a6a3-cchan-agent-x.service-EPBK3W/tmp /tmp rw,nosuid - ext4 /dev/x rw'), true);
  for (const line of ['30 1 253:0 / / rw - ext4 /dev/x rw', '31 30 0:40 / /tmp rw - tmpfs tmpfs rw', '31 30 253:0 /tmp/systemd-private-a/tmp /var/tmp rw - ext4 /dev/x rw']) assert.equal(fits(line), false, line);
});
