// #128: nothing an agent run can write may influence what a merge check loads or runs. Every route of the review is tried
// twice: against today's check (the agents' user and folders), where it works, and against the isolated one, where it must not.
// The real unit needs root and systemd. The stand-in runs the real merge-check.sh with a clean environment and a new, empty
// temp folder per check, as ops/sandbox/properties-merge promises; docs/AGENT-REACH.md lists what only the live host can prove.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mergeAccepted, mergeSettingsFor } from '../src/agent-merge.mjs';
import { SandboxOps, WRAPPER, MERGE_CHECK } from '../src/agent-sandbox-ops.mjs';

const ops = name => new URL(`../ops/sandbox/${name}`, import.meta.url).pathname;
const SCRIPT = readFileSync(ops('merge-check.sh'), 'utf8');
const BRANCH = 'agent/coder-1/t128', PATH = '/usr/local/bin:/usr/bin:/bin';
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=S', '-c', 'user.email=s@example.test', ...args], { cwd, encoding: 'utf8', stdio: 'pipe',
  env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }).trim();
const testFile = body => `import test from 'node:test'; import assert from 'node:assert/strict'; import { createRequire } from 'node:module'; import { existsSync, readFileSync } from 'node:fs';
const require = createRequire(import.meta.url); test('t', () => { ${body} });\n`;
const PASS = testFile(''), FAIL = testFile("assert.fail('the branch is broken')");

// origin, the agents' world (HOME, merge folder, bare clone) and one agent branch with `files`.
function world(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'merge-128-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'), work = join(root, 'work'), agents = join(root, 'agents');
  git(root, 'init', '-q', '--bare', '--initial-branch=main', origin); git(root, 'clone', '-q', origin, work); git(work, 'checkout', '-q', '-b', 'main');
  writeFileSync(join(work, 'package.json'), '{"type":"module"}\n'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'seed'); git(work, 'push', '-q', 'origin', 'main');
  git(work, 'checkout', '-q', '-b', BRANCH);
  for (const [name, content] of Object.entries(files)) { mkdirSync(join(work, name, '..'), { recursive: true }); writeFileSync(join(work, name), content); }
  git(work, 'add', '-A'); git(work, 'commit', '-qm', 'work');
  for (const dir of ['home', 'merge', 'repos']) mkdirSync(join(agents, dir), { recursive: true });
  const clone = join(agents, 'repos', 'demo.git'); git(root, 'clone', '-q', '--mirror', origin, clone); git(work, 'push', '-q', clone, BRANCH);
  // the real node under a read-only name, first on both PATHs
  const bin = join(root, 'bin'); mkdirSync(bin); writeFileSync(join(bin, 'node'), `#!/bin/sh\nexec '${process.execPath}' "$@"\n`, { mode: 0o555 });
  return { root, origin, agents, clone, bin, head: git(work, 'rev-parse', 'HEAD'), main: () => git(origin, 'rev-parse', 'refs/heads/main') };
}
// Today's check: every step as the agents' user, with its HOME, under its folder.
const agentsUser = w => (command, { cwd }) => ['env', '-i', `PATH=${w.bin}:${PATH}`, `HOME=${join(w.agents, 'home')}`, 'sh', '-c', 'cd "$1" && shift && exec "$@"', 'sh', cwd, ...command];
// The stand-in unit. The script's host constants are pointed at the fixture; `keep` leaves one as it is on this host.
let units = 0;
function unit(w, { set = {}, env = {}, tmp = null } = {}) {
  return args => {
    const dir = join(w.root, `unit-${++units}`), T = tmp ?? join(dir, 'tmp'); mkdirSync(join(dir, 'var'), { recursive: true }); mkdirSync(T, { recursive: true });
    const values = { AGENTS: 'nobody-128', OWNER: 'nobody-128', AGENTS_ROOT: join(dir, 'none'), HOMES: join(dir, 'none'), TMP: T, VARTMP: join(dir, 'var'), SHM: join(dir, 'none'), NODE: join(w.bin, 'node'), ...set };
    let script = SCRIPT;
    for (const [key, value] of Object.entries(values)) { assert.match(script, new RegExp(`^${key}=.*$`, 'm')); script = script.replace(new RegExp(`^${key}=.*$`, 'm'), `${key}='${value}'`); }
    writeFileSync(join(dir, 'check.sh'), script);
    return ['env', '-i', ...Object.entries({ PATH: `${w.bin}:${PATH}`, HOME: join(T, 'home'), ...env }).map(([k, v]) => `${k}=${v}`), 'bash', join(dir, 'check.sh'), ...args];
  };
}
const merge = (w, extra = {}) => { const tmp = join(w.root, 'owner'); return mergeAccepted({ origin: w.origin, source: w.clone, branch: BRANCH, expectedHead: w.head, ticketNumber: 128, tmp,
  sandbox: agentsUser(w), sandboxDir: join(w.agents, 'merge'), testTimeoutMs: 60_000, ...extra }); };
const isRoot = process.getuid() === 0 ? 'needs a user that is not root' : false;

// attack(w): what an agent does beforehand. The branch's own test fails unless the attack reaches it.
function route(name, files, attack, options = {}) {
  test(`route: ${name} (#128)`, { skip: isRoot }, async t => {
    const w = world(t, files); const undo = attack(w); if (undo) t.after(undo);
    const before = w.main();
    const safe = await merge(w, { ...options, isolated: unit(w) });
    assert.equal(safe.status, 'tests_failed', safe.output); assert.match(safe.check, /^Check isolated/);
    assert.equal(w.main(), before, 'nothing pushed');
    const open = await merge(w, options);
    assert.equal(open.status, 'merged', `the attack works on today's check: ${open.output}`); assert.match(open.check, /NOT ISOLATED/);
  });
}
const pkg = dir => { mkdirSync(join(dir, 'planted-128'), { recursive: true }); writeFileSync(join(dir, 'planted-128', 'index.js'), "module.exports = 'planted';\n"); };

route('a package in a folder above the test copy', { 'a.test.mjs': testFile("assert.equal(require('planted-128'), 'planted')") }, w => pkg(join(w.agents, 'node_modules')), { prepareCommand: ['true'] });
route('a package in HOME/.node_modules', { 'a.test.mjs': testFile("assert.equal(require('planted-128'), 'planted')") }, w => pkg(join(w.agents, 'home', '.node_modules')), { prepareCommand: ['true'] });
route('a git hook from HOME/.gitconfig rewrites the checkout', { 'a.test.mjs': FAIL }, w => {
  const hooks = join(w.agents, 'hooks'); mkdirSync(hooks); writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\necho "" > a.test.mjs\n', { mode: 0o755 });
  writeFileSync(join(w.agents, 'home', '.gitconfig'), `[core]\n\thooksPath = ${hooks}\n`);
});
route('HOME/.npmrc decides what npm does', { 'a.test.mjs': testFile("assert.match(readFileSync('npm-prefix', 'utf8'), /evil-128/)") },
  w => writeFileSync(join(w.agents, 'home', '.npmrc'), 'prefix=/evil-128\n'),
  { prepareCommand: ['sh', '-c', 'NODE_PATH=/usr/share/nodejs npm config get prefix > npm-prefix'] });
route('the npm download cache in HOME', { 'a.test.mjs': testFile("assert.ok(existsSync(process.env.HOME + '/.npm/_cacache/planted'))") },
  w => { mkdirSync(join(w.agents, 'home', '.npm', '_cacache'), { recursive: true }); writeFileSync(join(w.agents, 'home', '.npm', '_cacache', 'planted'), ''); });
route('an agent running at the same moment edits the copy', { 'a.test.mjs': FAIL }, w => {
  const timer = setInterval(() => { for (const name of readdirSync(join(w.agents, 'merge'))) { const file = join(w.agents, 'merge', name, 'repo', 'a.test.mjs'); if (existsSync(file)) writeFileSync(file, PASS); } }, 20);
  return () => clearInterval(timer);
}, { prepareCommand: ['sleep', '1'] });

test('the real install step runs in the isolated check: genuine package from the lock file, not the agents\' changed cache (#128)', { skip: isRoot }, async t => {
  const src = mkdtempSync(join(tmpdir(), 'dep-128-')); t.after(() => rmSync(src, { recursive: true, force: true }));
  mkdirSync(join(src, 'package')); writeFileSync(join(src, 'package', 'package.json'), '{"name":"dep128","version":"1.0.0","main":"index.js"}'); writeFileSync(join(src, 'package', 'index.js'), "module.exports = 'genuine';\n");
  execFileSync('tar', ['-czf', join(src, 'dep128.tgz'), '-C', src, 'package']);
  writeFileSync(join(src, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', type: 'module', dependencies: { dep128: 'file:dep128.tgz' } }));
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: src, stdio: 'pipe', env: { ...process.env, HOME: src, NODE_PATH: '/usr/share/nodejs' } });
  const w = world(t, { 'package.json': readFileSync(join(src, 'package.json')), 'package-lock.json': readFileSync(join(src, 'package-lock.json')), 'dep128.tgz': readFileSync(join(src, 'dep128.tgz')),
    'ops/sandbox/install-deps.mjs': readFileSync(ops('install-deps.mjs')), 'a.test.mjs': testFile("assert.equal(require('dep128'), 'genuine')") });
  const two = await Promise.all([1, 2].map(() => { const units = unit(w); return merge(w, { isolated: units, origin: (() => { const copy = join(w.root, `o${Math.random()}`); git(w.root, 'clone', '-q', '--mirror', w.origin, copy); return copy; })(),
    prepareCommand: ['node', 'ops/sandbox/install-deps.mjs', '--fresh'] }); }));
  for (const result of two) assert.equal(result.status, 'merged', result.output); // two at the same time do not disturb each other
});

test('a check that is missing, broken or not isolated refuses the merge and never falls back (#128)', { skip: isRoot }, async t => {
  const w = world(t, { 'a.test.mjs': PASS }); const before = w.main();
  const used = join(w.root, 'used'); mkdirSync(used); writeFileSync(join(used, 'left-behind'), '');
  const me = execFileSync('id', ['-un'], { encoding: 'utf8' }).trim();
  const cases = {
    'no wrapper': [() => ['/nonexistent/sudo'], /could not run/], 'wrapper does nothing': [() => ['true'], /could not run/], 'old wrapper': [() => ['sh', '-c', 'echo unknown option --merge >&2; exit 64'], /unknown option/],
    'unit does not start': [() => ['sh', '-c', 'exit 1'], /could not run/],
    'exit 94 without the script': [() => ['sh', '-c', 'exit 94'], /exit 94/], 'exit 95 without the script': [() => ['sh', '-c', 'exit 95'], /exit 95/],
    'says passed, wrong nonce': [() => ['echo', 'merge-check 0 passed'], /could not run/],
    "the agents' user": [unit(w, { set: { AGENTS: me } }), /running as/], "the owner's user": [unit(w, { set: { OWNER: me } }), /running as/],
    "the agents' folder is visible": [unit(w, { set: { AGENTS_ROOT: w.agents } }), /is visible/], 'homes are visible': [unit(w, { set: { HOMES: w.root } }), /is visible/],
    'something left by an earlier check': [unit(w, { tmp: used }), /is not empty/], 'shared /var/tmp': [unit(w, { set: { VARTMP: used } }), /is not empty/], 'shared memory folder': [unit(w, { set: { SHM: used } }), /shared/],
    'HOME elsewhere': [unit(w, { env: { HOME: join(w.agents, 'home') } }), /HOME is/], 'another node': [unit(w, { set: { NODE: '/var/lib/cchan-agents/bin/node' } }), /node is/]
  };
  for (const [name, [isolated, reason]] of Object.entries(cases)) {
    const result = await merge(w, { isolated });
    assert.equal(result.status, 'error', `${name}: ${result.output}`); assert.match(result.output, /^Refused/, name); assert.match(result.output, reason, name);
    assert.match(result.check, /^Check refused/, name); assert.doesNotMatch(result.check, /isolated:|installed|tested in/, name);
    assert.equal(w.main(), before, name);
  }
  assert.deepEqual(readdirSync(join(w.agents, 'merge')), [], "no copy was ever made in the agents' folder");
  assert.equal(spawnSync('bash', [ops('merge-check.sh'), '--self-check']).status, 97, 'as installed, it refuses in this environment');
});

test('isolated check: outcomes: old node and prepare failure are errors, a hung test run is a failure (#128)', { skip: isRoot }, async t => {
  const old = world(t, { 'a.test.mjs': PASS, 'package.json': '{"type":"module","engines":{"node":">=99.1"}}' });
  let result = await merge(old, { isolated: unit(old) });
  assert.equal(result.status, 'error'); assert.match(result.output, /the repository needs >=99\.1/); assert.match(result.check, /^Check refused/);
  const w = world(t, { 'a.test.mjs': PASS });
  result = await merge(w, { isolated: unit(w), prepareCommand: ['sh', '-c', 'exit 94'] });
  assert.equal(result.status, 'error'); assert.match(result.output, /Preparing the test run failed/); assert.match(result.check, /^Check isolated/);
  result = await merge(w, { isolated: unit(w), testCommand: ['sleep', '30'], testTimeoutMs: 1000 });
  assert.equal(result.status, 'tests_failed'); assert.match(result.output, /timed out/); assert.match(result.check, /^Check isolated/);
});

test('isolated check: test output without a final newline is still a pass (#128)', { skip: isRoot }, async t => {
  const w = world(t, { 'a.test.mjs': PASS });
  const result = await merge(w, { isolated: unit(w), testCommand: ['printf', 'all good'] });
  assert.equal(result.status, 'merged', result.output); assert.match(result.check, /^Check isolated/);
  assert.match(result.output, /all good/); assert.doesNotMatch(result.output, /merge-check [0-9a-f]{32} passed/);
});

test("the agents' clone is never opened by the owner's git: a command in its config runs only as the sandbox user (#128)", async t => {
  const w = world(t, { 'a.test.mjs': PASS }), ran = join(w.root, 'ran-as-owner');
  // The attack: a promisor remote with a missing commit makes a plain rev-list run the configured uploadpack command.
  const main = git(w.clone, 'rev-parse', 'refs/heads/main'); git(w.clone, 'update-ref', 'refs/remotes/origin/main', main);
  for (const [key, value] of [['core.repositoryformatversion', '1'], ['extensions.partialClone', 'ev'], ['remote.ev.promisor', 'true'], ['remote.ev.url', w.origin], ['remote.ev.uploadpack', `[ -n "$AS_SANDBOX" ] || touch ${ran}; git-upload-pack`]]) git(w.clone, 'config', key, value);
  rmSync(join(w.clone, 'objects', main.slice(0, 2), main.slice(2)), { force: true });
  rmSync(join(w.clone, 'objects', 'pack'), { recursive: true, force: true });
  const calls = [];
  const execImpl = (binary, args, options, done) => { calls.push([binary, ...args]); const at = args.indexOf('--');
    execFileSync('true'); const r = spawnSync(args[at + 1], args.slice(at + 2), { encoding: 'utf8', env: { ...process.env, AS_SANDBOX: '1' } }); done(r.status ? Object.assign(new Error('x'), { code: r.status }) : null, r.stdout, r.stderr); };
  const info = await new SandboxOps({ execImpl, sudo: 'SUDO', root: w.agents }).branchInfo({ repo: 'demo', branch: BRANCH, base: 'main' });
  assert.equal(info.head, w.head); assert.ok(calls.length && calls.every(call => call[0] === 'SUDO' && call[2] === WRAPPER));
  await merge(w, { sandbox: (command, o) => ['env', 'AS_SANDBOX=1', ...agentsUser(w)(command, o).slice(2)] });
  assert.equal(existsSync(ran), false);
});

test('SandboxOps.merge: isolated goes to cchan-sandbox-run --merge; an old wrapper means a refusal, not the agents\' profile (#128)', async t => {
  const w = world(t, { 'a.test.mjs': PASS }), log = join(w.root, 'log'), sudo = join(w.root, 'sudo');
  writeFileSync(sudo, `#!/bin/bash\nall="$*"; echo "\${all//$'\\n'/ }" >> ${log}\n[ "$3" = --merge ] && { echo "unknown option --merge" >&2; exit 64; }\nwhile [ "$1" != -- ]; do shift; done; shift; exec "$@"\n`, { mode: 0o755 });
  const result = await new SandboxOps({ sudo, root: w.agents }).merge({ repo: 'demo', branch: BRANCH, base: 'main', expectedHead: w.head, ticketNumber: 1, origin: w.origin, testCommand: ['node', '--test'], prepareCommand: null, isolated: true, tmp: join(w.root, 'owner') });
  assert.equal(result.status, 'error'); assert.match(result.output, /^Refused/);
  const calls = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2); assert.match(calls[0], / run-workspace bundle /);
  assert.match(calls[1], new RegExp(`^-n ${WRAPPER} --merge --max-seconds 3900 -- ${MERGE_CHECK} [0-9a-f]{32} [0-9a-f]{40} 1800 0 node --test$`));
});

test('config.merge.isolated: off by default, one switch for every repo, a wrong value refuses (#128)', () => {
  const base = { origin: 'o', repos: { uhcos: { origin: 'u', testCommand: ['make'] } } };
  assert.equal(mergeSettingsFor(base, 'personal-agent').settings.isolated, false);
  for (const repo of ['personal-agent', 'uhcos']) assert.equal(mergeSettingsFor({ ...base, isolated: true }, repo).settings.isolated, true);
  assert.match(mergeSettingsFor({ ...base, isolated: 'true' }, 'uhcos').refusal, /true or false/);
  for (const isolated of [true, false]) assert.match(mergeSettingsFor({ ...base, isolated: true, repos: { uhcos: { ...base.repos.uhcos, isolated } } }, 'uhcos').refusal, /repos\.uhcos\.isolated does not exist/);
});

test('cchan-sandbox-run --merge: its own profile, never root, never the agents\' profile (#128)', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wrap-128-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'run'), readFileSync(ops('cchan-sandbox-run'), 'utf8').replace(/^PROPS=.*$/m, `PROPS=${dir}/properties`));
  writeFileSync(join(dir, 'systemd-run'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
  copyFileSync(ops('properties'), join(dir, 'properties'));
  const run = (...args) => spawnSync('bash', [join(dir, 'run'), ...args], { encoding: 'utf8', env: { PATH: `${dir}:${PATH}` } });
  let r = run('--merge', '--', 'x'); assert.notEqual(r.status, 0, 'no properties-merge'); assert.equal(r.stdout, '');
  writeFileSync(join(dir, 'properties-merge'), ''); r = run('--merge', '--', 'x'); assert.equal(r.status, 78); assert.equal(r.stdout, '');
  copyFileSync(ops('properties-merge'), join(dir, 'properties-merge'));
  r = run('--merge', '--max-seconds', '9', '--', 'x', 'y'); assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n');
  for (const line of ['DynamicUser=yes', 'PrivateTmp=yes', 'ProtectHome=yes', 'ProtectSystem=strict', 'WorkingDirectory=/tmp', 'RuntimeMaxSec=9']) assert.ok(lines.includes(line), line);
  assert.doesNotMatch(r.stdout, /^(User|Group|BindPaths|SupplementaryGroups)=/m); assert.doesNotMatch(r.stdout, /cchan-agents\/|cchan-agents$/m);
  assert.equal(run('--merge', '--cwd', '/var/lib/cchan-agents/merge', '--', 'x').status, 64); assert.equal(run('--cwd', '/tmp', '--', 'x').status, 64);
  r = run('--', 'x'); assert.match(r.stdout, /^User=cchan-agents$/m); assert.doesNotMatch(r.stdout, /DynamicUser/);
});
