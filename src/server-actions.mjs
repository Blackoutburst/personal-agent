// C-chan's server actions (#121, docs/SERVER-ACTIONS.md): a fixed list of things she may do on the server without a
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
const CONFIRM_SECONDS = 180, COUNTDOWN_ENDS = { confirmed: 'done', refused: 'refused', rolled_back: 'failed', rollback_failed: 'failed' };
const COUNTDOWN_MESSAGES = { confirmed: null, refused: 'The companion was not restarted.', rolled_back: 'The restart was not confirmed; the last working state is back.',
  rollback_failed: 'The restart was not confirmed and the last working state did not come back healthy. Your owner has to look at the server.' };
export const PACKAGE_RESULT = '/var/lib/cchan-server-actions/package.json'; // written by the helper's install unit
const MAX_READS = 500, LOG_LINES = 200, LOG_CHARS = 48_000;
const matches = pattern => value => typeof value === 'string' && pattern.exec(value)?.[0] === value;
const requestId = matches(/^[A-Za-z0-9._-]{1,80}$/);

// The whole list. Every field is required unless it is in `optional`; anything else in the input is refused.
export const ACTIONS = Object.freeze({
  logs: { fields: { service: value => ['companion', 'runner'].includes(value), lines: value => Number.isSafeInteger(value) && value >= 1 && value <= LOG_LINES }, optional: ['lines'] },
  addProject: { fields: { requestId, projectId: matches(/^[0-9a-f]{32}$/) }, verb: 'add-project', value: 'projectId', restarts: true },
  addRepo: { fields: { requestId, repo: matches(/^[a-z0-9][a-z0-9-]{0,39}$/) }, verb: 'add-repo', value: 'repo' },
  installPackage: { fields: { requestId, name: matches(/^[a-z0-9][a-z0-9+.-]{0,78}[a-z0-9+.]$/) }, verb: 'install-package', value: 'name' },
  restartRunner: { fields: { requestId }, verb: 'restart-runner', value: null, restarts: true },
  // #122: ends long after the call, by the countdown of cchan-companion-restart (docs/SELF-RESTART.md).
  restartCompanion: { fields: { requestId, confirmSeconds: value => Number.isSafeInteger(value) && value >= 60 && value <= 600 }, optional: ['confirmSeconds'], verb: 'restart-companion', value: 'confirmSeconds' }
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

// Takes secrets out of log text. It removes too much rather than too little: after a secret-looking name the rest of the line
// goes, whatever it is, and so does a value that continues on the next lines. Known limit: a secret in a line that neither
// names it nor looks like one (docs/SERVER-ACTIONS.md).
const GONE = '[removed]', OPEN_LINES = 20;
// Repeats are bounded: a long hostile log line must not make these slow.
const NAMED = new RegExp('(?:'
  // These names are enough on their own ("password is x", "--token x").
  + '(?:token|secret|passw(?:or)?d|passwd|passwort|pwd|pass[ _-]?(?:phrase|code)|mot de passe|\\bmdp\\b|(?:api|private|access|signing|encryption)[ _-]?key|credential|cookie|authori[sz]ation|bearer|jwt|[cx]srf|sess(?:ion)?[_-]?id)'
  // These are ordinary words too, so they need a separator after them.
  + '|(?:key|session|signature|auth|\\bsig|\\bsid|\\bpass|\\bpw|\\bpin|\\botp|\\bnonce|\\bsalt|\\bhash)(?=[\\w.-]{0,40}["\'`\\\\\\]]{0,4}\\s{0,20}(?:[:=]|%3[ad]))'
  + ')(.*)$', 'i');
// Nothing but the end of the name, quotes, brackets and separators after the name: the value is on the next line.
const NO_VALUE = /^[a-z_]{0,20}[\s"'`\\:=|>,([{-]*$/i;
const KNOWN = /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|npm|xox[a-z]|AIza|ya29|AKIA|eyJ)[-_.]?[A-Za-z0-9_.-]{8,}/g;
const looksSecret = run => /^[A-Za-z0-9]{32,}$/.test(run) || (/^[A-Za-z0-9]{20,}$/.test(run) && /[0-9]/.test(run) && /[A-Za-z]/.test(run))
  || (run.length >= 24 && /[0-9]/.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run));
// Without the time and "name[pid]:" that journalctl and the runner put in front.
const bodyOf = line => line.replace(/^(?:\d{4}-\d\d-\d\dT\S{1,40}\s+)?(?:\S{1,60}\[\d+\]:\s?)?(?:\d{4}-\d\d-\d\dT\S{1,40}\s+)?/, '').trim();
// Sorting a long run of combining marks takes normalize() quadratic time (256k of them: 27 s), so a run is cut to 30 first, the
// limit of Unicode's stream-safe format. The two halfwidth kana marks only become combining marks in normalize().
const clean = text => String(text).replace(/([\p{M}\uff9e\uff9f]{30})[\p{M}\uff9e\uff9f]+/gu, '$1').normalize('NFKC').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\p{Cf}/gu, '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, ' ');
// How a value after a name goes on: a RegExp for the line that ends it, or null.
function opened(rest) {
  if (NO_VALUE.test(rest) && !/[[({]\s*$/.test(rest)) return /\S/;
  if (/[[({]\s*$/.test(rest)) return /^[\])}]/;
  const quote = /^[\w.-]{0,40}["'`\\\]]{0,4}(?:\s{0,20}(?:[:=]|=>|%3[ad])\s{0,20}|\s{1,20})(\\?)("""|'''|["'`])/i.exec(rest);
  if (quote) {
    const value = rest.slice(quote[0].length), closed = quote[1] ? value : value.replace(/\\./g, '');
    if (!closed.includes(quote[2])) return new RegExp(quote[2]);
  }
  return /\\\s*$/.test(rest) ? /\S/ : null;
}
export function redact(text) {
  // key: inside a key block. open: inside a value of several lines. cut: the line before ended in something removed.
  let key = false, open = null, left = 0, cut = false;
  const lines = clean(text).split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    const starts = /-----BEGIN [A-Z0-9 ]+-----/.test(line), ends = /-----END [A-Z0-9 ]+-----/.test(line), body = bodyOf(line);
    if (key || starts) { key = !ends; open = null; cut = false; out.push(`${GONE} (key block)`); continue; }
    if (open && left > 0) {
      left--;
      if (open.test(body)) { const name = NAMED.exec(body); open = name ? opened(name[1]) : null; left = OPEN_LINES; cut = true; }
      out.push(GONE); continue;
    }
    // One word on its own right after a removed value is the rest of that value.
    if (cut && body && !/\s/.test(body)) { out.push(GONE); continue; }
    open = null; cut = false;
    // A secret without a name, split over two lines: both parts together look like one.
    const head = /[A-Za-z0-9+/=_.-]{3,200}$/.exec(line.slice(-200).trimEnd())?.[0], tail = head && /^[A-Za-z0-9+/=_.-]{3,200}/.exec(bodyOf(lines[i + 1] ?? ''))?.[0];
    if (tail && (looksSecret(head + tail) || (head + tail).search(KNOWN) === 0)) {
      line = line.trimEnd().slice(0, -head.length) + GONE;
      const next = lines[i + 1].trimEnd(), at = next.length - bodyOf(next).length;
      lines[i + 1] = next.slice(0, at) + GONE + next.slice(at + tail.length);
    }
    const name = NAMED.exec(line);
    if (name) {
      const rest = name[1];
      line = line.slice(0, line.length - rest.length);
      if (rest.trim()) line += (/^["']?\s{0,20}[:=]\s{0,20}/.exec(rest)?.[0] ?? ' ') + GONE;
      open = opened(rest); left = OPEN_LINES; cut = true;
    }
    out.push(line
      .replace(/\b(basic|digest)\s+[^\s"',;]+/gi, `$1 ${GONE}`)
      .replace(/([a-z][a-z0-9+.-]{0,20}:\/\/)\S{0,500}@/gi, `$1${GONE}@`)
      .replace(/[^\s:/@]{1,100}:[^\s@]{1,200}@/g, `${GONE}@`)
      .replace(/([?&][\w.%-]{1,60}=)[^\s&"'#]+/g, `$1${GONE}`)
      .replace(KNOWN, GONE)
      .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi, GONE)
      .replace(/[A-Za-z0-9]{20,}/g, run => looksSecret(run) ? GONE : run)
      .replace(/[A-Za-z0-9+/=_.-]{24,}/g, run => looksSecret(run) ? GONE : run));
  }
  return out.join('\n');
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
// A stored list counts only when every entry is a record: one wrong entry makes the whole list unreadable.
const isRecord = item => item !== null && typeof item === 'object' && ['id', 'action', 'state'].every(key => typeof item[key] === 'string')
  && Number.isFinite(item.at) && item.input !== null && typeof item.input === 'object';
const readList = (file, valid) => { const list = readJson(file); return Array.isArray(list) && list.every(valid) ? list : null; };
const clip = (value, max) => clean(typeof value === 'string' ? value : '').slice(0, max);

// Starts the helper: sudo -n <helper> <verb>, the value on stdin. Never a shell. An install and a restart go on in their own
// systemd unit, so this returns soon and stopping it (or the runner) does not stop them.
export const startHelper = (verb, value, { sudo = '/usr/bin/sudo', helper = HELPER } = {}) => new Promise(done => {
  const child = execFile(sudo, ['-n', helper, verb], { encoding: 'utf8', maxBuffer: 1 << 20, timeout: 120_000 },
    (error, stdout) => done({ ok: !error, stdout: String(stdout ?? '') }));
  child.stdin.on('error', () => {});
  child.stdin.end(value === null ? '' : value + '\n');
});

// Whether the install unit still runs. No clear answer counts as yes: an install is not given up while it may be running.
export const installRuns = ({ systemctl = '/usr/bin/systemctl' } = {}) => new Promise(done => {
  execFile(systemctl, ['is-active', 'cchan-server-package.service'], { encoding: 'utf8', timeout: 10_000 },
    (error, stdout) => done(!['inactive', 'failed', 'unknown'].includes(String(stdout ?? '').trim())));
});

// Two lists. Changes (everything that got as far as the helper with a requestId) are never dropped: they answer "did this
// requestId run" and "is something running". Log reads and refusals change nothing; they have their own, bounded list.
export class ServerActions {
  #runner; #file; #readsFile; #changeFile; #packageFile; #restartFile; #installRuns; #helper; #offFile; #start; #log; #now; #pollMs; #changeMs;
  #changes = []; #reads; #unreadable = false; #timer = null; #closed = false;
  // runner: the AgentRunner (busy(), hold(on)). file: the changes; reads and refusals go next to it. changeFile: shared with
  // apply.mjs (one restart). packageFile: the last install's result.
  // restartFile: status.json of the companion's restart.
  constructor({ runner, file, readsFile = file.replace(/(\.json)?$/, '-reads.json'), changeFile, packageFile = PACKAGE_RESULT, restartFile = null, installActive = installRuns, helper = HELPER, offFile = OFF_FILE, start = startHelper, log = () => {}, now = Date.now, pollMs = 1000, changeMs = 10 * 60_000 }) {
    this.#runner = runner; this.#file = file; this.#readsFile = readsFile; this.#changeFile = changeFile; this.#packageFile = packageFile; this.#restartFile = restartFile; this.#installRuns = installActive; this.#helper = helper; this.#offFile = offFile;
    this.#start = start; this.#log = log; this.#now = now; this.#pollMs = pollMs; this.#changeMs = changeMs;
    this.#reads = (readList(readsFile, isRecord) ?? []).map(item => item.state === 'running' ? { ...item, state: 'failed', code: 'INTERRUPTED', message: 'The runner stopped during this action.' } : item);
    // A damaged list of changes no longer says which requestIds ran, so nothing runs until the owner has looked at it.
    if (existsSync(file)) {
      const stored = readList(file, item => isRecord(item) && typeof item.requestId === 'string');
      if (stored) this.#changes = stored; else { this.#unreadable = true; log(`server actions are stopped: ${file} cannot be read`); }
    }
  }

  get state() { return !existsSync(this.#helper) ? 'not_installed' : existsSync(this.#offFile) ? 'off' : this.#unreadable ? 'log_unreadable' : 'on'; }
  // The newest `limit` changes, and as many reads and refusals, in one list by time: reads never take a change's place.
  view(limit = 20) { return { state: this.state, actions: [...this.#changes.slice(-limit).reverse(), ...this.#reads.slice(-limit).reverse()].sort((a, b) => b.at - a.at) }; }
  get(id) { return this.#changes.find(item => item.requestId === id) ?? null; }

  #write(file, value) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file + '.tmp', JSON.stringify(value), { mode: 0o600, flush: true });
    renameSync(file + '.tmp', file);
  }
  #save(record) {
    if (record.requestId !== null) return this.#write(this.#file, this.#changes);
    this.#reads = this.#reads.slice(-MAX_READS); this.#write(this.#readsFile, this.#reads);
  }
  #add(action, input, from, fields) {
    const record = { id: randomUUID(), requestId: null, at: this.#now(), endedAt: null, action, input, from: from.wake ? 'wake' : 'chat', ticketId: from.ticketId ?? null,
      state: 'running', code: null, message: null, result: null, ...fields };
    const list = record.requestId === null ? this.#reads : this.#changes;
    list.push(record);
    try { this.#save(record); } catch (error) { list.splice(list.indexOf(record), 1); throw error; } // not on disk: it does not start
    this.#log(`server action ${action} ${JSON.stringify(input)} from ${record.from}: ${record.state}${record.code ? ` (${record.code})` : ''}`);
    return record;
  }
  #end(record, state, { code = null, message = null, result = null } = {}) {
    Object.assign(record, { state, code, message, result, endedAt: this.#now() }); this.#save(record);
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
    if (this.state === 'log_unreadable') no('LOG_UNREADABLE', 'The log of earlier server actions cannot be read, so nothing runs. Your owner looks at server-actions.json.');
    if (action === 'logs') return this.#logs(input, from);
    if (this.#changes.some(item => item.state === 'running')) no('BUSY', 'Another server action is still running.');
    if (spec.restarts && this.#runner.busy()) no('AGENTS_RUNNING', 'Agents, a merge or a deploy are running. Wait until they are finished or stop them first (agents_list, agents_stop).');
    // No await between the busy check and the hold: no agent can start in between.
    if (spec.restarts) this.#runner.hold(true);
    const { requestId: key, ...shown } = input;
    let record;
    try {
      record = this.#add(action, shown, from, { requestId: key });
      if (spec.restarts) this.#write(this.#changeFile, { id: record.id, status: 'pending' });
    } catch (error) {
      if (spec.restarts) this.#runner.hold(false);
      if (record) this.#end(record, 'failed', { code: 'FAILED', message: 'The server action could not be started.' });
      throw error;
    }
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
      const install = record.action === 'installPackage';
      // The record's id goes along, so the result that the install's own unit leaves behind can be matched to it.
      const countdown = record.action === 'restartCompanion';
      const answer = await this.#start(spec.verb, install ? `${value}\n${record.id}` : countdown ? `${value ?? CONFIRM_SECONDS}\n${record.id}` : value);
      let said = null;
      try { said = JSON.parse(answer.stdout.trim().split('\n').at(-1)); } catch { /* no answer */ }
      // Only a clear "no" ends an install here: a helper that was stopped may have started the unit already.
      if (install && said?.ok !== false) return await this.#followInstall(record);
      if (!answer.ok || said?.ok !== true) {
        if (spec.restarts) this.#runner.hold(false);
        return this.#end(record, said?.code ? 'refused' : 'failed', { code: clip(said?.code, 40) || 'HELPER_FAILED',
          message: clip(said?.message, 300) || 'The server helper did not run.', result: this.#result(said) });
      }
      if (spec.restarts) return this.#follow(record);
      if (countdown) {
        record.result = { state: 'started' }; this.#save(record); // the companion's turn may end now
        return await this.#followCountdown(record);
      }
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

  // Wait for the result of the install's unit, in this process or a later one. Without a time limit: while it runs, nothing
  // else may start. The unit writes its result before it ends, so "ended" (asked first) and no result means there is none.
  async #followInstall(record) {
    for (let gone = 0; ;) {
      const runs = await this.#installRuns(), said = readJson(this.#packageFile);
      if (this.#closed) return;
      if (said?.id === record.id) return this.#end(record, said.ok === true ? 'done' : said.code === 'INSTALL_FAILED' ? 'failed' : 'refused',
        { code: said.ok === true ? null : clip(said.code, 40) || 'FAILED', message: clip(said.message, 300) || null, result: this.#result(said) });
      gone = runs ? 0 : gone + 1;
      if (gone >= 3) return this.#end(record, 'failed', { code: 'INTERRUPTED', message: 'The install left no result: it did not start or was cut off. Your owner checks journalctl -u cchan-server-package.' });
      await new Promise(next => setTimeout(next, this.#pollMs));
    }
  }

  // Wait for the end of the countdown, in this process or a later one. The guard has its own limits (about 20 minutes with a
  // reboot); this one only keeps a guard that is gone from blocking the other actions.
  async #followCountdown(record) {
    for (;;) {
      if (this.#closed) return;
      const status = this.#restartFile && readJson(this.#restartFile), mine = status?.id === record.id;
      if (mine && Object.hasOwn(COUNTDOWN_ENDS, status.state)) return this.#end(record, COUNTDOWN_ENDS[status.state], { code: status.state === 'confirmed' ? null : clip(status.reason, 40) || 'FAILED',
        message: COUNTDOWN_MESSAGES[status.state], result: { state: status.state } });
      if (this.#now() - record.at > (mine ? 30 : 3) * 60_000) return this.#end(record, 'failed', { code: 'UNCONFIRMED', message: 'The restart left no result. Your owner checks journalctl -u cchan-companion-restart.' });
      await new Promise(next => setTimeout(next, this.#pollMs));
    }
  }

  // On startup, before the runner starts anything: pick up the restart this process is part of, or an install that went on
  // without us.
  recover() {
    for (const record of this.#changes.filter(item => item.state === 'running')) {
      if (ACTIONS[record.action]?.restarts) this.#follow(record);
      else if (record.action === 'installPackage') this.#followInstall(record).catch(error => this.#log(`server action installPackage: ${error.message}`));
      else if (record.action === 'restartCompanion') this.#followCountdown(record).catch(error => this.#log(`server action restartCompanion: ${error.message}`));
      else this.#end(record, 'failed', { code: 'INTERRUPTED', message: 'The runner stopped during this action.' });
    }
  }

  close() { this.#closed = true; clearInterval(this.#timer); }
}
