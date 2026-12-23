// The companion's room (#124, docs/ROOM.md): one JSON document per owner, furnished by the companion through its own tools
// (room_get, room_update) and read by the web client through the "room" action of /api/companion.
//
// Everything stored was checked here: the client only ever renders these values. A drawing is a list of simple shapes, never
// SVG text. An update applies completely or not at all, and an old expectedVersion changes nothing.
import { randomBytes } from 'node:crypto';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export const ROOM_LIMITS = Object.freeze({ width: 400, height: 300, items: 40, shapes: 60, bytes: 65536, updateBytes: 65536, changes: 30,
  name: 40, because: 120, text: 40, path: 1000, pathNumber: 400, scaleMin: 0.2, scaleMax: 4, coord: 200 });
// The fixed parts of the room (docs/ROOM.md). The web view draws the window and the floor from these; the companion herself
// stands around companionX and is drawn in front of every item.
export const ROOM_WINDOW = Object.freeze({ x: 40, y: 40, w: 110, h: 90 });
export const ROOM_FLOOR_Y = 210;
export const ROOM_COMPANION_X = 200;
export const ROOM_SIZE_BYTES = ROOM_LIMITS.updateBytes;
export const ROOM_TOOLS = Object.freeze(['mcp__scheduler__room_get', 'mcp__scheduler__room_update']);
const ID = /^[a-z0-9-]{1,40}$/;
const COLOUR = /^#[0-9a-fA-F]{6}$/;
// Plain words: no markup, double quotes, backticks, braces or backslashes (the straight apostrophe is fine), and no hidden
// characters: control (Cc), format (Cf: bidirectional marks, zero-width, soft hyphen, tag characters), private-use and
// unassigned characters, or line and paragraph separators.
const PLAIN = /^[^<>&"`{}\\]+$/u;
const HIDDEN = /[\p{C}\u2028\u2029]/u;
const VISIBLE = /[^\p{Z}\s]/u;
const LAMPS = ['on', 'off', 'auto'];

export class RoomError extends Error {
  constructor(code, message, status = 400) { super(message); this.name = 'RoomError'; this.code = code; this.status = status; }
}
const bad = (where, why) => { throw new RoomError('ROOM_INVALID', `${where}: ${why}`.slice(0, 190)); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
// A field name from the model, shown back only when it is harmless.
const label = key => /^[A-Za-z0-9_]{1,30}$/.test(key) ? key : '(unreadable name)';
function fields(value, where, required, optional = []) {
  if (!plain(value)) bad(where, 'must be an object');
  for (const key of Object.keys(value)) if (![...required, ...optional].includes(key)) bad(`${where}.${label(key)}`, 'unknown field');
  for (const key of required) if (!Object.hasOwn(value, key)) bad(`${where}.${key}`, 'is required');
  return value;
}
function words(value, where, max) {
  if (typeof value !== 'string' || !value.isWellFormed()) bad(where, 'must be plain text');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) bad(where, `must be 1 to ${max} characters`);
  if (HIDDEN.test(trimmed)) bad(where, 'must not contain control, direction, zero-width, separator or tag characters');
  if (!VISIBLE.test(trimmed)) bad(where, 'must contain something visible');
  if (!PLAIN.test(trimmed)) bad(where, 'must be plain text without < > & double quotes, backticks, braces or backslashes');
  return trimmed;
}
function number(value, where, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) bad(where, `must be a number from ${min} to ${max}`);
  return Math.round(value * 100) / 100;
}
const colour = (value, where) => {
  if (typeof value !== 'string' || !COLOUR.test(value)) bad(where, 'must be a colour like #aa33cc');
  return value.toLowerCase();
};
const paint = (value, where) => value === 'none' ? 'none' : colour(value, where);
const C = ROOM_LIMITS.coord;

// Path data is parsed, not just filtered: a leading M, known commands with the right number of numbers, every number bounded.
const PATH_ARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
const NUMBER = /^[+-]?(?:\d{1,6}(?:\.\d{0,6})?|\.\d{1,6})/;
function pathData(d, where) {
  const fail = why => bad(where, `${why}; path data is M/L/H/V/C/S/Q/T/A/Z commands with their numbers, starting with M, up to ${ROOM_LIMITS.path} characters`);
  if (typeof d !== 'string' || !d.length || d.length > ROOM_LIMITS.path) fail('has the wrong length');
  if (!/^[MmLlHhVvCcSsQqTtAaZz0-9.,+\- ]+$/.test(d)) fail('has a character that is not path data');
  if (d[0] !== 'M') fail('must start with M');
  let i = 0, command = null, args = [], count = 0, commands = 0;
  const skip = () => { while (i < d.length && (d[i] === ' ' || d[i] === ',')) i++; };
  const finish = () => {
    if (command && args.length !== 0 && args.length !== PATH_ARGS[command.toUpperCase()]) fail(`${command} needs ${PATH_ARGS[command.toUpperCase()]} numbers per group`);
    args = [];
  };
  for (skip(); i < d.length; skip()) {
    const ch = d[i];
    if (/[A-Za-z]/.test(ch)) {
      if (!Object.hasOwn(PATH_ARGS, ch.toUpperCase())) fail(`unknown command ${ch}`);
      finish();
      if (command && PATH_ARGS[command.toUpperCase()] > 0 && count === 0) fail(`${command} has no numbers`);
      command = ch; count = 0; commands++; i++;
      continue;
    }
    const match = NUMBER.exec(d.slice(i));
    if (!match) fail('has a malformed number');
    if (!command || PATH_ARGS[command.toUpperCase()] === 0) fail('has numbers without a command');
    const value = Number(match[0]);
    if (!Number.isFinite(value) || Math.abs(value) > ROOM_LIMITS.pathNumber) fail(`has a number outside -${ROOM_LIMITS.pathNumber} to ${ROOM_LIMITS.pathNumber}`);
    args.push(value);
    if (command.toUpperCase() === 'A') {
      const at = args.length - 1;
      if ((at === 0 || at === 1) && value < 0) fail('has a negative arc radius');
      if ((at === 3 || at === 4) && value !== 0 && value !== 1) fail('has an arc flag that is not 0 or 1');
    }
    i += match[0].length;
    if (args.length === PATH_ARGS[command.toUpperCase()]) { args = []; count++; }
  }
  finish();
  if (command && PATH_ARGS[command.toUpperCase()] > 0 && count === 0) fail(`${command} has no numbers`);
  if (!commands) fail('has no commands');
  return d;
}

const SHAPES = {
  rect: { required: ['x', 'y', 'w', 'h'], optional: ['rx'], ranges: { x: [-C, C], y: [-C, C], w: [0, 2 * C], h: [0, 2 * C], rx: [0, C] } },
  circle: { required: ['cx', 'cy', 'r'], optional: [], ranges: { cx: [-C, C], cy: [-C, C], r: [0, C] } },
  ellipse: { required: ['cx', 'cy', 'rx', 'ry'], optional: [], ranges: { cx: [-C, C], cy: [-C, C], rx: [0, C], ry: [0, C] } },
  line: { required: ['x1', 'y1', 'x2', 'y2'], optional: [], ranges: { x1: [-C, C], y1: [-C, C], x2: [-C, C], y2: [-C, C] } },
  path: { required: ['d'], optional: [], ranges: {} },
  text: { required: ['x', 'y', 'text'], optional: ['size'], ranges: { x: [-C, C], y: [-C, C], size: [4, 60] } }
};
const STYLE = ['fill', 'stroke', 'strokeWidth', 'opacity', 'rotation'];

function shape(value, where) {
  if (!plain(value)) bad(where, 'must be an object');
  const spec = typeof value.type === 'string' && Object.hasOwn(SHAPES, value.type) ? SHAPES[value.type] : null;
  if (!spec) bad(`${where}.type`, 'must be rect, circle, ellipse, line, path or text');
  fields(value, where, ['type', ...spec.required], [...spec.optional, ...STYLE]);
  const out = { type: value.type };
  for (const key of [...spec.required, ...spec.optional]) {
    if (!Object.hasOwn(value, key)) continue;
    if (key === 'd') out.d = pathData(value.d, `${where}.d`);
    else if (key === 'text') out.text = words(value.text, `${where}.text`, ROOM_LIMITS.text);
    else out[key] = number(value[key], `${where}.${key}`, ...spec.ranges[key]);
  }
  if (Object.hasOwn(value, 'fill')) out.fill = paint(value.fill, `${where}.fill`);
  if (Object.hasOwn(value, 'stroke')) out.stroke = paint(value.stroke, `${where}.stroke`);
  if (Object.hasOwn(value, 'strokeWidth')) out.strokeWidth = number(value.strokeWidth, `${where}.strokeWidth`, 0, 20);
  if (Object.hasOwn(value, 'opacity')) out.opacity = number(value.opacity, `${where}.opacity`, 0, 1);
  if (Object.hasOwn(value, 'rotation')) out.rotation = number(value.rotation, `${where}.rotation`, -360, 360);
  return out;
}
function drawing(value, where) {
  if (!Array.isArray(value) || value.length < 1 || value.length > ROOM_LIMITS.shapes) bad(where, `must be a list of 1 to ${ROOM_LIMITS.shapes} shapes`);
  return value.map((entry, index) => shape(entry, `${where}[${index}]`));
}
const position = (value, where) => number(value, where, 0, where.endsWith('.x') ? ROOM_LIMITS.width : ROOM_LIMITS.height);

// Left or right of the companion (she stands around x 200) and clear of the window (x 40-150, y 40-130).
const DEFAULT_ITEMS = [
  { id: 'desk', name: 'Desk', x: 100, y: 250, scale: 1, because: 'Every room starts with a desk', drawing: [
    { type: 'rect', x: -70, y: -40, w: 140, h: 12, fill: '#a9744f' },
    { type: 'rect', x: -64, y: -28, w: 8, h: 60, fill: '#8a5c3c' },
    { type: 'rect', x: 56, y: -28, w: 8, h: 60, fill: '#8a5c3c' }] },
  { id: 'lamp', name: 'Lamp', x: 130, y: 210, scale: 1, light: true, because: 'Every room starts with a lamp', drawing: [
    { type: 'rect', x: -3, y: -30, w: 6, h: 30, fill: '#555566' },
    { type: 'path', d: 'M -16 -30 L 16 -30 L 8 -50 L -8 -50 Z', fill: '#f2c14e' }] },
  { id: 'plant', name: 'Plant', x: 330, y: 255, scale: 1, because: 'Every room starts with a plant', drawing: [
    { type: 'rect', x: -14, y: -22, w: 28, h: 22, rx: 4, fill: '#b5654a' },
    { type: 'ellipse', cx: -8, cy: -38, rx: 9, ry: 20, fill: '#4f9d5d', rotation: -20 },
    { type: 'ellipse', cx: 8, cy: -38, rx: 9, ry: 20, fill: '#3f8450', rotation: 20 }] }
];

function checkItem(item, where) {
  fields(item, where, ['id', 'name', 'x', 'y', 'scale', 'addedAt', 'because', 'drawing'], ['light']);
  if (Object.hasOwn(item, 'light') && typeof item.light !== 'boolean') bad(`${where}.light`, 'must be true or false');
  if (typeof item.id !== 'string' || !ID.test(item.id)) bad(`${where}.id`, 'must be 1 to 40 of a-z, 0-9 and -');
  return { id: item.id, ...(item.light === true ? { light: true } : {}), name: words(item.name, `${where}.name`, ROOM_LIMITS.name),
    x: position(item.x, `${where}.x`), y: position(item.y, `${where}.y`),
    scale: number(item.scale, `${where}.scale`, ROOM_LIMITS.scaleMin, ROOM_LIMITS.scaleMax),
    addedAt: typeof item.addedAt === 'string' && Number.isFinite(Date.parse(item.addedAt)) ? item.addedAt : bad(`${where}.addedAt`, 'must be a date'),
    because: words(item.because, `${where}.because`, ROOM_LIMITS.because), drawing: drawing(item.drawing, `${where}.drawing`) };
}
// The whole stored document; also used before every write.
export function checkRoom(room) {
  fields(room, 'room', ['version', 'updatedAt', 'wall', 'floor', 'lamp', 'items']);
  if (!Number.isSafeInteger(room.version) || room.version < 1) bad('room.version', 'must be a positive integer');
  if (!Array.isArray(room.items) || room.items.length > ROOM_LIMITS.items) bad('room.items', `at most ${ROOM_LIMITS.items} items`);
  if (!LAMPS.includes(room.lamp)) bad('room.lamp', 'must be on, off or auto');
  const items = room.items.map((item, index) => checkItem(item, `room.items[${index}]`));
  if (new Set(items.map(item => item.id)).size !== items.length) bad('room.items', 'ids must be unique');
  const clean = { version: room.version, updatedAt: room.updatedAt, wall: colour(room.wall, 'room.wall'), floor: colour(room.floor, 'room.floor'), lamp: room.lamp, items };
  const size = Buffer.byteLength(JSON.stringify(clean));
  if (size > ROOM_LIMITS.bytes) bad('room', `would be ${size} bytes; the limit is ${ROOM_LIMITS.bytes} bytes (${ROOM_LIMITS.bytes / 1024} KB)`);
  return clean;
}

const newId = () => 'item-' + randomBytes(5).toString('hex');

// Applies one change to the (copied) room; every field is checked on the way.
function apply(room, change, where, now, touched) {
  if (!plain(change)) bad(where, 'must be an object');
  const find = () => {
    const index = room.items.findIndex(item => item.id === change.id);
    if (index < 0) bad(`${where}.id`, 'no item with this id');
    return index;
  };
  switch (change.op) {
    case 'add': {
      fields(change, where, ['op', 'item'], ['layer']);
      if (change.layer !== undefined && !['front', 'back'].includes(change.layer)) bad(`${where}.layer`, 'must be front or back');
      const item = fields(change.item, `${where}.item`, ['name', 'x', 'y', 'because', 'drawing'], ['scale', 'light']);
      const added = checkItem({ id: newId(), ...(item.light !== undefined ? { light: item.light } : {}), name: item.name, x: item.x, y: item.y, scale: item.scale ?? 1, addedAt: now, because: item.because, drawing: item.drawing }, `${where}.item`);
      if (room.items.length >= ROOM_LIMITS.items) bad(where, `the room is full (${ROOM_LIMITS.items} items)`);
      if (change.layer === 'back') room.items.unshift(added); else room.items.push(added);
      touched.push(added.id);
      return;
    }
    case 'change': {
      fields(change, where, ['op', 'id'], ['name', 'because', 'drawing', 'scale', 'light']);
      const index = find(), current = room.items[index];
      if (Object.keys(change).length < 3) bad(where, 'change at least one of name, because, drawing, scale');
      room.items[index] = checkItem({ ...current, ...(change.name !== undefined ? { name: change.name } : {}),
        ...(change.because !== undefined ? { because: change.because } : {}), ...(change.drawing !== undefined ? { drawing: change.drawing } : {}),
        ...(change.scale !== undefined ? { scale: change.scale } : {}), ...(change.light !== undefined ? { light: change.light } : {}) }, `${where}`);
      touched.push(change.id);
      return;
    }
    case 'move': {
      fields(change, where, ['op', 'id', 'x', 'y'], ['scale']);
      const index = find(), current = room.items[index];
      room.items[index] = checkItem({ ...current, x: change.x, y: change.y, ...(change.scale !== undefined ? { scale: change.scale } : {}) }, where);
      touched.push(change.id);
      return;
    }
    case 'order': {
      // Forward is toward the front (drawn later); the item keeps its id and addedAt.
      fields(change, where, ['op', 'id', 'to']);
      if (!['front', 'back', 'forward', 'backward'].includes(change.to)) bad(`${where}.to`, 'must be front, back, forward or backward');
      const index = find(), [moved] = room.items.splice(index, 1);
      const target = { front: room.items.length, back: 0, forward: Math.min(index + 1, room.items.length), backward: Math.max(index - 1, 0) }[change.to];
      room.items.splice(target, 0, moved);
      touched.push(change.id);
      return;
    }
    case 'remove': {
      fields(change, where, ['op', 'id']);
      room.items.splice(find(), 1);
      touched.push(change.id);
      return;
    }
    case 'set': {
      fields(change, where, ['op'], ['wall', 'floor', 'lamp']);
      if (Object.keys(change).length < 2) bad(where, 'set at least one of wall, floor, lamp');
      if (change.wall !== undefined) room.wall = colour(change.wall, `${where}.wall`);
      if (change.floor !== undefined) room.floor = colour(change.floor, `${where}.floor`);
      if (change.lamp !== undefined) { if (!LAMPS.includes(change.lamp)) bad(`${where}.lamp`, 'must be on, off or auto'); room.lamp = change.lamp; }
      return;
    }
    default: bad(`${where}.op`, 'must be add, change, move, order, remove or set');
  }
}

export class Room {
  #db; #now;
  constructor({ store, now = Date.now }) {
    this.#db = store.db; this.#now = now;
    this.#db.exec('CREATE TABLE IF NOT EXISTS companion_room(companion_id TEXT PRIMARY KEY, version INTEGER NOT NULL, json TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  }
  #owner(companionId) { if (typeof companionId !== 'string' || !UUID.test(companionId)) throw new RoomError('ROOM_INVALID', 'Invalid owner.'); }
  #iso() { return new Date(this.#now()).toISOString(); }

  // The room of this owner only; a new owner gets the small default (desk, lamp, plant).
  get(companionId) {
    this.#owner(companionId);
    const row = this.#db.prepare('SELECT json FROM companion_room WHERE companion_id=?').get(companionId);
    if (row) return JSON.parse(row.json);
    const stamp = this.#iso();
    const room = checkRoom({ version: 1, updatedAt: stamp, wall: '#e8dcc8', floor: '#b08968', lamp: 'auto',
      items: DEFAULT_ITEMS.map(item => ({ ...item, addedAt: stamp })) });
    this.#db.prepare('INSERT OR IGNORE INTO companion_room(companion_id, version, json, updated_at) VALUES(?,?,?,?)').run(companionId, 1, JSON.stringify(room), this.#now());
    return JSON.parse(this.#db.prepare('SELECT json FROM companion_room WHERE companion_id=?').get(companionId).json);
  }

  // input: { expectedVersion, changes }. All or nothing; a stale expectedVersion changes nothing and answers with the current room.
  update(companionId, input) {
    const current = this.get(companionId);
    fields(input, 'input', ['expectedVersion', 'changes']);
    const size = Buffer.byteLength(JSON.stringify(input));
    if (size > ROOM_SIZE_BYTES) bad('input', `is ${size} bytes; one room_update may carry at most ${ROOM_SIZE_BYTES} bytes (64 KB)`);
    if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1) bad('input.expectedVersion', 'must be a positive integer');
    if (!Array.isArray(input.changes) || input.changes.length < 1 || input.changes.length > ROOM_LIMITS.changes) bad('input.changes', `must be a list of 1 to ${ROOM_LIMITS.changes} changes`);
    if (input.expectedVersion !== current.version) {
      return { applied: false, reason: 'VERSION_CONFLICT', message: 'The room changed since you read it. Nothing was changed; use this room and try again.', version: current.version, room: current };
    }
    const draft = structuredClone(current), stamp = this.#iso();
    const touched = [];
    input.changes.forEach((change, index) => apply(draft, change, `changes[${index}]`, stamp, touched));
    draft.version = current.version + 1; draft.updatedAt = stamp;
    const room = checkRoom(draft);
    const result = this.#db.prepare('UPDATE companion_room SET version=?, json=?, updated_at=? WHERE companion_id=? AND version=?')
      .run(room.version, JSON.stringify(room), this.#now(), companionId, current.version);
    if (result.changes !== 1) return { applied: false, reason: 'VERSION_CONFLICT', message: 'The room changed since you read it. Nothing was changed.', version: this.get(companionId).version, room: this.get(companionId) };
    return { applied: true, version: room.version, ids: [...new Set(touched)] };
  }
}

// Shared by the companion's tools (/internal/scheduler) and the owner's read-only "room" action.
export function roomOperation(room, companionId, payload) {
  const fail = (status, code, message) => ({ status, body: { error: { code, message } } });
  if (!room) return fail(503, 'ROOM_UNAVAILABLE', 'The room is unavailable right now.');
  try {
    if (payload?.action === 'roomGet') return { status: 200, body: room.get(companionId) };
    if (payload?.action === 'roomUpdate') return { status: 200, body: room.update(companionId, payload.input) };
    return fail(400, 'ROOM_INVALID', 'Invalid room request.');
  } catch (error) {
    if (error instanceof RoomError) return fail(error.status, error.code, error.message);
    return fail(503, 'ROOM_UNAVAILABLE', 'The room is unavailable right now.');
  }
}
