import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { request as rawRequest } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { BootstrapStore } from '../src/store.mjs';
import { ChatTokens, RATE, TOKEN_SHAPE } from '../src/chat-tokens.mjs';
import { Connectors } from '../src/connectors.mjs';
import { Conversations, CHAT_ROW, OPEN_REPLY_SQL } from '../src/conversations.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ISSUER = 'https://synthetic.invalid';
const PA = { issuer: ISSUER, subject: 'synthetic-owner-a' }, PB = { issuer: ISSUER, subject: 'synthetic-owner-b' };
const A = 'A'.repeat(43), B = 'B'.repeat(43);
const cookie = proof => `__Secure-blackout_session=${proof}`;

async function boot(t, options = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'chat-api-'));
  const app = await startServer({ dataDir, port: 0, mode: 'account', pilotSubjects: [PA, PB],
    validateAccount: async proof => ({ [A]: PA, [B]: PB })[proof] ?? null, conversationOptions: { flushMs: 20 }, ...options });
  t.after(async () => { await app.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { app, dataDir };
}
async function companion(app, body, proof = A) {
  const response = await fetch(app.url + '/api/companion', { method: 'POST',
    headers: { Origin: app.url, 'Content-Type': 'application/json', Cookie: cookie(proof) }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
async function provision(app, proof) {
  await fetch(app.url + '/api/session', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json', Cookie: cookie(proof) }, body: '{}' });
}
async function chat(app, path, { method = 'GET', token, key, body, type = 'text/plain; charset=utf-8', headers = {} } = {}) {
  const response = await fetch(app.url + path, { method, body, headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}),
    ...(key ? { 'Idempotency-Key': key } : {}), ...(body !== undefined ? { 'Content-Type': type } : {}), ...headers } });
  return { status: response.status, text: await response.text(), headers: response.headers };
}
// Parses the documented read format.
function parseRead(text) {
  const lines = text.split('\n'); assert.equal(lines.shift(), 'ok');
  const head = Object.fromEntries(lines.splice(0, 2).map(line => line.split(' ')));
  const count = Number(lines.shift().split(' ')[1]); const rest = Buffer.from(lines.join('\n')); let offset = 0; const messages = [];
  for (let index = 0; index < count; index++) {
    const end = rest.indexOf(10, offset), [tag, id, sender, at, bytes, cut] = rest.subarray(offset, end).toString().split(' ');
    assert.equal(tag, 'msg'); offset = end + 1 + Number(bytes);
    messages.push({ id: Number(id), sender, at: Number(at), text: rest.subarray(end + 1, offset).toString(), cut: cut === '1' });
    assert.equal(rest[offset], 10); offset++;
  }
  return { cursor: head.cursor, more: head.more, messages };
}
async function mint(app, proof = A, label = 'UnholyC OS') {
  await provision(app, proof);
  const made = await companion(app, { action: 'chatTokenCreate', label }, proof);
  assert.equal(made.status, 200); return { token: made.body.created.token, id: made.body.created.id, body: made.body };
}

test('the owner creates, lists and revokes a token; it is shown once and only a hash is stored', async t => {
  const { app, dataDir } = await boot(t);
  const { token, id, body } = await mint(app);
  assert.match(token, TOKEN_SHAPE);
  const card = body.connectors.find(item => item.id === 'chat');
  assert.deepEqual(card.tokens.map(item => item.label), ['UnholyC OS']); assert.equal(card.state, 'connected');
  const listed = await companion(app, { action: 'connectors' });
  assert.ok(!JSON.stringify(listed.body).includes(token) && !JSON.stringify(listed.body).includes('created"'));
  assert.equal(listed.body.connectors.find(item => item.id === 'chat').tokens[0].id, id);
  // The database holds a hash, never the token.
  const store = new BootstrapStore(dataDir, ROOT);
  try {
    const rows = store.db.prepare('SELECT * FROM chat_tokens').all();
    assert.equal(rows.length, 1); assert.ok(!JSON.stringify(rows).includes(token)); assert.match(rows[0].token_hash, /^[0-9a-f]{64}$/);
  } finally { store.close(); }
  assert.equal((await chat(app, '/api/chat/messages', { token })).status, 200);
  // Another owner can neither see nor revoke it.
  await provision(app, B);
  assert.equal((await companion(app, { action: 'chatTokenRevoke', id }, B)).status, 404);
  assert.equal((await chat(app, '/api/chat/messages', { token })).status, 200);
  const revoked = await companion(app, { action: 'chatTokenRevoke', id });
  assert.equal(revoked.body.connectors.find(item => item.id === 'chat').tokens.length, 0);
  const refused = await chat(app, '/api/chat/messages', { token });
  assert.equal(refused.status, 401); assert.equal(refused.text, 'error UNAUTHORIZED\n');
  // Bad labels and the limit of five.
  for (const label of ['', '   ', 'x'.repeat(41), 7]) assert.equal((await companion(app, { action: 'chatTokenCreate', label })).status, 400);
  for (let index = 0; index < 5; index++) assert.equal((await companion(app, { action: 'chatTokenCreate', label: 'c' + index })).status, 200);
  assert.equal((await companion(app, { action: 'chatTokenCreate', label: 'one more' })).status, 409);
});

test('a token reads and sends only in its owner\'s main conversation; a retry key never posts twice', async t => {
  const { app } = await boot(t);
  const a = await mint(app, A), b = await mint(app, B, 'other');
  const first = await chat(app, '/api/chat/send', { method: 'POST', token: a.token, key: 'k-1', body: 'hello  there\nsecond line é 😀' });
  assert.equal(first.status, 200); assert.match(first.text, /^ok\nduplicate 0\nid \d+\n$/);
  const again = await chat(app, '/api/chat/send', { method: 'POST', token: a.token, key: 'k-1', body: 'hello  there\nsecond line é 😀' });
  assert.equal(again.status, 200); assert.match(again.text, /^ok\nduplicate 1\n/);
  assert.equal(first.text.split('\n')[2], again.text.split('\n')[2], 'the same message id');
  const clash = await chat(app, '/api/chat/send', { method: 'POST', token: a.token, key: 'k-1', body: 'different text' });
  assert.equal(clash.status, 409); assert.equal(clash.text, 'error CONFLICT\n');
  const read = parseRead((await chat(app, '/api/chat/messages?after=0', { token: a.token })).text);
  assert.deepEqual(read.messages.map(item => [item.sender, item.text]), [['you', 'hello  there\nsecond line é 😀']]);
  assert.ok(Number.isInteger(read.messages[0].at) && Math.abs(read.messages[0].at - Date.now() / 1000) < 120);
  assert.equal(read.more, '0');
  // The other owner's token sees nothing of it, and what it sends lands in its own chat.
  assert.deepEqual(parseRead((await chat(app, '/api/chat/messages?after=0', { token: b.token })).text).messages, []);
  await chat(app, '/api/chat/send', { method: 'POST', token: b.token, key: 'k-1', body: 'from b' });
  assert.deepEqual(parseRead((await chat(app, '/api/chat/messages?after=0', { token: a.token })).text).messages.map(item => item.text), ['hello  there\nsecond line é 😀']);
  // The owner's own app sees the client's message in the main chat.
  const snapshot = await fetch(app.url + '/api/conversation', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json', Cookie: cookie(A) }, body: JSON.stringify({ action: 'snapshot' }) });
  assert.ok((await snapshot.json()).messages.some(message => message.text.startsWith('hello  there')));
  // Cursors: after the last message nothing is new; "now" only reports the cursor.
  const caught = parseRead((await chat(app, `/api/chat/messages?after=${read.cursor}`, { token: a.token })).text);
  assert.deepEqual(caught.messages, []); assert.equal(caught.cursor, read.cursor);
  assert.equal(parseRead((await chat(app, '/api/chat/messages?after=now', { token: a.token })).text).cursor, read.cursor);
});

test('inputs are validated: keys, media type, size, methods, query', async t => {
  const { app } = await boot(t);
  const { token } = await mint(app);
  const send = options => chat(app, '/api/chat/send', { method: 'POST', token, ...options });
  assert.equal((await send({ body: 'x' })).status, 400, 'a retry key is required');
  for (const key of ['bad key', 'a'.repeat(65), 'é']) assert.equal((await send({ key, body: 'x' })).status, 400);
  assert.equal((await send({ key: 'k', body: 'x', type: 'application/json' })).status, 415);
  assert.equal((await send({ key: 'k', body: '' })).status, 400);
  assert.equal((await send({ key: 'k', body: '   ' })).status, 400);
  assert.equal((await send({ key: 'k', body: 'a'.repeat(8001) })).status, 400);
  assert.equal((await send({ key: 'k', body: 'a'.repeat(50000) })).status, 413);
  assert.equal((await send({ key: 'k', body: 'bad \u0001 control' })).status, 400);
  assert.equal((await send({ key: 'k', body: new Uint8Array([0xff, 0xfe]) })).status, 400);
  assert.equal((await chat(app, '/api/chat/send', { token })).status, 405);
  assert.equal((await chat(app, '/api/chat/messages', { method: 'POST', token, body: 'x' })).status, 405);
  for (const query of ['?after=-1', '?after=abc', '?after=1&after=2', '?after=1&x=2', '?after=99999999999999999']) assert.equal((await chat(app, '/api/chat/messages' + query, { token })).status, 400, query);
  assert.equal((await chat(app, '/api/chat/messages', { token })).status, 200, 'after defaults to 0');
  assert.equal((await chat(app, '/api/chat/other', { token })).status, 404);
});

test('refused at once: missing, malformed, unknown, revoked, duplicated or misplaced tokens', async t => {
  const { app } = await boot(t);
  const { token, id } = await mint(app);
  const get = headers => chat(app, '/api/chat/messages', { headers });
  assert.equal((await get({})).status, 401);
  assert.equal((await get({ Authorization: 'Bearer nope' })).status, 401);
  assert.equal((await get({ Authorization: 'Bearer cc_chat_' + 'A'.repeat(43) })).status, 401);
  assert.equal((await get({ Authorization: 'Basic ' + token })).status, 401);
  assert.equal((await get({ Cookie: cookie(A) })).status, 401, 'a platform cookie is not a chat credential');
  assert.equal((await chat(app, '/api/chat/messages?token=' + token)).status, 401, 'a token in the URL is not read');
  assert.equal((await chat(app, '/api/chat/messages?after=0&token=' + token, { token })).status, 400);
  assert.equal((await get({ Authorization: `Bearer ${token}, Bearer ${token}` })).status, 401);
  assert.equal((await get({ Authorization: 'Bearer ' + token })).status, 200);
  await companion(app, { action: 'chatTokenRevoke', id });
  assert.equal((await get({ Authorization: 'Bearer ' + token })).status, 401);
});

test('the token is refused on every other route: conversation, files, memory, settings, Board, mail, calendar and the rest', async t => {
  const { app } = await boot(t);
  const { token } = await mint(app);
  const routes = [['POST', '/api/companion', { action: 'memory' }], ['POST', '/api/companion', { action: 'connectors' }], ['POST', '/api/companion', { action: 'setProfile', profile: {} }],
    ['POST', '/api/companion', { action: 'forgetAll', confirm: true }], ['POST', '/api/companion', { action: 'chatTokenCreate', label: 'x' }],
    ['POST', '/api/conversation', { action: 'snapshot' }], ['POST', '/api/conversation', { action: 'boardInbox' }], ['POST', '/api/schedules', { action: 'list' }],
    ['POST', '/api/studio', { action: 'calendar' }], ['POST', '/api/owner-profile', { action: 'get' }], ['POST', '/api/private/state', { action: 'get' }], ['POST', '/api/session', {}],
    ['POST', '/api/groups', { action: 'list' }], ['POST', '/api/files', { action: 'list' }], ['GET', '/api/files/x', null], ['GET', '/api/groups/x', null],
    ['POST', '/internal/scheduler', { action: 'calendar_list' }], ['POST', '/internal/files', { requestId: 'a', path: 'x' }], ['POST', '/internal/contacts', { to: 'x', text: 'y' }],
    ['GET', '/api/desktop', null], ['GET', '/api/chat/', null], ['GET', '/api/chat/../conversation', null]];
  for (const [method, path, body] of routes) {
    for (const way of ['bearer', 'cookie', 'both']) {
      const headers = { Origin: app.url, 'Content-Type': 'application/json' };
      if (way !== 'cookie') headers.Authorization = 'Bearer ' + token;
      if (way !== 'bearer') headers.Cookie = cookie(token.slice(0, 43).padEnd(43, 'x'));
      const response = await fetch(app.url + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      const text = await response.text();
      assert.ok(response.status >= 400, `${method} ${path} (${way}) answered ${response.status}`);
      assert.ok(!text.includes('"memory"') && !text.includes('"messages"'), `${path} leaked data`);
    }
  }
  // Nothing was sent into the chat or changed by those attempts.
  const read = parseRead((await chat(app, '/api/chat/messages', { token })).text); assert.deepEqual(read.messages, []);
});

test('read responses are bounded, hide feeling tags and leave out other roles', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-read-')), store = new BootstrapStore(dir, ROOT);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = randomUUID(); let clock = 1_700_000_000_000;
  const conv = new Conversations({ store, now: () => clock++, flushMs: 1, runner: { turn: async () => ({ text: '{"action":"message","text":"ok"}', sessionId: 's' }) } });
  t.after(() => conv.shutdown());
  const thread = conv.ongoingThread(owner), db = store.db;
  const put = (role, text) => db.prepare('INSERT INTO conv_messages(id,thread_id,role,text,created_at) VALUES(?,?,?,?,?)').run(randomUUID(), thread, role, text, clock++);
  put('user', 'hi'); put('assistant', '[feeling:happy] Hello! [mood: love]'); put('peer', 'card'); put('assistant', '[feeling:sad]');
  for (let index = 0; index < 40; index++) put('assistant', 'm' + index);
  put('assistant', 'z'.repeat(50000));
  const first = conv.clientRead(owner, 0);
  assert.equal(first.messages.length, 20); assert.equal(first.more, true);
  assert.deepEqual(first.messages.slice(0, 2).map(item => [item.sender, item.text]), [['you', 'hi'], ['companion', 'Hello! [mood: love]'].slice(0, 1).concat([first.messages[1].text])]);
  assert.ok(!first.messages[1].text.includes('[feeling'), first.messages[1].text);
  assert.ok(first.messages.every(item => item.text.trim()), 'a tag-only reply is skipped');
  const second = conv.clientRead(owner, first.cursor), third = conv.clientRead(owner, second.cursor);
  assert.equal(second.more, true); assert.equal(third.more, false);
  const all = [...first.messages, ...second.messages, ...third.messages];
  assert.equal(all.length, 2 + 40 + 1); assert.deepEqual(all.map(item => item.id), [...all.map(item => item.id)].sort((x, y) => x - y));
  const big = all.at(-1); assert.equal(big.cut, true); assert.ok(Buffer.byteLength(big.text) <= 8000);
  for (const page of [first, second, third]) assert.ok(page.messages.reduce((sum, item) => sum + Buffer.byteLength(item.text), 0) <= 32768 + 8000);
  assert.equal(conv.clientRead(owner, 'now').cursor, third.cursor);
});

test('attempts are rate limited: bad tokens per source, requests and sends per token', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-rate-')), store = new BootstrapStore(dir, ROOT);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let now = 1_000_000; const tokens = new ChatTokens({ store, now: () => now });
  const owner = randomUUID(), { token } = tokens.create(owner, 'c');
  for (let index = 0; index < RATE.failuresPerSource; index++) assert.equal(tokens.authenticate('cc_chat_' + 'B'.repeat(43), 'src').refused, 'UNAUTHORIZED');
  const held = tokens.authenticate('cc_chat_' + 'C'.repeat(43), 'src');
  assert.equal(held.refused, 'RATE_LIMITED'); assert.ok(held.retryAfter >= 1, 'a bad token waits while its source is held');
  assert.equal(tokens.authenticate(token, 'src').companionId, owner, 'a valid token does not');
  assert.equal(tokens.authenticate(token, 'elsewhere').companionId, owner);
  now += RATE.windowMs + 1; assert.equal(tokens.authenticate(token, 'src').companionId, owner);
  let ok = 1; while (tokens.authenticate(token, 'x').companionId) ok++;
  assert.equal(ok, RATE.perToken); now += RATE.windowMs + 1; assert.ok(tokens.authenticate(token, 'x').companionId);
  const { tokenId } = tokens.authenticate(token, 'x'); let sends = 0; while (!tokens.sendAllowed(tokenId)) sends++;
  assert.equal(sends, RATE.sendsPerToken);
});

test('over HTTP the limit answers 429 with Retry-After, and raw HTTP/1.1 examples work as documented', async t => {
  const { app } = await boot(t);
  const { token } = await mint(app);
  const port = new URL(app.url).port;
  const raw = text => new Promise((resolve, reject) => {
    const socket = connect(Number(port), '127.0.0.1', () => socket.write(text)); let data = '';
    socket.on('data', chunk => { data += chunk; }); socket.on('end', () => resolve(data)); socket.on('error', reject);
  });
  const body = 'hello from a raw socket';
  const sent = await raw(`POST /api/chat/send HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nIdempotency-Key: raw-1\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  assert.match(sent, /^HTTP\/1\.1 200 OK\r\n/); assert.match(sent, /content-type: text\/plain; charset=utf-8/i); assert.match(sent, /\r\n\r\nok\nduplicate 0\nid \d+\n$/); assert.match(sent, /content-length: 20\r\n/i); assert.ok(!/transfer-encoding/i.test(sent));
  const got = await raw(`GET /api/chat/messages?after=0 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${token}\r\nConnection: close\r\n\r\n`);
  assert.match(got, /\r\n\r\nok\ncursor [0-9a-f]{8}-\d+\nmore 0\ncount 1\nmsg \d+ you \d+ 23 0\nhello from a raw socket\n$/);
  let last;
  for (let index = 0; index < 130 && !last; index++) { const response = await chat(app, '/api/chat/messages', { token }); if (response.status === 429) last = response; }
  assert.ok(last, 'the per-token request limit applies'); assert.equal(last.text, 'error RATE_LIMITED\n'); assert.ok(Number(last.headers.get('retry-after')) >= 1);
});

test('the token never appears in URLs or logs', async t => {
  const logged = [];
  for (const name of ['log', 'error', 'warn', 'info']) { const original = console[name]; console[name] = (...args) => { logged.push(args.map(String).join(' ')); }; t.after(() => { console[name] = original; }); }
  const { app, dataDir } = await boot(t);
  const { token } = await mint(app);
  await chat(app, '/api/chat/send', { method: 'POST', token, key: 'k', body: 'secret chat' });
  await chat(app, '/api/chat/messages?after=0', { token }); await chat(app, '/api/chat/messages', { token: 'cc_chat_' + 'C'.repeat(43) });
  assert.ok(!logged.join('\n').includes(token));
  assert.ok(!logged.join('\n').includes('C'.repeat(43)));
  const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
  for (const file of walk(dataDir)) assert.ok(!readFileSync(file).includes(token), `${file} holds the token`);
  assert.ok(!readFileSync(new URL('../src/chat-api.mjs', import.meta.url), 'utf8').includes('console.'));
});

test('Connectors lists the chat card only where tokens are wired, and cannot switch it like a toggle', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-card-')), store = new BootstrapStore(dir, ROOT);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = randomUUID();
  assert.ok(!new Connectors({ store }).list(owner).connectors.some(item => item.id === 'chat'));
  const connectors = new Connectors({ store, chatTokens: new ChatTokens({ store }) });
  assert.equal(connectors.list(owner).connectors.find(item => item.id === 'chat').state, 'not_connected');
  assert.throws(() => connectors.set(owner, 'chat', false));
});

// ---- Round 2 (#118) ----
function bareConversations(t, options = {}, turn = async () => ({ text: 'ok' })) {
  const dir = mkdtempSync(join(tmpdir(), 'chat-r2-')), store = new BootstrapStore(dir, ROOT);
  const conv = new Conversations({ store, flushMs: 1, runner: { turn }, ...options });
  t.after(async () => { await conv.shutdown(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { conv, store, owner: randomUUID() };
}
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a reply still being written is not delivered half done: the cursor waits for it, then the whole reply arrives', async t => {
  let event, release; const gate = new Promise(resolve => { release = resolve; });
  const { conv, store, owner } = bareConversations(t, { texting: true }, async (_id, input) => { event = input.onEvent; await gate; return { text: 'Hello there.\n\nSecond bubble.\n\nThird.' }; });
  const threadId = conv.ongoingThread(owner);
  await conv.handle(owner, { action: 'submit', requestId: 'r-1', threadId, text: 'hi' });
  let held;
  try {
    await tick(30);
    event({ type: 'delta', text: 'Hello there.\n\nSecond bub' }); await tick(30);
    let read = conv.clientRead(owner, 0);
    assert.ok(store.db.prepare("SELECT 1 FROM conv_messages WHERE role='assistant' AND text<>''").get(), 'the partial reply is saved while it is written');
    assert.deepEqual(read.messages.map(item => item.text), ['hi'], 'the partial reply is not handed out');
    held = read.cursor;
    // A newer message after the running reply does not release it.
    conv.clientSend(owner, 'k2', 'are you there');
    read = conv.clientRead(owner, held);
    assert.deepEqual(read.messages, []); assert.equal(read.cursor, held);
    assert.equal(conv.clientRead(owner, 'now').cursor, held, '"now" does not skip the running reply either');
  } finally { release(); }
  await conv.idle();
  const read = conv.clientRead(owner, held);
  const texts = read.messages.map(item => item.text);
  assert.ok(texts.some(text => text.includes('Third.')), texts.join('|'));
  assert.ok(texts.includes('are you there'));
});

test('a reply that starts empty (a file attached first) holds the cursor; a failed or stopped turn does not hold it forever', async t => {
  const { conv, store, owner } = bareConversations(t);
  const thread = conv.ongoingThread(owner), db = store.db; let clock = Date.now();
  const user = (id, text) => db.prepare('INSERT INTO conv_messages(id,thread_id,role,text,created_at) VALUES(?,?,?,?,?)').run(id, thread, 'user', text, clock++);
  const reply = (id, request, text) => { db.prepare('INSERT INTO conv_messages(id,thread_id,role,text,request_id,created_at) VALUES(?,?,?,?,?,?)').run(id, thread, 'assistant', text, request, clock++);
    db.prepare("INSERT INTO conv_turns(thread_id,request_id,companion_id,user_message_id,assistant_message_id,state,created_at,updated_at) VALUES(?,?,?,?,?,'running',?,?)").run(thread, request, owner, 'u-' + request, id, clock, clock); };
  user('u-a', 'look at this'); reply('a-a', 'a', ''); user('u-later', 'later message');
  let read = conv.clientRead(owner, 0);
  assert.deepEqual(read.messages.map(item => item.text), ['look at this']); const held = read.cursor;
  assert.deepEqual(conv.clientRead(owner, held).messages, [], 'the later message waits behind the empty running reply');
  for (const state of ['error', 'cancelled']) {
    db.prepare('UPDATE conv_turns SET state=? WHERE request_id=?').run(state, 'a');
    read = conv.clientRead(owner, held);
    assert.deepEqual(read.messages.map(item => item.text), ['later message'], state + ' releases the cursor');
    db.prepare("UPDATE conv_turns SET state='running' WHERE request_id='a'").run();
  }
  // A turn that never ends (process gone) is released after the hold limit.
  assert.deepEqual(conv.clientRead(owner, held, { holdMs: 1 }).messages.map(item => item.text), ['later message']);
});

test('after the main chat is deleted an old cursor reads the new conversation from its start', async t => {
  const { conv, owner } = bareConversations(t);
  const first = conv.ongoingThread(owner);
  for (const n of [1, 2, 3]) conv.clientSend(owner, 'k' + n, 'old ' + n);
  const old = conv.clientRead(owner, 0).cursor;
  await conv.handle(owner, { action: 'deleteThread', requestId: 'del-1', threadId: first });
  assert.notEqual(conv.ongoingThread(owner), first);
  for (const n of [1, 2, 3, 4]) conv.clientSend(owner, 'n' + n, 'new ' + n);
  assert.deepEqual(conv.clientRead(owner, old).messages.map(item => item.text), ['new 1', 'new 2', 'new 3', 'new 4'], 'nothing skipped');
});

test('a revoked token cannot post even if it was revoked while the body was arriving', async t => {
  const { app } = await boot(t); const { token, id } = await mint(app);
  const body = 'late message';
  const status = await new Promise(resolve => {
    const socket = connect(new URL(app.url).port, '127.0.0.1');
    let out = ''; socket.on('data', chunk => { out += chunk; if (/\r\n\r\n/.test(out)) { resolve(out.split(' ')[1]); socket.destroy(); } });
    socket.write(`POST /api/chat/send HTTP/1.1\r\nHost: 127.0.0.1:${new URL(app.url).port}\r\nAuthorization: Bearer ${token}\r\nIdempotency-Key: late-1\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`);
    setTimeout(async () => { await companion(app, { action: 'chatTokenRevoke', id }); socket.write(body); }, 100);
  });
  assert.equal(status, '401');
  await mint(app, A, 'second');
  const again = await companion(app, { action: 'snapshot' }).catch(() => null); void again;
  const snapshot = await fetch(app.url + '/api/conversation', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json', Cookie: cookie(A) }, body: JSON.stringify({ action: 'snapshot' }) });
  assert.ok(!(await snapshot.json()).messages.some(message => message.text === body), 'nothing was posted');
});

test('an owner removed from the pilot list is refused on the next request', async t => {
  const pilot = [PA, PB];
  const { app } = await boot(t, { pilotSubjects: pilot });
  const { token } = await mint(app, A);
  assert.equal((await chat(app, '/api/chat/messages', { token })).status, 200);
  pilot.splice(0, 1);
  assert.equal((await chat(app, '/api/chat/messages', { token })).status, 401);
  assert.equal((await chat(app, '/api/chat/send', { method: 'POST', token, key: 'x-1', body: 'hi' })).status, 401);
});

test('bad requests from a shared address do not lock out valid tokens', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-shared-')), store = new BootstrapStore(dir, ROOT);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const tokens = new ChatTokens({ store, now: () => 1_000_000 }), owner = randomUUID(), { token } = tokens.create(owner, 'c');
  for (let index = 0; index < RATE.failuresPerSource * 2; index++) tokens.authenticate('cc_chat_' + 'B'.repeat(43), 'proxy');
  assert.equal(tokens.authenticate('cc_chat_' + 'B'.repeat(43), 'proxy').refused, 'RATE_LIMITED', 'bad tokens are still held off');
  assert.equal(tokens.authenticate(token, 'proxy').companionId, owner, 'a valid token from the same address still works');
});

test('last=n starts at the newest n returnable messages; more and the cursor continue exactly, over 10,000 messages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-last-')), store = new BootstrapStore(dir, ROOT);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = randomUUID(); let clock = 1_700_000_000_000;
  const conv = new Conversations({ store, now: () => clock++, flushMs: 1, runner: { turn: async () => ({ text: 'ok' }) } });
  t.after(() => conv.shutdown());
  const thread = conv.ongoingThread(owner), db = store.db;
  assert.deepEqual(conv.clientRead(owner, 'now', { last: 5 }).messages, [], 'empty conversation');
  const empty = conv.clientRead(owner, 0, { last: 5 }); assert.equal(empty.more, false); assert.equal(empty.messages.length, 0);
  const insert = db.prepare('INSERT INTO conv_messages(id,thread_id,role,text,created_at) VALUES(?,?,?,?,?)');
  db.exec('BEGIN');
  for (let index = 1; index <= 3; index++) insert.run(randomUUID(), thread, 'user', 'few' + index, clock++);
  db.exec('COMMIT');
  assert.deepEqual(conv.clientRead(owner, 0, { last: 10 }).messages.map(m => m.text), ['few1', 'few2', 'few3'], 'fewer than n');
  db.exec('BEGIN');
  for (let index = 4; index <= 10000; index++) {
    insert.run(randomUUID(), thread, index % 7 === 0 ? 'peer' : index % 11 === 0 ? 'assistant' : 'user', index % 11 === 0 && index % 7 ? '' : 'm' + index, clock++);
  }
  db.exec('COMMIT');
  const expected = db.prepare("SELECT text FROM conv_messages WHERE thread_id=? AND role IN ('user','assistant') AND text<>'' ORDER BY rowid DESC LIMIT 100").all(thread).map(r => r.text).reverse();
  const started = process.hrtime.bigint();
  const first = conv.clientRead(owner, 0, { last: 100 });
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 500, 'one read is fast');
  const got = [...first.messages]; let page = first, guard = 0;
  assert.equal(first.more, true); assert.equal(first.messages.length, 20);
  while (page.more && guard++ < 20) { page = conv.clientRead(owner, page.cursor); got.push(...page.messages); }
  assert.deepEqual(got.map(m => m.text), expected, 'exactly the newest 100, once each');
  assert.equal(page.cursor, conv.clientRead(owner, 'now').cursor);
  conv.clientSend(owner, 'k-new', 'newer');
  assert.deepEqual(conv.clientRead(owner, page.cursor).messages.map(m => m.text), ['newer']);
  assert.deepEqual(conv.clientRead(owner, 0, { last: 1 }).messages.map(m => m.text), ['newer']);
});

test('last=n: query plans use an index (no sort, no scan), blank rows are skipped, work does not grow with length', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-plan-')), store = new BootstrapStore(dir, ROOT);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const owner = randomUUID(); let clock = 1_700_000_000_000;
  const conv = new Conversations({ store, now: () => clock++, flushMs: 1, runner: { turn: async () => ({ text: 'ok' }) } });
  t.after(() => conv.shutdown());
  const thread = conv.ongoingThread(owner), db = store.db;
  const insert = db.prepare('INSERT INTO conv_messages(id,thread_id,role,text,created_at) VALUES(?,?,?,?,?)');
  const fill = (texts, blanks) => { db.exec('BEGIN'); for (let i = 0; i < texts; i++) insert.run(randomUUID(), thread, i % 2 ? 'assistant' : 'user', 'x' + i, clock++);
    for (let i = 0; i < blanks; i++) insert.run(randomUUID(), thread, 'assistant', i % 2 ? '\n' : '', clock++); db.exec('COMMIT'); };
  // Best of 5 rounds: a busy machine slows single rounds, but a scan makes every round slow.
  const time = fn => { let best = Infinity; for (let round = 0; round < 5; round++) { const start = process.hrtime.bigint(); for (let i = 0; i < 20; i++) fn(); best = Math.min(best, Number(process.hrtime.bigint() - start) / 20e6); } return best; };
  fill(50, 200);
  const small = time(() => conv.clientRead(owner, 0, { last: 20 }));
  // The plans of the four queries of one read.
  const plans = {
    latest: 'SELECT COALESCE(MAX(rowid),0) AS r FROM conv_messages WHERE thread_id=?',
    open: OPEN_REPLY_SQL,
    back: `SELECT rowid AS r, role, text FROM conv_messages WHERE thread_id=? AND rowid<? AND ${CHAT_ROW} ORDER BY rowid DESC LIMIT 50`,
    forward: `SELECT rowid AS r, role, text, created_at FROM conv_messages WHERE thread_id=? AND rowid>? AND rowid<? AND ${CHAT_ROW} ORDER BY rowid LIMIT ?`
  };
  for (const [name, sql] of Object.entries(plans)) {
    const args = Array.from({ length: sql.split('?').length - 1 }, (_, i) => i === 0 ? thread : 1_000_000);
    const detail = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join(' | ');
    assert.ok(!/TEMP B-TREE/.test(detail), name + ' needs no temporary sort: ' + detail);
    if (name === 'open') assert.ok(/SEARCH t USING INDEX conv_turns_live/.test(detail), 'open-reply lookup uses the open-turns index: ' + detail);
    assert.ok(!/SCAN/.test(detail.replace(/SCAN (conv_messages|m|t) USING/g, 'USING')), name + ' does not scan: ' + detail);
    assert.ok(!/SCAN (conv_messages|m)(?! USING)/.test(detail.replace(/SCAN (conv_messages|m) USING/g, 'USING')), name + ' does not scan the table: ' + detail);
  }
  // The open-reply lookup: one turn per assistant message, none open (idle) and one open; short vs long conversation.
  const addTurns = from => { db.exec('BEGIN'); for (const row of db.prepare("SELECT id, rowid AS r FROM conv_messages WHERE thread_id=? AND role='assistant' AND rowid>?").all(thread, from))
    db.prepare("INSERT INTO conv_turns VALUES(?,?,?,?,?,'complete',NULL,1,1)").run(thread, 'rq' + row.r, owner, row.id, row.id); db.exec('COMMIT'); };
  addTurns(0);
  const openCost = () => { const q = db.prepare(OPEN_REPLY_SQL); return time(() => { for (let i = 0; i < 50; i++) q.get(thread, 0); }); };
  const idleSmall = openCost();
  // Many more messages, then thousands of blank rows (also newline-only) at the end.
  fill(12000, 8000);
  addTurns(250);
  const idleLarge = openCost();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM conv_turns').get().n > 5000, true);
  assert.ok(idleLarge < Math.max(idleSmall * 5, 25), `idle open-reply lookup does not grow: ${idleSmall.toFixed(3)} ms -> ${idleLarge.toFixed(3)} ms`);
  // One open reply in the long conversation: found at once, and the cursor never passes it.
  const lastReply = db.prepare("SELECT id, rowid AS r FROM conv_messages WHERE thread_id=? AND role='assistant' AND rowid>250 AND text<>'' ORDER BY rowid DESC LIMIT 1").get(thread);
  db.prepare("UPDATE conv_turns SET state='running' WHERE assistant_message_id=?").run(lastReply.id);
  assert.equal(db.prepare(OPEN_REPLY_SQL).get(thread, 0).r, lastReply.r);
  assert.ok(openCost() < Math.max(idleSmall * 5, 25), 'open reply: still no growth');
  assert.ok(Number(conv.clientRead(owner, 'now').cursor.split('-')[1]) < lastReply.r, 'cursor stays before the open reply');
  // Every way out of the open state removes the turn from the index (the lookup sees nothing).
  for (const state of ['complete', 'error', 'cancelled', 'merged']) {
    db.prepare("UPDATE conv_turns SET state=? WHERE assistant_message_id=?").run(state, lastReply.id);
    assert.equal(db.prepare(OPEN_REPLY_SQL).get(thread, 0).r, null, state);
    db.prepare("UPDATE conv_turns SET state='queued' WHERE assistant_message_id=?").run(lastReply.id);
    assert.equal(db.prepare(OPEN_REPLY_SQL).get(thread, 0).r, lastReply.r, 'queued is open');
  }
  db.prepare("UPDATE conv_turns SET state='complete' WHERE assistant_message_id=?").run(lastReply.id);
  const large = time(() => conv.clientRead(owner, 0, { last: 20 }));
  const page = conv.clientRead(owner, 0, { last: 20 });
  assert.equal(page.messages.length, 20); assert.equal(page.more, false, 'blank tail: nothing left to fetch');
  assert.equal(page.cursor, conv.clientRead(owner, 'now').cursor);
  assert.ok(large < Math.max(small * 5, 20), `time does not grow with length: ${small.toFixed(2)} ms -> ${large.toFixed(2)} ms`);
  // Text rows followed by thousands of blank rows: one read from the start passes them all.
  const read = conv.clientRead(owner, 0, { last: 100 });
  let got = read.messages.length, step = read, reads = 1;
  while (step.more && reads < 10) { step = conv.clientRead(owner, step.cursor); got += step.messages.length; reads++; }
  assert.equal(got, 100); assert.ok(reads <= 6);
  // A long blank tail after a few text messages: one read from the start passes all of it (no 429 from many reads).
  db.exec('DELETE FROM conv_messages WHERE rowid>50'); fill(0, 7950);
  const tail = conv.clientRead(owner, 0, { last: 20 });
  assert.equal(tail.more, false); assert.equal(tail.messages.length, 20);
  assert.equal(tail.cursor, conv.clientRead(owner, 'now').cursor);
  let walk = conv.clientRead(owner, 0), walked = 1;
  while (walk.more && walked < 10) { walk = conv.clientRead(owner, walk.cursor); walked++; }
  assert.equal(walk.more, false); assert.equal(walked, 3, '50 messages, 20 per read, blank tail passed in the last read');
});

test('last=n holds back a running reply and the cursor stays before it', async t => {
  let event, release; const gate = new Promise(resolve => { release = resolve; });
  const { conv, owner } = bareConversations(t, { texting: true }, async (_id, input) => { event = input.onEvent; await gate; return { text: 'Done reply.' }; });
  const threadId = conv.ongoingThread(owner);
  await conv.handle(owner, { action: 'submit', requestId: 'r-1', threadId, text: 'hi' });
  try {
    await tick(30); event({ type: 'delta', text: 'half writt' }); await tick(30);
    const read = conv.clientRead(owner, 0, { last: 5 });
    assert.deepEqual(read.messages.map(m => m.text), ['hi']);
    assert.equal(read.cursor, conv.clientRead(owner, 0).cursor);
  } finally { release(); }
});

test('?last= is validated over HTTP and works with the documented format', async t => {
  const { app } = await boot(t);
  const { token } = await mint(app);
  for (const query of ['last=0', 'last=101', 'last=-1', 'last=1.5', 'last=abc', 'last=', 'last=05', 'last=1&last=2', 'last=5&after=0', 'last=5&after=now', 'last=5&x=1'])
    assert.equal((await chat(app, '/api/chat/messages?' + query, { token })).status, 400, query);
  for (const query of ['last=1', 'last=100']) {
    const answer = await chat(app, '/api/chat/messages?' + query, { token });
    assert.equal(answer.status, 200, query); assert.equal(parseRead(answer.text).messages.length, 0);
  }
  await chat(app, '/api/chat/send', { method: 'POST', token, key: 'a1', body: 'one' });
  const answer = parseRead((await chat(app, '/api/chat/messages?last=1', { token })).text);
  assert.deepEqual(answer.messages.map(m => m.text), ['one']);
});
