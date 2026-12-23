// The companion's side of its own restart (#122, docs/SELF-RESTART.md). The countdown is not here: it runs as root in its own
// unit (ops/server-actions/cchan-companion-restart) and shares four small files in <dataDir>/self-restart. This part
//   - holds new messages from the moment the restart is armed until it ended, in the old and in the new process
//   - runs the confirmation turn in the new process and passes on the code the model gives to its tool
//   - tells the owner once how it ended
// Nothing here can stop the countdown without the code from that tool call.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

const FINAL = ['confirmed', 'rolled_back', 'rollback_failed', 'refused'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const DOWN = /overloaded|\b5\d\d\b|econn|enotfound|eai_again|etimedout|network|fetch failed|unable to connect|connection (?:error|refused|reset)|service unavailable/i;

// Why a turn failed, as far as the provider's answer tells: a limit or an outage says nothing about the new setup.
export function failureCode(error) {
  if (['USAGE_LIMIT', 'NOT_SIGNED_IN'].includes(error?.code)) return error.code;
  return DOWN.test(String(error?.detail ?? '')) ? 'PROVIDER_DOWN' : 'TURN_FAILED';
}

const WHY = {
  NO_ANSWER: 'I did not come up or did not answer in time.', RESTART_FAILED: 'The service could not be restarted.', REBOOTED: 'The server rebooted twice before I could confirm.',
  TURN_FAILED: 'My replies failed with the new setup.', NOT_CALLED: 'I answered, but did not confirm with the code.',
  UNSTABLE: 'I confirmed, but crashed again right after.',
  NOT_SIGNED_IN: 'I am not signed in to my provider. Going back does not repair that: please sign me in again.',
  USAGE_LIMIT: 'My usage limit was reached, so I could not check. The new setup is not proven wrong.',
  PROVIDER_DOWN: 'My provider could not be reached, so I could not check. The new setup is not proven wrong.',
  BY_HAND: 'It was done by hand on the server.'
};
const NOT = { TURN_RUNNING: 'A reply was still running after two minutes.', NOT_STARTED: 'The countdown could not be started.' };
export function endText({ state, reason }) {
  if (state === 'confirmed') return 'I restarted and checked myself: I work.';
  if (state === 'refused') return `I did not restart. ${NOT[reason] ?? 'My files could not be read safely.'}`;
  const why = Object.hasOwn(WHY, String(reason)) ? WHY[reason] : WHY.NO_ANSWER;
  return state === 'rolled_back' ? `My restart was undone and the last working state is back. ${why}`
    : `My restart was undone, but the last working state did not come back healthy at first. ${why} Please look at the server: journalctl -u cchan-companion-restart`;
}

export class SelfRestart {
  #dir; #conversations; #store; #turn; #owner; #after; #log; #now; #pollMs; #retryMs; #holdMs; #answerMs;
  #timer = null; #token = null; #turning = null; #stop = null; #closed = false; #until = 0; #id = null; #gaveUp = false;
  // owner(): the companion that may restart itself. turn(companionId, { prompt, token, signal }): one model turn with her
  // normal setup plus the confirm tool. after(status): once it is over, with new messages running again.
  constructor({ dir, conversations, store, turn, owner, after = () => {}, log = () => {}, now = Date.now, pollMs = 1000, retryMs = 15_000, holdMs = 15 * 60_000, answerMs = 20_000 }) {
    this.#dir = dir; this.#conversations = conversations; this.#store = store; this.#turn = turn; this.#owner = owner; this.#after = after; this.#log = log;
    this.#now = now; this.#pollMs = pollMs; this.#retryMs = retryMs; this.#holdMs = holdMs; this.#answerMs = answerMs;
  }

  #read(name) { try { const value = JSON.parse(readFileSync(join(this.#dir, name), 'utf8')); return object(value) ? value : null; } catch { return null; } }
  #write(name, value) {
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    const file = join(this.#dir, name), fresh = `${file}.${randomUUID()}`;
    writeFileSync(fresh, JSON.stringify(value), { mode: 0o600 }); renameSync(fresh, file);
  }

  // At startup, before stored messages run.
  start() {
    const status = this.#read('status.json');
    if (typeof status?.id !== 'string') return;
    if (!FINAL.includes(status.state)) this.watch(status.id);
    else if (this.#tell(status)) this.#later(status); // it ended while no companion ran: the longest outage of all
  }

  // A restart was armed: from here on new messages wait.
  watch(id) {
    if (this.#closed || this.#id === id) return;
    this.#id = id; this.#gaveUp = false; this.#until = this.#now() + this.#holdMs;
    this.#conversations.hold();
    clearInterval(this.#timer); this.#timer = setInterval(() => this.tick(), this.#pollMs);
    this.tick();
  }

  tick() {
    if (this.#closed || !this.#id) return;
    const status = this.#read('status.json');
    if (status?.id === this.#id && FINAL.includes(status.state)) return this.#finish(status);
    // The result can come much later (a full disk): it is still awaited, but messages no longer wait for it.
    if (this.#now() >= this.#until && !this.#gaveUp) { this.#gaveUp = true; this.#log('self-restart: no result yet; new messages run again'); this.#conversations.release(); }
    // Only a process that started after the restart ever sees 'waiting'.
    if (status?.id === this.#id && status.state === 'waiting' && !this.#turning) {
      const wake = this.#read('wake.json');
      if (wake?.id === this.#id && typeof wake.code === 'string') this.#turning = this.#confirmTurns(wake).catch(error => this.#log(`self-restart: ${error.message}`)).finally(() => { this.#turning = null; });
    }
  }

  #finish(status) {
    clearInterval(this.#timer); this.#timer = null; this.#id = null; this.#stop?.abort();
    this.#tell(status);
    this.#conversations.release();
    this.#later(status);
  }

  #later(status) { Promise.resolve().then(() => this.#after(status)).catch(error => this.#log(`self-restart: ${error.message}`)); }

  // False when it was already told, by this process or an earlier one.
  #tell(status) {
    const key = `${status.id}:${status.at}`;
    try {
      if (this.#store.get('self-restart', 'told')?.key === key) return false;
      const companionId = this.#owner();
      if (!companionId) return true;
      this.#conversations.notice(companionId, endText(status));
      this.#store.put('self-restart', 'told', { key });
    } catch (error) { this.#log(`self-restart: the owner was not told yet: ${error.message}`); }
    return true;
  }

  // Until the guard says it is over: a turn, and after a failure a report and another try.
  async #confirmTurns({ id, code }) {
    const stop = this.#stop = new AbortController();
    while (!stop.signal.aborted) {
      let failed = 'NOT_CALLED';
      this.#token = randomBytes(32).toString('hex');
      try {
        await this.#turn(this.#owner(), { token: this.#token, signal: stop.signal, prompt: 'This is a private background wake, not a user message. You restarted yourself and this checks that you work. '
          + `Call the tool confirm_restart now with this one-time code: ${code}\nDo nothing else, then answer with one word. Without this call the last working state comes back.` });
      } catch (error) { failed = failureCode(error); }
      finally { this.#token = null; }
      if (stop.signal.aborted) return;
      this.tick();
      if (stop.signal.aborted || this.#read('status.json')?.state !== 'waiting') return;
      this.#write('report.json', { id, code: failed });
      this.#log(`self-restart: confirmation turn failed: ${failed}`);
      await new Promise(resolve => {
        const timer = setTimeout(resolve, this.#retryMs);
        stop.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
  }

  // The tool's call, with the token of the running confirmation turn. The guard decides; this passes on and waits.
  async confirm(token, body) {
    const failure = (status, code, message) => ({ status, body: { error: { code, message } } });
    if (!this.#token || token !== this.#token) return failure(401, 'NO_CONFIRMATION', 'No restart is waiting for this turn.');
    if (!object(body) || Object.keys(body).join() !== 'code' || typeof body.code !== 'string' || body.code.length > 100) return failure(400, 'INVALID', 'Only the code is needed.');
    const attempt = randomUUID(), id = this.#id;
    this.#write('confirm.json', { id, code: body.code, attempt });
    for (const until = this.#now() + this.#answerMs; this.#now() < until && !this.#closed;) {
      const status = this.#read('status.json');
      if (status?.attempt?.id === attempt) return status.attempt.ok ? { status: 200, body: { confirmed: true } } : failure(409, 'WRONG_CODE', 'That is not the code of this restart.');
      if (status?.id !== id || FINAL.includes(status.state)) break;
      await new Promise(resolve => setTimeout(resolve, Math.min(200, this.#pollMs)));
    }
    return failure(409, 'NOT_CONFIRMED', 'The countdown did not take the confirmation.');
  }

  async close() { this.#closed = true; clearInterval(this.#timer); this.#stop?.abort(); await this.#turning; }
}
