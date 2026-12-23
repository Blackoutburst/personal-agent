// The runner's OS side (#72): everything goes through the sandbox wrapper from #71 (docs/SANDBOX.md). The runner
// service runs as the owner account (it needs sudo for cchan-sandbox-run, which the companion service cannot use).
import { execFile, spawn as nodeSpawn } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tmpdir } from 'node:os';
import { mergeAccepted, DEFAULT_IDENTITY } from './agent-merge.mjs';
import { releaseDesktop } from './desktop-release.mjs';
import { deployServer, DEPLOY_CLI } from './server-deploy.mjs';
import { OLD_SANDBOX_BIN, sandboxProgram } from './sandbox-programs.mjs';
import { DEFAULT_REPOS, loadRepos } from './sandbox.mjs';
import { RUN_TMP } from './agent-providers.mjs';

export const WRAPPER = '/usr/local/sbin/cchan-sandbox-run';
export const WORKTREE_CLI = '/usr/local/lib/cchan-sandbox/ops/sandbox/worktree.mjs';
export const MERGE_CHECK = '/usr/local/lib/cchan-sandbox/merge-check.sh';
export const SANDBOX_ROOT = '/var/lib/cchan-agents';
// Read once: the text belongs to this release, and no agent can see or change it.
const WORKSPACE = readFileSync(new URL('../ops/agent-runner/run-workspace.sh', import.meta.url), 'utf8');
export const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const UNIT = /^cchan-agent-[a-z0-9-]{1,60}$/;

function run(execImpl, binary, args, { timeout = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    execImpl(binary, args, { encoding: 'utf8', timeout, maxBuffer: 1 << 20 }, (error, stdout, stderr) => {
      if (error) { error.stdout = stdout; error.stderr = stderr; reject(error); } else resolve(stdout);
    });
  });
}

export class SandboxOps {
  #exec; #spawn; #sudo; #root; #program; #tmpTries; #tmpWait;
  // tmpTries, tmpWait (ms): how long to wait for systemd to delete a unit's /tmp; the tests use small ones.
  constructor({ execImpl = execFile, spawnImpl = nodeSpawn, sudo = '/usr/bin/sudo', root = SANDBOX_ROOT, program = sandboxProgram, tmpTries = 50, tmpWait = 200 } = {}) {
    this.#exec = execImpl; this.#spawn = spawnImpl; this.#sudo = sudo; this.#root = root; this.#program = program;
    this.#tmpTries = tmpTries; this.#tmpWait = tmpWait;
  }

  async #worktree(args) {
    let out;
    try { out = await run(this.#exec, this.#sudo, ['-n', WRAPPER, '--', this.#program('node'), WORKTREE_CLI, ...args]); }
    catch (error) {
      let detail = null;
      try { detail = JSON.parse(error.stdout || '{}'); } catch { /* not JSON */ }
      throw Object.assign(new Error(detail?.error ?? 'The sandbox worktree command failed.'), { code: detail?.code ?? 'SANDBOX_ERROR' });
    }
    return JSON.parse(out);
  }

  // One step of ops/agent-runner/run-workspace.sh inside the sandbox (#141). Its git sees no HOME and no user config.
  async #workspace(step, ...args) {
    let out, failed = null;
    try {
      out = await run(this.#exec, this.#sudo, ['-n', WRAPPER, '--cwd', this.#root, '--max-seconds', '300', '--', '/usr/bin/env', 'HOME=/nonexistent',
        'GIT_CONFIG_GLOBAL=/dev/null', 'GIT_NO_REPLACE_OBJECTS=1', '/bin/bash', '-c', WORKSPACE, 'run-workspace', step, this.#root, ...args], { timeout: 310_000 });
    } catch (error) { failed = error; out = error.stdout; }
    let answer = null;
    try { answer = JSON.parse(String(out ?? '').trim().split('\n').at(-1)); } catch { /* not JSON */ }
    if (failed || !answer?.ok) throw Object.assign(new Error(answer?.error ?? 'The sandbox workspace command failed.'), { code: answer?.code ?? 'SANDBOX_ERROR' });
    return answer;
  }

  // Where a repo comes from: the owner's merge setting, then the built-in list. repos.json is last, because agents can replace it.
  #url(repo, origin) {
    let url = typeof origin === 'string' && origin.trim() ? origin.trim() : Object.hasOwn(DEFAULT_REPOS, repo) ? DEFAULT_REPOS[repo] : null;
    const file = join(this.#root, 'repos.json');
    try { if (!url && lstatSync(file).isFile()) url = loadRepos(this.#root)[repo]; } catch { /* no usable list */ }
    if (typeof url !== 'string') throw Object.assign(new Error(`UNKNOWN_REPO: ${repo}`), { code: 'UNKNOWN_REPO' });
    if (!/^[A-Za-z/][A-Za-z0-9._~:/@+-]*$/.test(url)) throw Object.assign(new Error(`The address of ${repo} is not usable.`), { code: 'INVALID' });
    return url;
  }

  // The run's own repository (#141). The checkout itself is made in the run's unit, at `path` in its private /tmp. reviewBranch
  // (#73): the run's branch starts at that branch. recorded and reviewHead: the heads the runner recorded for the two branches; a
  // branch at another head is refused, and one without a record is set aside as `found`. Returns the commit the run starts from.
  async createWorktree({ unit, repo, agent, ticket, base = 'main', origin = null, reviewBranch = null, recorded = null, reviewHead = null }) {
    if (!UNIT.test(unit)) throw new Error('bad unit name');
    if (reviewBranch !== null && !/^agent\/[a-z0-9][a-z0-9-]{0,39}\/t\d{1,9}$/.test(reviewBranch)) throw new Error('bad branch');
    if (![recorded, reviewHead].every(head => head === null || COMMIT.test(head))) throw new Error('bad head');
    const { branch } = this.#target({ repo, agent, ticket });
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(base) || base.includes('..')) throw new Error('bad base branch');
    const { resumed, head, found } = await this.#workspace('prepare', unit, repo, this.#url(repo, origin), branch, base, recorded ?? '-', ...(reviewBranch ? [reviewBranch, reviewHead ?? '-'] : []));
    return { path: `${RUN_TMP}/${agent}-t${ticket}`, branch, resumed, head, found: found || null };
  }

  #target({ repo, agent, ticket }) {
    if (![repo, agent].every(name => /^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) || !/^[a-z0-9]{1,40}$/.test(ticket)) throw new Error('bad repo, agent or ticket');
    return { branch: `agent/${agent}/t${ticket}` };
  }

  // After the unit is gone: keep the branch (and return its head, read from the run's own repository), delete the run's repository,
  // and see that systemd deleted its private /tmp.
  // A run without a worktree never started: there is nothing to keep. One from before #141 has it in the agents' folder.
  async removeWorktree({ unit, repo, agent, ticket, origin = null, worktree = null }) {
    if (!UNIT.test(unit)) throw new Error('bad unit name');
    const { branch } = this.#target({ repo, agent, ticket });
    if (worktree?.startsWith(this.#root + '/worktrees/')) {
      const { removed } = await this.#worktree(['remove', '--repo', repo, '--agent', agent, '--ticket', ticket]);
      return { removed, head: await this.branchInfo({ repo, branch, base: 'main' }).then(info => info.head, () => null) };
    }
    const { head } = await this.#workspace('finish', unit, repo, this.#url(repo, origin), worktree ? branch : '-');
    return { removed: await this.#tmpGone(unit), head: head || null };
  }

  // systemd deletes a unit's /tmp in the background when the unit ends, however it ended. Looks for the folder's name only. The
  // runner has a private /tmp of its own, so it looks through PID 1's root, which needs sudo. A failed look is tried again; if none works, it is not confirmed.
  async #tmpGone(unit) {
    for (let tries = 0; tries < this.#tmpTries; tries++) {
      if (tries) await new Promise(resolve => setTimeout(resolve, this.#tmpWait));
      const left = await run(this.#exec, this.#sudo, ['-n', '/usr/bin/find', '/proc/1/root/tmp', '/proc/1/root/var/tmp', '-maxdepth', '1',
        '-name', `systemd-private-*-${unit}.service-*`], { timeout: 10_000 }).catch(() => null);
      if (left !== null && !left.trim()) return true;
    }
    return false;
  }

  // One headless agent as its own transient unit in cchan-agents.slice. stdin/stdout pass through the wrapper. The start step
  // makes HOME, the config folder and the checkout in the unit's private /tmp, then becomes the agent.
  spawn({ unit, cwd, maxSeconds, spec, branch, head }) {
    if (!UNIT.test(unit)) throw new Error('bad unit name');
    if (!/^[a-z0-9-]+$/.test(basename(cwd)) || cwd !== `${RUN_TMP}/${basename(cwd)}`) throw new Error('bad workspace');
    const env = Object.entries(spec.env ?? {}).map(([key, value]) => `${key}=${value}`);
    return this.#spawn(this.#sudo, ['-n', WRAPPER, '--unit', unit, '--cwd', this.#root, '--max-seconds', String(maxSeconds), '--', '/usr/bin/env', ...env,
      '/bin/bash', '-c', WORKSPACE, 'run-workspace', 'start', this.#root, unit, RUN_TMP, basename(cwd), branch, head, spec.binary, ...spec.args],
      { stdio: ['pipe', 'pipe', 'pipe'] });
  }

  async unitActive(unit) {
    if (!UNIT.test(unit)) throw new Error('bad unit name');
    try {
      const state = (await run(this.#exec, '/usr/bin/systemctl', ['is-active', unit + '.service'], { timeout: 10_000 })).trim();
      return ['active', 'activating', 'deactivating', 'reloading'].includes(state);
    } catch (error) {
      // is-active exits non-zero for inactive/failed/unknown units: the unit is gone.
      const state = String(error.stdout ?? '').trim();
      if (['inactive', 'failed', 'unknown', ''].includes(state)) return false;
      throw error;
    }
  }

  async stopUnit(unit) {
    if (!UNIT.test(unit)) throw new Error('bad unit name');
    await run(this.#exec, this.#sudo, ['-n', '/usr/bin/systemctl', 'stop', unit + '.service'], { timeout: 60_000 }).catch(() => {});
  }

  // The finished branch, read from the bare clone as the sandbox user, never as the owner (#128): agents can write that
  // clone's config, and git runs commands named there (a promisor remote's uploadpack) even for a rev-list.
  async branchInfo({ repo, branch, base }) {
    const dir = join(this.#root, 'repos', repo + '.git');
    const git = (...args) => run(this.#exec, this.#sudo, ['-n', WRAPPER, '--cwd', this.#root, '--max-seconds', '30', '--', '/usr/bin/git', '--git-dir', dir, ...args], { timeout: 40_000 }).then(out => out.trim());
    const head = await git('rev-parse', '--verify', 'refs/heads/' + branch);
    // The head is the branch's own; a failing commit count (no origin/<base> ref) must not hide it.
    const commits = Number(await git('rev-list', '--count', `refs/remotes/origin/${base}..refs/heads/${branch}`).catch(() => NaN));
    return { head, commits: Number.isSafeInteger(commits) ? commits : null };
  }

  // The merge step (#85): the reviewed branch is fetched from the sandbox's bare clone, merged into origin/<base>, tested
  // and pushed to `origin` (config.merge.origin, the GitHub repository; never the bare clone's remote, which the sandbox
  // user can rewrite) with the owner's configured identity and keys. See src/agent-merge.mjs. The owner's clones go to
  // its own (private) temp dir; the sandbox user makes the test copy under <root>/merge itself, so nothing has to be
  // created there for the owner. isolated (#128, config.merge.isolated): the check runs in its own unit with its own user
  // (cchan-sandbox-run --merge) instead; nodePath is then not used, that profile has its own node.
  async merge({ repo, branch, base, expectedHead, ticketNumber, origin = null, identity = DEFAULT_IDENTITY, testCommand, prepareCommand, nodePath = null, isolated = false, tmp = tmpdir() }) {
    // The node that runs the merge steps must be visible inside the sandbox: ops/sandbox/properties hides /opt, so the
    // runner's own process.execPath (under /opt) is not usable there. Default to the root-owned node (sandbox-programs.mjs),
    // which is also first on the sandbox PATH. A null/empty config value must not fall back to a bare `node` (#92), and the
    // old default, which older example configs spelled out, means the default too (#130).
    if (typeof nodePath !== 'string' || !nodePath.trim() || nodePath === join(OLD_SANDBOX_BIN, 'node')) nodePath = this.#program('node');
    if (typeof origin !== 'string' || !origin.trim()) return { status: 'error', output: 'No push target: set config.merge.origin (e.g. https://github.com/Blackoutburst/personal-agent.git).' };
    const dir = join(this.#root, 'repos', repo + '.git');
    return mergeAccepted({ origin: origin.trim(), source: dir, branch, expectedHead, base, ticketNumber, identity, testCommand, prepareCommand, nodePath,
      isolated: isolated === false ? null : (args, { timeoutMs }) => [this.#sudo, '-n', WRAPPER, '--merge', '--max-seconds', String(Math.ceil(timeoutMs / 1000)), '--', MERGE_CHECK, ...args],
      tmp, sandboxDir: join(this.#root, 'merge'), sandbox: (command, { cwd, timeoutMs }) => [this.#sudo, '-n', WRAPPER, '--cwd', cwd,
        '--max-seconds', String(Math.ceil((timeoutMs ?? 1_800_000) / 1000)), '--', ...command] });
  }

  // The desktop release after a merge (#90, #91): the owner clones `origin` (never the sandbox's clone) and reads the
  // gate from the merge commit; the build runs in the agent sandbox, through the same wrapper as the merge's tests, in a
  // copy the sandbox user makes under <root>/release; the runner then publishes with its own code. No merged code runs as
  // the owner. See src/desktop-release.mjs. (`publishCommand` from older configs is ignored: the merged publish script is
  // never run.)
  async releaseDesktop({ origin, commit, base, dataDir, buildCommand, buildTimeoutMs, tmp = tmpdir() }) {
    if (typeof origin !== 'string' || !origin.trim()) return { status: 'error', commit, output: 'No origin: set config.merge.origin.' };
    return releaseDesktop({ origin: origin.trim(), commit, base, dataDir, buildCommand, buildTimeoutMs, tmp,
      sandboxDir: join(this.#root, 'release'), sandbox: (command, { cwd, timeoutMs }) => [this.#sudo, '-n', WRAPPER, '--cwd', cwd,
        '--max-seconds', String(Math.ceil((timeoutMs ?? 3_600_000) / 1000)), '--', ...command] });
  }

  // The server deploy after a merge (#100): owner-side, through the existing release tool. See src/server-deploy.mjs.
  async deployServer(options) {
    if (typeof options?.origin !== 'string' || !options.origin.trim()) return { status: 'error', commit: options?.commit ?? null, output: 'No origin: set config.merge.origin.' };
    return deployServer({ ...options, origin: options.origin.trim() });
  }

  // Hand the runner's own restart to the guard (ops/deploy/runner-guard.mjs) in its own transient unit, through the one
  // fixed sudo command line allowed for it. Returns once systemd accepted the unit; the guard then restarts this runner.
  async startRunnerGuard({ deployCli = DEPLOY_CLI } = {}) {
    await run(this.#exec, this.#sudo, ['-n', deployCli, 'guard-runner']);
    return { started: true };
  }
}
