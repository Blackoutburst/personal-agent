// #128: setup.sh runs as root in a folder the agents own, so a link an agent puts there must never make root change what is
// behind it. No root here: the real script runs on a temp folder with stand-ins for the commands that need root. They log who
// asked for what; `hook` is what an agent does at the moment one of them is called, so after the script's first look.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = new URL('..', import.meta.url).pathname;
const ENTRIES = ['home', 'repos', 'worktrees', 'claude', 'logs'];

function host(t, hook = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'setup-128-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const R = join(dir, 'agents'), sys = join(dir, 'sys'), victim = join(dir, 'victim'), fake = join(dir, 'fake'), log = join(dir, 'log');
  for (const path of [R, sys, victim, fake, join(sys, 'sbin'), join(sys, 'system')]) mkdirSync(path);
  writeFileSync(join(victim, 'keep'), 'keep'); writeFileSync(log, '');
  let script = readFileSync(join(REPO, 'ops/sandbox/setup.sh'), 'utf8');
  for (const [from, to] of [['SRC=$(cd "$(dirname "$0")/../.." && pwd)', `SRC='${REPO}'`], ['R=/var/lib/cchan-agents ', `R='${R}' `], ['LIB=/usr/local/lib/cchan-sandbox', `LIB='${sys}/lib'`],
    ['/usr/local/sbin/cchan-sandbox-run', `${sys}/sbin/cchan-sandbox-run`], ['/etc/systemd/system/cchan-agents.slice', `${sys}/system/cchan-agents.slice`]]) {
    assert.equal(script.split(from).length, 2, from); script = script.replace(from, to);
  }
  writeFileSync(join(dir, 'setup.sh'), script);
  // Each stand-in logs "<user> <command> <args>"; runuser sets the user for what it starts.
  const command = (name, body) => writeFileSync(join(fake, name), `#!/bin/bash\necho "\${AS:-root} ${name} $*" >> '${log}'\n${hook[name]?.({ R, victim }) ?? ''}\n${body}\n`, { mode: 0o755 });
  command('id', 'case "$*" in "-u") echo 0;; "-nG ubuntu") echo cchan-agents;; *) echo 990;; esac');
  for (const name of ['getent', 'passwd', 'systemctl', 'chown', 'useradd', 'groupadd', 'usermod']) command(name, 'exit 0');
  command('runuser', 'shift 3; AS=agents exec "$@"');
  command('install', 'a=(); while [ $# -gt 0 ]; do case $1 in -o|-g) shift 2;; *) a+=("$1"); shift;; esac; done; exec /usr/bin/install "${a[@]}"');
  for (const name of ['node', 'claude']) writeFileSync(join(dir, name), `new ${name}`);
  const run = () => spawnSync('bash', [join(dir, 'setup.sh')], { encoding: 'utf8', timeout: 30_000, env: { PATH: `${fake}:/usr/bin:/bin`, CCHAN_NODE: join(dir, 'node'), CCHAN_CLAUDE: join(dir, 'claude') } });
  const mode = statSync(victim).mode;
  return { dir, R, sys, victim, run, log: () => readFileSync(log, 'utf8').trim().split('\n'),
    untouched: () => { assert.deepEqual(readdirSync(victim), ['keep']); assert.equal(statSync(victim).mode, mode); } };
}
const installed = (h, bin = join(h.R, 'bin')) => { for (const name of ['node', 'claude']) assert.equal(readFileSync(join(bin, name), 'utf8'), `new ${name}`); };

test('setup.sh: a normal run and a second one; root itself never makes the agents\' folders (#128)', t => {
  const h = host(t);
  for (let i = 0; i < 2; i++) { const r = h.run(); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /cchan sandbox installed/); }
  installed(h); assert.equal(statSync(join(h.R, 'bin')).mode & 0o777, 0o755);
  for (const name of ENTRIES) {
    assert.equal(statSync(join(h.R, name)).mode & 0o777, 0o750);
    const made = h.log().filter(line => / install -d /.test(line) && line.endsWith(`${h.R}/${name}`) && !/ runuser /.test(line));
    assert.equal(made.length, 2); assert.ok(made.every(line => line.startsWith('agents ')), made.join('\n'));
  }
});

for (const name of ['', ...ENTRIES, 'bin']) {
  test(`setup.sh refuses a link at ${name || 'the root folder'} before it changes anything (#128)`, t => {
    const h = host(t), path = join(h.R, name);
    rmSync(path, { recursive: true, force: true }); symlinkSync(h.victim, path);
    const r = h.run();
    assert.equal(r.status, 1); assert.match(r.stderr, /refused: .* is a symbolic link/); h.untouched();
    assert.deepEqual(h.log(), ['root id -u']); assert.deepEqual(readdirSync(join(h.sys, 'sbin')), []);
  });
}

test('setup.sh: a link put at bin after the first look stops it, the folder behind it is untouched (#128)', t => {
  const h = host(t, { passwd: ({ R, victim }) => `ln -s '${victim}' '${R}/bin'` });
  const r = h.run();
  assert.equal(r.status, 1); assert.match(r.stderr, /not a folder of its own/); h.untouched();
  assert.equal(existsSync(join(h.sys, 'lib')), false, 'nothing after it ran');
});

test('setup.sh: bin swapped for a link while root works in it: root stays in the folder it entered (#128)', t => {
  const h = host(t, { chown: ({ R, victim }) => `mv '${R}/bin' '${R}/moved'; ln -s '${victim}' '${R}/bin'` });
  const r = h.run();
  assert.equal(r.status, 0, r.stderr); h.untouched(); installed(h, join(h.R, 'moved'));
});

test('setup.sh: links planted inside bin (to a folder and to a file) are replaced, not followed (#128)', t => {
  const h = host(t); mkdirSync(join(h.R, 'bin'));
  symlinkSync(h.victim, join(h.R, 'bin', 'node')); symlinkSync(join(h.victim, 'keep'), join(h.R, 'bin', 'claude'));
  h.run(); h.untouched(); assert.equal(readFileSync(join(h.victim, 'keep'), 'utf8'), 'keep');
  for (const name of ['node', 'claude']) assert.equal(lstatSync(join(h.R, 'bin', name)).isSymbolicLink(), false, name);
  installed(h);
});
