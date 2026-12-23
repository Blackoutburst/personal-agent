#!/usr/bin/env node
// The unprivileged half of the server actions (#121, docs/SERVER-ACTIONS.md). Installed root-owned as
// /usr/local/lib/cchan-server-actions/apply.mjs and started only by /usr/local/sbin/cchan-server-action:
//   apply.mjs add-repo <name>        as cchan-agents, in the sandbox: one entry in repos.json (read on each use, no restart)
//   apply.mjs add-project <id>       as ubuntu, in the unit cchan-server-change: one id in config.json, then a runner restart
//   apply.mjs restart                as ubuntu, in the same unit: only the restart
// Self-contained on purpose (no imports from the repository): it is the fixed, reviewed copy, not merged code.
// The restart itself is the existing `sudo -n cchan-deploy restart-runner` (ops/deploy/).
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

const PROJECT = /^[0-9a-f]{32}$/, REPO = /^[a-z0-9][a-z0-9-]{0,39}$/;
const GITHUB = 'https://github.com/Blackoutburst/';
const RUNNER = 'cchan-agent-runner.service';
// The same list as DEFAULT_REPOS in src/sandbox.mjs: a repos.json that exists replaces it completely.
export const DEFAULT_REPOS = { 'personal-agent': GITHUB + 'personal-agent.git', 'agent-board': GITHUB + 'agent-board.git' };

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refuse = (code, message) => { throw Object.assign(new Error(message), { code }); };

// Pure: the new file content, or a refusal. The result is parsed again and must be the old content plus the one entry.
export function withProject(text, id) {
  if (typeof id !== 'string' || !PROJECT.test(id)) refuse('INVALID', 'Not a Board project id.');
  const config = JSON.parse(text);
  if (!plain(config) || !Array.isArray(config.projects) || config.projects.some(item => typeof item !== 'string')) refuse('BAD_CONFIG', 'config.json has no valid projects list.');
  if (config.projects.includes(id)) refuse('EXISTS', 'The runner already has this project.');
  const next = JSON.stringify({ ...config, projects: [...config.projects, id] }, null, 2) + '\n';
  const check = JSON.parse(next);
  if (check.projects.pop() !== id || !isDeepStrictEqual(check, config)) refuse('BAD_CONFIG', 'The change would alter something else.');
  return next;
}

export function withRepo(text, name) {
  if (typeof name !== 'string' || !REPO.test(name)) refuse('INVALID', 'Not a repo name.');
  const repos = text === null ? { ...DEFAULT_REPOS } : JSON.parse(text);
  if (!plain(repos) || Object.entries(repos).some(([key, url]) => !REPO.test(key) || typeof url !== 'string' || !url.startsWith('https://'))) {
    refuse('BAD_CONFIG', 'repos.json has an entry that is not "name": "https url".');
  }
  if (Object.hasOwn(repos, name)) refuse('EXISTS', 'The sandbox already allows this repo.');
  const next = JSON.stringify({ ...repos, [name]: `${GITHUB}${name}.git` }, null, 2) + '\n';
  const { [name]: url, ...rest } = JSON.parse(next);
  if (url !== `${GITHUB}${name}.git` || !isDeepStrictEqual(rest, repos)) refuse('BAD_CONFIG', 'The change would alter something else.');
  return next;
}

// A new file next to the old one, then a rename: readers see the old or the new content, never half of it. `wx` never
// follows or reuses a file that is already there.
function replace(file, content, mode) {
  const next = `${file}.new-${process.pid}-${Date.now()}`;
  writeFileSync(next, content, { mode, flag: 'wx' });
  renameSync(next, file);
}
function backup(file, content) {
  const dir = join(dirname(file), 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const copy = join(dir, `${basename(file)}.${new Date().toISOString().replace(/[:.]/g, '-')}`);
  writeFileSync(copy, content, { mode: 0o600, flag: 'wx' });
  return copy;
}

export function addRepo(root, name) {
  const file = join(root, 'repos.json'), text = existsSync(file) ? readFileSync(file, 'utf8') : null;
  const next = withRepo(text, name);
  const saved = text === null ? null : backup(file, text);
  replace(file, next, 0o640);
  return { ok: true, repo: name, url: `${GITHUB}${name}.git`, backup: saved && basename(saved) };
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const exec = (binary, args) => new Promise(done => execFile(binary, args, { timeout: 60_000, encoding: 'utf8' }, (error, stdout, stderr) =>
  done({ ok: !error, stdout: String(stdout ?? ''), output: `${stdout ?? ''}${stderr ?? ''}`.trim().slice(-1500) })));
const askRunner = socketPath => new Promise(done => {
  const req = request({ socketPath, path: '/status', timeout: 5000 }, res => {
    let text = '';
    res.setEncoding('utf8').on('data', chunk => { text += chunk; }).on('end', () => { try { done(res.statusCode === 200 ? JSON.parse(text) : null); } catch { done(null); } });
  });
  req.on('timeout', () => req.destroy()).on('error', () => done(null)).end();
});

// Restart the runner, with project: after adding it to config.json. The runner wrote { id, status: 'pending' } to
// changeFile and starts no agent until a final status is there: done, refused, failed (nothing changed), restored (the
// backup is back and the runner healthy), restore_failed or unhealthy. run, status, sleep, now: injected in tests.
export async function changeRunner({ config: configFile, changeFile, socket, project = null, run = exec, status = () => askRunner(socket),
  sudo = '/usr/bin/sudo', systemctl = '/usr/bin/systemctl', deployCli = '/usr/local/sbin/cchan-deploy', graceMs = 1500, timeoutMs = 90_000,
  settleMs = 10_000, pollMs = 1000, sleep = ms => new Promise(r => setTimeout(r, ms)), now = Date.now }) {
  const end = (state, fields = {}) => {
    const value = { id: readJson(changeFile)?.id ?? null, status: state, endedAt: now(), ...fields };
    replace(changeFile, JSON.stringify(value), 0o600);
    return value;
  };
  const mainPid = async () => {
    const shown = Object.fromEntries((await run(systemctl, ['show', RUNNER, '-p', 'ActiveState', '-p', 'MainPID'])).stdout.trim().split('\n').map(line => line.split('=')));
    return shown.ActiveState === 'active' ? Number(shown.MainPID) || 0 : 0;
  };
  // Up again: a new process that answers, and is still the same one after the settle time. For a new project also: it is
  // loaded, the Board still answers, and the runner can read this project there.
  const restart = async ready => {
    const old = await mainPid(), asked = await run(sudo, ['-n', deployCli, 'restart-runner']);
    if (!asked.ok) return { restarted: false, healthy: false, output: asked.output };
    for (const until = now() + timeoutMs; now() < until; await sleep(pollMs)) {
      const pid = await mainPid(), up = pid && pid !== old ? await status() : null;
      if (!up || !ready(up)) continue;
      await sleep(settleMs);
      return { restarted: true, healthy: await mainPid() === pid && (await status()) !== null };
    }
    return { restarted: true, healthy: false };
  };

  let undo = () => {}; // puts the old configuration back when something unexpected stops this half way
  try {
    await sleep(graceMs); // let the runner answer the request that started this
    // Checked here again, not only by the runner: no agent unit and no deploy may be running.
    const before = await status();
    const units = await run(systemctl, ['list-units', '--plain', '--no-legend', '--no-pager', '--state=active,activating,deactivating', 'cchan-agent-*.service', 'cchan-deploy-guard.service']);
    const busy = units.stdout.split('\n').map(line => line.trim().split(/\s+/)[0]).filter(unit => unit && unit !== RUNNER);
    if (!before || !units.ok || before.running !== 0 || busy.length) return end('refused', { code: 'BUSY', message: 'Agents or a deploy are running, or the runner did not say.' });

    if (project === null) {
      const result = await restart(() => true);
      if (!result.restarted) return end('failed', { code: 'RESTART_FAILED', message: 'The runner could not be restarted; it still runs.', output: result.output });
      return result.healthy ? end('done', { runner: 'healthy' }) : end('unhealthy', { code: 'UNHEALTHY', message: 'The runner did not come back healthy after the restart.' });
    }

    const file = realpathSync(configFile), text = readFileSync(file, 'utf8'), mode = statSync(file).mode & 0o777;
    const next = withProject(text, project), saved = backup(file, text);
    replace(file, next, mode);
    undo = () => { if (readFileSync(file, 'utf8') === next) replace(file, text, mode); };
    const result = await restart(up => up.projects?.includes(project) && (before.board?.ok !== true || (up.board?.ok === true && !(up.board.unreadableProjects ?? []).some(item => item.projectId === project))));
    if (result.healthy) return end('done', { runner: 'healthy', backup: saved });
    if (readFileSync(file, 'utf8') !== next) return end('restore_failed', { code: 'CHANGED', message: 'The runner is not healthy and config.json was changed by someone else meanwhile, so the backup was not restored.', backup: saved });
    replace(file, text, mode);
    if (!result.restarted) return end('failed', { code: 'RESTART_FAILED', message: 'The runner could not be restarted, so the configuration was put back.', output: result.output, backup: saved });
    const again = await restart(() => true);
    return again.healthy ? end('restored', { code: 'RESTORED', message: 'The runner was not healthy with the new project or could not read it on the Board, so the old configuration is back.', runner: 'healthy', backup: saved })
      : end('restore_failed', { code: 'UNHEALTHY', message: 'The old configuration is back, but the runner is not healthy.', backup: saved });
  } catch (error) {
    try { undo(); } catch { /* the message below says what failed; the backup is in backups/ */ }
    return end('failed', { code: typeof error.code === 'string' ? error.code : 'FAILED', message: String(error.message).slice(0, 300) });
  }
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  const [verb, value, ...extra] = process.argv.slice(2), home = process.env.HOME ?? '/home/ubuntu';
  const print = result => process.stdout.write(JSON.stringify(result) + '\n');
  const fail = error => { print({ ok: false, code: typeof error.code === 'string' ? error.code : 'FAILED', message: String(error.message).slice(0, 300) }); process.exitCode = 2; };
  const state = join(home, 'personal-agent-data', 'agent-runner');
  const files = { config: join(home, '.config', 'cchan-agent-runner', 'config.json'), changeFile: join(state, 'server-change.json'), socket: join(state, 'runner.sock') };
  // In the sandbox HOME is /var/lib/cchan-agents/home; repos.json is one level up.
  if (verb === 'add-repo' && value && !extra.length) { try { print(addRepo(dirname(home), value)); } catch (error) { fail(error); } }
  else if (verb === 'add-project' && PROJECT.test(value ?? '') && !extra.length) changeRunner({ ...files, project: value }).then(print, fail);
  else if (verb === 'restart' && value === undefined) changeRunner(files).then(print, fail);
  else fail(Object.assign(new Error('Unknown request.'), { code: 'INVALID' }));
}
