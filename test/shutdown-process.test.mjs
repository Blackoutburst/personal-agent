// #150: how long the real service process takes to end after SIGTERM, with clients still connected.
// Characterisation on the old code: these pass, so the ticket's suggested cause is NOT reproduced by them (see the ticket report).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, chmodSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');

async function start(t, { env = () => ({}), setup = () => {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'shutdown-process-'));
  const pdir = join(dir, 'private'); mkdirSync(pdir, { mode: 0o700 }); chmodSync(pdir, 0o700);
  const pilot = join(pdir, 'pilot.json');
  writeFileSync(pilot, JSON.stringify({ principals: [{ issuer: 'https://blackoutburst.com', subject: 'shutdown-test' }] }), { mode: 0o600 });
  setup(dir);
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [SERVER], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, COMPANION_DATA_DIR: join(dir, 'data'), COMPANION_PORT: String(port), COMPANION_MODE: 'account', COMPANION_PILOT_FILE: pilot, ...env(dir) } });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => { child.stdout.on('data', d => String(d).includes('bootstrap') && resolve()); exited.then(() => reject(new Error('service ended early'))); });
  await new Promise(resolve => setTimeout(resolve, 300)); // the signal handlers are in place
  return { child, exited, port, dir };
}

async function timedStop({ child, exited }) {
  const began = Date.now();
  child.kill('SIGTERM');
  // systemd kills after 15 s: the test does the same, and says so.
  const result = await Promise.race([exited, new Promise(resolve => setTimeout(() => { child.kill('SIGKILL'); resolve({ code: null, signal: 'killed after 15 s' }); }, 15_000))]);
  return { ...result, ms: Date.now() - began };
}

test('SIGTERM with an idle keep-alive client ends the service cleanly and quickly', async t => {
  const service = await start(t), agent = new http.Agent({ keepAlive: true });
  await new Promise(resolve => http.get({ host: '127.0.0.1', port: service.port, path: '/api/status', agent }, res => { res.resume(); res.on('end', resolve); }));
  const result = await timedStop(service);
  agent.destroy();
  assert.equal(result.code, 0); assert.ok(result.ms < 5000, `took ${result.ms} ms`);
});

test('SIGTERM with a client that never finishes its request ends the service well before 15 seconds', async t => {
  const service = await start(t);
  const socket = net.connect(service.port, '127.0.0.1'); socket.on('error', () => {});
  socket.write('POST /api/conversation HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{"a');
  await new Promise(resolve => setTimeout(resolve, 500));
  const result = await timedStop(service);
  socket.destroy();
  assert.equal(result.code, 0); assert.ok(result.ms < 10000, `took ${result.ms} ms`);
});

// ---- #150 causes: the runner events poll (A) ----
// A fake runner on a unix socket. /events?after=0 answers at once; every later /events waits for holdMs, like the real long poll.
async function fakeRunner(t, dir, { holdMs = 20_000, wake = false } = {}) {
  const socket = join(dir, 'runner.sock'), seen = []; let sent = !wake;
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/events?after=0') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ events: [], last: 0 })); }
    if (req.url.startsWith('/server-actions')) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ record: { requestId: 'r', state: 'running' } })); }
    if (req.url.startsWith('/events') && !sent) { sent = true; res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ last: 1,
      events: [{ seq: 1, type: 'run.ended', runId: 'run-1', approved: true, state: 'done', agent: 'coder-1', ticketNumber: 1 }] })); }
    if (req.url.startsWith('/events') && req.url.endsWith('&wait=0')) { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ events: [], last: 1 })); }
    if (req.url.startsWith('/events')) { const timer = setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ events: [], last: 0 })); }, holdMs); res.on('close', () => clearTimeout(timer)); return; }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => server.listen(socket, resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { socket, seen };
}
const OWNER = { subject: 'shutdown-test', issuer: 'https://blackoutburst.com', label: 'blackout', provider: 'claude' };
const withRunner = socket => dir => ({ COMPANION_RUNTIME_FILE: join(dir, 'owners.json'), COMPANION_RUNTIME_DIR: join(dir, 'runtimes'),
  COMPANION_AGENT_RUNNER_SOCKET: socket, COMPANION_AGENT_RUNNER_OWNERS: 'blackout' });

test('SIGTERM while the runner events request is open ends the service within 2 seconds (A)', async t => {
  const dir0 = mkdtempSync(join(tmpdir(), 'shutdown-runner-')); t.after(() => rmSync(dir0, { recursive: true, force: true }));
  const runner = await fakeRunner(t, dir0);
  writeFileSync(join(dir0, 'owners.json'), JSON.stringify({ owners: [OWNER] }));
  const service = await start(t, { env: () => withRunner(runner.socket)(dir0) });
  for (let i = 0; i < 50 && !runner.seen.some(url => /&wait=/.test(url)); i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.ok(runner.seen.some(url => url.includes('&wait=')), 'the long poll is open: ' + runner.seen.join(' '));
  const result = await timedStop(service);
  console.log(`A: stopped in ${result.ms} ms (code ${result.code}, signal ${result.signal})`);
  assert.equal(result.code, 0); assert.ok(result.ms < 2000, `took ${result.ms} ms`);
});

// ---- B and C, and the behaviour the fix must keep: the real server process with a signed-in owner ----
async function child(t, { wake = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'shutdown-child-')), runner = await fakeRunner(t, dir, { wake, holdMs: 300 });
  const proc = spawn(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'shutdown-child.mjs')], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SHUTDOWN_CHILD: JSON.stringify({ dir, socket: runner.socket }) } });
  let log = ''; proc.stderr.on('data', d => { log += d; });
  const exited = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => { proc.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  const port = await new Promise((resolve, reject) => { proc.stdout.on('data', d => { const m = /ready (\d+)/.exec(String(d)); if (m) resolve(Number(m[1])); }); exited.then(() => reject(new Error('child ended early: ' + log))); });
  const url = `http://127.0.0.1:${port}`, cookie = `__Secure-blackout_session=${'A'.repeat(43)}`;
  const post = async (path, body) => { const r = await fetch(url + path, { method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  assert.equal((await post('/api/session', {})).status, 200);
  assert.equal((await post('/api/companion', { action: 'setProfile', profile: { name: 'C', character: 'pip', color: 'mint', timezone: 'UTC' } })).status, 200);
  const calls = () => { try { return readFileSync(join(dir, 'runtimes', 'blackout', 'claude-home', 'calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean); } catch { return []; } };
  const until = async (check, what) => {  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise(r => setTimeout(r, 100)); } assert.fail('timed out: ' + what + ' seen=' + runner.seen.join(' ') + ' log=' + log); };
  return { proc, exited, dir, port, url, post, calls, until, log: () => log, stop: () => timedStop({ child: proc, exited }) };
}
const chat = async (c, text) => { const made = await c.post('/api/conversation', { action: 'createThread', requestId: 'thread-1', title: 'x' }); if (!made.body.thread) assert.fail(JSON.stringify(made)); const thread = made.body.thread.id;
  assert.equal((await c.post('/api/conversation', { action: 'submit', requestId: 'msg-1', threadId: thread, text })).status, 200); return thread; };

test('SIGTERM while a proactive wake is running ends the service within 5 seconds (B)', async t => {
  const c = await child(t, { wake: true });
  await c.until(() => c.calls().length > 0, 'the wake turn started');
  const result = await c.stop();
  console.log(`B: stopped in ${result.ms} ms (code ${result.code}, signal ${result.signal})`);
  assert.equal(result.code, 0); assert.ok(result.ms < 5000, `took ${result.ms} ms`);
});

test('SIGTERM while a server action waits for its turn ends the service within 5 seconds (C)', async t => {
  const c = await child(t);
  await chat(c, 'ACTION please');
  await c.until(() => c.calls().length > 0, 'the reply turn started'); await new Promise(r => setTimeout(r, 1500));
  const result = await c.stop();
  console.log(`C: stopped in ${result.ms} ms (code ${result.code}, signal ${result.signal})`);
  assert.equal(result.code, 0); assert.ok(result.ms < 5000, `took ${result.ms} ms`);
});
