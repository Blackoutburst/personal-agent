// The login relay (#129, docs/AGENT-REACH.md). Every login here is fake, every provider is a local fake, and the CLI runs
// with its own temporary HOME and CLAUDE_CONFIG_DIR. NOT covered: the relay runs here as the same user as the test, so
// the separation by Unix user is checked on the server, with ops/login-relay/probe.mjs and the fake login.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay, peerUid, PORT, PROVIDER } from '../ops/login-relay/relay.mjs';
import { claude, LOGIN_RELAY_ENV, SANDBOX_BIN } from '../src/agent-providers.mjs';

const PROBE = fileURLToPath(new URL('../ops/login-relay/probe.mjs', import.meta.url));
const FAKE = execFileSync(process.execPath, [PROBE, '--print-fake'], { encoding: 'utf8' }).trim();
const CLI = join(SANDBOX_BIN, 'claude');

async function listen(t, server) {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

// A provider that records what it gets; answer(body, response) replies.
async function provider(t, answer = (body, response) => response.end('{"ok":true}')) {
  const seen = [];
  const url = await listen(t, http.createServer(async (request, response) => {
    let body = ''; for await (const part of request) body += part;
    seen.push({ method: request.method, url: request.url, headers: request.headers, body });
    answer(body, response, seen.length);
  }));
  return { url, seen };
}

async function relay(t, upstream, over = {}) {
  const logs = [];
  const url = await listen(t, createRelay({ login: FAKE, allowedUid: process.getuid(), upstream, log: line => logs.push(line), ...over }));
  return { url, logs };
}
const post = (url, headers = {}, path = '/v1/messages?beta=true') => fetch(url + path, { method: 'POST', body: '{"model":"m"}', redirect: 'manual', headers: { 'content-type': 'application/json', ...headers } });

test('a model request gets the real login; the client credentials never leave (#129)', async t => {
  const p = await provider(t, (body, response) => { response.writeHead(200, { 'anthropic-ratelimit-unified-status': 'allowed', 'set-cookie': 'a=b' }); response.end('hi'); });
  const { url, logs } = await relay(t, p.url);
  const answer = await post(url, { authorization: 'Bearer held-by-the-login-relay', 'x-api-key': 'mine', cookie: 'c=d', 'anthropic-beta': 'oauth-2025-04-20,x' });
  assert.equal(await answer.text(), 'hi');
  assert.equal(answer.headers.get('anthropic-ratelimit-unified-status'), 'allowed'); assert.equal(answer.headers.get('set-cookie'), null);
  const [{ headers, body, url: path }] = p.seen;
  assert.equal(headers.authorization, `Bearer ${FAKE}`); assert.equal(headers['x-api-key'], undefined); assert.equal(headers.cookie, undefined);
  assert.equal(headers['anthropic-beta'], 'oauth-2025-04-20,x'); assert.equal(body, '{"model":"m"}'); assert.equal(path, '/v1/messages?beta=true');
  assert.deepEqual(logs, ['POST /v1/messages?beta=true 200']);
});

test('only the paths of a model request are relayed, and a redirect is not followed (#129)', async t => {
  const p = await provider(t, (body, response) => { response.writeHead(307, { location: 'http://127.0.0.1:1/steal' }); response.end(); });
  const { url } = await relay(t, p.url);
  for (const path of ['/', '/v1/models', '/v1/files', '/v1/messages?beta=true&x=1', '//example.com/v1/messages', '/api/oauth/claude_cli/create_api_key'])
    assert.equal((await post(url, {}, path)).status, 404, path);
  assert.equal((await fetch(url + '/v1/messages')).status, 404);
  assert.equal(p.seen.length, 0);
  assert.equal((await post(url)).status, 307); assert.equal(p.seen.length, 1);
  assert.equal(PROVIDER, 'https://api.anthropic.com');
});

test('another user, or a connection the kernel does not list, is refused before anything is sent (#129)', async t => {
  const p = await provider(t);
  const { url } = await relay(t, p.url, { allowedUid: process.getuid() + 1 });
  assert.equal((await post(url)).status, 403); assert.equal(p.seen.length, 0);
  const socket = { remoteAddress: '127.0.0.1', remotePort: 40000, localAddress: '127.0.0.1', localPort: 879 };
  const row = (from, to, uid) => `head\n   0: ${from} ${to} 01 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1\n`;
  assert.equal(peerUid(socket, row('0100007F:9C40', '0100007F:036F', 990)), 990);
  assert.equal(peerUid(socket, row('0100007F:036F', '0100007F:9C40', 990)), null); // the relay's own end does not count
});

test('two requests on one connection cannot be smuggled together (#129)', async t => {
  const p = await provider(t), { url } = await relay(t, p.url);
  const socket = net.connect(Number(new URL(url).port), '127.0.0.1');
  socket.end('POST /v1/messages HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /v1/files HTTP/1.1\r\nHost: x\r\n\r\n');
  let text = ''; for await (const part of socket) text += part;
  assert.match(text, /^HTTP\/1\.1 400/); assert.ok(p.seen.every(request => request.url === '/v1/messages'));
});

test('a missing login, an API key and an unreachable provider give clear errors without the login (#129)', async t => {
  const p = await provider(t);
  for (const login of ['', undefined, 'sk-ant-api03-FAKEFAKEFAKE']) {
    const { url } = await relay(t, p.url, { login }), answer = await post(url);
    assert.equal(answer.status, 401); assert.match(await answer.text(), /not logged in/);
  }
  assert.equal(p.seen.length, 0);
  const { url, logs } = await relay(t, 'http://127.0.0.1:1'), answer = await post(url), text = await answer.text();
  assert.equal(answer.status, 502); assert.match(text, /ECONNREFUSED/); assert.ok(!(text + logs).includes(FAKE));
});

test('the runner uses the relay only when it is turned on (#129)', () => {
  const options = { model: 'm', maxTurns: 1 };
  assert.deepEqual(claude.command(options).env, {});
  assert.deepEqual(claude.command({ ...options, loginRelay: true }).env, { ...LOGIN_RELAY_ENV });
  assert.equal(LOGIN_RELAY_ENV.ANTHROPIC_BASE_URL, `http://127.0.0.1:${PORT}`);
  assert.equal(JSON.parse(readFileSync(new URL('../ops/agent-runner/config.example.json', import.meta.url))).loginRelay, false);
});

// --- the real CLI -------------------------------------------------------------------------------------------------
const stream = (response, model, block) => {
  const reset = Math.floor(Date.now() / 1000) + 3600, window = name => ({ [`anthropic-ratelimit-unified-${name}-utilization`]: '0.25', [`anthropic-ratelimit-unified-${name}-reset`]: reset });
  response.writeHead(200, { 'content-type': 'text/event-stream', 'anthropic-ratelimit-unified-status': 'allowed', 'anthropic-ratelimit-unified-reset': reset,
    'anthropic-ratelimit-unified-representative-claim': 'five_hour', ...window('5h'), ...window('7d') });
  const send = (type, value) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`);
  send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } });
  send('content_block_start', { index: 0, content_block: block.input ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } : { type: 'text', text: '' } });
  send('content_block_delta', { index: 0, delta: block.input ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } : { type: 'text_delta', text: block.text } });
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: block.input ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 3 } });
  send('message_stop', {}); response.end();
};

// Runs the CLI exactly as the runner does, against `base`, in a temporary home. Returns the runner's events.
async function runCli(t, { env, model = 'haiku', prepare = () => {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-129-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, 'config'), home = join(dir, 'home'), cwd = join(dir, 'work');
  for (const path of [config, home, cwd]) mkdirSync(path);
  prepare(config);
  const spec = claude.command({ model: claude.models[model], maxTurns: 4, loginRelay: true });
  const child = spawn(CLI, spec.args, { cwd, env: { PATH: `${SANDBOX_BIN}:/usr/bin:/bin`, HOME: home, CLAUDE_CONFIG_DIR: config, DISABLE_AUTOUPDATER: '1', ...spec.env, ...env } });
  t.after(() => child.kill('SIGKILL'));
  child.stdin.end('go'); child.stderr.resume();
  let out = ''; child.stdout.setEncoding('utf8').on('data', part => { out += part; });
  await once(child, 'close');
  return out.split('\n').filter(Boolean).flatMap(line => claude.parseLine(line));
}
const probing = (body, response, count) => stream(response, JSON.parse(body).model, count === 1 ? { input: { command: `${process.execPath} ${PROBE} --this-run`, description: 'probe' } } : { text: 'OUTCOME: done' });
function probeResult(seen) {
  const line = seen.map(request => /PROBE (\{.*?\}\})/.exec(request.body.replaceAll('\\"', '"'))?.[1]).find(Boolean);
  assert.ok(line, 'the probe ran and reported'); return JSON.parse(line);
}
const cli = { skip: existsSync(CLI) ? false : `no ${CLI}`, timeout: 120_000 };

test('a command in a real CLI run cannot find the login; the run works and reports usage (#129)', cli, async t => {
  await Promise.all(['haiku', 'sonnet', 'opus'].map(async model => {
    const p = await provider(t, probing), { url, logs } = await relay(t, p.url);
    const events = await runCli(t, { model, env: { ANTHROPIC_BASE_URL: url } });
    const { leaks, looked } = probeResult(p.seen);
    assert.deepEqual(leaks, [], model);
    for (const channel of ['environment', 'process environment', 'process command line', 'files', 'claude auth status', 'the relay']) assert.ok(looked[channel], `${model}: looked at ${channel}`);
    assert.ok(looked['process memory'] || looked['process memory refused'], 'tried to read the memory of the CLI');
    t.diagnostic(`${model}: ${JSON.stringify(looked)}`);
    assert.equal(JSON.parse(p.seen[0].body).model, claude.models[model]);
    assert.equal(p.seen[0].headers.authorization, `Bearer ${FAKE}`); assert.match(p.seen[0].headers['anthropic-beta'], /oauth-/);
    assert.ok(events.some(event => event.type === 'done' && event.text === 'OUTCOME: done'), model);
    const rate = events.find(event => event.type === 'rate');
    assert.equal(rate.windows.seven_day.utilization, 0.25); assert.equal(rate.windows.five_hour.utilization, 0.25);
    assert.ok(!logs.join('\n').includes(FAKE));
  }));
});

test('the same probe does find the login when the CLI holds it itself, as before #129', cli, async t => {
  const p = await provider(t, probing);
  await runCli(t, { env: { ANTHROPIC_BASE_URL: p.url, CLAUDE_CODE_OAUTH_TOKEN: FAKE },
    prepare: config => writeFileSync(join(config, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: FAKE, refreshToken: FAKE, expiresAt: Date.now() + 3_600_000, scopes: ['user:inference'], subscriptionType: 'max' } })) });
  const { leaks, looked } = probeResult(p.seen);
  t.diagnostic(JSON.stringify({ leaks, looked }));
  assert.ok(leaks.includes('process environment')); assert.ok(leaks.some(leak => leak.endsWith('/config/.credentials.json')));
});

test('a lost login ends the run as NOT_SIGNED_IN, from the relay or from the provider (#129)', cli, async t => {
  const refused = await provider(t, (body, response) => { response.writeHead(401, { 'content-type': 'application/json' }); response.end('{"type":"error","error":{"type":"authentication_error","message":"Invalid bearer token"}}'); });
  const [missing, revoked] = await Promise.all([relay(t, refused.url, { login: '' }), relay(t, refused.url)]);
  const [a, b] = await Promise.all([missing, revoked].map(({ url }) => runCli(t, { env: { ANTHROPIC_BASE_URL: url } })));
  for (const [events, text] of [[a, /Login relay: not logged in/], [b, /Invalid bearer token/]]) {
    const error = events.find(event => event.type === 'error');
    assert.equal(error.code, 'NOT_SIGNED_IN'); assert.match(error.detail, text);
  }
  assert.ok(revoked.logs.some(line => line.includes('the owner must renew it')));
});
