// #150: how long the real service process takes to end after SIGTERM, with clients still connected.
// Characterisation on the old code: these pass, so the ticket's suggested cause is NOT reproduced by them (see the ticket report).
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, chmodSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = join(dirname(fileURLToPath(import.meta.url)), '..', 'server.mjs');

async function start(t) {
  const dir = mkdtempSync(join(tmpdir(), 'shutdown-process-'));
  const pdir = join(dir, 'private'); mkdirSync(pdir, { mode: 0o700 }); chmodSync(pdir, 0o700);
  const pilot = join(pdir, 'pilot.json');
  writeFileSync(pilot, JSON.stringify({ principals: [{ issuer: 'https://blackoutburst.com', subject: 'shutdown-test' }] }), { mode: 0o600 });
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [SERVER], { stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, COMPANION_DATA_DIR: join(dir, 'data'), COMPANION_PORT: String(port), COMPANION_MODE: 'account', COMPANION_PILOT_FILE: pilot } });
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  t.after(() => { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  await new Promise((resolve, reject) => { child.stdout.on('data', d => String(d).includes('bootstrap') && resolve()); exited.then(() => reject(new Error('service ended early'))); });
  await new Promise(resolve => setTimeout(resolve, 300)); // the signal handlers are in place
  return { child, exited, port };
}

async function timedStop({ child, exited }) {
  const began = Date.now();
  child.kill('SIGTERM');
  const result = await exited;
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
