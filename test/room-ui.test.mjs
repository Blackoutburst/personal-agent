import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRoomUI, itemDate, ROOM_READ_MS } from '../public/room-ui.mjs';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const NOW = Date.parse('2026-12-23T12:00:00Z');
const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
const stored = (version = 1, items = [{ id: 'mug', name: 'Cocoa mug', x: 60, y: 210, scale: 1, addedAt: '2026-12-20T23:30:00.000Z', because: 'It rained all Sunday', drawing: [{ type: 'circle', cx: 0, cy: 0, r: 8 }] }]) =>
  ({ version, updatedAt: '2026-12-20T09:30:00.000Z', wall: '#e8dcc8', floor: '#b08968', lamp: 'auto', items });

function fixture({ shown = 'room' } = {}) {
  let active = null, clock = NOW, quiet = 0, visible = true, tick, where = shown;
  class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.style = {}; this.attributes = new Map(); this.listeners = new Map(); this.className = ''; this.text = ''; this.hidden = false;
      this.classList = { toggle: (name, on) => { const set = new Set(this.className.split(' ').filter(Boolean)); if (on) set.add(name); else set.delete(name); this.className = [...set].join(' '); } }; }
    set textContent(value) { this.text = String(value); this.children = []; }
    get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
    set innerHTML(_) { assert.fail('no markup'); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; this.text = ''; this.redraws = (this.redraws ?? 0) + 1; }
    setAttribute(key, value) { this.attributes.set(key, String(value)); } removeAttribute(key) { this.attributes.delete(key); }
    addEventListener(name, run) { this.listeners.set(name, run); }
    fire(name, event = {}) { return this.listeners.get(name)?.(event); }
    contains(node) { return node !== null && (this === node || this.children.some(child => child.contains(node))); }
    querySelector() { return this.art; }
    focus() { active = this; this.fire('focus'); }
  }
  const nodes = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(match => [match[1], new Element('div')]));
  const $ = id => nodes.get(id), listeners = new Map();
  for (const id of ['stage-scene', 'room-scene']) $(id).art = new Element('div');
  const document = { getElementById: id => { assert.ok(nodes.has(id), `${id} is in index.html`); return $(id); }, createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    get activeElement() { return active; }, addEventListener: (name, run) => listeners.set(name, run) };
  const answers = { room: () => stored(), weather: () => ({ place: null }) }, calls = [], denied = [];
  let observe; class Observer { constructor(run) { observe = run; } observe() {} }
  const ui = createRoomUI({ document, activity: { visible: () => visible, quietMs: () => quiet }, shown: () => where, timezone: () => 'Europe/Paris', name: () => 'Pip', now: () => clock, onDenied: code => denied.push(code),
    api: async ({ action }) => { calls.push(action); return answers[action](); }, setInterval: run => { tick = run; }, Observer });
  return { $, ui, answers, calls, denied, show(next) { where = next; ui.show(); }, seen: (id, on) => observe([{ target: $(id), isIntersecting: on }]),
    async wait(ms, idle = 0) { clock += ms; quiet = idle; tick(); await flush(); }, async visibility(on) { visible = on; listeners.get('visibilitychange')(); await flush(); },
    buttons: () => $('room-items').children.map(row => row.children[0]), note: button => $('room-items').children.map(row => row.children[1]).find(node => node.id === button.attributes.get('aria-describedby')).textContent };
}
const failure = (status, code) => () => { throw Object.assign(new Error(code), { status }); };

test('#125: an item is a named button whose description is its because line and date; pointing, focus and tapping show the same note', async () => {
  const f = fixture(); f.ui.show(); await flush();
  const [mug] = f.buttons();
  assert.equal(mug.type, 'button'); assert.equal(mug.attributes.get('aria-label'), 'Cocoa mug');
  assert.equal(f.note(mug), 'It rained all Sunday. Here since 21 December 2026', 'the date is the owner\'s day');
  assert.equal(f.$('room-card').dataset.empty, 'true');
  for (const event of ['pointerenter', 'focus', 'click']) {
    mug.fire(event);
    assert.deepEqual(['room-card-name', 'room-card-because', 'room-card-date'].map(id => f.$(id).textContent), ['Cocoa mug', 'It rained all Sunday', 'Here since 21 December 2026']);
    assert.match(mug.className, /current/);
    f.$('room-body').fire('keydown', { key: 'Escape' }); assert.equal(f.$('room-card').dataset.empty, 'true');
  }
  assert.equal(itemDate('nonsense', 'Europe/Paris'), ''); assert.equal(itemDate(undefined), ''); assert.equal(itemDate('2026-12-20T09:00:00Z', 'Not/AZone'), '20 December 2026');
});

test('#125: a room she changed appears by itself, unchanged reads redraw nothing, and keyboard focus stays on its item', async () => {
  const f = fixture(); f.ui.show(); await flush();
  const art = f.$('room-scene').art; assert.equal(art.redraws, 1); f.buttons()[0].focus();
  await f.wait(ROOM_READ_MS); assert.equal(f.calls.filter(action => action === 'room').length, 2); assert.equal(art.redraws, 1);
  const two = stored(2); two.items.unshift({ ...two.items[0], id: 'boat', name: 'Paper boat' }); f.answers.room = () => two;
  await f.wait(ROOM_READ_MS); assert.equal(art.redraws, 2);
  assert.deepEqual(f.buttons().map(button => button.attributes.get('aria-label')), ['Paper boat', 'Cocoa mug']);
  assert.match(f.buttons()[1].className, /current/); assert.equal(f.$('room-card-name').textContent, 'Cocoa mug');
  // A message arrived: read now. A read asked for while one runs is done afterwards, so the change is not missed.
  let release; f.answers.room = () => new Promise(resolve => { release = () => resolve(two); }); void f.ui.refresh(); void f.ui.refresh(); f.answers.room = () => stored(3); release(); await flush();
  assert.equal(f.buttons().length, 1);
});

test('#125: the window follows the weather and the clock without a reload', async () => {
  const f = fixture(); const scene = f.$('room-scene');
  f.answers.weather = () => ({ place: 'X', current: { code: 73, day: true }, fetchedAtISO: new Date(NOW).toISOString() });
  f.ui.show(); await flush(); assert.deepEqual([scene.dataset.look, scene.dataset.phase, scene.dataset.lamp], ['snow', 'day', 'off']);
  assert.match(f.$('room-now').textContent, /snow outside/);
  // Hours later with no new reading: only the sky of that hour, and the lamp is on.
  f.answers.weather = failure(503, 'WEATHER_UNAVAILABLE');
  await f.wait(6 * 3600_000); assert.deepEqual([scene.dataset.look, scene.dataset.phase, scene.dataset.lamp], ['unknown', 'night', 'on']);
});

test('#125: a room that cannot be loaded leaves the stage as it was, says so in the tab, and can be tried again', async () => {
  const f = fixture({ shown: 'stage' });
  for (const broken of [failure(503, 'ROOM_UNAVAILABLE'), () => ({ nonsense: true }), failure(undefined, 'offline')]) {
    f.ui.clear(); f.answers.room = broken; f.ui.show(); await flush();
    assert.equal(f.$('view-chat').dataset.room, 'none'); assert.equal(f.$('stage-link').attributes.has('href'), false); assert.equal(f.$('stage-link').attributes.get('aria-hidden'), 'true');
    assert.equal(f.$('room-body').hidden, true); assert.match(f.$('room-problem-text').textContent, /could not be loaded/); assert.equal(f.$('room-retry').hidden, false);
  }
  f.answers.room = () => stored(); f.$('room-retry').fire('click'); await flush();
  assert.equal(f.$('view-chat').dataset.room, 'ready'); assert.equal(f.$('stage-link').attributes.get('href'), '#room'); assert.equal(f.$('stage-link').attributes.get('aria-label'), 'Visit Pip’s room');
  // Once it is there, a failed read keeps it.
  f.answers.room = failure(503, 'ROOM_UNAVAILABLE'); await f.wait(ROOM_READ_MS); assert.equal(f.$('view-chat').dataset.room, 'ready');
  assert.deepEqual(f.denied, []);
});

test('#125: rain moves only while the page is visible and its scene is on screen; nothing is read when nobody looks', async () => {
  const f = fixture(); f.ui.show(); await flush(); const scene = f.$('room-scene');
  assert.equal('moving' in scene.dataset, false); f.seen('room-scene', true); assert.equal('moving' in scene.dataset, true);
  f.seen('room-scene', false); assert.equal('moving' in scene.dataset, false); f.seen('room-scene', true);
  await f.visibility(false); assert.equal('moving' in scene.dataset, false);
  const count = f.calls.length; await f.wait(ROOM_READ_MS * 5); void f.ui.refresh(); await flush(); assert.equal(f.calls.length, count);
  await f.visibility(true); assert.equal('moving' in scene.dataset, true); assert.ok(f.calls.length > count);
  // Another view, or a phone's chat without a stage.
  f.show(null); await flush(); const hidden = f.calls.length; await f.wait(ROOM_READ_MS * 5); assert.equal(f.calls.length, hidden);
  // Idle for a while: slower reads.
  f.show('stage'); await flush(); const idle = f.calls.filter(action => action === 'room').length;
  await f.wait(ROOM_READ_MS, 10 * 60_000); assert.equal(f.calls.filter(action => action === 'room').length, idle);
});

test('#125: signing out clears the room, and a late answer for the old owner is ignored', async () => {
  const f = fixture(); f.ui.show(); await flush(); f.buttons()[0].fire('click');
  let release; f.answers.room = () => new Promise(resolve => { release = () => resolve(stored(9)); }); void f.ui.refresh(); f.ui.clear(); release(); await flush();
  assert.equal(f.buttons().length, 0); assert.equal(f.$('room-scene').art.children.length, 0); assert.equal(f.$('room-card-because').textContent, '');
  f.answers.room = failure(401, 'AUTHENTICATION_REQUIRED'); f.ui.show(); await flush(); assert.deepEqual(f.denied, ['AUTHENTICATION_REQUIRED']);
});

test('#125: Room is a tab like the others', () => {
  const nav = /<nav id="nav"[\s\S]*?<\/nav>/.exec(html)[0], app = readFileSync(new URL('../public/companion-app.mjs', import.meta.url), 'utf8');
  assert.match(nav, /<a id="nav-room" href="#room" data-view="room">Room<\/a>/);
  assert.match(app, /hash === 'room' \? 'room'/); assert.match(app, /'studio', 'room', 'board', 'group'\]\) \$\(`view-/);
});

test('#125: malformed stored data never leaves the stage or the tab half drawn', async () => {
  const good = stored().items[0], awkward = { toString: 1, valueOf: 1 };
  for (const shown of ['stage', 'room']) {
    const f = fixture({ shown });
    const load = async answer => { f.ui.clear(); f.answers.room = () => answer; f.ui.show(); await flush(); };
    // One bad item: the others are there.
    for (const bad of [null, { ...good, id: 'x', drawing: 'M0 0' }, { ...good, id: 'x', drawing: [null] }, { ...good, id: 'x', name: awkward }, { ...good, id: 'x', because: undefined }, { ...good, id: 'x', addedAt: awkward }]) {
      await load(stored(1, [bad, good]));
      assert.equal(f.$('view-chat').dataset.room, 'ready'); assert.equal(f.$(`${shown}-scene`).art.children.length, 3);
      if (shown === 'room') assert.deepEqual(f.buttons().map(button => button.attributes.get('aria-label')), ['Cocoa mug']);
    }
    // An id that cannot even be turned into text (it used to stop the drawing half way) and two with the same id: each still opens its own note.
    await load(stored(1, [{ ...good, id: awkward, name: 'Odd one' }, good, { ...good, name: 'Twin' }]));
    assert.equal(f.$('view-chat').dataset.room, 'ready');
    if (shown === 'room') for (const [i, name] of ['Odd one', 'Cocoa mug', 'Twin'].entries()) { f.buttons()[i].fire('click'); assert.equal(f.$('room-card-name').textContent, name); assert.equal(f.buttons().filter(button => /current/.test(button.className)).length, 1); }
    // An unusable room is a failed load.
    for (const broken of [null, [], 'room', { ...stored(), items: {} }, { ...stored(), items: null }, stored(1, [null, 5]), { ...stored(), version: awkward }]) {
      await load(broken);
      assert.equal(f.$('view-chat').dataset.room, 'none'); assert.equal(f.$('room-body').hidden, true); assert.equal(f.$('room-retry').hidden, false);
      assert.match(f.$('room-problem-text').textContent, /could not be loaded/); assert.equal(f.$('stage-link').attributes.has('href'), false);
    }
    await load(stored()); assert.equal(f.$('view-chat').dataset.room, 'ready', 'and it comes back');
  }
});

test('#125: an error while drawing is a failed load, not an exception for whoever asked', async () => {
  const f = fixture({ shown: 'stage' }); f.ui.show(); await flush();
  assert.equal(f.$('view-chat').dataset.room, 'ready');
  const art = f.$('stage-scene').art, replace = art.replaceChildren; let broken = true;
  art.replaceChildren = function (...nodes) { if (broken && nodes.length) throw new Error('drawing failed'); replace.apply(this, nodes); };
  f.answers.room = () => stored(2); await f.wait(ROOM_READ_MS);
  assert.equal(f.$('view-chat').dataset.room, 'none'); assert.equal(art.children.length, 0); assert.doesNotThrow(() => f.ui.render());
  broken = false; f.$('room-retry').fire('click'); await flush(); assert.equal(f.$('view-chat').dataset.room, 'ready');
});
