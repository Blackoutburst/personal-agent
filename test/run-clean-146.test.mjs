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
