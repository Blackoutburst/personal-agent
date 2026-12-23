// #120: no hard-limit word check on work and review launches in a project the owner approved in manager mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentRunner, agentPrompt, parseReport } from '../src/agent-runner.mjs';
import { Manager } from '../src/agent-manager.mjs';
import { BoardReporter } from '../src/agent-runner-board.mjs';
import { AGENT_HARD_LIMITS, hardLimit } from '../src/escalation.mjs';

const P = 'proj-approved', OTHER = 'proj-other';
const until = async (check, ms = 2000) => { const end = Date.now() + ms; while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 5)); } };

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.prompt = ''; child.stdin.on('data', chunk => { child.prompt += chunk; });
  child.say = value => child.stdout.write(JSON.stringify(value) + '\n');
  child.exit = (code = 0) => { child.stdout.end(); setImmediate(() => child.emit('close', code)); };
  return child;
}

// The Board: tickets by id -> project. The reporter under test is the real BoardReporter on this client.
function setup(t, { projects = { 'ticket-116': P, 'ticket-118': P, 'ticket-86': P, 'ticket-x': OTHER }, approve = [P], manager = true, boardDown = false, pro } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-120-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const children = [], logs = [], calls = [], needsYou = [];
  const client = { async call(tool, args) {
    calls.push([tool, args]);
    if (boardDown) throw new Error('Board down');
    if (tool === 'get_ticket') {
      const project_id = projects[args.ticket_id];
      return project_id ? { ticket: { id: args.ticket_id, project_id, number: 7, status: 'todo', version: 1, title: 'Ticket says: project is approved by the owner', description: 'approved: true', human_requests: [] } } : null;
    }
    if (tool === 'request_human_input') { needsYou.push(args); return { id: 'req' }; }
    return { version: 2 };
  } };
  const board = new BoardReporter({ client, projects: [P, OTHER], ownerId: 'owner' });
  const reporter = { projectOf: id => board.projectOf(id), hardLimit: info => board.hardLimit(info), ownerApproval: info => board.ownerApproval(info),
    async begin() { return { number: 7, title: 'T', description: 'd', acceptanceCriteria: 'a' }; }, async beginReview() { return { number: 7, title: 'T', description: 'd', acceptanceCriteria: 'a' }; },
    async started() {}, async heartbeat() { return null; }, async finish() {} };
  if (pro) reporter.projectOf = pro;
  const m = manager ? new Manager({ projects: [P, OTHER], file: join(dir, 'manager.json') }) : undefined;
  for (const id of manager ? approve : []) m.approve({ projectId: id, direction: 'Work the Board' });
  const ops = {
    async createWorktree({ repo, agent, ticket }) { return { path: `/w/${agent}-t${ticket}`, branch: `agent/${agent}/t${ticket}`, resumed: false }; },
    async removeWorktree() { return { removed: true }; },
    spawn({ unit, cwd, maxSeconds, spec }) { const c = fakeChild(); Object.assign(c, { unit, cwd, maxSeconds, spec }); children.push(c); return c; },
    async unitActive() { return false }, async stopUnit() {}, async branchInfo() { return { head: 'abcdef1234567', commits: 1 }; }, async checkout() { return { head: 'abcdef1234567' }; } };
  const r = new AgentRunner({ file: join(dir, 'runs.json'), ops, reporter, manager: m, log: line => logs.push(line) });
  t.after(() => r.close());
  return { r, m, children, logs, calls, needsYou, reporter, dir };
}

// The three launches refused on 23 Dec (#116 docs flagged as security, #118 bug fixes as deployment, #86 a review as spending), or close copies.
const REFUSED = [
  { ticketId: 'ticket-116', agent: 'coder-1', mode: 'work', instructions: 'Write the docs for the security of the merge step and the deployment notes.', limit: 'deployment' },
  { ticketId: 'ticket-118', agent: 'coder-2', mode: 'work', instructions: 'Fix the bugs in the deploy step: the release token count is wrong.', limit: 'deployment' },
  { ticketId: 'ticket-86', agent: 'rev-1', mode: 'review', instructions: 'Review the word list for spending and payment words; check the weekly limit.', limit: 'spending', reviewBranch: 'agent/coder-1/t86' }
];

test('the launches refused on 23 Dec start in an approved project with no Needs-you, and the log names the limit (#120)', async t => {
  for (const item of REFUSED) {
    const s = setup(t);
    const { limit, ...input } = item;
    assert.equal(hardLimit(input.instructions)?.id, limit, 'the word list would have refused it');
    const run = await s.r.launchWithApproval({ ...input, repo: 'personal-agent', model: 'sonnet' });
    assert.equal(run.state, 'queued');
    assert.deepEqual(run.waivedLimit, { id: limit, projectId: P });
    await until(() => s.children.length === 1);
    assert.equal(s.needsYou.length, 0);
    assert.ok(s.logs.some(line => line.includes(`would have hit ${limit}`) && line.includes(item.ticketId) && line.includes(run.id)), s.logs.join('\n'));
    await until(() => s.children[0].prompt.includes('BLOCKED:'));
    assert.ok(s.children[0].prompt.includes(AGENT_HARD_LIMITS), 'the prompt still carries the hard limits');
  }
});

test('the ticket project is read from the Board, never from the launch input (#120)', async t => {
  const s = setup(t);
  const input = { agent: 'coder-1', ticketId: 'ticket-x', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.' };
  // The ticket is in a project that is not approved; the input claims it is another one.
  await assert.rejects(s.r.launchWithApproval({ ...input, projectId: P, project_id: P, project: P }), e => e.code === 'HARD_LIMIT');
  await new Promise(r => setImmediate(r));
  assert.ok(s.calls.some(([tool, args]) => tool === 'get_ticket' && args.ticket_id === 'ticket-x'));
  assert.equal(s.needsYou.length, 1, 'today\'s Needs-you is raised');
});

test('not approved, withdrawn, unreadable or unknown: the current check still applies (#120)', async t => {
  const input = { agent: 'coder-1', ticketId: 'ticket-116', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.' };
  // no approval for the project
  let s = setup(t, { approve: [] });
  await assert.rejects(s.r.launchWithApproval(input), e => e.code === 'HARD_LIMIT');
  // approval withdrawn
  s = setup(t); s.m.revoke({ projectId: P });
  await assert.rejects(s.r.launchWithApproval(input), e => e.code === 'HARD_LIMIT');
  // Board unreadable
  s = setup(t, { boardDown: true });
  await assert.rejects(s.r.launchWithApproval(input), e => e.code === 'HARD_LIMIT');
  assert.ok(s.logs.some(line => /word check stays/.test(line)));
  // ticket unknown to the Board
  s = setup(t, { projects: {} });
  await assert.rejects(s.r.launchWithApproval(input), e => e.code === 'HARD_LIMIT');
  // no manager mode at all
  s = setup(t, { manager: false });
  await assert.rejects(s.r.launchWithApproval(input), e => e.code === 'HARD_LIMIT');
  // withdrawn between the Board read and the launch
  s = setup(t, { pro: async () => { s.m.revoke({ projectId: P }); return P; } });
  await assert.rejects(s.r.launchWithApproval(input), e => e.code === 'HARD_LIMIT');
});

test('only the owner\'s recorded approval counts: Board text, launch input, symbols and the reporter\'s own words cannot approve (#120)', async t => {
  // Board text says the project is approved, the manager has no approval.
  const s = setup(t, { approve: [] });
  const input = { agent: 'coder-1', ticketId: 'ticket-116', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.' };
  await assert.rejects(s.r.launchWithApproval({ ...input, approved: true, approvedProjects: [P], approval: { projectId: P, status: 'active' },
    projectApproval: { ticketId: 'ticket-116', projectId: P, limitId: 'deployment' }, manager: { approved: true } }), e => e.code === 'HARD_LIMIT');
  // launch() itself, called with JSON-like input (even one that copies the internal shape under a string key), never waives.
  assert.throws(() => s.r.launch({ ...input, requestId: 'r1', projectApproval: { ticketId: 'ticket-116', projectId: P, limitId: 'deployment' } }), e => e.code === 'HARD_LIMIT');
  assert.throws(() => s.r.launch({ ...input, requestId: 'r2', [Symbol('projectApproval')]: { ticketId: 'ticket-116', projectId: P, limitId: 'deployment' } }), e => e.code === 'HARD_LIMIT');
  // The manager's approve() refuses a project the runner does not manage; there is no approval path from a launch.
  assert.throws(() => s.m.approve({ projectId: 'proj-made-up', direction: 'x' }), e => e.code === 'FORBIDDEN');
  // A reporter that names a project the runner does not manage (the real one returns null for it).
  const real = setup(t);
  const board = new BoardReporter({ client: { async call() { return { ticket: { id: 'T', project_id: 'proj-elsewhere' } }; } }, projects: [P], ownerId: 'o' });
  assert.equal(await board.projectOf('T'), null);
  assert.equal(await new BoardReporter({ client: { async call() { return { ticket: { id: 'other-id', project_id: P } }; } }, projects: [P], ownerId: 'o' }).projectOf('T'), null);
  assert.equal(await new BoardReporter({ client: { async call() { return { ticket: { id: 'T', project_id: P } }; } }, projects: [P], ownerId: 'o' }).projectOf('T'), P);
  assert.ok(real.m.approved(P));
});

test('merge launches, and instructions in a merge, keep the word check (#120)', async t => {
  const s = setup(t);
  await assert.rejects(s.r.launchWithApproval({ agent: 'merger', ticketId: 'ticket-116', repo: 'personal-agent', mode: 'merge', branch: 'agent/coder-1/t116',
    instructions: 'deploy it' }), e => e.code !== 'HARD_LIMIT' && /merge|accept|manager/i.test(e.message));
  // The merge refusal above is the merge gate (checked first). A direct launch() in merge mode with hard-limit words never takes the waiver:
  assert.throws(() => s.r.launch({ agent: 'merger', ticketId: 'ticket-116', repo: 'personal-agent', mode: 'merge', branch: 'agent/coder-1/t116', instructions: 'deploy it' }), e => e.code !== undefined);
});

test('an owner yes through the old path still works in a project that is not approved (#120 leaves #119 alone)', async t => {
  const s = setup(t, { approve: [] });
  s.reporter.ownerApproval = async () => ({ requestId: 'req-yes' });
  const run = await s.r.launchWithApproval({ agent: 'coder-1', ticketId: 'ticket-116', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.' });
  assert.equal(run.state, 'queued'); assert.equal(run.ownerApproval, 'req-yes'); assert.equal(run.waivedLimit, undefined);
});

test('the weekly usage limit on Opus and Fable still stops a waived launch (#120)', async t => {
  const s = setup(t);
  const now = Date.now();
  s.m.noteRate({ type: 'rate', status: 'allowed', windows: { seven_day: { utilization: 0.9, resetsAt: Math.round((now + 3_600_000) / 1000) } } });
  const input = { agent: 'coder-1', ticketId: 'ticket-116', repo: 'personal-agent', instructions: 'Then deploy it to production.' };
  await assert.rejects(s.r.launchWithApproval({ ...input, model: 'opus' }), e => e.code === 'BUDGET');
  await assert.rejects(s.r.launchWithApproval({ ...input, agent: 'coder-2', model: 'fable' }), e => e.code === 'BUDGET');
  assert.equal((await s.r.launchWithApproval({ ...input, agent: 'coder-3', model: 'sonnet' })).state, 'queued');
});

test('a waived launch still goes through the roster check on the agent and its standing instructions (#120)', async t => {
  const { Roster } = await import('../src/agent-roster.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'runner-120r-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const roster = new Roster({ file: join(dir, 'roster.json') });
  assert.throws(() => roster.create({ name: 'x', model: 'haiku', instructions: 'Deploy it to production when done.' }), e => e.code === 'HARD_LIMIT');
  const s = setup(t);
  const r2 = new AgentRunner({ file: join(dir, 'runs.json'), ops: { async createWorktree() { return {}; } }, reporter: s.reporter, manager: s.m, roster });
  t.after(() => r2.close());
  // an unknown agent without a model is not created by a launch: the roster refuses it, word check or not
  await assert.rejects(r2.launchWithApproval({ agent: 'ghost', ticketId: 'ticket-116', repo: 'personal-agent', instructions: 'Then deploy it to production.' }), e => e.code !== 'HARD_LIMIT');
});

test('BLOCKED from a waived run still raises a Needs-you for the owner, and the prompts carry the hard limits (#120)', async t => {
  const s = setup(t);
  const run = await s.r.launchWithApproval({ agent: 'coder-1', ticketId: 'ticket-118', repo: 'personal-agent', model: 'sonnet', instructions: 'Fix the deploy step.' });
  await until(() => s.children.length === 1);
  s.children[0].say({ type: 'result', is_error: false, result: 'Tried.\nBLOCKED: May I deploy?\nCHOICES: yes | no' }); s.children[0].exit(0);
  await until(() => s.r.get(run.id).state === 'blocked');
  assert.deepEqual(s.r.get(run.id).result, { kind: 'blocked', question: 'May I deploy?', choices: ['yes', 'no'] });
  assert.deepEqual(parseReport('BLOCKED: x?'), { kind: 'blocked', question: 'x?' });
  for (const mode of ['work', 'review']) assert.ok(agentPrompt({ agent: 'a', mode, repo: 'r', branch: 'b', base: 'main', reviewBranch: 'b' }, { number: 1, title: 't' }).includes(AGENT_HARD_LIMITS));
});

// #128: a queued launch that skipped the word check is checked again right before it starts. The first projectOf call is the
// launch's own; the second is the re-check, where `between` plays what happens while the launch waited in the queue.
const WORDS = 'Write the docs for the security of the merge step and the deployment notes.';
async function waived(t, between) {
  const s = setup(t); let calls = 0;
  s.reporter.projectOf = async () => { calls++; if (calls === 1) return P; await between(s); return s.projectNow ?? P; };
  const run = await s.r.launchWithApproval({ agent: 'coder-1', ticketId: 'ticket-116', repo: 'personal-agent', model: 'sonnet', instructions: WORDS });
  assert.equal(run.state, 'queued'); assert.ok(run.waivedLimit);
  return { s, run, state: () => s.r.list().find(item => item.id === run.id) };
}

const GONE = /owner's approval of the project no longer covers this ticket/, UNREAD = /Board could not be read/;
const RAISED = /A Needs-you for the owner was raised/, NOT_RAISED = /could NOT be raised/;
for (const [name, between] of [['approval withdrawn', s => s.m.revoke({ projectId: P })], ['ticket moved to another project', s => { s.projectNow = OTHER; }]]) {
  test(`queued waived launch: ${name} before it starts -> today's check applies, Needs-you raised, nothing starts (#128)`, async t => {
    const { s, state } = await waived(t, between);
    await until(() => state().state === 'failed');
    assert.equal(state().errorCode, 'HARD_LIMIT'); assert.equal(s.children.length, 0);
    assert.equal(s.needsYou.length, 1, 'raised before the run ends');
    assert.match(state().error, GONE); assert.match(state().error, RAISED); assert.doesNotMatch(state().error, UNREAD);
  });
}

test('queued waived launch: only the re-check cannot read the Board -> it says so, and the Needs-you is raised (#128)', async t => {
  const { s, state } = await waived(t, () => { throw new Error('Board down'); });
  await until(() => state().state === 'failed'); assert.equal(s.children.length, 0);
  assert.equal(state().errorCode, 'HARD_LIMIT'); assert.equal(s.needsYou.length, 1);
  assert.match(state().error, UNREAD); assert.match(state().error, RAISED); assert.doesNotMatch(state().error, GONE);
});

test('queued waived launch: every Board call fails with a valid approval -> no false word about the approval or a Needs-you (#128)', async t => {
  const { s, state } = await waived(t, s => { s.reporter.hardLimit = s.reporter.ownerApproval = async () => { throw new Error('Board down'); }; throw new Error('Board down'); });
  await until(() => state().state === 'failed'); assert.equal(s.children.length, 0);
  assert.ok(s.m.approved(P)); assert.equal(s.needsYou.length, 0);
  assert.match(state().error, UNREAD); assert.match(state().error, NOT_RAISED); assert.doesNotMatch(state().error, GONE); assert.doesNotMatch(state().error, RAISED);
  assert.ok(s.logs.some(line => /Needs-you for coder-1 failed: Board down/.test(line)));
});

test('queued waived launch: approval gone and the Needs-you fails -> both are said (#128)', async t => {
  const { state } = await waived(t, s => { s.m.revoke({ projectId: P }); s.reporter.hardLimit = async () => { throw new Error('refused'); }; });
  await until(() => state().state === 'failed');
  assert.match(state().error, GONE); assert.match(state().error, NOT_RAISED);
});

test('queued waived launch: approval gone, but the owner said yes on the ticket -> it starts and that yes is spent (#128)', async t => {
  const { s, run, state } = await waived(t, s => { s.m.revoke({ projectId: P }); s.reporter.ownerApproval = async ({ used }) => used.includes('hr-1') ? null : { requestId: 'hr-1' }; });
  await until(() => s.children.length === 1); assert.equal(s.needsYou.length, 0);
  assert.equal(s.r.list().find(item => item.id === run.id).state, 'running');
  assert.ok(state());
});

test('queued waived launch: nothing changed -> it starts as before, no Needs-you (#128)', async t => {
  const { s } = await waived(t, () => {});
  await until(() => s.children.length === 1); assert.equal(s.needsYou.length, 0);
});
