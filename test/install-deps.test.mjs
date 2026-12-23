// #128, #141: no run and no merge loads packages that an earlier run could have changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, copyFileSync, lstatSync, symlinkSync } from 'node:fs';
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
  const load = dir => execFileSync(process.execPath, ['-e', "console.log(require('dep128'))"], { cwd: dir, encoding: 'utf8' }).trim();
  const install = (dir, ...args) => execFileSync(process.execPath, [join(dir, 'ops', 'sandbox', 'install-deps.mjs'), ...args], { cwd: dir, env, stdio: 'pipe' });
  return { root, repo, load, install };
}

test('packages are installed from the lock file into the checkout; the old shared folder and a link the branch brings along are not used (#128, #141)', t => {
  const p = project(t), shared = join(p.root, 'shared', 'node_modules', 'dep128'); mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'index.js'), "module.exports = 'TAMPERED';\n");
  for (const args of [[], ['--fresh'], ['--shared-dir', join(p.root, 'shared')]]) {
    rmSync(join(p.repo, 'node_modules'), { recursive: true, force: true }); symlinkSync(join(p.root, 'shared', 'node_modules'), join(p.repo, 'node_modules'), 'dir');
    assert.equal(p.load(p.repo), 'TAMPERED');
    p.install(p.repo, ...args);
    assert.equal(lstatSync(join(p.repo, 'node_modules')).isSymbolicLink(), false); assert.equal(p.load(p.repo), 'genuine');
  }
  assert.match(readFileSync(join(shared, 'index.js'), 'utf8'), /TAMPERED/, 'what the link pointed to was left alone');
});
