#!/usr/bin/env node
// Make `node --test` runnable in a checkout (#78): install the pinned npm packages from the lock file into its own node_modules.
// No install scripts, no bin links.   node ops/sandbox/install-deps.mjs     (from anywhere; `--fresh` from older settings is the same)
// There is no shared folder any more (#141): agents could write there, so a later run could load a package that an earlier one had
// changed. npm checks every package against the lock file's integrity hashes, also when it comes from npm's download cache.
// For a merge that alone does not keep agents out of the check (HOME, folders above the copy, edits during the run): the isolated
// merge check does (config.merge.isolated, docs/AGENT-REACH.md).
import { rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..'), modules = join(root, 'node_modules');
rmSync(modules, { recursive: true, force: true }); // a link or folder the branch brought along is not trusted either
const r = spawnSync('npm', ['ci', '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit',
  env: { ...process.env, NODE_PATH: [process.env.NODE_PATH, '/usr/share/nodejs'].filter(Boolean).join(':') } });
if (r.status !== 0) { console.error('npm ci failed'); process.exit(1); }
console.log(JSON.stringify({ ok: true, installed: modules }));
