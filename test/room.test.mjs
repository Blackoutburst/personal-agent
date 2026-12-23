import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Room, roomOperation, checkRoom, ROOM_LIMITS, ROOM_WINDOW, ROOM_FLOOR_Y, ROOM_COMPANION_X } from '../src/room.mjs';
import { schedulerOperation } from '../src/scheduler-http.mjs';
import { createCompanionHttp } from '../src/companion-http.mjs';
import { Conversations, wakeToolFilter } from '../src/conversations.mjs';
import { GroupChat } from '../src/group-chat.mjs';
import { BootstrapStore } from '../src/store.mjs';
import { principalKey } from '../src/provisioning.mjs';
import { startServer } from '../server.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { narrowToolPolicy, CLAUDE_FILE_TOOLS } from '../src/tool-policy.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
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
  assert.equal(first.room, undefined, 'an applied update does not return the room');
  const id = room.get(A).items.at(-1).id;
  assert.deepEqual(first.ids, [id]);
  assert.equal(room.get(A).items.at(-1).scale, 1);
  const second = room.update(A, { expectedVersion: 2, changes: [
    { op: 'change', id, name: 'Red kite', because: 'It was windy' }, { op: 'move', id, x: 10, y: 20, scale: 2 },
    { op: 'remove', id: 'desk' }, { op: 'set', wall: '#112233', lamp: 'on' }, { op: 'add', item: item({ name: 'Back' }), layer: 'back' }] });
  assert.equal(second.version, 3);
  assert.ok(second.ids.includes(id) && second.ids.includes('desk') && second.ids.length === 3);
  const r = room.get(A), kite = r.items.find(i => i.id === id);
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
  assert.equal(JSON.stringify(stale.room), before, 'a conflict returns the current room');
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
  assert.equal(ok.applied, true); assert.equal(room.get(A).items.at(-1).drawing[0].stroke, '#00ff00');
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
  assert.equal(done.status, 200); assert.equal(done.body.applied, true); assert.equal((await call({ action: 'roomGet' })).body.lamp, 'off');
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


test('shape type must be an own string; odd types are refused with a reason, never a crash', () => {
  const { room, A } = make();
  const withType = type => () => add(room, A, { drawing: [{ type, x: 0, y: 0, w: 1, h: 1 }] });
  for (const type of [['rect'], 'constructor', '__proto__', 'toString', 'hasOwnProperty', 5, null, { toString: 'rect' }, undefined]) refused(withType(type), 'type');
  assert.equal(room.get(A).version, 1);
});

test('paths are parsed: leading M, the right number of numbers per command, bounded numbers', () => {
  const { room, A } = make();
  const path = d => () => add(room, A, { drawing: [{ type: 'path', d }] });
  for (const d of ['M 0 0 L 10 10', 'M0 0L10 10Z', 'M 0,0 h 10 v 10 z', 'M 0 0 C 1 2 3 4 5 6 7 8 9 10 11 12', 'M 0 0 Q 1 2 3 4 T 5 6', 'M 0 0 A 5 5 30 0 1 10 10', 'M 1.5.5', 'M 0 0 L 1 1 2 2']) {
    assert.doesNotThrow(path(d), d);
  }
  for (const d of ['', 'L 0 0', 'm 0 0', 'M', 'M 0', 'M 0 0 L 1', 'M 0 0 C 1 2 3 4 5', 'M 0 0 L 1 1 2', 'M 0 0 A 5 5 0 2 1 10 10', 'M 0 0 A -5 5 0 0 1 10 10',
    'M 0 0 L 401 0', 'M 0 0 L -401 0', 'M 0 0 L 1e2 0', 'M 0 0 L 1 1 Z 5 5', 'M 0 0 Z Z L', 'M 0 0 X 1 1', 'M 0 0 L 1 1 url(x)', 'M 0 0 L 99999999999999999 0', 'M 0 0 L -- 1',
    'M 0 0 H', 'M 0 0 L 1 1 L', 'M 0 0 ' + 'L 1 1 '.repeat(200)]) {
    refused(path(d), 'drawing[0].d');
  }
  assert.match((() => { try { path('M 0 0 L 1')(); } catch (error) { return error.message; } })(), /L needs 2 numbers/);
});

test('names, because lines and text refuse hidden characters and empty-looking text, but allow the straight apostrophe', () => {
  const { room, A } = make();
  const hidden = ['\u0000', '\u0007', '\u200b', '\u200d', '\ufeff', '\u2060', '\u202e', '\u2066', '\u200f', '\u061c', '\u2028', '\u2029', '\u00ad', '\u{e0041}', '\u{e0001}', '\ue000'];
  for (const char of hidden) {
    refused(() => add(room, A, { name: 'a' + char + 'b' }), 'name');
    refused(() => add(room, A, { because: 'a' + char + 'b' }), 'because');
    refused(() => add(room, A, { drawing: [{ type: 'text', x: 0, y: 0, text: 'a' + char + 'b' }] }), 'text');
  }
  for (const empty of ['\u200b', '\u3000', '   ', '\u00a0\u2003', '\u200b\u200b']) refused(() => add(room, A, { name: empty }), 'name');
  const ok = add(room, A, { name: "Mia's kite", because: "It's what we flew on Sunday", drawing: [{ type: 'text', x: 0, y: 0, text: "don't" }] });
  assert.equal(ok.applied, true);
  assert.equal(room.get(A).items.at(-1).name, "Mia's kite");
});

test('one detailed item fits in one call; an oversized call is refused naming its size and the limit', () => {
  const { room, A } = make();
  const detailed = Array.from({ length: 60 }, () => ({ type: 'path', d: 'M ' + '1.25 2.5 L '.repeat(80) + '3 4', fill: '#112233', stroke: '#445566' }));
  const size = Buffer.byteLength(JSON.stringify({ expectedVersion: 1, changes: [{ op: 'add', item: item({ drawing: detailed }) }] }));
  assert.ok(size > 16384 && size < ROOM_LIMITS.updateBytes, `a detailed item is bigger than 16 KB (${size} bytes) and still fits`);
  assert.equal(add(room, A, { drawing: detailed }).applied, true);
  const over = { expectedVersion: 2, changes: Array.from({ length: 30 }, () => ({ op: 'add', item: item({ because: 'x'.repeat(120), drawing: detailed }) })) };
  const message = (() => { try { room.update(A, over); } catch (error) { return error.message; } })();
  assert.match(message, /input: is \d+ bytes; one room_update may carry at most 65536 bytes/);
  assert.equal(room.get(A).version, 2, 'nothing changed');
  // The room itself: its size and the limit are named.
  const other = make(); let failure;
  for (let i = 0; i < 40 && !failure; i++) { try { add(other.room, other.A, { drawing: detailed }); } catch (error) { failure = error; } }
  assert.match(failure.message, /room: would be \d+ bytes; the limit is 65536 bytes/);
});

test('an item can be moved forward or back in the order and keeps its id and addedAt', () => {
  const { room, A } = make();
  const before = room.get(A).items.find(i => i.id === 'lamp');
  const ids = () => room.get(A).items.map(i => i.id);
  assert.deepEqual(ids(), ['desk', 'lamp', 'plant']);
  const order = (id, to) => room.update(A, { expectedVersion: room.get(A).version, changes: [{ op: 'order', id, to }] });
  assert.deepEqual(order('desk', 'front').ids, ['desk']); assert.deepEqual(ids(), ['lamp', 'plant', 'desk']);
  order('desk', 'backward'); assert.deepEqual(ids(), ['lamp', 'desk', 'plant']);
  order('desk', 'back'); assert.deepEqual(ids(), ['desk', 'lamp', 'plant']);
  order('desk', 'forward'); assert.deepEqual(ids(), ['lamp', 'desk', 'plant']);
  order('plant', 'forward'); order('lamp', 'backward'); assert.deepEqual(ids(), ['lamp', 'desk', 'plant']);
  const lamp = room.get(A).items.find(i => i.id === 'lamp');
  assert.deepEqual(lamp, before);
  refused(() => order('lamp', 'sideways'), 'to'); refused(() => order('nothing', 'front'), 'id');
});

test('the light field and the fixed layout: the default lamp glows, nothing default covers the window or the companion', () => {
  const { room, A } = make(), value = room.get(A);
  assert.equal(value.items.find(i => i.id === 'lamp').light, true);
  assert.deepEqual(ROOM_WINDOW, { x: 40, y: 40, w: 110, h: 90 }); assert.equal(ROOM_FLOOR_Y, 210); assert.equal(ROOM_COMPANION_X, 200);
  // Bounding boxes in room space.
  for (const it of value.items) {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const sh of it.drawing) {
      const pts = sh.type === 'rect' ? [[sh.x, sh.y], [sh.x + sh.w, sh.y + sh.h]] : sh.type === 'ellipse' ? [[sh.cx - sh.rx, sh.cy - sh.ry], [sh.cx + sh.rx, sh.cy + sh.ry]]
        : [...sh.d.matchAll(/(-?\d+(?:\.\d+)?) (-?\d+(?:\.\d+)?)/g)].map(m => [Number(m[1]), Number(m[2])]);
      for (const [px, py] of pts) { x0 = Math.min(x0, px); x1 = Math.max(x1, px); y0 = Math.min(y0, py); y1 = Math.max(y1, py); }
    }
    const box = { x0: it.x + x0 * it.scale, x1: it.x + x1 * it.scale, y0: it.y + y0 * it.scale, y1: it.y + y1 * it.scale };
    const overlapsWindow = box.x0 < ROOM_WINDOW.x + ROOM_WINDOW.w && box.x1 > ROOM_WINDOW.x && box.y0 < ROOM_WINDOW.y + ROOM_WINDOW.h && box.y1 > ROOM_WINDOW.y;
    assert.equal(overlapsWindow, false, it.id + ' does not cover the window');
    assert.ok(box.x1 <= ROOM_COMPANION_X - 20 || box.x0 >= ROOM_COMPANION_X + 20, it.id + ' stays left or right of the companion');
    assert.ok(box.x0 >= 0 && box.x1 <= 400 && box.y0 >= 0 && box.y1 <= 300);
  }
  // light on add, change, and refused when not a boolean.
  const added = add(room, A, { light: true }), id = added.ids[0];
  assert.equal(room.get(A).items.find(i => i.id === id).light, true);
  room.update(A, { expectedVersion: 2, changes: [{ op: 'change', id, light: false }] });
  assert.equal('light' in room.get(A).items.find(i => i.id === id), false);
  refused(() => add(room, A, { light: 'yes' }), 'light');
});

// ---- who is offered the room tools: behaviour of the real turn code ----
const R = ['mcp__scheduler__room_get', 'mcp__scheduler__room_update'];
const offered = turn => R.map(name => !turn.toolFilter || turn.toolFilter(name));

test('the companion\'s own wakes are offered the room tools; contact and other wakes are not', () => {
  for (const kind of ['proactive', 'followup', 'heartbeat']) for (const name of R) assert.equal(wakeToolFilter(kind)(name), true, `${kind} ${name}`);
  for (const kind of ['contact', 'reminder', 'watch', 'board', 'calendar', 'connector', 'mail']) {
    for (const name of R) assert.equal(wakeToolFilter(kind)(name), false, `${kind} ${name}`);
  }
});

test('Minecraft turns (file tools only) keep no room tool', () => {
  const servers = [{ name: 'scheduler', command: process.execPath, args: [], env: {}, allowedTools: ['room_get', 'room_update', 'list_calendar'] }];
  const names = narrowToolPolicy({ tools: ['Read'], board: null }, undefined, servers, name => CLAUDE_FILE_TOOLS.includes(name)).mcpServers.flatMap(s => s.allowedTools);
  assert.deepEqual(names, []);
});

async function ownerFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-conv-')), store = new BootstrapStore(dir, ROOT), turns = [];
  const conv = new Conversations({ store, flushMs: 1, runner: { turn: async (_id, input) => { turns.push(input); return { text: 'ok' }; } } });
  t.after(async () => { await conv.shutdown(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { conv, turns, owner: randomUUID() };
}

test('owner chat is offered both room tools; a message from the token API (cl-) takes them away, alone or in a burst', async t => {
  const { conv, turns, owner } = await ownerFixture(t);
  const threadId = conv.ongoingThread(owner);
  await conv.handle(owner, { action: 'submit', requestId: 'app-1', threadId, text: 'hello from the app' }); await conv.idle();
  assert.deepEqual(offered(turns.at(-1)), [true, true], 'owner chat');
  conv.clientSend(owner, 'k1', 'hello from the token API'); await conv.idle();
  assert.deepEqual(offered(turns.at(-1)), [false, false], 'token API message');
  assert.equal(turns.at(-1).toolFilter('mcp__scheduler__list_schedules'), true, 'other tools are not touched');
  // A burst: the app message is folded together with a token-API one while a turn runs.
  let release; const gate = new Promise(resolve => { release = resolve; });
  const dir = mkdtempSync(join(tmpdir(), 'room-burst-')), store = new BootstrapStore(dir, ROOT), seen = [];
  const burst = new Conversations({ store, flushMs: 1, gatherMs: 0, runner: { turn: async (_id, input) => { seen.push(input); if (seen.length === 1) await gate; return { text: 'ok' }; } } });
  t.after(async () => { await burst.shutdown(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const thread = burst.ongoingThread(owner);
  await burst.handle(owner, { action: 'submit', requestId: 'app-a', threadId: thread, text: 'first' });
  await tick(30);
  await burst.handle(owner, { action: 'submit', requestId: 'app-b', threadId: thread, text: 'second' });
  burst.clientSend(owner, 'k9', 'third from the API');
  release(); await burst.idle();
  assert.ok(seen.length >= 2);
  assert.deepEqual(offered(seen[0]), [true, true], 'the first turn had only app text');
  const last = seen.at(-1);
  assert.ok(last.prompt.includes('third from the API'));
  assert.deepEqual(offered(last), [false, false], 'a turn whose burst has an API message');
});
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));

test('group chat turns are not offered the room tools, even for the owner\'s own companion', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'room-group-')), store = new BootstrapStore(dir, ROOT), turns = [];
  const labels = ['a', 'b'], ids = {};
  for (const label of labels) ids[label] = store.getOrInsert('companion-identity-v1', principalKey({ issuer: 'https://synthetic.invalid', subject: 'room-' + label }), { companionId: randomUUID() }).companionId;
  const labelOf = id => labels.find(label => ids[label] === id);
  const groups = new GroupChat({ store, now: () => Date.UTC(2026, 10, 4, 12), gatherMs: 0, random: () => 0.5,
    runner: { turn: async (id, input) => { turns.push({ who: labelOf(id), ...input }); return { text: 'ok', sessionId: 's' + labelOf(id) }; } },
    directory: () => labels.map(label => ({ label, companionId: ids[label] })),
    ownerProfile: id => ({ displayName: labelOf(id).toUpperCase(), photoVersion: null }),
    companionLook: id => ({ name: 'Co-' + labelOf(id), character: 'claude', color: 'peach', outfit: 'base' }),
    systemPrompt: () => 'persona', quiet: () => false, onMessage: () => {}, filesDir: join(dir, 'group-files') });
  t.after(async () => { await groups.shutdown(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const groupId = (await groups.handle(ids.a, { action: 'create', requestId: randomUUID(), members: ['b'] })).group.id;
  await groups.handle(ids.a, { action: 'post', groupId, requestId: randomUUID(), text: '@Co-a please furnish your room' });
  await groups.idle();
  const own = turns.find(turn => turn.who === 'a');
  assert.ok(own, 'her own owner asked, so her companion ran with chat tools');
  assert.equal(own.toolFilter('mcp__scheduler__create_schedule'), true, 'the owner\'s side-effect tools are on in this turn');
  for (const turn of turns) assert.deepEqual(R.map(name => turn.toolFilter(name)), [false, false], turn.who);
});

test('the HTTP room action serves the owner, and the token API has no room path', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'room-http-'));
  const PA = { issuer: 'https://synthetic.invalid', subject: 'room-owner-a' }, proof = 'A'.repeat(43);
  const app = await startServer({ dataDir, port: 0, mode: 'account', pilotSubjects: [PA], validateAccount: async value => value === proof ? PA : null });
  t.after(async () => { await app.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const cookie = { Cookie: `__Secure-blackout_session=${proof}`, Origin: app.url, 'Content-Type': 'application/json' };
  const room = await fetch(app.url + '/api/companion', { method: 'POST', headers: cookie, body: JSON.stringify({ action: 'room' }) });
  assert.equal(room.status, 200); const body = await room.json(); assert.equal(body.version, 1);
  assert.deepEqual(body.items.map(i => i.id), ['desk', 'lamp', 'plant']);
  // The chat-only token path knows no room action.
  const viaToken = await fetch(app.url + '/api/chat/send', { method: 'POST', headers: { Authorization: 'Bearer ' + 'x'.repeat(43), 'Content-Type': 'text/plain' }, body: '{"action":"room"}' });
  assert.notEqual(viaToken.status, 200);
});

test('the tool adapter carries a 64 KB room_update and states the limit; other tools keep theirs', async () => {
  const { runSchedulerMcp } = await import('../src/scheduler-mcp.mjs');
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough(), output = new PassThrough(), sent = [];
  const fetchImpl = async (url, options) => { sent.push({ action: JSON.parse(options.body).action, header: options.headers['X-Room-Update'], size: options.body.length }); return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } }); };
  const run = runSchedulerMcp({ input, output, endpoint: 'http://127.0.0.1:1/internal/scheduler', token: 'a'.repeat(64), fetchImpl });
  const lines = []; output.on('data', chunk => lines.push(...String(chunk).split('\n').filter(Boolean).map(JSON.parse)));
  const send = message => input.write(JSON.stringify(message) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const big = 'x'.repeat(65000);
  send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'room_update', arguments: { expectedVersion: 1, changes: [{ op: 'set', wall: '#000000', pad: big }] } } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'create_event', arguments: { requestId: 'r1', event: { title: big + 'x'.repeat(2000) } } } });
  send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'room_get', arguments: {} } });
  await new Promise(resolve => setTimeout(resolve, 300));
  input.end(); await run;
  const description = lines.find(l => l.id === 2).result.tools.find(t => t.name === 'room_update').description;
  assert.match(description, /64 KB \(65536 bytes\)/);
  assert.deepEqual(sent.map(x => [x.action, x.header]), [['roomUpdate', '1'], ['roomGet', undefined]], 'the big update goes through, the big other tool does not');
  assert.ok(sent[0].size > 65000);
  assert.ok(lines.some(l => l.error?.message === 'Request too large.'), 'another tool over 64 KB is refused');
});
