// C-chan's server actions (#121, docs/SERVER-ACTIONS.md): a fixed list of four things she may do on the server without a
// terminal. This is the runner's side: it checks the input, keeps the log the Ops app shows, and starts the root-owned
// helper (ops/server-actions/cchan-server-action) with one fixed word; the value goes through stdin, and the helper checks
// it again. Which turns may call this at all is decided by the companion (server.mjs), and approved projects by the
// runner's API (agent-runner-api.mjs).
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export const HELPER = '/usr/local/sbin/cchan-server-action';
export const OFF_FILE = '/etc/cchan-server-actions.off';
const MAX_KEPT = 500, LOG_LINES = 200, LOG_CHARS = 48_000;
const matches = pattern => value => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const requestId = matches(/^[A-Za-z0-9._-]{1,80}$/);

// The whole list. Every field is required unless it is in `optional`; anything else in the input is refused.
export const ACTIONS = Object.freeze({
  logs: { fields: { service: value => ['companion', 'runner'].includes(value), lines: value => Number.isSafeInteger(value) && value >= 1 && value <= LOG_LINES }, optional: ['lines'] },
  addProject: { fields: { requestId, projectId: matches(/^[0-9a-f]{32}$/) }, verb: 'add-project', value: 'projectId', restarts: true },
  addRepo: { fields: { requestId, repo: matches(/^[a-z0-9][a-z0-9-]{0,39}$/) }, verb: 'add-repo', value: 'repo' },
  installPackage: { fields: { requestId, name: matches(/^[a-z0-9][a-z0-9+.-]{0,78}[a-z0-9+.]$/) }, verb: 'install-package', value: 'name' },
  restartRunner: { fields: { requestId }, verb: 'restart-runner', value: null, restarts: true }
});

export function validInput(action, input) {
  if (typeof action !== 'string' || !Object.hasOwn(ACTIONS, action) || input === null || typeof input !== 'object' || Array.isArray(input)) return false;
  const { fields, optional = [] } = ACTIONS[action];
  return Object.keys(input).every(key => Object.hasOwn(fields, key))
    && Object.entries(fields).every(([key, check]) => Object.hasOwn(input, key) ? check(input[key]) : optional.includes(key));
}

export class ServerActionError extends Error {
  constructor(code, message) { super(message); this.name = 'ServerActionError'; this.code = code; }
}

// Takes secrets out of log text. It would rather remove too much: every long run of letters and digits goes (so commit ids
// go too), every value next to a secret-looking name, and whole key blocks.
const GONE = '[removed]';
// Repeats are bounded: a long hostile log line must not make these slow.
const SECRET_NAME = '(?:token|secret|passw(?:or)?d|passwd|pwd|passphrase|api[_-]?key|private[_-]?key|access[_-]?key|credential|cookie|session|authorization|signature|bearer)[\\w.-]{0,40}';
const clean = text => String(text).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, ' ');
export function redact(text) {
  let inKey = false;
  return clean(text).split('\n').map(line => {
    const starts = /-----BEGIN [A-Z0-9 ]+-----/.test(line), ends = /-----END [A-Z0-9 ]+-----/.test(line);
    if (inKey || starts) { inKey = !ends; return `${GONE} (key block)`; }
    return line
      .replace(/\b((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s*[:=]\s*).*/gi, `$1$2${GONE}`)
      .replace(/\b(bearer|basic)\s+[^\s"',;]+/gi, `$1 ${GONE}`)
      .replace(/([a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@]+@/gi, `$1${GONE}@`)
      .replace(new RegExp(`(${SECRET_NAME}["']?\\s*[:=]\\s*)(?:"(?:[^"\\\\]|\\\\.)*"?|'(?:[^'\\\\]|\\\\.)*'?|[^\\s"',;&]+)`, 'gi'), `$1${GONE}`)
      .replace(/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|npm|xox[a-z]|AIza|ya29|AKIA|eyJ)[-_.]?[A-Za-z0-9_.-]{12,}/g, GONE)
      .replace(/[A-Za-z0-9]{32,}/g, GONE)
      .replace(/[A-Za-z0-9+/=_.-]{24,}/g, run => /[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run) && !run.includes('://') ? GONE : run);
  }).join('\n');
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const clip = (value, max) => clean(typeof value === 'string' ? value : '').slice(0, max);

// Starts the helper: sudo -n <helper> <verb>, the value on stdin. Never a shell. An install is not killed half way.
export const startHelper = (verb, value, { sudo = '/usr/bin/sudo', helper = HELPER } = {}) => new Promise(done => {
  const child = execFile(sudo, ['-n', helper, verb], { encoding: 'utf8', maxBuffer: 1 << 20, timeout: verb === 'install-package' ? 0 : 120_000 },
    (error, stdout) => done({ ok: !error, stdout: String(stdout ?? '') }));
  child.stdin.on('error', () => {});
  child.stdin.end(value === null ? '' : value + '\n');
});

export class ServerActions {
  #runner; #file; #changeFile; #helper; #offFile; #start; #log; #now; #pollMs; #changeMs; #records; #timer = null;
  // runner: the AgentRunner (busy(), hold(on)). file: the action log. changeFile: shared with apply.mjs (one restart).
  constructor({ runner, file, changeFile, helper = HELPER, offFile = OFF_FILE, start = startHelper, log = () => {}, now = Date.now, pollMs = 1000, changeMs = 10 * 60_000 }) {
    this.#runner = runner; this.#file = file; this.#changeFile = changeFile; this.#helper = helper; this.#offFile = offFile;
    this.#start = start; this.#log = log; this.#now = now; this.#pollMs = pollMs; this.#changeMs = changeMs;
    const stored = readJson(file);
    this.#records = Array.isArray(stored) ? stored : [];
  }

  get state() { return !existsSync(this.#helper) ? 'not_installed' : existsSync(this.#offFile) ? 'off' : 'on'; }
  view(limit = 20) { return { state: this.state, actions: this.#records.slice(-limit).reverse() }; }
  get(id) { return this.#records.find(item => item.requestId === id) ?? null; }

  #write(file, value) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }
  #save() { this.#records = this.#records.slice(-MAX_KEPT); this.#write(this.#file, this.#records); }
  #add(action, input, from, fields) {
    const record = { id: randomUUID(), requestId: null, at: this.#now(), endedAt: null, action, input, from: from.wake ? 'wake' : 'chat', ticketId: from.ticketId ?? null,
      state: 'running', code: null, message: null, result: null, ...fields };
    this.#records.push(record); this.#save();
    this.#log(`server action ${action} ${JSON.stringify(input)} from ${record.from}: ${record.state}${record.code ? ` (${record.code})` : ''}`);
    return record;
  }
  #end(record, state, { code = null, message = null, result = null } = {}) {
    Object.assign(record, { state, code, message, result, endedAt: this.#now() }); this.#save();
    this.#log(`server action ${record.action} ended: ${state}${code ? ` (${code})` : ''}`);
  }

  // A refusal is logged like an action, with the input only as short plain text. Always throws.
  refuse(action, input, from, code, message) {
    let shown = '';
    try { shown = redact(JSON.stringify(input) ?? '').slice(0, 200); } catch { /* not JSON */ }
    this.#add(Object.hasOwn(ACTIONS, String(action)) ? action : 'unknown', { refused: shown }, from, { state: 'refused', code, message, endedAt: this.#now() });
    throw new ServerActionError(code, message);
  }

  // from: { wake, ticketId }. Logs answer with their text; everything else with its record, which get() follows.
  async run(action, input, from = {}) {
    const no = (code, message) => this.refuse(action, input, from, code, message);
    if (!validInput(action, input)) no('INVALID', 'This server action does not take that input.');
    const spec = ACTIONS[action];
    const known = input.requestId ? this.get(input.requestId) : null;
    if (known) {
      if (known.action !== action || (spec.value && known.input[spec.value] !== input[spec.value])) no('CONFLICT', 'This requestId was used for something else.');
      return { record: known };
    }
    if (this.state === 'not_installed') no('NOT_INSTALLED', 'Server actions are not installed on this server. Your owner installs them once (docs/SERVER-ACTIONS.md).');
    if (this.state === 'off') no('OFF', 'Your owner switched server actions off.');
    if (action === 'logs') return this.#logs(input, from);
    if (this.#records.some(item => item.state === 'running')) no('BUSY', 'Another server action is still running.');
    if (spec.restarts && this.#runner.busy()) no('AGENTS_RUNNING', 'Agents, a merge or a deploy are running. Wait until they are finished or stop them first (agents_list, agents_stop).');
    // No await between the busy check and the hold: no agent can start in between.
    if (spec.restarts) this.#runner.hold(true);
    const { requestId: key, ...shown } = input;
    let record;
    try {
      record = this.#add(action, shown, from, { requestId: key });
      if (spec.restarts) this.#write(this.#changeFile, { id: record.id, status: 'pending' });
    } catch (error) { if (spec.restarts) this.#runner.hold(false); throw error; }
    void this.#work(record, spec, spec.value ? input[spec.value] : null);
    return { record };
  }

  async #logs({ service, lines = 100 }, from) {
    const record = this.#add('logs', { service, lines }, from, {});
    const answer = await this.#start(`logs-${service}`, null);
    if (!answer.ok) {
      this.#end(record, 'failed', { code: 'LOGS_FAILED', message: 'The log could not be read.' });
      throw new ServerActionError('LOGS_FAILED', 'The log could not be read.');
    }
    // Redacted before it is cut, so a cut can never split a secret into a part that looks harmless.
    const all = redact(answer.stdout.trimEnd()).split('\n'), kept = all.slice(-lines).map(line => line.slice(0, 2000));
    while (kept.length > 1 && kept.join('\n').length > LOG_CHARS) kept.shift();
    this.#end(record, 'done', { result: { lines: kept.length } });
    return { record, log: { service, lines: kept.length, text: kept.join('\n') } };
  }

  async #work(record, spec, value) {
    try {
      const answer = await this.#start(spec.verb, value);
      let said = null;
      try { said = JSON.parse(answer.stdout.trim().split('\n').at(-1)); } catch { /* no answer */ }
      if (!answer.ok || said?.ok !== true) {
        if (spec.restarts) this.#runner.hold(false);
        return this.#end(record, said?.code && said.code !== 'INSTALL_FAILED' ? 'refused' : 'failed', { code: clip(said?.code, 40) || 'HELPER_FAILED',
          message: clip(said?.message, 300) || 'The server helper did not run.', result: this.#result(said) });
      }
      if (spec.restarts) return this.#follow(record);
      this.#end(record, 'done', { result: this.#result(said) });
    } catch (error) {
      if (spec.restarts) this.#runner.hold(false);
      this.#log(`server action ${record.action} failed: ${error.message}`);
      this.#end(record, 'failed', { code: 'FAILED', message: 'The server action failed.' });
    }
  }

  // Only known fields of the helper's answer, bounded: apt's output and names are other people's text.
  #result(said) {
    if (!said || typeof said !== 'object') return null;
    const out = {};
    for (const key of ['state', 'package', 'repo', 'url', 'backup', 'runner']) if (typeof said[key] === 'string') out[key] = clip(said[key], 300);
    if (Array.isArray(said.installed)) out.installed = said.installed.slice(0, 300).map(item => `${clip(item?.name, 100)} ${clip(item?.version, 100)}`);
    if (Array.isArray(said.newUnits)) out.newUnits = said.newUnits.slice(0, 50).map(item => clip(item, 100));
    if (typeof said.output === 'string' && said.output) out.output = redact(said.output).slice(0, 1500);
    return Object.keys(out).length ? out : null;
  }

  // Wait for apply.mjs's final status, in this process or in the restarted one. No agent starts until then.
  #follow(record) {
    this.#runner.hold(true);
    const until = this.#now() + this.#changeMs;
    clearInterval(this.#timer);
    this.#timer = setInterval(() => {
      const change = readJson(this.#changeFile), final = change?.id === record.id && change.status !== 'pending';
      if (!final && this.#now() < until) return;
      clearInterval(this.#timer); this.#timer = null;
      if (!final) this.#end(record, 'failed', { code: 'UNCONFIRMED', message: 'The restart was not confirmed. Your owner checks systemctl status cchan-agent-runner.' });
      else this.#end(record, change.status === 'done' ? 'done' : change.status === 'refused' ? 'refused' : 'failed',
        { code: change.status === 'done' ? null : clip(change.code, 40) || 'FAILED', message: clip(change.message, 300) || null, result: this.#result(change) });
      this.#runner.hold(false);
    }, this.#pollMs);
  }

  // On startup, before the runner starts anything: pick up the restart this process is part of; an install that was cut
  // off from us may have finished on its own.
  recover() {
    for (const record of this.#records.filter(item => item.state === 'running')) {
      if (ACTIONS[record.action]?.restarts) this.#follow(record);
      else this.#end(record, 'failed', { code: 'INTERRUPTED', message: record.action === 'installPackage'
        ? 'The runner stopped during this install, so its result is unknown. Your owner checks journalctl -u cchan-server-package.' : 'The runner stopped during this action.' });
    }
  }

  close() { clearInterval(this.#timer); }
}
