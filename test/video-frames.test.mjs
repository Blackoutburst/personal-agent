// #115: where video key frames live, how long they stay and that two calls cannot clobber each other.
// Stand-in ffmpeg/ffprobe scripts (not the real tools) keep these fast and deterministic; the last test runs the real ffmpeg when installed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BootstrapStore } from '../src/store.mjs';
import { Conversations } from '../src/conversations.mjs';
import { FileStore, framesKey } from '../src/files.mjs';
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

// #115 round 3: a separate process keeps exchanging (renameat2 RENAME_EXCHANGE) inbox, inbox/video-frames and a folder inside
// a frames folder with links to an outside folder and to a second companion's frames, while removeVideoFrames and
// pruneVideoFrames run over and over. Nothing outside the companion's own frames may ever be removed.
const EXCHANGER = `import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
swap = libc.renameat2
swap.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
stop, args = sys.argv[1], [a.encode() for a in sys.argv[2:]]
pairs, done, i = list(zip(args[::2], args[1::2])), 0, 0
print('ready', flush=True)
while not os.path.exists(stop):
    a, b = pairs[i % len(pairs)]; i += 1
    if swap(-100, a, -100, b, 2) == 0:
        done += 1
        swap(-100, a, -100, b, 2)
print(done, flush=True)
`;
const canExchange = (() => {
  if (process.platform !== 'linux') return 'needs Linux';
  try { execFileSync('python3', ['-I', '-c', 'import ctypes; ctypes.CDLL(None).renameat2'], { stdio: 'ignore' }); return false; }
  catch { return 'python3 with renameat2 is not available'; }
})();
const RACE_ITERATIONS = Number(process.env.VIDEO_FRAMES_RACE_ITERATIONS) || 4000;

test('frames removal under concurrent link exchanges never removes anything outside', { skip: canExchange, timeout: 600_000 }, async t => {
  const f = setup(t), inbox = join(f.ws, 'inbox'), frames = f.framesRoot();
  mkdirSync(frames);
  const file = join(f.ws, 'inbox', 'thread', 'clip.mp4'), key = framesKey(file), stale = 'feedfacefeedface';
  // What must survive: an outside folder and a second companion's frames, holding the same names as ours.
  const outside = join(f.dir, 'outside'), outsideInbox = join(f.dir, 'outside-inbox'), other = join(f.dir, 'other-ws', 'inbox'), outsideSub = join(f.dir, 'outside-sub');
  const precious = [join(outside, key), join(outside, stale), join(outsideInbox, 'video-frames', key), join(outsideInbox, 'video-frames', stale),
    join(other, 'video-frames', key), join(other, 'video-frames', stale), outsideSub];
  const plant = () => { let lost = 0; for (const dir of precious) if (!existsSync(join(dir, 'frame-1.jpg'))) { lost++; mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'frame-1.jpg'), 'precious'); } return lost; };
  plant();
  symlinkSync(outside, join(inbox, 'vf-out')); symlinkSync(join(other, 'video-frames'), join(inbox, 'vf-other'));
  symlinkSync(outsideInbox, join(f.ws, 'inbox-out')); symlinkSync(other, join(f.ws, 'inbox-other'));
  // Our own frames are (re)made through descriptors, so the test itself never writes through a swapped link.
  const inboxFd = openSync(inbox, 'r'), framesFd = openSync(frames, 'r'); t.after(() => { closeSync(inboxFd); closeSync(framesFd); });
  const own = (dir, name) => `/proc/self/fd/${dir}/${name}`;
  const makeOwn = name => { try { mkdirSync(own(framesFd, name)); writeFileSync(own(framesFd, name + '/frame-1.jpg'), 'x'); mkdirSync(own(framesFd, name + '/sub')); writeFileSync(own(framesFd, name + '/sub/frame-2.jpg'), 'x'); } catch { /* still there */ } };
  const subLink = () => { try { if (!lstatSync(own(inboxFd, 'sub-out')).isSymbolicLink()) rmSync(own(inboxFd, 'sub-out'), { recursive: true }); else return; } catch { /* missing */ } try { symlinkSync(outsideSub, own(inboxFd, 'sub-out')); } catch { /* the exchanger moved something in meanwhile */ } };
  subLink();
  const script = join(f.dir, 'exchanger.py'), stop = join(f.dir, 'stop'); writeFileSync(script, EXCHANGER);
  const child = spawn('python3', ['-I', script, stop,
    frames, join(inbox, 'vf-out'), frames, join(inbox, 'vf-other'), inbox, join(f.ws, 'inbox-out'), inbox, join(f.ws, 'inbox-other'),
    join(frames, key, 'sub'), join(inbox, 'sub-out')], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', chunk => { out += chunk; });
  const exited = new Promise(done => child.on('exit', done));
  let lost = 0, removed = 0;
  try {
    while (!out.includes('ready')) { if (child.exitCode !== null) assert.fail('the exchanger did not start'); await new Promise(done => setTimeout(done, 10)); }
    for (let i = 0; i < RACE_ITERATIONS; i++) {
      makeOwn(key); makeOwn(stale); subLink();
      if (f.files.removeVideoFrames(f.A, file)) removed++;
      removed += f.files.pruneVideoFrames(f.A, 0);
      lost += plant();
    }
  } finally { writeFileSync(stop, ''); await exited; }
  const exchanges = Number(out.split('\n')[1]);
  t.diagnostic(`${RACE_ITERATIONS} iterations, ${exchanges} exchanges, ${removed} own folders removed, ${lost} outside folders lost`);
  assert.equal(lost, 0, 'nothing outside was removed');
  assert.ok(exchanges > 1000, 'the exchanges really ran: ' + exchanges);
  assert.ok(removed > RACE_ITERATIONS / 10, 'own frames were still removed while racing: ' + removed);
  for (const dir of [inbox, frames]) assert.ok(lstatSync(dir).isDirectory() && !lstatSync(dir).isSymbolicLink(), dir + ' is left in place');
});
