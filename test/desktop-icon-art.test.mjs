// #113: the Windows desktop icons are the companion on a transparent background, filling the square.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { withDot } = require('../desktop/src/dot.js');
const { icoImages } = require('../desktop/src/exe-icon.js');
const read = (p) => fs.readFileSync(new URL(`../desktop/${p}`, import.meta.url));

// Minimal PNG decoder (8-bit RGBA, non-interlaced, all filter types) -> { width, height, rgba }.
function decodePng(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'PNG signature');
  let o = 8, w, h, idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('latin1', o + 4, o + 8), d = buf.subarray(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); assert.equal(d[8], 8); assert.equal(d[9], 6, 'RGBA'); assert.equal(d[12], 0, 'not interlaced'); }
    if (type === 'IDAT') idat.push(d);
    o += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * 4, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const v = raw[y * (stride + 1) + 1 + x];
      const a = x >= 4 ? out[y * stride + x - 4] : 0, b = y ? out[(y - 1) * stride + x] : 0, c = x >= 4 && y ? out[(y - 1) * stride + x - 4] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      out[y * stride + x] = (v + pred) & 255;
    }
  }
  return { width: w, height: h, rgba: out };
}
const alphaAt = (img, x, y) => img.rgba[(y * img.width + x) * 4 + 3];
function check(img, label) {
  const { width: w, height: h } = img;
  for (const [x, y] of [[0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]]) assert.equal(alphaAt(img, x, y), 0, `${label} corner ${x},${y} transparent`);
  let x0 = w, x1 = -1, y0 = h, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (alphaAt(img, x, y) >= 128) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const cover = Math.max((x1 - x0 + 1) / w, (y1 - y0 + 1) / h);
  assert.ok(cover >= 0.85, `${label} opaque box covers ${cover.toFixed(2)} of the square`);
}

test('build/icon.png is transparent in the corners and the companion fills the square', () => {
  const img = decodePng(read('build/icon.png'));
  assert.equal(img.width, 512); assert.equal(img.height, 512);
  check(img, 'icon.png');
});

test('every image inside build/icon.ico is transparent in the corners and fills the square', () => {
  const ico = read('build/icon.ico');
  const n = ico.readUInt16LE(4);
  assert.deepEqual(icoImages(ico).map((i) => i.width).sort((a, b) => a - b), [16, 24, 32, 48, 64, 128, 256]);
  for (let i = 0; i < n; i++) {
    const e = 6 + i * 16, size = ico.readUInt32LE(e + 8), off = ico.readUInt32LE(e + 12), s = ico[e] || 256;
    const img = decodePng(ico.subarray(off, off + size));
    assert.equal(img.width, s); assert.equal(img.height, s);
    check(img, `icon.ico ${s}px`);
  }
});

test('package.json ships build/icon.png (tray/window icon) and keeps the .ico for the exe', () => {
  const pkg = JSON.parse(read('package.json').toString());
  assert.ok(pkg.build.files.includes('build/icon.png'));
  assert.equal(pkg.build.win.icon, 'build/icon.ico');
  assert.equal(pkg.version, '0.5.2');
});

test('the unread-dot variant keeps alpha: transparent outside the companion, opaque dot', () => {
  const img = decodePng(read('build/icon.png'));
  const size = 32, bgra = Buffer.alloc(size * size * 4);
  // nearest-neighbour downsample of the real icon into BGRA
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const s = ((y * 16 + 8) * img.width + (x * 16 + 8)) * 4, d = (y * size + x) * 4;
    bgra[d] = img.rgba[s + 2]; bgra[d + 1] = img.rgba[s + 1]; bgra[d + 2] = img.rgba[s]; bgra[d + 3] = img.rgba[s + 3];
  }
  const dotted = withDot(bgra, size);
  assert.equal(dotted[3], 0, 'top-left corner stays transparent');
  assert.equal(dotted[((size - 1) * size) * 4 + 3], 0, 'bottom-left corner stays transparent');
  const c = ((6) * size + (size - 7)) * 4; // inside the dot
  assert.equal(dotted[c + 3], 255); assert.equal(dotted[c + 2], 0xe5);
  // pixels the dot does not touch are unchanged
  assert.equal(dotted.readUInt32LE(((size - 1) * size) * 4), bgra.readUInt32LE(((size - 1) * size) * 4));
});
