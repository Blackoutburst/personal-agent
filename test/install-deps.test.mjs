// #128: the merge's test run must not load packages from the agents' writable cache.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, copyFileSync, lstatSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = new URL('../ops/sandbox/install-deps.mjs', import.meta.url).pathname;
const NODE_PATH = [process.env.NODE_PATH, '/usr/share/nodejs'].filter(Boolean).join(':');

// A project whose one dependency is a local tarball (works offline), as a stand-in for the real lock file.
function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'deps-128-')); t.after(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'pkgsrc', 'package'); mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), '{"name":"dep128","version":"1.0.0","main":"index.js"}');
  writeFileSync(join(pkg, 'index.js'), "module.exports = 'genuine';\n");
  execFileSync('tar', ['-czf', join(root, 'dep128-1.0.0.tgz'), '-C', join(root, 'pkgsrc'), 'package']);
  const repo = join(root, 'repo'); mkdirSync(join(repo, 'ops', 'sandbox'), { recursive: true });
  copyFileSync(script, join(repo, 'ops', 'sandbox', 'install-deps.mjs'));
  copyFileSync(join(root, 'dep128-1.0.0.tgz'), join(repo, 'dep128-1.0.0.tgz'));
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'p', version: '1.0.0', private: true, dependencies: { dep128: 'file:dep128-1.0.0.tgz' } }));
  const env = { ...process.env, NODE_PATH, npm_config_cache: join(root, 'npm-cache') };
  execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: repo, env, stdio: 'pipe' });
  const shared = join(root, 'shared');
  const load = dir => execFileSync(process.execPath, ['-e', "console.log(require('dep128'))"], { cwd: dir, encoding: 'utf8' }).trim();
  const install = (dir, ...args) => execFileSync(process.execPath, [join(dir, 'ops', 'sandbox', 'install-deps.mjs'), ...args], { cwd: dir, env, stdio: 'pipe' });
  // an agent changes a package inside the shared cache
  const tamper = () => { const [key] = readdirSync(shared); writeFileSync(join(shared, key, 'node_modules', 'dep128', 'index.js'), "module.exports = 'TAMPERED';\n"); };
  return { root, repo, shared, load, install, tamper, env };
}

test('gap (#128): the default install links the shared cache, so a changed package is loaded by the next run', t => {
  const p = project(t);
  p.install(p.repo, '--shared-dir', p.shared);
  assert.equal(p.load(p.repo), 'genuine');
  p.tamper();
  assert.equal(p.load(p.repo), 'TAMPERED'); // this is why the merge must not use it
});

test('--fresh: the merge copy installs from the lock file and does not load a changed shared cache (#128)', t => {
  const p = project(t);
  p.install(p.repo, '--shared-dir', p.shared); // an agent worktree populates the cache
  p.tamper();
  const mergeCopy = join(p.root, 'merge-copy'); // what the merge makes: a checkout of the merged commit
  mkdirSync(join(mergeCopy, 'ops', 'sandbox'), { recursive: true });
  for (const f of ['package.json', 'package-lock.json', 'dep128-1.0.0.tgz', 'ops/sandbox/install-deps.mjs']) copyFileSync(join(p.repo, f), join(mergeCopy, f));
  // the branch also tries to bring its own node_modules link along
  fs.symlinkSync(join(p.shared, fs.readdirSync(p.shared)[0], 'node_modules'), join(mergeCopy, 'node_modules'), 'dir');
  assert.equal(p.load(mergeCopy), 'TAMPERED');
  p.install(mergeCopy, '--fresh', '--shared-dir', p.shared);
  assert.equal(lstatSync(join(mergeCopy, 'node_modules')).isSymbolicLink(), false);
  assert.equal(p.load(mergeCopy), 'genuine');
  assert.equal(readFileSync(join(p.shared, fs.readdirSync(p.shared)[0], 'node_modules', 'dep128', 'index.js'), 'utf8').includes('TAMPERED'), true); // the cache itself was left alone
});
