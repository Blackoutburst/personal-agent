// #115: where video key frames live, how long they stay and that two calls cannot clobber each other.
// Stand-in ffmpeg/ffprobe scripts (not the real tools) keep these fast and deterministic; the last test runs the real ffmpeg when installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BootstrapStore } from '../src/store.mjs';
import { Conversations } from '../src/conversations.mjs';
import { FileStore } from '../src/files.mjs';
import { VideoWatcher, VIDEO_LIMITS } from '../src/video-watch.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(32)]);

function setup(t, { real = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'video-frames-')), ws = join(dir, 'ws'), data = join(dir, 'data'), log = join(dir, 'ffmpeg.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of [ws, data, join(ws, 'inbox', 'thread')]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const ffmpeg = join(dir, 'ffmpeg'), ffprobe = join(dir, 'ffprobe');
  writeFileSync(ffmpeg, `#!/bin/bash\necho s >> '${log}'\nsleep 0.15\nfor last; do :; done\nprintf '\\xff\\xd8\\xff' > "$last"\necho e >> '${log}'\n`);
  writeFileSync(ffprobe, '#!/bin/bash\necho codec_type=video\necho duration=4.0\n');
  chmodSync(ffmpeg, 0o700); chmodSync(ffprobe, 0o700);
  const store = new BootstrapStore(data, ROOT), A = randomUUID();
  const conversations = new Conversations({ store }); t.after(async () => { await conversations.shutdown(); store.close(); });
  const files = new FileStore({ store, dataDir: data, workspaceFor: () => ({ dir: ws }) });
  const video = new VideoWatcher({ files, ...(real ? {} : { ffmpeg, ffprobe }) });
  const framesRoot = () => join(ws, 'inbox', 'video-frames');
  const folders = () => existsSync(framesRoot()) ? readdirSync(framesRoot()).sort() : [];
  return { dir, ws, store, A, files, video, log, framesRoot, folders };
}

test('a relative and an absolute path to the same file share one frames folder', async t => {
  const f = setup(t); const file = join(f.ws, 'inbox', 'thread', 'clip.mp4'); writeFileSync(file, MP4);
  const a = await f.video.watch(f.A, 'inbox/thread/clip.mp4'), b = await f.video.watch(f.A, file), c = await f.video.watch(f.A, 'inbox/thread/../thread/./clip.mp4');
  assert.equal(a.frames.length, 3);
  assert.equal(f.folders().length, 1);
  assert.deepEqual([b, c].map(r => r.frames.map(x => x.path)), [a, a].map(r => r.frames.map(x => x.path)));
});

test('removing an uploaded file with its thread removes its frames and nothing else', async t => {
  const f = setup(t), thread = randomUUID(), now = Date.now();
  f.store.db.prepare('INSERT INTO conv_threads(id,companion_id,title,created_at,updated_at) VALUES(?,?,?,?,?)').run(thread, f.A, 'T', now, now);
  const source = async function* () { yield MP4; };
  const dto = await f.files.upload(f.A, { threadId: thread, requestId: randomUUID(), name: 'clip.mp4', size: MP4.length }, source());
  const message = randomUUID();
  f.store.db.prepare('INSERT INTO conv_messages(id,thread_id,role,text,created_at) VALUES(?,?,?,?,?)').run(message, thread, 'user', '', now);
  f.files.tx(() => f.files.bindInTransaction(f.A, thread, message, [dto.id]));
  const [incoming] = f.files.incoming(f.A, message);
  const other = join(f.ws, 'inbox', 'thread', 'other.mp4'); writeFileSync(other, MP4);
  const watched = await f.video.watch(f.A, relative(f.ws, incoming.path)); await f.video.watch(f.A, 'inbox/thread/other.mp4');
  assert.equal(watched.frames.length, 3); assert.equal(f.folders().length, 2);
  f.files.deleteThread(f.A, thread);
  assert.ok(!existsSync(incoming.path)); assert.ok(watched.frames.every(frame => !existsSync(frame.path)));
  assert.equal(f.folders().length, 1, 'only the other file\'s frames remain');
  assert.ok(existsSync(other));
});

test('kept frame folders are bounded, oldest first, and only real folders in the frames directory are touched', async t => {
  const f = setup(t), max = VIDEO_LIMITS.folders;
  mkdirSync(f.framesRoot(), { recursive: true });
  const keys = Array.from({ length: max + 5 }, (_, i) => String(i).padStart(16, '0'));
  keys.forEach((key, i) => { mkdirSync(join(f.framesRoot(), key)); writeFileSync(join(f.framesRoot(), key, 'frame-1.jpg'), 'x'); const when = new Date(1_700_000_000_000 + i * 1000); utimesSync(join(f.framesRoot(), key), when, when); });
  // Things that must survive: a link to a folder outside the workspace, a stray file, a wrongly named folder.
  const outside = join(f.dir, 'outside'); mkdirSync(outside); writeFileSync(join(outside, 'keep.txt'), 'precious');
  symlinkSync(outside, join(f.framesRoot(), 'aaaaaaaaaaaaaaaa')); writeFileSync(join(f.framesRoot(), 'note.txt'), 'n'); mkdirSync(join(f.framesRoot(), 'not-a-key'));
  const file = join(f.ws, 'inbox', 'thread', 'new.mp4'); writeFileSync(file, MP4);
  await f.video.watch(f.A, 'inbox/thread/new.mp4');
  const left = f.folders().filter(name => /^[0-9a-f]{16}$/.test(name) && name !== 'aaaaaaaaaaaaaaaa');
  assert.equal(left.length, max, 'newest ' + max + ' kept');
  assert.ok(!left.includes(keys[0]) && !left.includes(keys[5]), 'the oldest went first');
  assert.ok(left.includes(keys.at(-1)));
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'precious');
  assert.ok(existsSync(join(f.framesRoot(), 'aaaaaaaaaaaaaaaa')) && existsSync(join(f.framesRoot(), 'note.txt')) && existsSync(join(f.framesRoot(), 'not-a-key')));
});

test('nothing is removed when inbox/video-frames or the folder to remove is a link out of the workspace', async t => {
  const f = setup(t), outside = join(f.dir, 'outside'); mkdirSync(join(outside, '0123456789abcdef'), { recursive: true });
  writeFileSync(join(outside, '0123456789abcdef', 'frame-1.jpg'), 'precious');
  symlinkSync(outside, join(f.ws, 'inbox', 'video-frames'));
  assert.equal(f.files.pruneVideoFrames(f.A, 0), 0);
  assert.equal(f.files.removeVideoFrames(f.A, '/anything'), false);
  assert.equal(readFileSync(join(outside, '0123456789abcdef', 'frame-1.jpg'), 'utf8'), 'precious');
  rmSync(join(f.ws, 'inbox', 'video-frames')); mkdirSync(f.framesRoot());
  symlinkSync(outside, join(f.framesRoot(), '0123456789abcdef'));
  assert.equal(f.files.pruneVideoFrames(f.A, 0), 0);
  assert.equal(readFileSync(join(outside, '0123456789abcdef', 'frame-1.jpg'), 'utf8'), 'precious');
});

test('two simultaneous calls on the same file do not delete each other\'s frames', async t => {
  const f = setup(t); writeFileSync(join(f.ws, 'inbox', 'thread', 'clip.mp4'), MP4);
  const [a, b, c] = await Promise.all([f.video.watch(f.A, 'inbox/thread/clip.mp4'), f.video.watch(f.A, join(f.ws, 'inbox', 'thread', 'clip.mp4')), f.video.watch(f.A, 'inbox/thread/clip.mp4')]);
  for (const result of [a, b, c]) { assert.equal(result.frames.length, 3); assert.ok(result.frames.every(frame => existsSync(frame.path))); }
  const events = readFileSync(f.log, 'utf8').trim().split('\n');
  assert.equal(events.length, 18); assert.ok(events.every((event, i) => event === (i % 2 ? 'e' : 's')), 'extractions never overlapped: ' + events.join(''));
});

test('real ffmpeg: frames are written, bounded folder is kept, results keep their shape', { skip: (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return false; } catch { return 'ffmpeg is not installed'; } })() }, async t => {
  const f = setup(t, { real: true }), file = join(f.ws, 'inbox', 'thread', 'clip.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=duration=4:size=320x240:rate=10', '-pix_fmt', 'yuv420p', file]);
  const [a, b] = await Promise.all([f.video.watch(f.A, 'inbox/thread/clip.mp4'), f.video.watch(f.A, file)]);
  for (const r of [a, b]) { assert.equal(r.frames.length, 3); assert.ok(r.frames.every(x => readFileSync(x.path).subarray(0, 2).toString('hex') === 'ffd8')); assert.deepEqual(Object.keys(r).sort(), ['bytes', 'duration', 'frames', 'limits', 'name', 'notes', 'transcript']); }
  assert.equal(f.folders().length, 1);
});

// #115 round 2: the folders above the key folder are re-checked right before each removal, so a link swapped in after the earlier check is not followed.
for (const swap of ['video-frames', 'inbox']) for (const op of ['removeVideoFrames', 'pruneVideoFrames']) {
  test(`${op}: ${swap} swapped for a link after the check removes nothing outside`, async t => {
    const f = setup(t), file = join(f.ws, 'inbox', 'thread', 'clip.mp4'); writeFileSync(file, MP4);
    await f.video.watch(f.A, 'inbox/thread/clip.mp4');
    const [key] = f.folders(); assert.match(key, /^[0-9a-f]{16}$/);
    // "Another companion's" workspace (and a plain outside folder) holding a frames folder of the same name.
    const other = join(f.dir, 'other-ws'), outside = join(f.dir, 'outside');
    for (const base of [join(other, 'inbox', 'video-frames', key), join(outside, 'video-frames', key), join(outside, 'x', key)]) { mkdirSync(base, { recursive: true }); writeFileSync(join(base, 'frame-1.jpg'), 'precious'); }
    const target = swap === 'inbox' ? join(f.ws, 'inbox') : f.framesRoot();
    let swapped = 0;
    f.files.framesBeforeRemoval = () => {
      if (swapped++) return;
      renameSync(target, target + '.real'); symlinkSync(swap === 'inbox' ? join(other, 'inbox') : join(other, 'inbox', 'video-frames'), target);
    };
    const result = op === 'removeVideoFrames' ? f.files.removeVideoFrames(f.A, file) : f.files.pruneVideoFrames(f.A, 0);
    assert.ok(result === false || result === 0, 'nothing reported removed');
    assert.equal(swapped, 1, 'the swap happened before the removal');
    for (const base of [join(other, 'inbox', 'video-frames', key), join(outside, 'video-frames', key), join(outside, 'x', key)]) assert.equal(readFileSync(join(base, 'frame-1.jpg'), 'utf8'), 'precious');
    assert.ok(existsSync(join(target + '.real', ...(swap === 'inbox' ? ['video-frames', key] : [key]))), 'the real folder was left alone too');
  });
}
