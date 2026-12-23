// Draws the companion's room (#125, docs/ROOM.md "Drawing it"): pure choices (sky, weather, lamp) and SVG elements.
//
// Safety: the room was checked by src/room.mjs, and it is checked again here. Every element is made with
// createElementNS from a fixed list of shapes, every attribute from a fixed list with a number or colour that is
// re-read here, and words only ever become text nodes. Nothing stored is ever parsed as markup.
//
// A scene is three layers of the same 400 by 300 room, so falling rain or snow never repaints the furniture (#60):
//   back: wall, floor, the view outside   |   fall: rain or snow, clipped to the glass   |   front: window frame, items, light

export const ROOM = Object.freeze({ width: 400, height: 300, floorY: 210, companionX: 200,
  window: Object.freeze({ x: 40, y: 40, w: 110, h: 90 }), pane: Object.freeze({ x: 46, y: 46, w: 98, h: 76 }) });
const NS = 'http://www.w3.org/2000/svg';
const HOUR = 3600_000, WEATHER_MAX_AGE = 3 * HOUR, DAYLIGHT_MAX_AGE = 75 * 60_000;

// ---------- What is outside ----------

function zoneParts(at, timeZone) {
  const read = zone => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric',
    day: 'numeric', hour: 'numeric', minute: 'numeric' }).formatToParts(new Date(at)).map(part => [part.type, Number(part.value)]));
  try { return read(timeZone); } catch { return read('UTC'); }
}
const zoneOffset = (at, zone) => { const p = zoneParts(at, zone); return Math.round((Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at) / 60_000) / 60; };

// Roughly when the sun rises and sets there, in local hours. The weather snapshot carries no sunrise, so this uses the season:
// a zone with summer time in July is northern, in January southern, and one without it gets an even day.
export function sunHours(at, timeZone) {
  const { year, month, day } = zoneParts(at, timeZone);
  const january = zoneOffset(Date.UTC(year, 0, 15), timeZone), july = zoneOffset(Date.UTC(year, 6, 15), timeZone), today = zoneOffset(at, timeZone);
  const season = Math.sign(july - january), dayOfYear = (Date.UTC(year, month - 1, day) - Date.UTC(year, 0, 1)) / (24 * HOUR);
  const half = (12.2 + season * 3.7 * Math.cos(2 * Math.PI * (dayOfYear - 172) / 365)) / 2;
  const noon = 12.4 + (today > Math.min(january, july) ? 1 : 0);
  return { rise: noon - half, set: noon + half };
}

// 'night', 'dawn', 'day' or 'dusk' by the owner's clock. A fresh reading that says it is light (or dark) out there wins
// over the season's guess, so the window never shows a bright day in the dark.
export function skyPhase(at, timeZone, reading = null) {
  const { hour, minute } = zoneParts(at, timeZone), h = hour + minute / 60, { rise, set } = sunHours(at, timeZone);
  const phase = h >= rise - .7 && h < rise + .7 ? 'dawn' : h >= set - .8 && h < set + .6 ? 'dusk' : h >= rise && h < set ? 'day' : 'night';
  if (reading?.day === true && phase === 'night' || reading?.day === false && phase === 'day') return h < 12.5 ? 'dawn' : 'dusk';
  return phase;
}

// The WMO code of the snapshot to one of six looks; anything else is unknown (null).
export function weatherLook(code) {
  if (!Number.isInteger(code)) return null;
  if (code === 0 || code === 1) return 'clear';
  if (code === 2 || code === 3) return 'cloudy';
  if (code === 45 || code === 48) return 'fog';
  if (code >= 51 && code <= 67 || code >= 80 && code <= 82) return 'rain';
  if (code >= 71 && code <= 77 || code === 85 || code === 86) return 'snow';
  return code >= 95 && code <= 99 ? 'storm' : null;
}

// snapshot: the answer of the "weather" action (src/weather.mjs). look is null when the weather is not known: only sky then.
export function outside(snapshot, at, timeZone) {
  const current = snapshot?.current, fetched = typeof snapshot?.fetchedAtISO === 'string' ? Date.parse(snapshot.fetchedAtISO) : NaN, age = at - fetched;
  const known = current && typeof current === 'object' && Number.isFinite(age) && age <= WEATHER_MAX_AGE;
  const look = known ? weatherLook(current.code) : null;
  return { phase: skyPhase(at, timeZone, known && age <= DAYLIGHT_MAX_AGE ? current : null), look };
}
export const isDark = phase => phase === 'night' || phase === 'dusk';
export const lampOn = (setting, phase) => setting === 'on' || (setting !== 'off' && isDark(phase));

const LOOK_WORDS = { clear: 'a clear sky', cloudy: 'clouds', rain: 'rain', snow: 'snow', fog: 'fog', storm: 'a thunderstorm' };
const PHASE_WORDS = { night: 'Night', dawn: 'Early morning', day: 'Daytime', dusk: 'Evening' };
// One plain line for everyone, and for screen readers instead of the picture.
export function describeScene({ phase, look }, lit) {
  return `${PHASE_WORDS[phase]}${look ? `, with ${LOOK_WORDS[look]} outside` : ' outside'}. The lamp is ${lit ? 'on' : 'off'}.`;
}

// ---------- Checking what is drawn ----------

const ID = /^[a-z0-9-]{1,40}$/, COLOUR = /^#[0-9a-f]{6}$/i, PATH = /^M[MLHVCSQTAZ0-9.,+\- ]{0,999}$/i;
const num = (value, min, max) => typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : null;
const colour = (value, fallback) => typeof value === 'string' && COLOUR.test(value) ? value : fallback;
const paint = (value, fallback) => value === 'none' ? 'none' : colour(value, fallback);
const words = (value, max) => typeof value === 'string' ? value.replace(/[\p{C}\u2028\u2029]/gu, '').trim().slice(0, max) : '';
const NUMBERS = { rect: { x: 200, y: 200, w: 400, h: 400 }, circle: { cx: 200, cy: 200, r: 200 }, ellipse: { cx: 200, cy: 200, rx: 200, ry: 200 },
  line: { x1: 200, y1: 200, x2: 200, y2: 200 }, path: {}, text: { x: 200, y: 200 } };
const SIZES = ['w', 'h', 'r', 'rx', 'ry'];

// A checked copy of one shape with every default filled in, or null when it is not a shape we know.
export function cleanShape(shape) {
  if (!shape || typeof shape !== 'object' || typeof shape.type !== 'string' || !Object.hasOwn(NUMBERS, shape.type)) return null;
  const out = { type: shape.type };
  for (const [key, limit] of Object.entries(NUMBERS[shape.type])) {
    out[key] = num(shape[key], SIZES.includes(key) ? 0 : -limit, limit);
    if (out[key] === null) return null;
  }
  if (shape.type === 'rect') out.rx = num(shape.rx, 0, 200) ?? 0;
  if (shape.type === 'path') { if (typeof shape.d !== 'string' || !PATH.test(shape.d) || (shape.d.match(/\d+(?:\.\d*)?/g) ?? []).some(value => Number(value) > 400)) return null; out.d = shape.d; }
  if (shape.type === 'text') { out.text = words(shape.text, 40); out.size = num(shape.size, 4, 60) ?? 12; if (!out.text) return null; }
  out.fill = shape.type === 'line' ? 'none' : paint(shape.fill, '#000000');
  out.stroke = paint(shape.stroke, 'none');
  out.strokeWidth = num(shape.strokeWidth, 0, 20) ?? 1;
  out.opacity = num(shape.opacity, 0, 1) ?? 1;
  out.rotation = num(shape.rotation, -360, 360) ?? 0;
  return out;
}
// A checked copy of one item, or null when something it cannot do without is missing or of the wrong type: its place, name,
// "because" line, date, or at least one shape that can be drawn. Looks only (scale, colours, line width) fall back instead.
// index: its place in the stored list, for an id of its own when the stored one is unusable or taken (ids are never shown).
function cleanItem(item, index, taken) {
  if (!item || typeof item !== 'object' || !Array.isArray(item.drawing)) return null;
  const x = num(item.x, 0, ROOM.width), y = num(item.y, 0, ROOM.height), name = words(item.name, 40), because = words(item.because, 120);
  if (x === null || y === null || !name || !because || typeof item.addedAt !== 'string' || Number.isNaN(Date.parse(item.addedAt))) return null;
  const drawing = item.drawing.slice(0, 60).map(cleanShape).filter(Boolean);
  if (!drawing.length) return null;
  const id = typeof item.id === 'string' && ID.test(item.id) && !taken.has(item.id) ? item.id : `#${index}`;
  taken.add(id);
  return { id, name, because, addedAt: item.addedAt, x, y, scale: num(item.scale, .2, 4) ?? 1, light: item.light === true, drawing };
}
// A checked copy of the room, or null when it is not one (the app then says it could not be loaded). A bad item is left out
// and the others stay; a room that lists items of which none can be used is not a room either.
export function cleanRoom(room) {
  if (!room || typeof room !== 'object' || !Number.isSafeInteger(room.version) || !Array.isArray(room.items)) return null;
  const taken = new Set(), items = room.items.slice(0, 40).map((item, index) => cleanItem(item, index, taken)).filter(Boolean);
  if (room.items.length && !items.length) return null;
  return { version: room.version, wall: colour(room.wall, '#e8dcc8'), floor: colour(room.floor, '#b08968'), lamp: ['on', 'off'].includes(room.lamp) ? room.lamp : 'auto', items };
}

// ---------- Where things are ----------

const ARGS = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 };
// The box around path data: end and control points, and whole radii for arcs, so it may be a little too large, never too small.
function pathPoints(d) {
  const points = []; let x = 0, y = 0, startX = 0, startY = 0;
  for (const [, letter, rest] of d.matchAll(/([a-z])([^a-z]*)/gi)) {
    const name = letter.toUpperCase(), size = ARGS[name], relative = letter !== name;
    if (name === 'Z') { x = startX; y = startY; continue; }
    if (!size) continue;
    const n = (rest.match(/[+-]?(?:\d+\.?\d*|\.\d+)/g) ?? []).map(Number);
    for (let i = 0; i + size <= n.length; i += size) {
      const ox = relative ? x : 0, oy = relative ? y : 0;
      if (name === 'H') x = ox + n[i];
      else if (name === 'V') y = oy + n[i];
      else if (name === 'A') {
        // Radii too small for the chord are scaled up by the browser, so the chord counts too.
        const fromX = x, fromY = y; x = ox + n[i + 5]; y = oy + n[i + 6];
        const reach = Math.max(n[i], n[i + 1], Math.hypot(x - fromX, y - fromY) / 2 * Math.max(1, Math.max(n[i], n[i + 1]) / (Math.min(n[i], n[i + 1]) || 1))) * 2;
        const r = Math.min(reach, 400);
        points.push([Math.min(fromX, x) - r, Math.min(fromY, y) - r], [Math.max(fromX, x) + r, Math.max(fromY, y) + r]);
      } else {
        for (let k = 0; k < size; k += 2) points.push([ox + n[i + k], oy + n[i + k + 1]]);
        if (name === 'S' || name === 'T') points.push([2 * x - ox - n[i], 2 * y - oy - n[i + 1]]);
        x = ox + n[i + size - 2]; y = oy + n[i + size - 1];
      }
      if (name === 'M' && i === 0) { startX = x; startY = y; }
      points.push([x, y]);
    }
  }
  return points;
}
function centre(s) {
  if (s.type === 'rect') return [s.x + s.w / 2, s.y + s.h / 2];
  if (s.type === 'circle' || s.type === 'ellipse') return [s.cx, s.cy];
  if (s.type === 'line') return [(s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2];
  return [0, 0];
}
function shapePoints(s) {
  const box = (x1, y1, x2, y2) => [[x1, y1], [x2, y1], [x2, y2], [x1, y2]];
  let points;
  if (s.type === 'rect') points = box(s.x, s.y, s.x + s.w, s.y + s.h);
  else if (s.type === 'circle') points = box(s.cx - s.r, s.cy - s.r, s.cx + s.r, s.cy + s.r);
  else if (s.type === 'ellipse') points = box(s.cx - s.rx, s.cy - s.ry, s.cx + s.rx, s.cy + s.ry);
  else if (s.type === 'line') points = [[s.x1, s.y1], [s.x2, s.y2]];
  else if (s.type === 'text') { const half = s.text.length * s.size * .36; points = box(s.x - half, s.y - s.size, s.x + half, s.y + s.size * .3); }
  else points = pathPoints(s.d);
  if (s.rotation) {
    const [cx, cy] = centre(s), a = s.rotation * Math.PI / 180, cos = Math.cos(a), sin = Math.sin(a);
    points = points.map(([x, y]) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos]);
  }
  return { points, pad: s.stroke === 'none' ? 0 : s.strokeWidth / 2 };
}
// The box of an item in room coordinates (not clipped to the room).
export function itemBounds(item) {
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const shape of item.drawing) {
    const { points, pad } = shapePoints(shape);
    for (const [x, y] of points) { left = Math.min(left, x - pad); right = Math.max(right, x + pad); top = Math.min(top, y - pad); bottom = Math.max(bottom, y + pad); }
  }
  if (!(right >= left)) left = top = right = bottom = 0;
  return { x: item.x + left * item.scale, y: item.y + top * item.scale, w: (right - left) * item.scale, h: (bottom - top) * item.scale };
}
// Where to point at an item: its box inside the room, never too small to tap (30 is 24 px on a 360 px phone).
export function hitBox(item, min = 30) {
  const b = itemBounds(item);
  const span = (from, size, limit) => {
    const a = Math.min(limit, Math.max(0, from)), z = Math.min(limit, Math.max(0, from + size)), length = Math.max(min, z - a);
    return [Math.min(limit - length, Math.max(0, (a + z) / 2 - length / 2)), length];
  };
  const [x, w] = span(b.x, b.w, ROOM.width), [y, h] = span(b.y, b.h, ROOM.height);
  return { x, y, w, h };
}

// ---------- Colours ----------

const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
export const mix = (a, b, t) => { const to = rgb(b); return '#' + rgb(a).map((v, i) => Math.round(v + (to[i] - v) * t).toString(16).padStart(2, '0')).join(''); };
const SKY = { night: ['#1c2448', '#34407a', '#5a5f96'], dawn: ['#8ea6db', '#f3bfc4', '#ffdcb0'], day: ['#7cc3ee', '#aadcf5', '#e6f6fa'], dusk: ['#6d62ab', '#e78fa3', '#ffb27d'] };
const VEIL = { clear: ['#ffffff', '#ffffff', 0], cloudy: ['#c3ccd6', '#474c68', .5], rain: ['#93a2b3', '#2e3550', .72], snow: ['#dbe2ec', '#5a6288', .7],
  fog: ['#e2e0da', '#62667c', .82], storm: ['#626980', '#232540', .86] };
const LAND = { day: ['#a9cf97', '#86b981'], dawn: ['#b3b79a', '#8fa184'], dusk: ['#8f7c92', '#6f6480'], night: ['#36426b', '#293257'] };
// The room's own light: a colour laid over it (multiplied, see .room-dim) and how strongly.
const DIM = { night: ['#6d608f', .92], dusk: ['#d9a59e', .52], dawn: ['#cfc0de', .45], day: ['#b0a2b4', 0] };
const GLOOM = { cloudy: .16, rain: .3, snow: .07, fog: .14, storm: .66 };

// ---------- Drawing ----------

export function createRoomPainter(document) {
  const n = (tag, attributes = {}, ...children) => {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attributes)) if (value !== null && value !== undefined) node.setAttribute(key, typeof value === 'number' ? String(Math.round(value * 100) / 100) : value);
    for (const child of children.flat(3)) if (child) node.append(child);
    return node;
  };
  const p = (d, fill, more = {}) => n('path', { d, fill, ...more });
  const ink = (d, stroke, width, more = {}) => n('path', { d, fill: 'none', stroke, 'stroke-width': width, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', ...more });
  const layer = (name, ...children) => n('svg', { class: `room-layer room-${name}`, viewBox: `0 0 ${ROOM.width} ${ROOM.height}`, 'aria-hidden': 'true', focusable: 'false' }, ...children);
  const gradient = (id, stops, vertical = true) => n('linearGradient', { id, x1: 0, y1: 0, x2: vertical ? 0 : 1, y2: vertical ? 1 : 0 },
    stops.map(([offset, color, opacity]) => n('stop', { offset, 'stop-color': color, 'stop-opacity': opacity ?? null })));
  const glow = (id, stops) => n('radialGradient', { id }, stops.map(([offset, color, opacity]) => n('stop', { offset, 'stop-color': color, 'stop-opacity': opacity })));

  // A rectangle as a hand would draw it: corners a little off and sides that bow slightly, always the same for the same box.
  function handRect({ x, y, w, h, rx }) {
    const seed = Math.abs(x * 7.3 + y * 3.1 + w * 1.7 + h * 5.9), wild = i => Math.sin(seed + i * 2.4) * Math.min(.9, Math.min(w, h) * .07);
    const r = Math.min(Math.max(rx, Math.min(1.2, Math.min(w, h) * .12)), w / 2, h / 2), f = value => Math.round(value * 100) / 100;
    const at = (px, py) => `${f(px)} ${f(py)}`, l = x + wild(1), t = y + wild(2), R = x + w + wild(3), B = y + h + wild(4);
    return `M${at(l + r, t)} Q${at((l + R) / 2, t + wild(5))} ${at(R - r, t + wild(6) / 2)} Q${at(R, t)} ${at(R, t + r)} Q${at(R + wild(7), (t + B) / 2)} ${at(R + wild(8) / 2, B - r)}`
      + ` Q${at(R, B)} ${at(R - r, B)} Q${at((l + R) / 2, B + wild(9))} ${at(l + r, B + wild(10) / 2)} Q${at(l, B)} ${at(l, B - r)} Q${at(l + wild(11), (t + B) / 2)} ${at(l + wild(12) / 2, t + r)} Q${at(l, t)} ${at(l + r, t)} Z`;
  }
  // One stored shape as an element. Every value comes from cleanShape. outline: the same shape a little fatter in one soft
  // ink colour, painted under the item, so its silhouette gets a drawn line.
  const INK = '#6e453e';
  function shapeNode(s, outline = 0) {
    const [cx, cy] = centre(s), line = s.stroke === 'none' ? 0 : s.strokeWidth;
    const style = { fill: outline && s.fill !== 'none' ? INK : s.fill, stroke: outline ? INK : s.stroke, 'stroke-width': outline ? line + outline * 2 : line || null,
      'stroke-linejoin': 'round', opacity: s.opacity === 1 ? null : s.opacity, transform: s.rotation ? `rotate(${s.rotation} ${cx} ${cy})` : null };
    if (s.type === 'rect') return n('path', { d: handRect(s), ...style });
    if (s.type === 'circle') return n('circle', { cx: s.cx, cy: s.cy, r: s.r, ...style });
    if (s.type === 'ellipse') return n('ellipse', { cx: s.cx, cy: s.cy, rx: s.rx, ry: s.ry, ...style });
    if (s.type === 'line') return n('line', { x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, 'stroke-linecap': 'round', ...style });
    if (s.type === 'path') return n('path', { d: s.d, ...style });
    const text = n('text', { x: s.x, y: s.y, 'font-size': s.size, 'text-anchor': 'middle', 'dominant-baseline': 'alphabetic', ...style });
    text.textContent = s.text;
    return text;
  }
  const outlined = s => s.type !== 'text' && s.opacity >= .9 && (s.fill !== 'none' || s.stroke !== 'none');

  // A little shade along the lower right edge, so flat shapes get some body. The region is the item's own box, and it is
  // painted once: nothing in it moves.
  function shadeFilter(id, b) {
    return n('filter', { id, filterUnits: 'userSpaceOnUse', x: b.x - 5, y: b.y - 5, width: b.w + 10, height: b.h + 10, 'color-interpolation-filters': 'sRGB' },
      n('feOffset', { in: 'SourceAlpha', dx: '-2.4', dy: '-2.8', result: 'moved' }),
      n('feGaussianBlur', { in: 'moved', stdDeviation: '1.6', result: 'soft' }),
      n('feComposite', { in: 'SourceAlpha', in2: 'soft', operator: 'out', result: 'edge' }),
      n('feColorMatrix', { in: 'edge', type: 'matrix', values: '0 0 0 0 .42  0 0 0 0 .18  0 0 0 0 .28  0 0 0 .3 0', result: 'shade' }),
      n('feMerge', {}, ['SourceGraphic', 'shade'].map(name => n('feMergeNode', { in: name }))));
  }

  function wallAndFloor(id, room, { phase, look }) {
    const { wall, floor } = room, W = ROOM.width, H = ROOM.height, F = ROOM.floorY;
    const light = mix(wall, '#ffffff', .28), deep = mix(wall, '#8a5a4a', .16), line = mix(floor, '#4a2a22', .34);
    const stripes = [], sprigs = [];
    for (let i = 0; i < 9; i++) { const x = 8 + i * 46; stripes.push(p(`M${x} 0 Q${x + 1.6} 70 ${x - .4} 130 T${x + .6} ${F} H${x + 21} Q${x + 22.4} 120 ${x + 20.6} 60 T${x + 21.4} 0 Z`, light, { opacity: .5 })); }
    // Little blossoms on the paper, staggered from stripe to stripe.
    for (let i = 0; i < 9; i++) for (let j = 0; j < 4; j++) {
      const x = 41.5 + i * 46, y = 20 + j * 50 + (i % 2) * 25;
      if (y > F - 20) continue;
      sprigs.push(n('g', { fill: deep, opacity: .42 }, [0, 1, 2, 3, 4].map(k => n('circle', { cx: x + Math.sin(k * 1.257) * 2.1, cy: y - Math.cos(k * 1.257) * 2.1, r: 1.35 })), p(`M${x + .2} ${y + 3.6} q1.2 2.6 .2 5.4 q-2.6 -.6 -2.8 -3 q1.6 .2 2.6 1.6`, deep)), n('circle', { cx: x, cy: y, r: .95, fill: light }));
    }
    const planks = [], rows = [F, 224, 241, 261, 284, H + 2];
    rows.slice(0, -1).forEach((y, row) => {
      const next = rows[row + 1], step = 74 + row * 17, start = -((row * 47) % step);
      for (let x = start, k = 0; x < W; x += step, k++) {
        if ((k + row) % 3 === 0) planks.push(n('rect', { x, y, width: step, height: next - y, fill: (k + row) % 2 ? mix(floor, '#ffffff', .1) : mix(floor, '#5b3325', .09) }));
        planks.push(ink(`M${x} ${y + 1} q.7 ${(next - y) / 2} -.3 ${next - y - 2}`, line, .9, { opacity: .5 }));
        planks.push(ink(`M${x + step * .28} ${(y + next) / 2 - 1} q${step * .14} -1.6 ${step * .3} .2`, line, .7, { opacity: .24 }));
      }
      if (row) planks.push(ink(`M0 ${y} C90 ${y - 1.1} 170 ${y + 1.2} 260 ${y - .2} S350 ${y + .9} ${W} ${y}`, line, 1, { opacity: .5 }));
    });
    const sun = look !== 'clear' ? null : { day: ['#fff3c4', .5], dawn: ['#ffd9b0', .34], dusk: ['#ffb88a', .34] }[phase];
    return [n('rect', { x: 0, y: 0, width: W, height: F + 1, fill: wall }), stripes, sprigs,
      n('rect', { x: 0, y: 0, width: W, height: F, fill: `url(#${id}wall)` }),
      n('rect', { x: 0, y: F, width: W, height: H - F, fill: floor }), planks,
      n('rect', { x: 0, y: F, width: W, height: H - F, fill: `url(#${id}floor)` }),
      p(`M0 ${F - 11} C120 ${F - 12} 260 ${F - 10.2} ${W} ${F - 11.2} V${F} C260 ${F + .8} 140 ${F - .6} 0 ${F + .3} Z`, mix(wall, '#fffaf2', .62)),
      ink(`M0 ${F - 11} C120 ${F - 12} 260 ${F - 10.2} ${W} ${F - 11.2} M0 ${F - 8.4} C130 ${F - 9.1} 270 ${F - 7.7} ${W} ${F - 8.5}`, deep, .9, { opacity: .8 }),
      ink(`M0 ${F + .3} C140 ${F - .6} 260 ${F + .8} ${W} ${F}`, mix(floor, '#3c211c', .5), 1.3),
      // Light from the window lies on the floor.
      sun && n('g', { fill: sun[0], opacity: sun[1] }, p('M84 226 L128 225 L150 252 L99 254 Z'), p('M133 225 L176 224 L206 250 L155 252 Z'),
        p('M101 257 L152 255 L178 288 L118 291 Z'), p('M157 255 L209 253 L242 286 L184 288 Z'))];
  }

  const cloud = (x, y, s, fill, opacity = 1) => p('M-20 6 C-27 6 -28 -3 -20 -4 C-20 -12 -9 -15 -4 -9 C1 -17 15 -14 14 -5 C23 -6 26 5 17 6 C6 7.4 -8 7.2 -20 6 Z', fill, { transform: `translate(${x} ${y}) scale(${s})`, opacity });
  const star = (x, y, r, opacity) => p(`M${x} ${y - r} Q${x} ${y} ${x + r} ${y} Q${x} ${y} ${x} ${y + r} Q${x} ${y} ${x - r} ${y} Q${x} ${y} ${x} ${y - r} Z`, '#fff4cf', { opacity });

  // The view through the glass. Without known weather: the sky of that hour and nothing else.
  function view(id, { phase, look }) {
    const { x, y, w, h } = ROOM.pane, dark = phase === 'night', sky = n('rect', { class: 'room-sky', x, y, width: w, height: h, fill: `url(#${id}sky)` });
    if (!look) return [sky];
    const out = [sky], [dayVeil, nightVeil] = VEIL[look], veil = dark ? nightVeil : phase === 'day' ? dayVeil : mix(dayVeil, nightVeil, .35);
    const low = phase === 'dawn' || phase === 'dusk';
    if (look === 'clear') {
      if (dark) out.push(n('circle', { cx: 121, cy: 65, r: 22, fill: `url(#${id}moon)` }), p('M125 54 A11.5 11.5 0 1 0 131.5 71 A9.6 9.6 0 0 1 125 54 Z', '#fff2c9'),
        [[57, 58, 2.4, .95], [72, 72, 1.7, .8], [84, 54, 2, .9], [98, 66, 1.4, .7], [63, 88, 1.5, .7], [103, 88, 1.8, .8], [138, 92, 1.5, .7], [88, 84, 1.2, .6]].map(s => star(...s)));
      else out.push(n('circle', { cx: low ? 108 : 122, cy: low ? 96 : 65, r: low ? 34 : 26, fill: `url(#${id}moon)` }), n('circle', { cx: low ? 108 : 122, cy: low ? 97 : 65, r: low ? 12 : 9.5, fill: low ? '#ffe0a3' : '#fff1b0' }),
        !low && cloud(68, 66, .55, '#ffffff', .85));
    } else if (look === 'cloudy') {
      const bright = mix(veil, '#ffffff', dark ? .16 : .72), shade = mix(veil, dark ? '#20243e' : '#8e9db3', .3);
      out.push(cloud(122, 60, .95, shade, .9), cloud(68, 62, 1.15, shade, .9), cloud(66, 59, 1.1, bright), cloud(112, 74, 1.25, bright), cloud(84, 86, .7, bright, .8));
    } else if (look === 'fog') out.push(n('rect', { x, y: 84, width: w, height: 40, fill: veil, opacity: .5 }));
    else {
      const dim = look === 'storm' ? .42 : look === 'rain' ? .2 : 0, top = mix(veil, dark ? '#14162c' : look === 'snow' ? '#aeb9cc' : '#4d5569', dim + .08), front = mix(top, '#ffffff', look === 'snow' ? .3 : .12);
      out.push(cloud(60, 50, 1.3, top), cloud(98, 49, 1.5, top), cloud(134, 51, 1.3, top), cloud(78, 56, 1.15, front), cloud(120, 58, 1.2, front));
      if (look === 'storm') out.push(p('M103 62 L91 83 L100 82 L92 103 L113 77 L103 78 L112 62 Z', '#fff0a6', { class: 'room-bolt', stroke: '#ffd45e', 'stroke-width': .8, 'stroke-linejoin': 'round' }), n('circle', { cx: 101, cy: 80, r: 26, fill: `url(#${id}moon)`, opacity: .8 }));
    }
    // Hills and a neighbour's house, in the light of the hour.
    const snowy = look === 'snow', haze = look === 'fog' ? .62 : look === 'clear' ? 0 : .3;
    const land = LAND[phase].map(c => mix(snowy ? mix(c, dark ? '#8f9bc4' : '#f7f9fd', .86) : c, veil, haze * (snowy ? .4 : 1)));
    const wallColour = mix(mix('#f0d3b4', dark ? '#2b3157' : '#ffffff', dark ? .68 : .1), veil, haze), roof = snowy ? land[0] : mix(mix('#c9765a', dark ? '#262b50' : '#c9765a', .66), veil, haze);
    out.push(p('M44 111 C60 100 78 101 95 107 S128 101 146 106 V126 H44 Z', land[0]),
      p('M116 111 V100.5 L124 94.5 L132.5 100.5 V111 Z', wallColour), p('M113.6 101.6 L124 92.6 L135 101.6 L132.6 103 L124 96.2 L116 103 Z', roof),
      n('rect', { x: 121.6, y: 102.2, width: 4.6, height: 4.8, rx: .6, fill: isDark(phase) || look === 'storm' ? '#ffd98a' : mix('#7f94a8', veil, haze) }),
      p('M64 113 q-1 -5 -.4 -8 q-6 .2 -5.4 -5 q-1.4 -6.4 5 -6.6 q6.6 -.2 6 6 q1.6 5 -3.8 5.4 q-.2 4 .6 8 Z', land[1]),
      p('M44 117 C66 109 86 113 104 116 S132 112 146 114 V126 H44 Z', land[1]));
    if (look === 'fog') for (const [dy, thick, o] of [[82, 8, .5], [94, 9, .62], [106, 10, .66]]) out.push(p(`M40 ${dy} C62 ${dy - 5} 82 ${dy + 4} 102 ${dy - 1} S134 ${dy - 4} 152 ${dy} V${dy + thick} C130 ${dy + thick + 4} 112 ${dy + thick - 3} 90 ${dy + thick + 1} S58 ${dy + thick + 3} 40 ${dy + thick} Z`, mix(veil, '#ffffff', dark ? .12 : .4), { opacity: o }));
    return out;
  }

  const MUNTINS = 'M93 46 Q93.6 84 93 122 H97.2 Q96.6 84 97.2 46 Z M46 81.6 Q95 80.8 144 81.6 V85 Q95 84.4 46 85.2 Z';
  const CURTAIN = 'M-9 -5 C-3 -3.4 6 -3.6 13 -5 C14 24 11 45 -1 60 C3 68 3.4 82 2.6 95 C-2 97.4 -6 94.6 -9.6 96 C-11 60 -8.4 28 -9 -5 Z';
  const DRAPES = ['translate(42 41)', 'translate(148 41) scale(-1 1)'];
  function windowFrame({ phase, look }) {
    const wood = '#fff4e6', edge = '#a87f68', side = '#ead2bc';
    const bars = 'M40.4 41 Q95 39.4 149.8 40.6 Q150.8 86 149.8 129.6 Q94 130.8 40.2 129.8 Q39.2 84 40.4 41 Z M46 46.2 Q45.6 84 46.2 121.8 Q95 122.6 144 121.8 Q144.6 84 143.8 46.2 Q95 45.4 46 46.2 Z';
    const folds = 'M-4 -3 C-3.4 22 -4 42 -6 58 M3 -3 C3.6 22 1.6 42 -3.4 58 M9 -3.6 C9.2 20 6 42 -1.6 58 M-6 64 C-5.4 76 -5.6 86 -6.4 94 M-2.4 63 C-1 76 -1.2 86 -1.8 94.6';
    const drape = transform => n('g', { transform }, n('path', { d: CURTAIN, class: 'room-curtain', stroke: edge, 'stroke-width': 1, 'stroke-linejoin': 'round' }), ink(folds, edge, .8, { opacity: .42 }), n('path', { d: 'M-9.6 57.4 C-6 60 -3 60.4 .4 58.6 L-.4 63 C-4 64.6 -7 64 -9.6 62 Z', class: 'room-tie', stroke: edge, 'stroke-width': .8 }));
    return [
      // A soft reflection on the glass, drops when it rains, snow on the ledge.
      p('M50 100 L82 47 L92 47 L50 116 Z', '#ffffff', { opacity: phase === 'night' ? .05 : .13 }),
      (look === 'rain' || look === 'storm') && [[53, 71, 1.5], [66, 101, 1.8], [87, 60, 1.3], [104, 93, 1.7], [116, 71, 1.3], [136, 106, 1.8], [128, 86, 1.2], [79, 113, 1.4]].map(([x, y, r]) => p(`M${x} ${y - r * 1.8} Q${x + r * 1.3} ${y} ${x} ${y + r} Q${x - r * 1.3} ${y} ${x} ${y - r * 1.8} Z`, '#f1f8ff', { opacity: .7 })),
      look === 'snow' && ['M46 122.4 V116.6 C54 112.6 66 116.2 76 115 C84 113.8 88 117.2 94.6 116.6 V122.4 Z', 'M95.4 122.4 V116 C104 113 112 117 122 115 C132 113 138 115 144 113.4 V122.4 Z'].map(d => p(d, { night: '#a9b4dc', dusk: '#e9d3e2' }[phase] ?? '#fbfdff')),
      p(MUNTINS, wood, { stroke: edge, 'stroke-width': .8 }),
      p(bars, wood, { 'fill-rule': 'evenodd', stroke: edge, 'stroke-width': 1.1, 'stroke-linejoin': 'round' }),
      p('M36.6 125.4 Q95 123.8 153.6 125.2 Q154.4 128 153.2 131 Q95 132.4 37 131.2 Q35.8 128 36.6 125.4 Z', side, { stroke: edge, 'stroke-width': 1.1 }),
      DRAPES.map(drape),
      ink('M28 36.4 Q95 34.8 162 36.2', '#8d6350', 2.6), n('circle', { cx: 27.6, cy: 36.4, r: 3, fill: '#a87f68' }), n('circle', { cx: 162.6, cy: 36.2, r: 3, fill: '#a87f68' })];
  }

  // Rain or snow for the glass: tall sheets that repeat every half, moved by the stylesheet with transform only.
  function fallSheets(look) {
    if (!['rain', 'storm', 'snow'].includes(look)) return [];
    const snow = look === 'snow', amount = look === 'storm' ? [22, 26] : snow ? [15, 20] : [13, 18];
    return amount.map((count, far) => {
      const marks = [];
      for (let i = 0; i < count; i++) {
        // Evenly scattered without a random source: the golden ratio in x, steps in y.
        const x = ((i * 61.8 + far * 23) % 100) * .98, y = (i + .5) / count * 76;
        for (const dy of [0, 76]) marks.push(snow ? n('circle', { cx: x, cy: y + dy, r: (far ? .8 : 1.35) + (i % 3) * .25, fill: '#ffffff' })
          : n('line', { x1: x, y1: y + dy - (far ? 2.6 : 4), x2: x, y2: y + dy + (far ? 2.6 : 4), stroke: '#eaf4ff', 'stroke-width': far ? .6 : 1, 'stroke-linecap': 'round' }));
      }
      return n('svg', { class: `room-sheet ${far ? 'far' : 'near'}`, viewBox: '0 0 98 152', preserveAspectRatio: 'none', 'aria-hidden': 'true', focusable: 'false' }, marks);
    });
  }

  // id: a prefix for the gradient names, one per scene on the page. Returns the layers, back to front.
  function paintRoom(room, scene, id) {
    const lit = lampOn(room.lamp, scene.phase), { x, y, w, h } = ROOM.pane, dark = scene.phase === 'night';
    const veil = scene.look ? VEIL[scene.look] : VEIL.clear, sky = SKY[scene.phase].map(c => mix(c, dark ? veil[1] : scene.phase === 'day' ? veil[0] : mix(veil[0], veil[1], .35), veil[2] * (scene.phase === 'day' || dark ? 1 : .8)));
    const [dimColour, dimBase] = DIM[scene.phase], dim = Math.min(.95, (dimBase + (GLOOM[scene.look] ?? 0) * (1 - dimBase)) * (lit ? .8 : 1));
    const boxes = room.items.map(itemBounds), lights = [];
    if (lit) room.items.forEach((item, i) => { if (item.light) lights.push({ x: boxes[i].x + boxes[i].w / 2, y: boxes[i].y + boxes[i].h * .32, r: Math.min(130, 74 + Math.max(boxes[i].w, boxes[i].h) * .5) }); });
    const back = layer('back', n('defs', {}, gradient(id + 'sky', [[0, sky[0]], [.6, sky[1]], [1, sky[2]]]),
      gradient(id + 'wall', [[0, '#7a4048', .07], [.35, '#fff6e6', .1], [1, '#8a4a38', .06]]), gradient(id + 'floor', [[0, '#3c1f1c', .16], [.35, '#3c1f1c', .02], [1, '#ffe9cc', .16]]),
      glow(id + 'moon', [[0, '#fff3cf', .7], [.45, '#fff0c4', .22], [1, '#fff0c4', 0]]), n('clipPath', { id: id + 'pane' }, n('rect', { x, y, width: w, height: h }))),
    wallAndFloor(id, room, scene), n('g', { 'clip-path': `url(#${id}pane)`, class: 'room-view' }, view(id, scene)));
    const items = room.items.map((item, i) => {
      const b = boxes[i], bottom = b.y + b.h, resting = restsOn(b, boxes.slice(0, i));
      // Things on the floor get a soft shadow; what hangs, stands on furniture or lies flat (a rug) does not.
      return n('g', { class: 'room-item' },
        bottom > ROOM.floorY + 8 && b.w > 4 && b.w < b.h * 3 && n('ellipse', { cx: b.x + b.w / 2 + 2, cy: Math.min(ROOM.height - 2, bottom - .5), rx: b.w * .54 + 3, ry: Math.min(8, 2.6 + b.w * .035), fill: '#3a1d20', opacity: .2 }),
        resting && n('ellipse', { class: 'room-contact', cx: b.x + b.w / 2 + 1.5, cy: bottom + SINK, rx: b.w * .42 + 2, ry: 2, fill: '#3a1d20', opacity: .3 }),
        n('g', { filter: `url(#${id}shade${i})`, transform: resting ? `translate(0 ${SINK})` : null }, n('g', { transform: `translate(${item.x} ${item.y}) scale(${item.scale})` }, item.drawing.filter(outlined).map(s => shapeNode(s, .8 / item.scale)), item.drawing.map(s => shapeNode(s)))));
    });
    const front = layer('front', n('defs', {}, n('clipPath', { id: id + 'room' }, n('rect', { x: 0, y: 0, width: ROOM.width, height: ROOM.height })),
      boxes.map((b, i) => shadeFilter(`${id}shade${i}`, clip(b))), glow(id + 'warm', [[0, '#ffdf9c', .72], [.3, '#ffcb80', .34], [.65, '#ffb870', .11], [1, '#ffb070', 0]]),
      glow(id + 'hole', [[0, '#000000', 1], [.45, '#000000', .72], [1, '#000000', 0]]),
      n('mask', { id: id + 'dark', maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: ROOM.width, height: ROOM.height }, n('rect', { x: 0, y: 0, width: ROOM.width, height: ROOM.height, fill: '#ffffff' }),
        n('rect', { x, y, width: w, height: h, fill: '#000000' }), p(MUNTINS, '#ffffff'), DRAPES.map(transform => p(CURTAIN, '#ffffff', { transform })), lights.map(l => n('circle', { cx: l.x, cy: l.y, r: l.r * 1.25, fill: `url(#${id}hole)` })))),
    n('g', { 'clip-path': `url(#${id}room)` }, windowFrame(scene), items,
      dim > 0 && n('rect', { class: 'room-dim', x: 0, y: 0, width: ROOM.width, height: ROOM.height, fill: dimColour, opacity: dim, mask: `url(#${id}dark)` }),
      lights.map(l => n('circle', { class: 'room-glow', cx: l.x, cy: l.y, r: l.r, fill: `url(#${id}warm)`, opacity: dark ? 1 : isDark(scene.phase) ? .8 : .5 }))));
    return { back, fall: fallSheets(scene.look), front, lit };
  }
  return { paintRoom, shapeNode };
}
// Something that stands on the top edge of a wider thing drawn before it (the lamp on the desk) is drawn a little lower, on
// the surface instead of behind it, with a small shadow where it touches. The stored place stays as it is.
const SINK = 4;
const restsOn = (b, others) => others.some(o => Math.abs(b.y + b.h - o.y) <= 3 && o.w > 24 && b.w <= o.w * .7 && b.x + b.w / 2 > o.x && b.x + b.w / 2 < o.x + o.w);
// A filter never needs more than the room itself (a stored drawing may reach far outside it).
function clip(b) {
  const x = Math.max(-10, Math.min(ROOM.width, b.x)), y = Math.max(-10, Math.min(ROOM.height, b.y));
  return { x, y, w: Math.max(1, Math.min(ROOM.width + 10, b.x + b.w) - x), h: Math.max(1, Math.min(ROOM.height + 10, b.y + b.h) - y) };
}
