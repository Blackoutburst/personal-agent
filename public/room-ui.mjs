// The companion's room in the app (#125): behind her on the chat stage, and large in the Room tab with a note for each
// item. The drawing itself is in room-view.mjs. If the room cannot be loaded the stage stays as it was without one.
//
// Idle rule (#60): nothing here runs by itself for long. Rain and snow are CSS animations that only play while the page is
// "awake" (idle.mjs) and this file marks their scene as moving: page visible and scene on screen. The room and the weather
// are read when they are looked at, when a message arrives, and then slowly.
import { createRoomPainter, cleanRoom, outside, describeScene, hitBox, ROOM } from './room-view.mjs';

export const ROOM_READ_MS = 60_000, ROOM_IDLE_READ_MS = 180_000, WEATHER_READ_MS = 10 * 60_000, TICK_MS = 30_000;
const IDLE_AFTER_MS = 5 * 60_000;

export function itemDate(iso, timeZone) {
  const at = new Date(typeof iso === 'string' ? iso : NaN);
  if (Number.isNaN(at.getTime())) return '';
  const options = { day: 'numeric', month: 'long', year: 'numeric' };
  try { return at.toLocaleDateString('en-GB', { ...options, timeZone }); } catch { return at.toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' }); }
}

// shown(): 'stage', 'room' or null, the scene the owner can see now. timezone(), name(): the owner's zone, the companion's name.
export function createRoomUI({ document, api, activity, shown, timezone, name, onDenied = () => {}, now = () => Date.now(),
  setInterval = globalThis.setInterval?.bind(globalThis), Observer = globalThis.IntersectionObserver }) {
  const $ = id => document.getElementById(id);
  const painter = createRoomPainter(document);
  const scenes = { stage: { box: $('stage-scene'), prefix: 'rs-', key: '', seen: !Observer }, room: { box: $('room-scene'), prefix: 'rt-', key: '', seen: !Observer } };
  let room = null, weather = null, failed = false, epoch = 0, reading = false, again = false, roomAt = -Infinity, weatherAt = -Infinity, selected = null, itemsKey = '';
  const make = (tag, className = '', text = '') => { const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node; };
  const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };

  // ---------- Reading ----------

  async function read(what) {
    const mine = epoch;
    try { const answer = await api({ action: what }); return mine === epoch ? { answer } : null; }
    catch (error) {
      if (mine !== epoch) return null;
      if (error.status === 401 || error.status === 403) { onDenied(error.message); return null; }
      return { error };
    }
  }
  // One read at a time; a wish that comes in meanwhile runs once more after it, so a change is never missed.
  async function refresh({ weatherToo = false } = {}) {
    if (weatherToo) weatherAt = -Infinity;
    // Nobody is looking at it: read it when it is next shown.
    if (!shown() || !activity.visible()) { roomAt = -Infinity; return; }
    if (reading) { again = true; return; }
    reading = true;
    const mine = epoch, wantWeather = now() - weatherAt >= WEATHER_READ_MS;
    try {
      const [nextRoom, nextWeather] = await Promise.all([read('room'), wantWeather ? read('weather') : null]);
      if (mine !== epoch) return;
      roomAt = now();
      const clean = nextRoom?.answer ? cleanRoom(nextRoom.answer) : null;
      // A later read that fails keeps the room already on screen.
      if (clean) { room = clean; failed = false; } else if (!room) failed = true;
      // The old reading stays until it is too old to trust (outside() checks its age).
      if (wantWeather) { weatherAt = now(); if (nextWeather?.answer) weather = nextWeather.answer; }
      render();
    } finally { if (mine === epoch) { reading = false; if (again) { again = false; void refresh(); } } }
  }
  function refreshIfDue() {
    if (!shown() || !activity.visible()) return;
    const every = activity.quietMs() > IDLE_AFTER_MS ? ROOM_IDLE_READ_MS : ROOM_READ_MS;
    if (now() - roomAt >= every - 1000) void refresh(); else render();
  }

  // ---------- Drawing ----------

  function draw(which) {
    const scene = scenes[which], sky = outside(weather, now(), timezone());
    const key = JSON.stringify([room.version, sky]);
    if (scene.key === key) return;
    scene.key = key;
    const { back, fall, front, lit } = painter.paintRoom(room, sky, scene.prefix);
    const art = scene.box.querySelector('.room-art');
    const glass = make('div', 'room-glass'); glass.dataset.look = sky.look ?? 'unknown'; glass.append(...fall);
    art.replaceChildren(back, glass, front);
    scene.box.dataset.phase = sky.phase; scene.box.dataset.look = sky.look ?? 'unknown'; scene.box.dataset.lamp = lit ? 'on' : 'off';
    if (which === 'room') setText($('room-now'), describeScene(sky, lit));
  }
  const percent = (value, whole) => `${Math.round(value / whole * 1e4) / 100}%`;
  function drawItems() {
    const key = `${room.version}|${timezone()}`;
    if (key === itemsKey) return;
    itemsKey = key;
    const list = $('room-items'), had = list.contains(document.activeElement) ? document.activeElement.dataset.item : null;
    list.replaceChildren(...room.items.map((item, index) => {
      const row = make('li'), button = make('button', 'room-spot'), box = hitBox(item), note = make('span', 'sr-only');
      button.type = 'button'; button.dataset.item = item.id; button.setAttribute('aria-label', item.name);
      note.id = `room-item-note-${index}`; note.textContent = noteOf(item).join('. ');
      button.setAttribute('aria-describedby', note.id);
      Object.assign(button.style, { left: percent(box.x, ROOM.width), top: percent(box.y, ROOM.height), width: percent(box.w, ROOM.width), height: percent(box.h, ROOM.height) });
      const pick = () => select(item.id);
      for (const event of ['pointerenter', 'focus', 'click']) button.addEventListener(event, pick);
      row.append(button, note);
      return row;
    }));
    if (had) [...list.children].map(row => row.children[0]).find(button => button.dataset.item === had)?.focus();
    select(room.items.some(item => item.id === selected) ? selected : null);
  }
  const noteOf = item => [item.because, itemDate(item.addedAt, timezone()) && `Here since ${itemDate(item.addedAt, timezone())}`].filter(Boolean);
  function select(id) {
    selected = id;
    const item = room?.items.find(entry => entry.id === id) ?? null;
    for (const row of $('room-items').children) row.children[0].classList.toggle('current', Boolean(item) && row.children[0].dataset.item === id);
    $('room-card').dataset.empty = item ? 'false' : 'true';
    setText($('room-card-name'), item ? item.name : room?.items.length ? 'Have a look around' : 'Nothing here yet');
    setText($('room-card-because'), item ? item.because : room?.items.length ? 'Point at something, or tap it, to see why it is here.' : 'The room is still empty.');
    setText($('room-card-date'), item ? noteOf(item)[1] ?? '' : '');
  }

  // The drawing must never leave a half-made scene behind or stop its caller (chat calls this too): whatever goes wrong in
  // it is a room that could not be loaded.
  function render() {
    try { paint(); } catch { room = null; failed = true; itemsKey = ''; paint(); }
  }
  function paint() {
    const ready = Boolean(room), where = shown();
    // While the first read runs the stage keeps the room's space, so the chat beside it does not jump.
    const state = ready ? 'ready' : failed ? 'none' : 'loading';
    if ($('view-chat').dataset.room !== state) $('view-chat').dataset.room = state;
    const link = $('stage-link');
    if (ready) { link.setAttribute('href', '#room'); link.setAttribute('aria-label', `Visit ${name()}’s room`); link.removeAttribute('aria-hidden'); }
    else { link.removeAttribute('href'); link.removeAttribute('aria-label'); link.setAttribute('aria-hidden', 'true'); }
    setText($('room-title'), `${name()}’s room`);
    $('room-body').hidden = !ready; $('room-problem').hidden = ready;
    $('room-retry').hidden = !failed;
    if (!ready) {
      setText($('room-now'), '');
      setText($('room-problem-text'), failed ? 'The room could not be loaded. Your chat still works as usual.' : 'Opening the door…');
      for (const scene of Object.values(scenes)) if (scene.key) { scene.key = ''; scene.box.querySelector('.room-art').replaceChildren(); }
      return;
    }
    if (where) draw(where);
    if (where === 'room') drawItems();
    move();
  }

  // ---------- Motion ----------

  function move() {
    for (const { box, seen } of Object.values(scenes)) {
      const on = seen && activity.visible();
      if (on !== ('moving' in box.dataset)) { if (on) box.dataset.moving = ''; else delete box.dataset.moving; }
    }
  }
  if (Observer) {
    const observer = new Observer(entries => {
      for (const entry of entries) for (const scene of Object.values(scenes)) if (scene.box === entry.target) scene.seen = entry.isIntersecting;
      move();
    });
    for (const { box } of Object.values(scenes)) observer.observe(box);
  }
  document.addEventListener('visibilitychange', () => { move(); refreshIfDue(); });
  setInterval(refreshIfDue, TICK_MS);
  $('room-retry').addEventListener('click', () => { failed = false; render(); void refresh(); });
  $('room-body').addEventListener('keydown', event => { if (event.key === 'Escape') select(null); });

  return {
    refresh, render,
    // A view opened: draw what is known at once and read again unless that just happened.
    show() { render(); if (shown() && now() - roomAt > 2000) void refresh(); },
    clear() {
      epoch++; room = null; weather = null; failed = false; reading = false; again = false; roomAt = weatherAt = -Infinity; selected = null; itemsKey = '';
      $('room-items').replaceChildren();
      for (const id of ['room-card-name', 'room-card-because', 'room-card-date', 'room-now']) setText($(id), '');
      for (const scene of Object.values(scenes)) { scene.key = ''; scene.box.querySelector('.room-art')?.replaceChildren(); delete scene.box.dataset.moving; }
      setText($('room-title'), 'The room');
    }
  };
}
