// Watching a video (#114): key frames saved as JPEGs in the companion's workspace plus a speech transcript.
// One pipeline for two sources: the video of an X post (src/x-posts.mjs, watch_x_video) and a video file the owner
// uploaded (app or Discord DM, found under inbox/), watched on demand with watch_video. Uploading stays cheap: nothing is
// decoded until the companion asks. File names and contents are untrusted: every child process gets an argument array.
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileError, sniffMime, framesKey } from './files.mjs';

export const VIDEO_LIMITS = Object.freeze({ video: 80 * 1024 ** 2, videoSeconds: 600, transcriptSeconds: 300, transcript: 6000, frames: 6, folders: 20 });
export const VIDEO_MESSAGES = Object.freeze({
  VIDEO_INVALID_PATH: 'Give the path of a file inside your own workspace, for example inbox/<thread>/clip.mp4.',
  VIDEO_NOT_FOUND: 'That file does not exist in your workspace.',
  VIDEO_PATH_REJECTED: 'Only a regular file inside your own workspace can be watched (no links, folders or paths outside it).',
  VIDEO_NOT_VIDEO: 'That file is not a video (an mp4 or mov, or a webm, is needed).',
  VIDEO_TOO_LARGE: `That video is larger than ${VIDEO_LIMITS.video / 1024 ** 2} MB, so it was not opened.`,
  VIDEO_UNAVAILABLE: 'Videos cannot be watched right now.' });
export class VideoError extends Error {
  constructor(code, status = 400) { super(code); this.name = 'VideoError'; this.code = code; this.status = status; }
}

export const clip = (value, size) => typeof value === 'string' ? (value.length > size ? value.slice(0, size) + '…' : value) : null;
export const run = (file, args, timeout) => new Promise((resolve, reject) => execFile(file, args, { timeout, maxBuffer: 4 * 1024 ** 2, env: { PATH: process.env.PATH, HOME: process.env.HOME ?? '' } },
  (error, stdout) => error ? reject(error) : resolve(stdout)));

// Length in seconds, or null when the file cannot be decoded as a video.
export async function probeSeconds(ffprobe, file) {
  try {
    const out = (await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type:format=duration', '-of', 'default=nw=1', file], 20000));
    const seconds = Number(/duration=([\d.]+)/.exec(out)?.[1]);
    return /codec_type=video/.test(out) && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
  } catch { return null; }
}

// Up to 3 / 5 / 6 frames spread over the video (middle of equal slices), scaled to at most 768 px wide.
// clear: false when the caller has already emptied the folder itself (watch_video does it through a pinned directory).
export async function extractFrames({ ffmpeg, file, folder, duration, clear = true }) {
  const count = duration <= 15 ? 3 : duration <= 60 ? 5 : VIDEO_LIMITS.frames, frames = [];
  if (clear) for (const name of readdirSync(folder)) if (/^frame-\d+\.jpg$/.test(name)) rmSync(join(folder, name), { force: true });
  for (let index = 0; index < count; index++) {
    const at = (duration * (index + 0.5) / count).toFixed(2), dest = join(folder, `frame-${index + 1}.jpg`);
    try { await run(ffmpeg, ['-nostdin', '-loglevel', 'error', '-ss', at, '-i', file, '-frames:v', '1', '-vf', 'scale=min(768\\,iw):-2', '-q:v', '4', '-y', dest], 30000); frames.push({ at: Number(at), path: dest }); }
    catch { /* a frame past the end */ }
  }
  return frames;
}

// The speech of a video as { language, text }, or null with the reason added to notes.
export async function transcribeVideo({ transcriber, file, duration, notes }) {
  if (!transcriber) { notes.push('Speech transcription is not set up on this server.'); return null; }
  if (duration > VIDEO_LIMITS.transcriptSeconds) { notes.push(`No transcript: the video is longer than ${VIDEO_LIMITS.transcriptSeconds / 60} minutes.`); return null; }
  try {
    const spoken = await transcriber.transcribe(file);
    const transcript = spoken.text?.trim() ? { language: spoken.language ?? null, text: clip(spoken.text.trim(), VIDEO_LIMITS.transcript) } : null;
    if (!transcript) notes.push('No speech heard.');
    return transcript;
  } catch { notes.push('No transcript: the video has no sound, or it could not be transcribed.'); return null; }
}

// watch_video: a video file in the companion's own workspace.
export class VideoWatcher {
  #files; #ffmpeg; #ffprobe; #transcriber; #busy = new Map(); // key -> queue tail: one call per file at a time
  constructor({ files, ffmpeg = 'ffmpeg', ffprobe = 'ffprobe', transcriber = null }) { this.#files = files; this.#ffmpeg = ffmpeg; this.#ffprobe = ffprobe; this.#transcriber = transcriber; }

  async watch(companionId, path) {
    if (typeof path !== 'string' || !path || path.length > 4096 || /[\x00-\x1f]/.test(path)) throw new VideoError('VIDEO_INVALID_PATH');
    let name, bytes, resolved;
    try { ({ name, bytes, path: resolved } = this.#files.readWorkspaceFile(companionId, path, VIDEO_LIMITS.video)); }
    catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') throw new VideoError('VIDEO_NOT_FOUND', 404);
      if (error instanceof FileError) throw new VideoError(error.code === 'FILE_TOO_LARGE' ? 'VIDEO_TOO_LARGE' : error.code === 'INVALID_FILE' ? 'VIDEO_INVALID_PATH' : error.code === 'FILE_PATH_REJECTED' ? 'VIDEO_PATH_REJECTED' : 'VIDEO_UNAVAILABLE', error.code === 'FILE_PATH_REJECTED' ? 403 : error.code === 'FILE_TOO_LARGE' ? 413 : error.status);
      if (['ELOOP', 'EACCES', 'EPERM'].includes(error.code)) throw new VideoError('VIDEO_PATH_REJECTED', 403);
      throw new VideoError('VIDEO_UNAVAILABLE', 503);
    }
    if (!/^video\//.test(sniffMime(bytes))) throw new VideoError('VIDEO_NOT_VIDEO', 415);
    // One folder per resolved file (a relative and an absolute path to it are the same), one call at a time per folder.
    const key = framesKey(resolved), key2 = companionId + key, previous = this.#busy.get(key2) ?? Promise.resolve();
    const turn = previous.catch(() => {}).then(() => this.#watch(companionId, key, resolved, name, bytes));
    const tail = turn.catch(() => {}); this.#busy.set(key2, tail);
    try { return await turn; } finally { if (this.#busy.get(key2) === tail) this.#busy.delete(key2); }
  }

  async #watch(companionId, key, resolved, name, bytes) {
    let folder;
    // The previous frames of this file go first, removed through the pinned frames directory (never by path); then a fresh folder.
    try { this.#files.removeVideoFrames(companionId, resolved); folder = this.#files.workspaceDir(companionId, 'inbox', 'video-frames', key); }
    catch { throw new VideoError('VIDEO_UNAVAILABLE', 503); }
    const result = { name, bytes: bytes.length, duration: null, frames: [], transcript: null, notes: [],
      limits: { maxMegabytes: VIDEO_LIMITS.video / 1024 ** 2, maxMinutes: VIDEO_LIMITS.videoSeconds / 60, maxFrames: VIDEO_LIMITS.frames, transcriptMaxMinutes: VIDEO_LIMITS.transcriptSeconds / 60 } };
    const work = mkdtempSync(join(tmpdir(), 'watch-video-'));
    try {
      // The bytes already read (and checked) are what gets decoded: the original name never reaches a command line.
      const file = join(work, 'video.bin'); writeFileSync(file, bytes, { mode: 0o600 });
      const duration = await probeSeconds(this.#ffprobe, file);
      if (duration === null) { result.notes.push('The video could not be decoded (damaged, empty or an unsupported format), so there are no frames or transcript.'); return result; }
      result.duration = Math.round(duration * 10) / 10;
      if (duration > VIDEO_LIMITS.videoSeconds) { result.notes.push(`The video is longer than ${VIDEO_LIMITS.videoSeconds / 60} minutes, so it was not opened.`); return result; }
      result.frames = await extractFrames({ ffmpeg: this.#ffmpeg, file, folder, duration, clear: false });
      // Bounded: the oldest frame folders go first (never one another call is working in).
      this.#files.pruneVideoFrames(companionId, VIDEO_LIMITS.folders, new Set([...this.#busy.keys()].filter(k => k.startsWith(companionId)).map(k => k.slice(companionId.length))));
      if (!result.frames.length) result.notes.push('No frames could be taken from the video.');
      result.transcript = await transcribeVideo({ transcriber: this.#transcriber, file, duration, notes: result.notes });
      return result;
    } finally { rmSync(work, { recursive: true, force: true }); }
  }
}

export async function videoOperation(video, companionId, input) {
  const fail = (status, code) => ({ status, body: { error: { code, message: VIDEO_MESSAGES[code] ?? VIDEO_MESSAGES.VIDEO_UNAVAILABLE } } });
  if (!video) return fail(503, 'VIDEO_UNAVAILABLE');
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 1 || typeof input.path !== 'string') return fail(400, 'VIDEO_INVALID_PATH');
  try { return { status: 200, body: await video.watch(companionId, input.path) }; }
  catch (error) { return error instanceof VideoError ? fail(error.status, error.code) : fail(503, 'VIDEO_UNAVAILABLE'); }
}
