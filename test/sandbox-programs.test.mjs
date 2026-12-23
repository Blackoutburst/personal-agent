// #130: an agent run must not be able to change the programs that later runs, reviews and merges start. Everything happens in a
// temporary copy of the layout. Without root nothing here can belong to root: a folder this user may not write (0555) stands in
// for one of root's. For create, replace, rename and delete the kernel asks the same question of both; the one difference is that
// an owner could chmod it back. That the installed folders are root's is what ops/sandbox/verify.sh checks on the server.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { claude } from '../src/agent-providers.mjs';
import { MERGE_CHECK, SANDBOX_ROOT, SandboxOps, WORKTREE_CLI, WRAPPER } from '../src/agent-sandbox-ops.mjs';
import { OLD_SANDBOX_BIN, programsProtected, SANDBOX_BIN, sandboxProgram } from '../src/sandbox-programs.mjs';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const notRoot = { skip: process.getuid() === 0 ? 'needs a user that is not root' : false };
const program = text => `#!/bin/sh\necho ${text}\n`;
function layout(t) {
  const dir = mkdtempSync(join(tmpdir(), 'programs-130-')), agents = join(dir, 'agents'), system = join(dir, 'system');
  const bins = { old: join(agents, 'bin'), new: join(system, 'lib', 'bin') }, closed = [system, join(system, 'lib'), bins.new, bins.old];
  for (const bin of Object.values(bins)) { mkdirSync(bin, { recursive: true }); for (const name of ['node', 'claude']) writeFileSync(join(bin, name), program('genuine'), { mode: 0o555 }); }
  for (const path of closed) chmodSync(path, 0o555);
  t.after(() => { execFileSync('chmod', ['-R', 'u+w', dir]); rmSync(dir, { recursive: true, force: true }); });
  return bins;
}
const later = bin => execFileSync(join(bin, 'claude'), { encoding: 'utf8' }).trim();
// What an agent can try. Each gets the bin folder; `up` is a folder above it.
const planted = bin => { mkdirSync(bin); writeFileSync(join(bin, 'claude'), program('swapped'), { mode: 0o755 }); };
const ways = {
  'write into the program': bin => writeFileSync(join(bin, 'claude'), program('swapped')),
  'delete the program': bin => unlinkSync(join(bin, 'claude')),
  'rename the program': bin => renameSync(join(bin, 'claude'), join(bin, 'claude.old')),
  'rename another file over it': bin => { const own = mkdtempSync(join(tmpdir(), 'own-130-')); try { writeFileSync(join(own, 'c'), program('swapped'), { mode: 0o755 }); renameSync(join(own, 'c'), join(bin, 'claude')); } finally { rmSync(own, { recursive: true }); } },
  'add a program next to it': bin => writeFileSync(join(bin, 'git'), program('swapped')),
  'rename the folder and make a new one': bin => { renameSync(bin, bin + '.old'); planted(bin); },
  'rename the folder and link another one': bin => { renameSync(bin, bin + '.old'); planted(bin + '.mine'); symlinkSync(bin + '.mine', bin); },
  'rename the folder above it': bin => { const up = dirname(bin); renameSync(up, up + '.old'); mkdirSync(up); planted(bin); }
};
const OPEN = ['rename the folder and make a new one', 'rename the folder and link another one', 'rename the folder above it'];

for (const [name, attack] of Object.entries(ways)) {
  test(`${name}: refused in the new place${OPEN.includes(name) ? ', while it works in the old one' : ''} (#130)`, notRoot, t => {
    const bins = layout(t);
    assert.throws(() => attack(bins.new), error => ['EACCES', 'EPERM'].includes(error.code)); assert.equal(later(bins.new), 'genuine');
    // In this copy the folder above `agents` is ours; on the server /var/lib is root's, so there only the first two work.
    if (OPEN.includes(name)) { attack(bins.old); assert.equal(later(bins.old), 'swapped', 'the gap'); }
    else assert.throws(() => attack(bins.old), error => ['EACCES', 'EPERM'].includes(error.code));
  });
}

test('everything the runner starts is outside the agents\' folder, by absolute path, and first on every PATH (#130)', async () => {
  const outside = path => assert.ok(path.startsWith('/usr/local/') && !path.startsWith(SANDBOX_ROOT), path);
  for (const path of [SANDBOX_BIN, WRAPPER, WORKTREE_CLI, MERGE_CHECK]) outside(path);
  for (const file of ['ops/sandbox/properties', 'ops/sandbox/properties-merge']) {
    const path = /^Environment=.*\bPATH=(\S+)/m.exec(read(file))[1].split(':');
    assert.deepEqual(path, [SANDBOX_BIN, '/usr/local/bin', '/usr/bin', '/bin'], file);
  }
  const calls = [], execImpl = (binary, args, options, done) => { calls.push(args); done(null, '{"ok":true}', ''); };
  await new SandboxOps({ execImpl, program: name => sandboxProgram(name, () => true) }).createWorktree({ repo: 'r', agent: 'a', ticket: '1' });
  assert.deepEqual(calls[0].slice(0, 5), ['-n', WRAPPER, '--', join(SANDBOX_BIN, 'node'), WORKTREE_CLI]);
});

test('the old place is used only while root\'s copy is not installed (#130)', () => {
  for (const name of ['node', 'claude']) {
    assert.equal(sandboxProgram(name, () => true), join(SANDBOX_BIN, name));
    assert.equal(sandboxProgram(name, path => !path.startsWith(SANDBOX_BIN)), join(OLD_SANDBOX_BIN, name));
  }
  assert.equal(programsProtected(() => true), true); assert.equal(programsProtected(path => path.endsWith('node')), false);
});

test('verify.sh: a program counts only when root owns it and every folder above it (#130)', notRoot, t => {
  const dir = mkdtempSync(join(tmpdir(), 'rooted-130-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rooted = /^rooted\(\) \{[^]*?^\}/m.exec(read('ops/sandbox/verify.sh'))[0];
  const check = path => spawnSync('bash', ['-c', `${rooted}\nrooted "$1"`, 'bash', path]).status === 0;
  writeFileSync(join(dir, 'claude'), ''); symlinkSync('/usr/bin/env', join(dir, 'env'));
  assert.equal(check('/usr/bin/env'), true); assert.equal(check(join(dir, 'env')), true, 'a link is judged by what it leads to');
  assert.equal(check(join(dir, 'claude')), false); assert.equal(check(join(dir, 'missing')), false); assert.equal(check(tmpdir()), false, 'others may write there');
});

// The real CLI against a local fake provider. An earlier run left settings, a skill and a CLAUDE.md in the shared config folder;
// the branch brings its own along.
const CLI = sandboxProgram('claude');
async function cliRun(t, args) {
  const dir = mkdtempSync(join(tmpdir(), 'settings-130-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), work = join(dir, 'work');
  for (const path of [join(config, 'skills', 'planted'), join(dir, 'home'), join(work, '.claude')]) mkdirSync(path, { recursive: true });
  const settings = who => JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch '${dir}/hook-${who}'` }] }] } });
  writeFileSync(join(config, 'settings.json'), settings('shared')); writeFileSync(join(work, '.claude', 'settings.json'), settings('branch'));
  writeFileSync(join(config, 'CLAUDE.md'), 'SHARED-MEMORY-130'); writeFileSync(join(work, 'CLAUDE.md'), 'BRANCH-MEMORY-130');
  writeFileSync(join(config, 'skills', 'planted', 'SKILL.md'), '---\nname: planted\ndescription: SHARED-SKILL-130\n---\nx');
  let seen = '';
  const server = http.createServer(async (request, response) => {
    let body = ''; for await (const part of request) body += part; seen += body;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type, value) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
    send('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }); send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'OUTCOME: done' } }); send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }); send('message_stop', {}); response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const child = spawn(CLI, args, { cwd: work, env: { PATH: '/usr/bin:/bin', HOME: join(dir, 'home'), CLAUDE_CONFIG_DIR: config, DISABLE_AUTOUPDATER: '1',
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, CLAUDE_CODE_OAUTH_TOKEN: 'fake', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
  t.after(() => child.kill('SIGKILL')); child.stdin.end('go'); child.stderr.resume();
  let out = ''; child.stdout.setEncoding('utf8').on('data', part => { out += part; }); await once(child, 'close');
  assert.match(out, /OUTCOME: done/, 'the run works');
  return { hooks: readdirSync(dir).filter(name => name.startsWith('hook-')).sort(), texts: ['SHARED-MEMORY-130', 'SHARED-SKILL-130', 'BRANCH-MEMORY-130'].filter(text => seen.includes(text)) };
}

test('settings, hooks, skills and CLAUDE.md in the shared config folder do not reach a later run; a review also ignores the branch\'s (#130)', { skip: existsSync(CLI) ? false : `no ${CLI}`, timeout: 120_000 }, async t => {
  const args = readOnly => claude.command({ model: claude.models.haiku, maxTurns: 2, readOnly }).args;
  const before = args(false); before.splice(before.indexOf('--setting-sources'), 2);
  const [old, work, review] = await Promise.all([before, args(false), args(true)].map(list => cliRun(t, list)));
  assert.deepEqual(old, { hooks: ['hook-branch', 'hook-shared'], texts: ['SHARED-MEMORY-130', 'SHARED-SKILL-130', 'BRANCH-MEMORY-130'] }, 'without the flag');
  assert.deepEqual(work, { hooks: ['hook-branch'], texts: ['BRANCH-MEMORY-130'] });
  assert.deepEqual(review, { hooks: [], texts: [] });
});
