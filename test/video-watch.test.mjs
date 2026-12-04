import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, readFileSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FileStore } from '../src/files.mjs';
import { VideoWatcher, videoOperation, VIDEO_LIMITS } from '../src/video-watch.mjs';
import { toolInput as parseToolCall } from '../src/scheduler-mcp.mjs';

function setup(t, { transcriber = null, ffmpeg = 'ffmpeg' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'video-watch-')), A = randomUUID(), ws = join(dir, 'ws'), outside = join(dir, 'outside');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [ws, outside, join(dir, 'data')]) mkdirSync(path, { mode: 0o700 });
  mkdirSync(join(ws, 'inbox', 'thread'), { recursive: true });
  const db = new DatabaseSync(':memory:');
  const files = new FileStore({ store: { db }, dataDir: join(dir, 'data'), workspaceFor: () => ({ dir: ws }) });
  const video = new VideoWatcher({ files, transcriber, ffmpeg });
  return { dir, A, ws, outside, video, call: path => videoOperation(video, A, { path }) };
}
const make = (file, seconds, audio = true) => execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', `testsrc=duration=${seconds}:size=320x240:rate=10`,
  ...(audio ? ['-f', 'lavfi', '-i', `sine=duration=${seconds}`, '-shortest'] : []), '-pix_fmt', 'yuv420p', ...(file.endsWith('.mov') ? ['-f', 'mov'] : []), file]);
const hasFfmpeg = () => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } };

test('watch_video maps to the video action with exactly one path', () => {
  const ok = parseToolCall('watch_video', { path: 'inbox/t/a.mov' });
  assert.deepEqual(ok, { action: 'video', input: { path: 'inbox/t/a.mov' } });
  assert.notEqual(parseToolCall('watch_video', { path: 'a', extra: 1 })?.action, 'video');
  assert.notEqual(parseToolCall('watch_video', { path: 5 })?.action, 'video');
});

test('real mp4 and mov files get frames in the workspace and a transcript', { skip: !hasFfmpeg() && 'ffmpeg is not installed' }, async t => {
  const transcribed = [];
  const f = setup(t, { transcriber: { transcribe: async file => { transcribed.push(file); return { language: 'fr', text: ' Bonjour ' }; } } });
  for (const name of ['clip.mp4', 'Enregistrement d\'écran $(touch pwned) `x`.mov']) {
    make(join(f.ws, 'inbox', 'thread', name), 4);
    const { status, body } = await f.call('inbox/thread/' + name);
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.frames.length, 3);
    assert.ok(body.frames.every(frame => frame.path.startsWith(join(f.ws, 'inbox', 'video-frames')) && readFileSync(frame.path).subarray(0, 2).toString('hex') === 'ffd8'));
    assert.deepEqual(body.transcript, { language: 'fr', text: 'Bonjour' });
    assert.equal(body.limits.maxFrames, VIDEO_LIMITS.frames);
    assert.ok(Math.abs(body.duration - 4) < 1);
  }
  assert.ok(transcribed.every(file => !file.includes('Enregistrement')), 'the file name never reaches the transcriber or a command');
});

test('no speech, missing transcriber and silent video give notes', { skip: !hasFfmpeg() && 'ffmpeg is not installed' }, async t => {
  const f = setup(t, { transcriber: { transcribe: async () => ({ text: '  ' }) } });
  make(join(f.ws, 'inbox', 'thread', 'q.mp4'), 2, false);
  assert.ok((await f.call('inbox/thread/q.mp4')).body.notes.includes('No speech heard.'));
  const g = setup(t); make(join(g.ws, 'inbox', 'thread', 'q.mp4'), 2);
  const body = (await g.call('inbox/thread/q.mp4')).body;
  assert.equal(body.transcript, null); assert.match(body.notes[0], /not set up/); assert.equal(body.frames.length, 3);
  const h = setup(t, { transcriber: { transcribe: async () => { throw new Error('no audio'); } } }); make(join(h.ws, 'inbox', 'thread', 'q.mp4'), 2, false);
  assert.match((await h.call('inbox/thread/q.mp4')).body.notes[0], /could not be transcribed/);
});

test('too long videos give a note and no frames; undecodable video gives a note, not a crash', { skip: !hasFfmpeg() && 'ffmpeg is not installed' }, async t => {
  const f = setup(t);
  make(join(f.ws, 'inbox', 'thread', 'long.mp4'), 601, false);
  const long = (await f.call('inbox/thread/long.mp4')).body;
  assert.deepEqual(long.frames, []); assert.match(long.notes[0], /longer than 10 minutes/);
  // A valid mp4 header followed by garbage cannot be decoded.
  const bad = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(16), Buffer.from('not really a video')]);
  writeFileSync(join(f.ws, 'inbox', 'thread', 'bad.mp4'), bad);
  const result = await f.call('inbox/thread/bad.mp4');
  assert.equal(result.status, 200); assert.deepEqual(result.body.frames, []); assert.match(result.body.notes[0], /could not be decoded/);
});

test('a longer video than the transcript limit still gets frames, with a note', { skip: !hasFfmpeg() && 'ffmpeg is not installed' }, async t => {
  const f = setup(t, { transcriber: { transcribe: async () => { throw new Error('must not be called'); } } });
  make(join(f.ws, 'inbox', 'thread', 'mid.mp4'), 310, false);
  const body = (await f.call('inbox/thread/mid.mp4')).body;
  assert.equal(body.frames.length, VIDEO_LIMITS.frames); assert.match(body.notes.join(' '), /longer than 5 minutes/);
});

test('paths outside the workspace, links, folders, non-videos, big and missing files are refused', async t => {
  const f = setup(t, { ffmpeg: '/nonexistent/ffmpeg' });
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);
  writeFileSync(join(f.outside, 'secret.mp4'), mp4);
  writeFileSync(join(f.ws, 'inbox', 'thread', 'ok.mp4'), mp4);
  writeFileSync(join(f.ws, 'inbox', 'thread', 'notes.mp4'), 'just text pretending to be an mp4');
  symlinkSync(join(f.outside, 'secret.mp4'), join(f.ws, 'inbox', 'thread', 'link.mp4'));
  symlinkSync(f.outside, join(f.ws, 'inbox', 'dir'));
  linkSync(join(f.outside, 'secret.mp4'), join(f.ws, 'inbox', 'thread', 'hard.mp4'));
  const code = async path => { const r = await f.call(path); assert.notEqual(r.status, 200, path); return r.body.error.code; };
  assert.equal(await code('../outside/secret.mp4'), 'VIDEO_PATH_REJECTED');
  assert.equal(await code(join(f.outside, 'secret.mp4')), 'VIDEO_PATH_REJECTED');
  assert.equal(await code('inbox/thread/link.mp4'), 'VIDEO_PATH_REJECTED');
  assert.equal(await code('inbox/dir/secret.mp4'), 'VIDEO_PATH_REJECTED');
  assert.equal(await code('inbox/thread/hard.mp4'), 'VIDEO_PATH_REJECTED');
  assert.equal(await code('inbox/thread'), 'VIDEO_PATH_REJECTED');
  assert.equal(await code('inbox/thread/missing.mp4'), 'VIDEO_NOT_FOUND');
  assert.equal(await code('inbox/thread/notes.mp4'), 'VIDEO_NOT_VIDEO');
  assert.equal(await code('https://example.com/a.mp4'), 'VIDEO_NOT_FOUND');
  assert.equal(await code(''), 'VIDEO_INVALID_PATH');
  assert.equal(await code('a\nb.mp4'), 'VIDEO_INVALID_PATH');
  assert.equal((await videoOperation(f.video, f.A, { path: 'x', extra: 1 })).body.error.code, 'VIDEO_INVALID_PATH');
  assert.equal((await videoOperation(null, f.A, { path: 'x' })).status, 503);
  // Valid video header but ffmpeg missing: a note, not a crash.
  const ok = (await f.call('inbox/thread/ok.mp4')); assert.equal(ok.status, 200); assert.deepEqual(ok.body.frames, []);
  // Too large: a sparse file over the limit is refused before it is read.
  const big = join(f.ws, 'inbox', 'thread', 'big.mp4'); writeFileSync(big, mp4); execFileSync('truncate', ['-s', String(VIDEO_LIMITS.video + 1), big]);
  assert.equal(await code('inbox/thread/big.mp4'), 'VIDEO_TOO_LARGE');
});
