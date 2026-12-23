import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ROOM, sunHours, skyPhase, weatherLook, outside, lampOn, describeScene, cleanShape, cleanRoom, itemBounds, hitBox, createRoomPainter } from '../public/room-view.mjs';
import { ROOM_LIMITS, ROOM_WINDOW, ROOM_FLOOR_Y, ROOM_COMPANION_X } from '../src/room.mjs';

const PARIS = 'Europe/Paris', at = iso => Date.parse(iso);
// A document that can only do what the painter needs: no innerHTML, and it remembers every element.
function fakeDocument() {
  const all = [];
  class Node {
    constructor(ns, tag) { this.ns = ns; this.tag = tag; this.attributes = new Map(); this.children = []; this.text = ''; all.push(this); }
    setAttribute(key, value) { this.attributes.set(key, String(value)); }
    append(...nodes) { for (const node of nodes) { assert.ok(node instanceof Node, 'only elements are appended'); this.children.push(node); } }
    set textContent(value) { this.text = value; }
    set innerHTML(_) { assert.fail('markup is never parsed'); }
    insertAdjacentHTML() { assert.fail('markup is never parsed'); }
  }
  return { all, createElementNS: (ns, tag) => new Node(ns, tag) };
}
const within = node => [node, ...node.children.flatMap(within)];
const cls = (node, name) => within(node).filter(child => (child.attributes.get('class') ?? '').split(' ').includes(name));
const item = (extra = {}) => ({ id: 'a', name: 'Thing', x: 100, y: 200, scale: 1, addedAt: '2026-12-01T10:00:00.000Z', because: 'It happened', drawing: [{ type: 'rect', x: -10, y: -20, w: 20, h: 20, fill: '#aa3300' }], ...extra });
const room = (items = [item()], extra = {}) => ({ version: 3, updatedAt: '2026-12-01T10:00:00.000Z', wall: '#e8dcc8', floor: '#b08968', lamp: 'auto', items, ...extra });
const paint = (stored, scene = { phase: 'day', look: 'clear' }) => { const document = fakeDocument(); return { document, ...createRoomPainter(document).paintRoom(cleanRoom(stored), scene, 't-') }; };

test('#125: the client draws to the fixed numbers of src/room.mjs', () => {
  assert.deepEqual([ROOM.width, ROOM.height, ROOM.floorY, ROOM.companionX], [ROOM_LIMITS.width, ROOM_LIMITS.height, ROOM_FLOOR_Y, ROOM_COMPANION_X]);
  assert.deepEqual({ ...ROOM.window }, { ...ROOM_WINDOW });
});

test('#125: every weather code of the snapshot has a look, and an unknown one has none', () => {
  const looks = { clear: [0, 1], cloudy: [2, 3], fog: [45, 48], rain: [51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82], snow: [71, 73, 75, 77, 85, 86], storm: [95, 96, 99] };
  for (const [look, codes] of Object.entries(looks)) for (const code of codes) assert.equal(weatherLook(code), look, String(code));
  for (const code of [-1, 4, 44, 68, 83, 100, 1.5, '0', null, undefined, NaN]) assert.equal(weatherLook(code), null);
});

test('#125: the sky follows the owner\'s clock, zone and season', () => {
  const phases = day => Array.from({ length: 24 }, (_, h) => skyPhase(at(`${day}T00:30:00+0${day.includes('-06-') ? 2 : 1}:00`) + h * 3600_000, PARIS));
  const winter = phases('2026-12-23'), summer = phases('2026-06-21');
  assert.deepEqual([winter[0], winter[8], winter[12], winter[16], winter[18], winter[23]], ['night', 'dawn', 'day', 'dusk', 'night', 'night']);
  assert.deepEqual([summer[2], summer[5], summer[12], summer[18], summer[21], summer[23]], ['night', 'dawn', 'day', 'day', 'dusk', 'night']);
  // The same moment is another hour elsewhere.
  const moment = at('2026-12-23T12:00:00Z');
  assert.equal(skyPhase(moment, PARIS), 'day'); assert.equal(skyPhase(moment, 'Asia/Tokyo'), 'night'); assert.equal(skyPhase(moment, 'America/Los_Angeles'), 'night');
  // South of the equator December is summer; a zone without summer time gets even days; a bad zone still answers.
  const length = zone => { const { rise, set } = sunHours(moment, zone); return set - rise; };
  assert.ok(length('Australia/Sydney') > 14 && length(PARIS) < 9 && Math.abs(length('Asia/Singapore') - 12.2) < .1);
  assert.equal(skyPhase(moment, 'Not/AZone'), skyPhase(moment, 'UTC'));
});

test('#125: the window follows the snapshot; unknown or old weather is null; a fresh reading corrects day and night', () => {
  const now = at('2026-12-23T12:00:00Z'), snap = (code, minutes = 5, day = true) => ({ place: 'X', current: { code, day, temperature: 1, wind: 1 }, fetchedAtISO: new Date(now - minutes * 60_000).toISOString() });
  assert.deepEqual(outside(snap(73), now, PARIS), { phase: 'day', look: 'snow' });
  for (const unknown of [null, undefined, {}, { place: null }, { place: 'X' }, snap(12345), snap(0, 181), { ...snap(0), fetchedAtISO: 'soon' }, { ...snap(0), fetchedAtISO: undefined }]) assert.deepEqual(outside(unknown, now, PARIS), { phase: 'day', look: null });
  assert.equal(outside(snap(0, 5, false), now, PARIS).phase, 'dusk');
  assert.equal(outside(snap(0, 100, false), now, PARIS).phase, 'day', 'an older reading no longer says whether it is light now');
  const evening = at('2026-12-23T18:00:00Z');
  assert.equal(outside({ current: { code: 0, day: true }, fetchedAtISO: new Date(evening).toISOString() }, evening, PARIS).phase, 'dusk');
});

test('#125: lamp auto is on when it is dark outside; on and off are as they say', () => {
  assert.deepEqual(['night', 'dusk', 'dawn', 'day'].map(phase => lampOn('auto', phase)), [true, true, false, false]);
  for (const phase of ['night', 'day']) { assert.equal(lampOn('on', phase), true); assert.equal(lampOn('off', phase), false); }
  const lamp = room([item({ light: true })]);
  assert.equal(cls(paint(lamp, { phase: 'night', look: null }).front, 'room-glow').length, 1);
  assert.equal(cls(paint(lamp, { phase: 'day', look: null }).front, 'room-glow').length, 0);
  assert.equal(cls(paint({ ...lamp, lamp: 'off' }, { phase: 'night', look: null }).front, 'room-glow').length, 0);
  assert.equal(cls(paint(room(), { phase: 'night', look: null }).front, 'room-glow').length, 0, 'only light items glow');
  assert.match(describeScene({ phase: 'night', look: 'rain' }, true), /Night, with rain outside\. The lamp is on/);
  assert.equal(describeScene({ phase: 'day', look: null }, false), 'Daytime outside. The lamp is off.');
});

test('#125: six looks by day and by night, and dawn and dusk, are all different; unknown weather is only the sky', () => {
  const seen = new Map();
  const dump = node => `${node.tag}${JSON.stringify([...node.attributes])}${node.children.map(dump).join('')}`;
  for (const phase of ['day', 'night', 'dawn', 'dusk']) for (const look of ['clear', 'cloudy', 'rain', 'snow', 'fog', 'storm', null]) {
    const { back, fall } = paint(room(), { phase, look }), [view] = cls(back, 'room-view'), key = dump(view) + dump(cls(back, 'room-back')[0].children[0]) + fall.map(dump).join('');
    assert.ok(!seen.has(key), `${phase} ${look} looks like ${seen.get(key)}`); seen.set(key, `${phase} ${look}`);
    assert.equal(fall.length, ['rain', 'snow', 'storm'].includes(look) ? 2 : 0);
    assert.equal(cls(view, 'room-bolt').length, look === 'storm' ? 1 : 0);
    if (look === null) { assert.equal(view.children.length, 1); assert.ok(cls(view, 'room-sky').length === 1); } else assert.ok(view.children.length > 1);
  }
});

test('#125: all items are drawn in order, each with its shapes, defaults and text alignment, clipped to the room', () => {
  const { front } = paint(room([item({ id: 'one', drawing: [{ type: 'circle', cx: 0, cy: 0, r: 5 }] }),
    item({ id: 'two', x: 50, y: 60, scale: 2, drawing: [{ type: 'text', x: 1, y: 2, text: 'ahoy' }, { type: 'line', x1: 0, y1: 0, x2: 4, y2: 0, stroke: '#112233', strokeWidth: 3, rotation: 90 }] })]));
  const items = cls(front, 'room-item');
  assert.equal(items.length, 2);
  const circles = within(items[0]).filter(node => node.tag === 'circle'); assert.equal(circles.at(-1).attributes.get('fill'), '#000000');
  const placed = within(items[1]).find(node => node.attributes.get('transform')?.startsWith('translate')); assert.equal(placed.attributes.get('transform'), 'translate(50 60) scale(2)');
  const [text] = within(items[1]).filter(node => node.tag === 'text');
  assert.deepEqual([text.text, text.attributes.get('text-anchor'), text.attributes.get('dominant-baseline'), text.attributes.get('font-size'), text.attributes.get('fill')], ['ahoy', 'middle', 'alphabetic', '12', '#000000']);
  const line = within(items[1]).filter(node => node.tag === 'line').at(-1); assert.equal(line.attributes.get('fill'), 'none'); assert.equal(line.attributes.get('transform'), 'rotate(90 2 0)');
  const clipped = front.children.find(node => node.attributes.get('clip-path') === 'url(#t-room)'); assert.ok(items.every(node => within(clipped).includes(node)));
});

test('#125: hostile values never become markup, attributes outside the fixed list, or addresses', () => {
  const evil = '"><script>alert(1)</script><img src=x onerror=alert(1)>', url = 'url(https://evil.example/x)';
  const hostile = room([
    item({ id: evil, name: evil, because: evil, drawing: [
      { type: 'script', text: 'alert(1)' }, { type: 'foreignObject' }, { type: '__proto__' }, { type: 'constructor' }, { type: 'image', href: 'https://evil.example' }, null, 'rect', 7, [],
      { type: 'rect', x: 0, y: 0, w: 10, h: 10, fill: url, stroke: 'javascript:alert(1)', onload: 'alert(1)', href: 'https://evil.example', style: 'x', class: 'y', id: 'z', opacity: evil, rotation: evil, strokeWidth: evil },
      { type: 'rect', x: evil, y: 0, w: 1, h: 1 }, { type: 'circle', cx: NaN, cy: 0, r: 1 }, { type: 'circle', cx: 0, cy: 0, r: Infinity },
      { type: 'path', d: `M0 0"/><script>` }, { type: 'path', d: url }, { type: 'path', d: 5 }, { type: 'path', d: 'M' + ' 1'.repeat(4000) },
      { type: 'text', x: 0, y: 0, text: evil }, { type: 'text', x: 0, y: 0, text: { toString: () => evil } }] }),
    item({ x: evil }), item({ drawing: 'M0 0' }), null, 5], { wall: url, floor: evil, lamp: evil });
  for (const scene of [{ phase: 'night', look: 'storm' }, { phase: 'day', look: null }]) {
    const { document, front } = paint(hostile, scene);
    const tags = new Set(['svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'text', 'clipPath', 'mask', 'linearGradient', 'radialGradient', 'stop', 'filter', 'feOffset', 'feGaussianBlur', 'feComposite', 'feColorMatrix', 'feMerge', 'feMergeNode']);
    for (const node of document.all) {
      assert.equal(node.ns, 'http://www.w3.org/2000/svg'); assert.ok(tags.has(node.tag), node.tag);
      for (const [key, value] of node.attributes) {
        assert.ok(!/^on|href|^style$|^src$/i.test(key), key);
        assert.doesNotMatch(value, /script|evil|alert|https:|[<>"]/i, `${node.tag}.${key}`);
        if (value.includes('url(')) assert.match(value, /^url\(#t-[a-z0-9]+\)$/);
      }
    }
    const texts = document.all.filter(node => node.text).map(node => node.text);
    assert.deepEqual(texts, [evil.slice(0, 40)], 'words are only ever the text of a text element');
    assert.equal(cls(front, 'room-item').length, 1);
  }
  for (const broken of [null, 'room', [], {}, { version: 1 }, { version: '1', items: [] }, { version: 1, items: {} }]) assert.equal(cleanRoom(broken), null);
});

test('#125: one bad or partly drawable path never takes the rest of the room with it', () => {
  const stored = room([item({ id: 'bad', drawing: [{ type: 'path', d: 'M0 0 L 1. 5 Z' }, { type: 'path', d: 'M' }, { type: 'path', d: 'M 0 0 A 0 0 0 0 1 9 9 L' }, { type: 'path', d: 'M 1 2 3' }] }), item({ id: 'good' })]);
  const { front } = paint(stored);
  assert.equal(cls(front, 'room-item').length, 2);
  for (const node of within(front)) for (const value of node.attributes.values()) assert.doesNotMatch(value, /NaN|Infinity|undefined/);
  for (const entry of cleanRoom(stored).items) for (const value of Object.values(hitBox(entry))) assert.ok(Number.isFinite(value));
  assert.equal(cleanShape({ type: 'path', d: 'm0 0' })?.d, 'm0 0');
});

test('#125: an item\'s box follows its shapes, scale and rotation, and its target stays inside the room and big enough', () => {
  assert.deepEqual(itemBounds(cleanRoom(room()).items[0]), { x: 90, y: 180, w: 20, h: 20 });
  const box = drawing => { const b = itemBounds(cleanRoom(room([item({ x: 0, y: 0, scale: 2, drawing })])).items[0]); return Object.values(b).map(value => Math.round(value)); };
  assert.deepEqual(box([{ type: 'path', d: 'M-10 -10 h20 v20 h-20 z' }]), [-20, -20, 40, 40]);
  assert.deepEqual(box([{ type: 'path', d: 'm-10 -10 l20 20 l5 0' }]), [-20, -20, 50, 40]);
  assert.deepEqual(box([{ type: 'rect', x: 0, y: 0, w: 20, h: 10, rotation: 90 }]), [10, -10, 20, 40]);
  const arc = itemBounds(cleanRoom(room([item({ drawing: [{ type: 'path', d: 'M-10 0 A10 10 0 0 1 10 0' }] })])).items[0]); assert.ok(arc.y <= 190 && arc.w >= 20, 'an arc is never cut');
  for (const [x, y, drawing] of [[0, 0, [{ type: 'circle', cx: -150, cy: -150, r: 3 }]], [400, 300, [{ type: 'rect', x: -200, y: -200, w: 400, h: 400 }]], [200, 150, [{ type: 'circle', cx: 0, cy: 0, r: 0 }]]]) {
    const b = hitBox(cleanRoom(room([item({ x, y, drawing })])).items[0]);
    assert.ok(b.w >= 30 && b.h >= 30 && b.x >= 0 && b.y >= 0 && b.x + b.w <= 400.001 && b.y + b.h <= 300.001, JSON.stringify(b));
  }
});

test('#125: rain and snow use transform only, rest with the page (#60) and out of view, and the reduced-motion rule covers them', () => {
  const css = readFileSync(new URL('../public/companion.css', import.meta.url), 'utf8');
  const frames = /@keyframes room-fall \{(.*)\}\n/.exec(css)[1];
  assert.deepEqual([...new Set([...frames.matchAll(/([a-z-]+):/g)].map(match => match[1]))], ['transform']);
  assert.match(css, /:root:not\(\[data-motion="awake"\]\) \.room-sheet, \.room-scene:not\(\[data-moving\]\) \.room-sheet \{ animation-play-state: paused; \}/);
  assert.match(css, /prefers-reduced-motion: reduce\) \{ \*, \*::before, \*::after \{ animation: none !important/);
  assert.equal([...css.matchAll(/animation:\s*room-/g)].length, 1, 'nothing else in the room moves');
});

test('#125: a malformed item is left out and the others are drawn; odd looks fall back; an unusable room is null', () => {
  const awkward = { toString: 1, valueOf: 1 }, without = key => { const { [key]: _, ...rest } = item({ id: 'bad' }); return rest; };
  const skipped = { 'null item': null, 'number item': 5, 'text item': 'desk', 'list item': [],
    'no drawing': without('drawing'), 'drawing is text': item({ drawing: 'M0 0' }), 'drawing is an object': item({ drawing: { 0: {} } }), 'drawing is null': item({ drawing: null }), 'empty drawing': item({ drawing: [] }),
    'only null shapes': item({ drawing: [null, null] }), 'only broken shapes': item({ drawing: [{ type: 'rect', x: '1', y: 0, w: 1, h: 1 }, { type: awkward }] }), 'endless number in a path': item({ drawing: [{ type: 'path', d: `M${'9'.repeat(600)} 1 L 2 2` }] }),
    'x is text': item({ x: '100' }), 'y is null': item({ y: null }), 'x is NaN': item({ x: NaN }) };
  for (const key of ['name', 'because', 'addedAt']) { skipped[`no ${key}`] = without(key); for (const value of [null, 7, '', awkward, ['x']]) skipped[`${key} is ${JSON.stringify(value)}`] = item({ [key]: value }); }
  for (const [what, bad] of Object.entries(skipped)) {
    const stored = room([item({ id: 'first' }), bad, item({ id: 'last' })]);
    assert.deepEqual(cleanRoom(stored)?.items.map(entry => entry.id), ['first', 'last'], what);
    assert.equal(cls(paint(stored).front, 'room-item').length, 2, what);
    assert.equal(cleanRoom(room([bad])), null, `${what}: nothing usable is not a room`);
  }
  // A null shape between good ones costs only itself.
  assert.equal(cleanRoom(room([item({ drawing: [null, ...item().drawing, 3] })])).items[0].drawing.length, 1);
  // Odd looks and ids keep the item.
  const odd = room([item({ id: awkward, scale: 'big', light: 'yes', drawing: [{ ...item().drawing[0], fill: awkward, stroke: 12, strokeWidth: null, opacity: 'half', rotation: {}, rx: [] }] }), item({ id: 'same' }), item({ id: 'same' }), item({ id: undefined })], { wall: awkward, floor: 5, lamp: awkward, updatedAt: awkward });
  const clean = cleanRoom(odd); assert.equal(clean.items.length, 4); assert.equal(new Set(clean.items.map(entry => entry.id)).size, 4, 'every item can be picked on its own');
  assert.deepEqual([clean.wall, clean.floor, clean.lamp, clean.items[0].scale, clean.items[0].light, clean.items[0].drawing[0].fill], ['#e8dcc8', '#b08968', 'auto', 1, false, '#000000']);
  for (const phase of ['day', 'night']) for (const node of within(paint(odd, { phase, look: 'rain' }).front)) for (const value of node.attributes.values()) assert.doesNotMatch(value, /NaN|Infinity|undefined|object/);
  for (const items of [null, undefined, 'desk', 5, { 0: item() }]) assert.equal(cleanRoom(room([], { items })), null);
  assert.deepEqual(cleanRoom(room([])).items, [], 'an empty room is a room');
  assert.equal(outside({ current: { code: 0 }, fetchedAtISO: awkward }, at('2026-12-23T12:00:00Z'), PARIS).look, null);
});

test('#125: what stands on furniture is drawn on its surface, with a contact shadow; the rest stays where it is', () => {
  const desk = item({ id: 'desk', x: 100, y: 250, drawing: [{ type: 'rect', x: -70, y: -40, w: 140, h: 72 }] }), lamp = item({ id: 'lamp', x: 130, y: 210 });
  const contacts = stored => cls(paint(stored).front, 'room-item').map(node => cls(node, 'room-contact').length);
  assert.deepEqual(contacts(room([desk, lamp])), [0, 1]);
  assert.deepEqual(contacts(room([desk, item({ ...lamp, y: 190 }), item({ ...lamp, x: 300 })])), [0, 0, 0], 'on the wall, or beside it');
});
