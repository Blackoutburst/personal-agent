import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Room, roomOperation, checkRoom, ROOM_LIMITS } from '../src/room.mjs';
import { schedulerOperation } from '../src/scheduler-http.mjs';
import { createCompanionHttp } from '../src/companion-http.mjs';
import { wakeToolFilter } from '../src/conversations.mjs';
import { narrowToolPolicy, CLAUDE_FILE_TOOLS } from '../src/tool-policy.mjs';
import { readFileSync } from 'node:fs';

const make = () => ({ room: new Room({ store: { db: new DatabaseSync(':memory:') } }), A: randomUUID(), B: randomUUID() });
const drawing = [{ type: 'circle', cx: 0, cy: -10, r: 12, fill: '#ff0000' }];
const item = (extra = {}) => ({ name: 'Kite', x: 100, y: 100, because: 'We flew one on Sunday', drawing, ...extra });
const add = (room, id, extra) => room.update(id, { expectedVersion: room.get(id).version, changes: [{ op: 'add', item: item(extra) }] });
const refused = (fn, field) => assert.throws(fn, error => error.code === 'ROOM_INVALID' && error.message.includes(field), field);

test('a new owner starts with a desk, a lamp and one plant, and the document is valid', () => {
  const { room, A } = make(), value = room.get(A);
  assert.deepEqual(value.items.map(i => i.id), ['desk', 'lamp', 'plant']);
  assert.equal(value.version, 1);
  assert.deepEqual(checkRoom(value), value);
});

test('room_update adds, changes, moves, removes and sets; the version goes up once per update', () => {
  const { room, A } = make();
  const first = add(room, A);
  assert.equal(first.applied, true); assert.equal(first.version, 2);
  const id = first.room.items.at(-1).id;
  assert.equal(first.room.items.at(-1).scale, 1);
  const second = room.update(A, { expectedVersion: 2, changes: [
    { op: 'change', id, name: 'Red kite', because: 'It was windy' }, { op: 'move', id, x: 10, y: 20, scale: 2 },
    { op: 'remove', id: 'desk' }, { op: 'set', wall: '#112233', lamp: 'on' }, { op: 'add', item: item({ name: 'Back' }), layer: 'back' }] });
  assert.equal(second.version, 3);
  const r = second.room, kite = r.items.find(i => i.id === id);
  assert.deepEqual([kite.name, kite.x, kite.y, kite.scale, kite.because], ['Red kite', 10, 20, 2, 'It was windy']);
  assert.equal(r.wall, '#112233'); assert.equal(r.lamp, 'on'); assert.equal(r.floor, '#b08968');
  assert.equal(r.items.some(i => i.id === 'desk'), false); assert.equal(r.items[0].name, 'Back');
});

test('an old expectedVersion changes nothing and returns the current version', () => {
  const { room, A } = make();
  add(room, A);
  const before = JSON.stringify(room.get(A));
  const stale = room.update(A, { expectedVersion: 1, changes: [{ op: 'set', wall: '#000000' }] });
  assert.equal(stale.applied, false); assert.equal(stale.reason, 'VERSION_CONFLICT'); assert.equal(stale.version, 2);
  assert.equal(JSON.stringify(room.get(A)), before);
});

test('an update applies completely or not at all', () => {
  const { room, A } = make(), before = JSON.stringify(room.get(A));
  refused(() => room.update(A, { expectedVersion: 1, changes: [{ op: 'set', wall: '#abcdef' }, { op: 'add', item: item({ because: '<b>x</b>' }) }] }), 'changes[1].item.because');
  refused(() => room.update(A, { expectedVersion: 1, changes: [{ op: 'remove', id: 'desk' }, { op: 'remove', id: 'nothing' }] }), 'changes[1].id');
  assert.equal(JSON.stringify(room.get(A)), before);
});

test('values are checked and the reason names the bad field', () => {
  const { room, A } = make();
  const tryItem = extra => () => add(room, A, extra);
  refused(tryItem({ colour: 'red' }), 'colour');
  refused(tryItem({ x: 401 }), 'x'); refused(tryItem({ y: -1 }), 'y'); refused(tryItem({ x: Infinity }), 'x'); refused(tryItem({ x: NaN }), 'x'); refused(tryItem({ x: '5' }), 'x');
  refused(tryItem({ scale: 9 }), 'scale'); refused(tryItem({ scale: 0 }), 'scale');
  refused(tryItem({ name: '' }), 'name'); refused(tryItem({ name: 'x'.repeat(41) }), 'name'); refused(tryItem({ name: '<script>' }), 'name');
  refused(tryItem({ because: 'x'.repeat(121) }), 'because'); refused(tryItem({ because: 'a\nb' }), 'because');
  const shapeWith = shape => tryItem({ drawing: [shape] });
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, fill: 'red' }), 'fill');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, fill: '#fff' }), 'fill');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, stroke: 'url(#x)' }), 'stroke');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, onclick: 'x' }), 'onclick');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 500 }), 'r');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, opacity: 2 }), 'opacity');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, rotation: 999 }), 'rotation');
  refused(shapeWith({ type: 'circle', cx: 0, cy: 0, r: 5, strokeWidth: -1 }), 'strokeWidth');
  refused(shapeWith({ type: 'script', src: 'x' }), 'type');
  refused(shapeWith({ type: 'path', d: 'M 0 0 L 10 10 <script>' }), 'd');
  refused(shapeWith({ type: 'path', d: 'L 0 0' }), 'd');
  refused(shapeWith({ type: 'path', d: 'M 0 0 url(x)' }), 'd');
  refused(shapeWith({ type: 'text', x: 0, y: 0, text: '<b>' }), 'text');
  refused(shapeWith({ type: 'text', x: 0, y: 0, text: 'x'.repeat(41) }), 'text');
  refused(tryItem({ drawing: [] }), 'drawing');
  refused(() => room.update(A, { expectedVersion: 1, changes: [{ op: 'explode' }] }), 'op');
  refused(() => room.update(A, { expectedVersion: 1, changes: [{ op: 'set', lamp: 'blue' }] }), 'lamp');
  refused(() => room.update(A, { expectedVersion: 1, changes: [{ op: 'set', wall: 'blue' }] }), 'wall');
  refused(() => room.update(A, { expectedVersion: 1, changes: [{ op: 'set' }] }), 'changes[0]');
  refused(() => room.update(A, { expectedVersion: 1, extra: 1, changes: [{ op: 'set', lamp: 'on' }] }), 'extra');
  const message = (() => { try { add(room, A, { 'x<y': 1 }); } catch (error) { return error.message; } })();
  assert.match(message, /unknown field/); assert.ok(!message.includes('<'));
  assert.equal(room.get(A).version, 1);
  // Valid extremes still pass, including path letters and numbers.
  const ok = add(room, A, { drawing: [{ type: 'path', d: 'M 0 0 C 10 10, 20 -20, 30.5 5 Z', fill: 'none', stroke: '#00FF00', rotation: -360 }] });
  assert.equal(ok.applied, true); assert.equal(ok.room.items.at(-1).drawing[0].stroke, '#00ff00');
});

test('limits: 40 items, 60 shapes per item, 64 KB per room', () => {
  const { room, A } = make();
  refused(() => add(room, A, { drawing: Array.from({ length: 61 }, () => drawing[0]) }), 'drawing');
  assert.equal(add(room, A, { drawing: Array.from({ length: 60 }, () => drawing[0]) }).applied, true);
  let version = 2;
  for (let i = 0; i < 36; i++) { assert.equal(add(room, A, { name: 'n' + i }).applied, true); version++; }
  assert.equal(room.get(A).items.length, 40);
  refused(() => add(room, A), 'full');
  // 64 KB: 40 items of 60 long paths is far beyond it.
  const big = Array.from({ length: 60 }, () => ({ type: 'path', d: 'M ' + '1 2 L '.repeat(160) + '3 4' }));
  const other = make();
  let failure;
  for (let i = 0; i < 40 && !failure; i++) { try { add(other.room, other.A, { drawing: big }); } catch (error) { failure = error; } }
  assert.match(failure.message, /64 KB|full/);
  assert.ok(Buffer.byteLength(JSON.stringify(other.room.get(other.A))) <= ROOM_LIMITS.bytes);
});

test('two owners each read and change only their own room', () => {
  const { room, A, B } = make();
  add(room, A, { name: 'Only A' });
  room.update(A, { expectedVersion: 2, changes: [{ op: 'set', wall: '#010203' }] });
  const b = room.get(B);
  assert.equal(b.version, 1); assert.equal(b.wall, '#e8dcc8'); assert.equal(b.items.some(i => i.name === 'Only A'), false);
  room.update(B, { expectedVersion: 1, changes: [{ op: 'remove', id: 'plant' }] });
  assert.equal(room.get(A).items.some(i => i.id === 'plant'), true);
  assert.equal(room.get(A).wall, '#010203');
  // An id from A's room means nothing in B's.
  const aId = room.get(A).items.at(-1).id;
  refused(() => room.update(B, { expectedVersion: 2, changes: [{ op: 'remove', id: aId }] }), 'changes[0].id');
});

test('the scheduler path serves the companion tools and the owner page cannot change the room', async () => {
  const { room, A } = make();
  const call = (payload, options = {}) => schedulerOperation(null, A, payload, { room, ...options });
  assert.equal((await call({ action: 'roomGet' })).body.version, 1);
  const done = await call({ action: 'roomUpdate', input: { expectedVersion: 1, changes: [{ op: 'set', lamp: 'off' }] } });
  assert.equal(done.status, 200); assert.equal(done.body.room.lamp, 'off');
  const refusedNow = await call({ action: 'roomUpdate', input: { expectedVersion: 2, changes: [{ op: 'set', wall: 'nope' }] } });
  assert.equal(refusedNow.status, 400); assert.match(refusedNow.body.error.message, /wall/);
  assert.equal((await call({ action: 'roomUpdate', input: { expectedVersion: 2, changes: [{ op: 'set', lamp: 'on' }] } }, { allowSettings: true })).status, 503);
  assert.equal(roomOperation(null, A, { action: 'roomGet' }).status, 503);
});

test('the HTTP "room" action returns the signed-in owner\'s room, read-only', async () => {
  const { room, A, B } = make();
  const as = id => createCompanionHttp({ room, profiles: { get: () => ({}) }, workspaceFor: () => null, runtimeStatus: async () => ({}),
    access: { read: async request => ({ value: request }), authorize: async () => ({ companionId: id }) } });
  add(room, A, { name: 'Only A' });
  const mine = await as(A)({ action: 'room' });
  assert.equal(mine.status, 200); assert.equal(mine.body.version, 2);
  assert.equal((await as(B)({ action: 'room' })).body.version, 1);
  assert.equal((await as(A)({ action: 'room', changes: [] })).status, 400);
  assert.equal(room.get(A).version, 2);
});

const R = ['mcp__scheduler__room_get', 'mcp__scheduler__room_update'];
test('room tools are offered on the companion\'s own wakes only, never contact, other wakes, groups, Minecraft or the token API', () => {
  for (const kind of ['proactive', 'followup', 'heartbeat']) for (const name of R) assert.equal(wakeToolFilter(kind)(name), true, `${kind} ${name}`);
  for (const kind of ['contact', 'reminder', 'watch', 'board', 'calendar', 'connector', 'mail']) {
    for (const name of R) assert.equal(wakeToolFilter(kind)(name), false, `${kind} ${name}`);
  }
  // Minecraft turns offer file tools only.
  const policy = { tools: ['Read'], board: null };
  const servers = [{ name: 'scheduler', command: process.execPath, args: [], env: {}, allowedTools: ['room_get', 'room_update', 'list_calendar'] }];
  const names = narrowToolPolicy(policy, undefined, servers, name => CLAUDE_FILE_TOOLS.includes(name)).mcpServers.flatMap(s => s.allowedTools);
  assert.deepEqual(names, []);
  // Group chats filter them out explicitly; the chat-only token API has no tool or room path at all.
  assert.match(readFileSync(new URL('../src/group-chat.mjs', import.meta.url), 'utf8'), /!ROOM_TOOLS\.includes\(name\)/);
  assert.doesNotMatch(readFileSync(new URL('../src/chat-api.mjs', import.meta.url), 'utf8'), /room/i);
});

test('the MCP server and the allowed tools list both know the room tools', async () => {
  const { runSchedulerMcp } = await import('../src/scheduler-mcp.mjs');
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough(), output = new PassThrough(), sent = [];
  const fetchImpl = async (url, options) => { sent.push(JSON.parse(options.body)); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }); };
  const run = runSchedulerMcp({ input, output, endpoint: 'http://127.0.0.1:1/internal/scheduler', token: 'a'.repeat(64), fetchImpl });
  const lines = []; output.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean).map(JSON.parse)));
  const send = message => input.write(JSON.stringify(message) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'room_get', arguments: {} } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'room_update', arguments: { expectedVersion: 1, changes: [{ op: 'set', lamp: 'on' }] } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'room_update', arguments: { expectedVersion: 1 } } });
  await new Promise(resolve => setTimeout(resolve, 200));
  input.end(); await run;
  assert.ok(lines.find(l => l.id === 2).result.tools.some(t => t.name === 'room_get') );
  assert.deepEqual(sent.map(s => s.action), ['roomGet', 'roomUpdate']);
  assert.ok(lines.find(l => l.id === 5).error);
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.match(server, /'room_get', 'room_update'/);
});
