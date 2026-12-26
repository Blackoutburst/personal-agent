import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxProgram } from '../src/sandbox-programs.mjs';
import { AgentRunner, parseReport, BEFORE_MAX, READ_MAX, agentPrompt, normalizeLimits } from '../src/agent-runner.mjs';
import { escalationQuestion, legacyEscalationQuestion } from '../src/escalation.mjs';
import { claude, codex, resolveModel } from '../src/agent-providers.mjs';
import { BoardReporter, BoardWatch, runSummary } from '../src/agent-runner-board.mjs';
import { runSchedulerMcp } from '../src/scheduler-mcp.mjs';
import { eventsPrompt } from '../src/agent-runner-client.mjs';

const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(check, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 5)); }
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
  child.prompt = ''; child.stdin.on('data', chunk => { child.prompt += chunk; });
  child.say = value => child.stdout.write(JSON.stringify(value) + '\n');
  child.exit = (code = 0) => { child.stdout.end(); setImmediate(() => child.emit('close', code)); };
  return child;
}

function fakes() {
  const children = [], active = new Set(), calls = [];
  const ops = {
    async createWorktree({ repo, agent, ticket }) { calls.push(['create', repo, agent, ticket]); return { path: `/w/${repo}/${agent}-t${ticket}`, branch: `agent/${agent}/t${ticket}`, resumed: false }; },
    async removeWorktree(target) { calls.push(['remove', target.agent]); return { removed: true }; },
    spawn({ unit, cwd, maxSeconds, spec }) { const child = fakeChild(); Object.assign(child, { unit, cwd, maxSeconds, spec }); children.push(child); active.add(unit); child.on('close', () => active.delete(unit)); return child; },
    async unitActive(unit) { return active.has(unit); },
    async stopUnit(unit) { calls.push(['stop', unit]); const child = children.find(item => item.unit === unit); if (child && active.has(unit)) child.exit(143); active.delete(unit); },
    async branchInfo() { return { head: 'abcdef1234567', commits: 2 }; }
  };
  const board = [];
  const reporter = {
    async begin(run) { board.push(['begin', run.id]); return { number: 90 + board.filter(item => item[0] === 'begin').length, title: 'Do it', description: 'desc', acceptanceCriteria: 'works' }; },
    async started(run) { board.push(['started', run.id]); },
    async heartbeat(run) { board.push(['heartbeat', run.id]); return reporter.stopNext ? { stop: true } : null; },
    async finish(run) { board.push(['finish', run.id, run.state, run.cleanup.unitGone && run.cleanup.worktreeRemoved]); }
  };
  return { ops, reporter, children, calls, board, active };
}

function runner(t, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'runner-72-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = fakes();
  const r = new AgentRunner({ file: join(dir, 'runs.json'), ops: f.ops, reporter: f.reporter, ...extra });
  t.after(() => r.close());
  return { r, ...f, file: join(dir, 'runs.json'), dir };
}

const launch = (r, over = {}) => r.launch({ agent: 'coder-1', ticketId: 'ticket-a', repo: 'personal-agent', model: 'sonnet', ...over });

test('a launch runs headless Claude in its worktree, reports the result and confirms cleanup (#72)', async t => {
  const { r, children, calls, board, active } = runner(t);
  const run = launch(r, { instructions: 'Keep it small.' });
  assert.equal(run.state, 'queued');
  await until(() => children.length === 1);
  const child = children[0];
  assert.equal(child.cwd, '/w/personal-agent/coder-1-t91');
  assert.equal(child.spec.binary, sandboxProgram('claude'));
  assert.deepEqual(child.spec.args.slice(child.spec.args.indexOf('--model'), child.spec.args.indexOf('--model') + 4), ['--model', 'claude-sonnet-5-5', '--max-turns', '80']);
  assert.ok(child.spec.args.includes('--strict-mcp-config'));
  assert.equal(child.maxSeconds, 3600);
  await until(() => child.prompt.includes('BLOCKED:'));
  assert.match(child.prompt, /Ticket #91: Do it/); assert.match(child.prompt, /Keep it small\./); assert.match(child.prompt, /agent\/coder-1\/t91/);
  assert.equal(r.get(run.id).state, 'running');
  child.say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash' }] } });
  child.say({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
  child.say({ type: 'result', is_error: false, result: 'All good.\nOUTCOME: Added the thing.\nEVIDENCE: npm test 12/12 pass\ncommit abc', session_id: 's' });
  child.exit(0);
  await until(() => r.get(run.id).state === 'succeeded');
  const done = r.get(run.id);
  assert.equal(done.turns, 2);
  assert.deepEqual(done.result, { kind: 'done', outcome: 'Added the thing.', evidence: 'npm test 12/12 pass\ncommit abc', before: 'All good.' });
  assert.deepEqual(done.cleanup, { unitGone: true, worktreeRemoved: true });
  assert.equal(done.head, 'abcdef1234567'); assert.equal(done.commits, 2);
  assert.equal(active.size, 0);
  assert.deepEqual(calls.filter(call => call[0] === 'remove'), [['remove', 'coder-1']]);
  assert.deepEqual(board.map(item => item[0]), ['begin', 'started', 'finish']);
  assert.deepEqual(board.at(-1).slice(2), ['succeeded', true]);
  assert.equal(done.instructions, undefined, 'instructions stay out of the public view');
  assert.deepEqual(r.events(0).map(event => event.type), ['run.queued', 'run.started', 'run.ended']);
  assert.equal(r.events(0).at(-1).cleanupConfirmed, true);
});

test('concurrency is capped: extra launches wait and start as soon as a slot frees (#72)', async t => {
  const { r, children } = runner(t, { limits: { maxConcurrent: 1 } });
  const a = launch(r, { agent: 'a', ticketId: 't1' }), b = launch(r, { agent: 'b', ticketId: 't2' });
  await until(() => children.length === 1); await tick(); await tick();
  assert.equal(children.length, 1); assert.equal(r.get(b.id).state, 'queued');
  children[0].say({ type: 'result', is_error: false, result: 'OUTCOME: ok' }); children[0].exit(0);
  await until(() => children.length === 2);
  assert.equal(r.get(a.id).state, 'succeeded'); assert.equal(r.get(b.id).state, 'running');
});

test('limits are validated and capped; one run per ticket and per agent; requestId is idempotent (#72)', async t => {
  const { r } = runner(t, { limits: { maxTurns: 10, maxSeconds: 600 } });
  assert.throws(() => launch(r, { maxTurns: 11 }), e => e.code === 'INVALID');
  assert.throws(() => launch(r, { maxSeconds: 601 }), e => e.code === 'INVALID');
  assert.throws(() => launch(r, { model: 'gpt' }), e => e.code === 'INVALID');
  assert.throws(() => launch(r, { provider: 'codex', model: 'gpt-5' }), e => e.code === 'PROVIDER_UNAVAILABLE');
  assert.throws(() => launch(r, { agent: '../x' }), e => e.code === 'INVALID');
  assert.throws(() => launch(r, { repo: 'a/b' }), e => e.code === 'INVALID');
  const first = launch(r, { requestId: 'k1', maxTurns: 5 });
  assert.equal(launch(r, { requestId: 'k1', maxTurns: 5 }).id, first.id);
  assert.throws(() => launch(r, { agent: 'other' }), e => e.code === 'BUSY');
  assert.throws(() => launch(r, { ticketId: 'other' }), e => e.code === 'BUSY');
  assert.deepEqual(normalizeLimits({ maxConcurrent: 99, maxTurns: 9999 }).maxConcurrent, 8);
  assert.equal(normalizeLimits({ maxConcurrent: 5 }).maxConcurrent, 5);
  assert.equal(normalizeLimits({ maxTurns: 9999 }).maxTurns, 400);
});

test('stop kills the unit, a Board stop request stops the run, and both still clean up (#72)', async t => {
  const { r, children, reporter, calls } = runner(t, { limits: { heartbeatSeconds: 1 } });
  const a = launch(r);
  await until(() => children.length === 1 && r.get(a.id).state === 'running');
  r.stop(a.id);
  await until(() => r.get(a.id).state === 'stopped');
  assert.deepEqual(r.get(a.id).cleanup, { unitGone: true, worktreeRemoved: true });
  assert.ok(calls.some(call => call[0] === 'stop' && call[1] === a.unit));

  reporter.stopNext = true;
  const b = launch(r, { agent: 'coder-2', ticketId: 'ticket-b' });
  await until(() => r.get(b.id).state === 'stopped', 4000);
  assert.equal(r.get(b.id).error, 'stop_requested');
});

test('failures are classified: max turns, usage limit, no result, deadline (#72)', async t => {
  const { r, children } = runner(t);
  const cases = [
    [child => { child.say({ type: 'result', subtype: 'error_max_turns', is_error: true, result: '' }); child.exit(1); }, 'MAX_TURNS'],
    [child => { child.say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1794400000 } }); child.exit(1); }, 'USAGE_LIMIT'],
    [child => { child.say({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' }); child.exit(1); }, 'RATE_LIMITED'],
    [child => { child.say({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 500 internal' }); child.exit(1); }, 'PROVIDER_ERROR'],
    [child => child.exit(1), 'PROVIDER_ERROR']
  ];
  let n = 0;
  for (const [act, code] of cases) {
    n++;
    const run = launch(r, { agent: `c${n}`, ticketId: `t${n}` });
    await until(() => children.length === n);
    act(children[n - 1]);
    await until(() => r.get(run.id).state === 'failed');
    assert.equal(r.get(run.id).errorCode, code);
    assert.deepEqual(r.get(run.id).cleanup, { unitGone: true, worktreeRemoved: true });
    const ended = r.events(0).filter(event => event.type === 'run.ended' && event.runId === run.id).at(-1);
    assert.equal(ended.errorCode, code);
  }
  // The quota reset time is carried to the run and its event, so C-chan relaunches after it.
  const quota = r.list().find(run => run.errorCode === 'USAGE_LIMIT');
  assert.equal(quota.retryAt, new Date(1794400000 * 1000).toISOString());
  assert.match(eventsPrompt([{ type: 'run.ended', runId: quota.id, agent: 'c2', ticketNumber: 7, state: 'failed',
    errorCode: 'USAGE_LIMIT', retryAt: quota.retryAt, cleanupConfirmed: true }]), /not a code failure; relaunch after 2026/);
  assert.doesNotMatch(eventsPrompt([{ type: 'run.ended', runId: 'x', agent: 'c', ticketNumber: 7, state: 'failed',
    errorCode: 'PROVIDER_ERROR', cleanupConfirmed: true }]), /not a code failure/);
});

test('a blocked report becomes a question; a run left mid-flight by a restart is stopped and cleaned up (#72)', async t => {
  const { r, children, file, ops, reporter, board } = runner(t);
  const a = launch(r);
  await until(() => children.length === 1);
  children[0].say({ type: 'result', is_error: false, result: 'Tried.\nBLOCKED: Which port should it use?' }); children[0].exit(0);
  await until(() => r.get(a.id).state === 'blocked');
  assert.deepEqual(r.get(a.id).result, { kind: 'blocked', question: 'Which port should it use?', before: 'Tried.' });

  const b = launch(r, { agent: 'coder-2', ticketId: 'ticket-b' });
  await until(() => r.get(b.id).state === 'running');
  r.close();
  const stopped = [];
  const again = new AgentRunner({ file, ops: { ...ops, stopUnit: async unit => { stopped.push(unit); }, unitActive: async () => false }, reporter });
  t.after(() => again.close());
  await again.recover();
  assert.equal(again.get(b.id).state, 'interrupted');
  assert.deepEqual(stopped, [b.unit]);
  assert.deepEqual(again.get(b.id).cleanup, { unitGone: true, worktreeRemoved: true });
  assert.ok(board.some(item => item[0] === 'finish' && item[1] === b.id && item[2] === 'interrupted'));
});

test('a worktree that cannot be removed or a unit that will not stop is reported as unconfirmed cleanup (#72)', async t => {
  const { r, children, ops } = runner(t);
  ops.removeWorktree = async () => { throw new Error('busy'); };
  const run = launch(r);
  await until(() => children.length === 1);
  children[0].say({ type: 'result', is_error: false, result: 'OUTCOME: ok' }); children[0].exit(0);
  await until(() => r.get(run.id).state === 'succeeded');
  assert.deepEqual(r.get(run.id).cleanup, { unitGone: true, worktreeRemoved: false });
  assert.equal(r.events(0).at(-1).cleanupConfirmed, false);
});

test('report parsing and the prompt (#72)', () => {
  assert.deepEqual(parseReport('x\nOUTCOME: did a\nmore\nEVIDENCE: tests\n'), { kind: 'done', outcome: 'did a\nmore', evidence: 'tests', before: 'x' });
  assert.deepEqual(parseReport('BLOCKED: why?'), { kind: 'blocked', question: 'why?' });
  assert.equal(parseReport('no block').kind, 'unreported');
  const prompt = agentPrompt({ agent: 'a', repo: 'r', branch: 'agent/a/t1', base: 'main', instructions: '' }, { number: 1, title: 'T', description: '', acceptanceCriteria: '' });
  assert.match(prompt, /never look for or use credentials/);
});

test('provider interface: Claude is enabled with fixed model aliases, Codex is a reserved slot (#72)', () => {
  assert.deepEqual(Object.keys(claude.models), ['haiku', 'sonnet', 'opus', 'fable']);
  assert.equal(resolveModel('claude', 'opus').model, 'claude-opus-5-6');
  assert.equal(codex.available, false);
  assert.throws(() => resolveModel('codex', 'x'), e => e.code === 'PROVIDER_UNAVAILABLE');
  assert.deepEqual(claude.parseLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit' }] } })),
    [{ type: 'turn' }, { type: 'tool', name: 'Edit' }]);
  assert.deepEqual(claude.parseLine('not json'), []);
});

function fakeBoard(handlers = {}) {
  const calls = [];
  return { calls, async call(name, args) { calls.push([name, args]); const handler = handlers[name]; if (handler instanceof Error) throw handler; return typeof handler === 'function' ? handler(args) : handler ?? {}; } };
}

// The Board takes a Needs-you only from the claim holder: the hard-limit escalation claims the ticket first.
test('hard-limit escalation claims the ticket, then asks the owner with the claimed version (#74 fix)', async () => {
  const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', status: 'review', version: 5 } }, claim_ticket: { version: 6 } });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
  await reporter.hardLimit({ ticketId: 'T', agent: 'rev', limit: { id: 'deploy', label: 'deploying' }, instructions: 'deploy it', requestId: null });
  assert.deepEqual(client.calls.map(([name]) => name), ['get_ticket', 'claim_ticket', 'request_human_input']);
  const asked = client.calls[2][1];
  assert.deepEqual([asked.ticket_id, asked.owner_id, asked.expected_version], ['T', 'o', 6]);
  assert.match(asked.idempotency_key, /^hardlimit-[0-9a-f]{40}$/);
  assert.deepEqual(asked.choices, ['yes, go ahead', 'no, do not']);
  assert.doesNotMatch(asked.question, /Choices:/);
  assert.match(asked.summary, /^Let rev work on this ticket\? \(flagged: deploy\)$/);
  // A retry: the ticket is already blocked on this request, the claim is refused, and the same key is sent again.
  const retry = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', status: 'blocked', version: 7 } }, claim_ticket: new Error('blocked') });
  await new BoardReporter({ client: retry, projects: ['P'], ownerId: 'o' })
    .hardLimit({ ticketId: 'T', agent: 'rev', limit: { id: 'deploy', label: 'deploying' }, instructions: 'deploy it', requestId: null });
  assert.equal(retry.calls[2][1].idempotency_key, asked.idempotency_key);
  assert.equal(retry.calls[2][1].question, asked.question);
  assert.deepEqual(retry.calls[2][1].choices, asked.choices);
  // A request raised before this change (old text, same key): the retry raises nothing new.
  const old = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', number: 9, status: 'blocked', version: 7, human_requests: [
    { id: 'old', status: 'open', question: legacyEscalationQuestion({ label: 'deploying' }, 'rev was asked to: deploy it') }] } } });
  await new BoardReporter({ client: old, projects: ['P'], ownerId: 'o' })
    .hardLimit({ ticketId: 'T', agent: 'rev', limit: { id: 'deploy', label: 'deploying' }, instructions: 'deploy it', requestId: null });
  assert.deepEqual(old.calls.map(([name]) => name), ['get_ticket']);
  // Outside the allowed projects nothing is asked.
  const outside = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'X', status: 'todo', version: 1 } } });
  await assert.rejects(new BoardReporter({ client: outside, projects: ['P'], ownerId: 'o' })
    .hardLimit({ ticketId: 'T', agent: 'rev', limit: { id: 'deploy', label: 'deploying' }, instructions: 'x', requestId: null }), /outside the projects/);
  assert.deepEqual(outside.calls.map(([name]) => name), ['get_ticket']);
});

test('Board reporter: claim, Runtime execution with cleanup proof, review with evidence (#72)', async () => {
  const client = fakeBoard({
    get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 7, title: 'Seven', description: 'd', acceptance_criteria: 'a', status: 'todo', version: 3 } },
    claim_ticket: { version: 4 }, reserve_execution: { execution: { id: 'E1', revision: 1 } }, start_execution: { execution: { revision: 2 } },
    heartbeat_execution: { execution: { revision: 3 }, should_stop: false }, update_ticket: { version: 6 }
  });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'blackoutburst' });
  const run = { id: 'r1', agent: 'coder', ticketId: 'T', provider: 'claude', modelAlias: 'sonnet', model: 'claude-sonnet-5-5', maxTurns: 10, maxSeconds: 600, branch: 'agent/coder/t7', repo: 'personal-agent', turns: 0 };
  assert.deepEqual(await reporter.begin(run), { number: 7, title: 'Seven', description: 'd', acceptanceCriteria: 'a' });
  await reporter.started(run);
  assert.equal(run.board.execution, 'E1'); assert.equal(run.board.revision, 2);
  assert.equal(await reporter.heartbeat(run), null);
  Object.assign(run, { state: 'succeeded', turns: 4, startedAt: 0, endedAt: 120000, head: 'abc1234567', commits: 1,
    cleanup: { unitGone: true, worktreeRemoved: true }, result: { kind: 'done', outcome: 'Did it.', evidence: 'tests pass' } });
  await reporter.finish(run);
  const finish = client.calls.find(call => call[0] === 'finish_execution')[1];
  assert.deepEqual([finish.status, finish.cleanup_confirmed, finish.reason, finish.expected_revision], ['completed', true, 'completed', 3]);
  const update = client.calls.find(call => call[0] === 'update_ticket')[1];
  assert.equal(update.expected_version, 4); assert.equal(update.changes.status, 'review'); assert.equal(update.changes.outcome, 'Did it.');
  assert.match(update.changes.evidence, /tests pass/); assert.match(update.changes.evidence, /cleanup confirmed/);
  assert.match(update.changes.evidence, /branch agent\/coder\/t7 @ abc1234567/);
  assert.doesNotMatch(JSON.stringify(client.calls), /git fetch|upload-pack|NOT SAVED/, 'no command that runs git in the store (#141)');
  assert.ok(client.calls.filter(call => call[0] === 'post_message').length >= 2);
});

test('Board reporter: work that was not saved is said plainly on the thread and the ticket, however the run ended (#141)', async () => {
  const says = async (state, code, extra = {}) => {
    const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 7, status: 'todo', version: 1 } }, claim_ticket: { version: 2 } });
    const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' }), run = { id: 'r9', unit: 'cchan-agent-r9', agent: 'a', ticketId: 'T', branch: 'agent/a/t7', repo: 'demo', turns: 1 };
    await reporter.begin(run);
    Object.assign(run, { state, cleanup: { unitGone: true, worktreeRemoved: false }, unsaved: { code, reason: 'why', head: 'c'.repeat(40), before: null } }, extra); await reporter.finish(run);
    return [client.calls.filter(([name]) => name === 'post_message').at(-1)[1].body, JSON.stringify(client.calls.find(([name]) => name === 'update_ticket')?.[1].changes ?? '')];
  };
  const kept = /missing from the branch agent\/a\/t7 \(NOT_SAVED: why\).*kept on the server in \/var\/lib\/cchan-agents\/runs\/cchan-agent-r9\.git, at commit c{40}\. Do not start a new run on this ticket before it is saved/;
  for (const [state, extra] of [['succeeded', { result: { kind: 'done', outcome: 'x', evidence: 'y' } }], ['failed', { error: 'e' }]]) for (const said of await says(state, 'NOT_SAVED', extra)) assert.match(said, kept, state);
  assert.match((await says('blocked', 'NOT_SAVED', { result: { kind: 'blocked', question: 'q' } }))[0], kept);
  const [gone] = await says('failed', 'GONE'); assert.match(gone, /It is lost/); assert.doesNotMatch(gone, /kept on the server|Do not start/);
  const [link] = await says('failed', 'LINK'); assert.match(link, /is now a link, so it may be lost\. Do not start a new run/);
  const wake = eventsPrompt([{ type: 'run.ended', runId: 'r9', agent: 'a', ticketNumber: 7, state: 'interrupted', cleanupConfirmed: false, unsaved: 'NOT_SAVED' }]);
  assert.match(wake, /MISSING FROM THE BRANCH \(NOT_SAVED\); start no new run/); assert.doesNotMatch(wake, /relaunch it now/);
});

test('Board reporter: other projects are refused; no Runtime grant still works; failures release the ticket (#72)', async () => {
  const refused = new BoardReporter({ client: fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'X', status: 'todo', version: 1 } } }), projects: ['P'], ownerId: 'o' });
  await assert.rejects(refused.begin({ id: 'r' }), e => e.code === 'FORBIDDEN');

  const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 1, status: 'todo', version: 1 } },
    claim_ticket: { version: 2 }, reserve_execution: new Error('runtime not granted') });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
  const run = { id: 'r2', agent: 'a', ticketId: 'T', provider: 'claude', modelAlias: 'haiku', model: 'm', maxTurns: 1, maxSeconds: 60, turns: 0 };
  await reporter.begin(run); await reporter.started(run);
  assert.equal(run.board.execution, null); assert.match(run.board.executionError, /runtime not granted/);
  Object.assign(run, { state: 'timeout', error: 'Deadline of 60s reached.', cleanup: { unitGone: true, worktreeRemoved: true } });
  await reporter.finish(run);
  assert.equal(client.calls.some(call => call[0] === 'finish_execution'), false);
  const update = client.calls.find(call => call[0] === 'update_ticket')[1];
  assert.deepEqual([update.changes.status, update.changes.release_claim], ['todo', true]);
  assert.match(runSummary(run), /cleanup confirmed/);

  const blocked = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', status: 'todo', version: 1 } }, claim_ticket: { version: 2 } });
  const asking = new BoardReporter({ client: blocked, projects: ['P'], ownerId: 'owner-1' });
  const run3 = { id: 'r3', agent: 'a', ticketId: 'T', turns: 0 };
  await asking.begin(run3);
  Object.assign(run3, { state: 'blocked', result: { kind: 'blocked', question: 'Port?' }, cleanup: { unitGone: true, worktreeRemoved: true } });
  await asking.finish(run3);
  const question = blocked.calls.find(call => call[0] === 'request_human_input')[1];
  assert.deepEqual([question.owner_id, question.question, question.expected_version], ['owner-1', 'Port?', 2]);
});

test('Board watch reports tickets becoming ready, entering review or done, after a silent first pass (#72)', async () => {
  let items = [{ id: 'a', number: 1, title: 'A', status: 'todo', ready: false }, { id: 'b', number: 2, title: 'B', status: 'in_progress', ready: false }];
  const watch = new BoardWatch({ client: { async call() { return { items }; } }, projects: ['P'] });
  assert.deepEqual(await watch.poll(), []);
  items = [{ id: 'a', number: 1, title: 'A', status: 'todo', ready: true }, { id: 'b', number: 2, title: 'B', status: 'review', ready: false }];
  assert.deepEqual((await watch.poll()).map(event => [event.type, event.ticketNumber]), [['board.ready', 1], ['board.review', 2]]);
  assert.deepEqual(await watch.poll(), []);
});

test('a launch asking for a hard-limit action is refused and becomes a Needs-you, never a run (#74)', async t => {
  const { r, reporter, children } = runner(t);
  const raised = [];
  reporter.hardLimit = async info => { raised.push(info); };
  assert.throws(() => launch(r, { instructions: 'Then deploy it to production.', requestId: 'req-1' }), error => error.code === 'HARD_LIMIT');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(raised.length, 1);
  assert.equal(raised[0].limit.id, 'deployment');
  assert.equal(raised[0].ticketId, 'ticket-a');
  assert.equal(children.length, 0);
  assert.equal(r.list?.().length ?? 0, 0);
});

test('an owner approval admits exactly one hard-limit launch on its ticket; none, or a spent one, still refuses', async t => {
  const { r, reporter } = runner(t);
  const raised = [], asked = [];
  reporter.hardLimit = async info => { raised.push(info); };
  let answer = { requestId: 'req-yes-1' };
  reporter.ownerApproval = async info => { asked.push(info); return answer; };
  const input = { agent: 'coder', ticketId: 'ticket-a', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.' };
  const run = await r.launchWithApproval({ ...input, requestId: 'req-a' });
  assert.equal(run.state, 'queued');
  assert.equal(asked[0].limit.id, 'deployment');
  assert.deepEqual(asked[0].used, []);
  assert.equal(raised.length, 0);
  await r.stop(run.id);
  // The same approval again (the Board still lists it): spent, so refused and a new Needs-you is raised.
  await assert.rejects(r.launchWithApproval({ ...input, requestId: 'req-b' }), error => error.code === 'HARD_LIMIT');
  assert.deepEqual(asked[1].used, ['req-yes-1']);
  // No approval at all: refused.
  answer = null;
  await assert.rejects(r.launchWithApproval({ ...input, requestId: 'req-c' }), error => error.code === 'HARD_LIMIT');
  // An approval check that fails: refused, never admitted.
  reporter.ownerApproval = async () => { throw new Error('Board down'); };
  await assert.rejects(r.launchWithApproval({ ...input, requestId: 'req-d' }), error => error.code === 'HARD_LIMIT');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(raised.length, 3);
  // A plain launch() never consults approvals, and JSON input cannot carry one.
  reporter.ownerApproval = async () => ({ requestId: 'req-yes-2' });
  assert.throws(() => r.launch({ ...input, requestId: 'req-e', ownerApproval: { requestId: 'req-yes-2', ticketId: 'ticket-a', limitId: 'deployment' } }), error => error.code === 'HARD_LIMIT');
});

test('Board reporter: only a "yes" the owner gave in person, to the runner\'s question for that limit, is an approval', async () => {
  const q = label => `Needs your decision (${label} is a hard limit; C-chan and her agents never do this alone): coder was asked to: deploy`;
  const requests = [
    { id: 'by-companion', status: 'resolved', answer: 'yes, go ahead (Blackout said yes in chat)', question: q('deployment') },
    { id: 'said-no', status: 'resolved', answer: 'no, do not', question: q('deployment') },
    { id: 'other-limit', status: 'resolved', answer: 'yes, go ahead', question: q('security') },
    { id: 'open', status: 'open', answer: null, question: q('deployment') },
    { id: 'spent', status: 'resolved', answer: 'yes, go ahead', question: q('deployment') },
    { id: 'good', status: 'resolved', answer: 'yes, go ahead', question: q('deployment') }
  ];
  const fresh = escalationQuestion({ label: 'deployment' }, { agent: 'coder', number: 4, instructions: 'deploy' });
  for (const [answer, expected] of [['yes, go ahead', 'n1'], ['yes', 'n1'], ['no, do not', null]]) {
    const one = [{ id: 'n1', status: 'resolved', answer, question: fresh }];
    const c = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', human_requests: one } },
      list_activity: [{ event: 'human_input_resolved', ticket_id: 'T', actor: { kind: 'human', owner_id: 'o' }, detail: { request_id: 'n1' } }] });
    const got = await new BoardReporter({ client: c, projects: ['P'], ownerId: 'o' }).ownerApproval({ ticketId: 'T', limit: { id: 'deployment', label: 'deployment' } });
    assert.deepEqual(got, expected ? { requestId: expected } : { declined: { requestId: 'n1', answer } }, answer);
  }
  const human = id => ({ event: 'human_input_resolved', ticket_id: 'T', actor: { kind: 'human', owner_id: 'o' }, detail: { request_id: id } });
  const activity = { result: [
    { event: 'human_input_resolved', ticket_id: 'T', actor: { kind: 'agent', companion_for: 'o', owner_id: 'o' }, detail: { request_id: 'by-companion' } },
    human('said-no'), human('other-limit'), human('spent'), human('good')] };
  const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', human_requests: requests } }, list_activity: activity });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
  const limit = { id: 'deployment', label: 'deployment' };
  assert.deepEqual(await reporter.ownerApproval({ ticketId: 'T', limit, used: ['spent'] }), { requestId: 'good' });
  assert.deepEqual(await reporter.ownerApproval({ ticketId: 'T', limit, used: ['spent', 'good'] }), { declined: { requestId: 'said-no', answer: 'no, do not' } });
  // A different human owner does not count.
  const other = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', human_requests: requests } },
    list_activity: [{ ...human('good'), actor: { kind: 'human', owner_id: 'someone-else' } }] });
  assert.equal(await new BoardReporter({ client: other, projects: ['P'], ownerId: 'o' }).ownerApproval({ ticketId: 'T', limit }), null);
  // Outside the allowed projects: nothing is read beyond the ticket.
  const outside = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'X', human_requests: requests } }, list_activity: activity });
  assert.equal(await new BoardReporter({ client: outside, projects: ['P'], ownerId: 'o' }).ownerApproval({ ticketId: 'T', limit }), null);
  assert.deepEqual(outside.calls.map(([name]) => name), ['get_ticket']);
});

test('agent prompts carry the hard limits (#74)', () => {
  assert.match(agentPrompt({ agent: 'a', repo: 'r', branch: 'b', base: 'main' }, { number: 1, title: 't' }), /Hard limits: you never deploy, spend money/);
});

// #103: the branch head is recorded after every finished work run, and a coder is not run on a ticket in review.
test('a work run that made no commit still records the branch head (#103)', async t => {
  const { r, children, ops } = runner(t);
  ops.branchInfo = async () => ({ head: 'c0ffee1234567', commits: 0 });
  const run = launch(r);
  await until(() => children.length === 1);
  children[0].say({ type: 'result', is_error: false, result: 'OUTCOME: bookkeeping only\nEVIDENCE: none' }); children[0].exit(0);
  await until(() => r.get(run.id).state === 'succeeded');
  assert.deepEqual([r.get(run.id).head, r.get(run.id).commits], ['c0ffee1234567', 0]);
});

test('a run whose Board execution was refused still records the head, and the review of it is current (#103)', async t => {
  const { checkReview } = await import('../src/agent-manager.mjs');
  const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', number: 5, status: 'todo', version: 1 } },
    claim_ticket: { version: 2 }, reserve_execution: Object.assign(new Error('distinct_live_review_claim_required'), { code: 'distinct_live_review_claim_required' }) });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
  const { r, children, ops } = runner(t, { reporter });
  ops.branchInfo = async () => ({ head: '279be1e0000', commits: 1 });
  const run = launch(r, { ticketId: 'T' });
  await until(() => children.length === 1);
  children[0].say({ type: 'result', is_error: false, result: 'OUTCOME: done\nEVIDENCE: ok' }); children[0].exit(0);
  await until(() => r.get(run.id).state === 'succeeded');
  const done = r.get(run.id);
  assert.match(done.board.executionError, /distinct_live_review_claim_required/);
  assert.equal(done.head, '279be1e0000');
  const review = { id: 'rev-1', ticketId: 'T', mode: 'review', state: 'succeeded', agent: 'rev', role: 'reviewer', reviewBranch: done.branch,
    reviewHead: '279be1e0000', result: { kind: 'review', verdict: 'approve' }, endedAt: done.endedAt + 1 };
  assert.equal(checkReview([done, review], { ticketId: 'T', reviewRunId: 'rev-1', verdict: 'approve' }).review.id, 'rev-1');
});

test('a failed run with a recorded head does not make a review of the same head stale; a different head does (#103)', async () => {
  const { checkReview } = await import('../src/agent-manager.mjs');
  const branch = 'agent/coder-1/t9';
  const w = (id, state, head, endedAt) => ({ id, ticketId: 'T', mode: 'work', state, agent: 'coder-1', branch, head, endedAt });
  const review = { id: 'rev', ticketId: 'T', mode: 'review', state: 'succeeded', agent: 'rev', role: 'reviewer', reviewBranch: branch,
    reviewHead: 'h2', result: { kind: 'review', verdict: 'approve' }, endedAt: 10 };
  assert.ok(checkReview([w('a', 'succeeded', 'h2', 1), w('b', 'failed', 'h2', 5), review], { ticketId: 'T', reviewRunId: 'rev' }));
  assert.throws(() => checkReview([w('a', 'succeeded', 'h1', 1), w('b', 'failed', 'h2', 5), { ...review, reviewHead: 'h1' }], { ticketId: 'T', reviewRunId: 'rev' }), { code: 'STALE_REVIEW' });
});

test('a coder is not run on a ticket in review: the launch ends with a clear error, nothing is claimed (#103)', async t => {
  const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', number: 94, status: 'review', version: 7 } } });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
  await assert.rejects(reporter.begin({ id: 'x' }), e => e.code === 'TICKET_IN_REVIEW' && /in review/.test(e.message));
  assert.deepEqual(client.calls.map(([name]) => name), ['get_ticket']);
  const { r, children } = runner(t, { reporter });
  const run = launch(r, { ticketId: 'T' });
  await until(() => ['failed', 'cancelled'].includes(r.get(run.id).state));
  assert.equal(r.get(run.id).errorCode, 'TICKET_IN_REVIEW'); assert.equal(children.length, 0);
});

test('Board watch restarts since when the blocked reason changes (t109)', async () => {
  let at = 1000, reason = 'waiting for the owner';
  const watch = new BoardWatch({ client: { async call() { return { items: [{ id: 'a', number: 1, status: 'blocked', blocked_reason: reason }] }; } }, projects: ['P'], now: () => at });
  await watch.poll();
  at = 2000; await watch.poll();
  assert.equal(watch.tickets()[0].since, 1000);
  at = 3000; reason = 'new question'; await watch.poll();
  assert.equal(watch.tickets()[0].since, 3000);
});

test('a BLOCKED report with an explicit CHOICES line carries choices; the prompts state the format', () => {
  assert.deepEqual(parseReport('BLOCKED: Which db?\nCHOICES: sqlite | postgres'), { kind: 'blocked', question: 'Which db?', choices: ['sqlite', 'postgres'] });
  assert.deepEqual(parseReport('BLOCKED: Which db, sqlite or postgres?'), { kind: 'blocked', question: 'Which db, sqlite or postgres?' });
  const run = { agent: 'a', repo: 'r', branch: 'b', base: 'main' };
  assert.match(agentPrompt(run, { number: 1, title: 't' }), /CHOICES: <answer 1> \| <answer 2>/);
});

// A Board that, like the real one, refuses a reused idempotency key with different content, and a choices list it dislikes.
function strictBoard(ticket, { refuseChoices = false } = {}) {
  const seen = new Map(), asked = [];
  const client = fakeBoard({ get_ticket: { ticket }, claim_ticket: { version: (ticket.version ?? 1) + 1 },
    request_human_input: args => {
      if (refuseChoices && args.choices) throw Object.assign(new Error('choices must be two to six short answers'), { code: 'INVALID' });
      const body = JSON.stringify([args.question, args.summary, args.choices ?? null]);
      if (seen.has(args.idempotency_key) && seen.get(args.idempotency_key) !== body) throw Object.assign(new Error('idempotency key reused with other content'), { code: 'CONFLICT' });
      seen.set(args.idempotency_key, body); asked.push(args); return { id: 'q' + asked.length };
    } });
  return { client, asked };
}

test('a new launch is never refused without an open question: resolved or cut legacy requests are not the existing one (#119 r2)', async () => {
  const limit = { id: 'deploy', label: 'deploying' };
  const legacyFor = (agent, text, status) => ({ id: 'old', status, question: legacyEscalationQuestion(limit, `${agent} was asked to: ${text}`) });
  const raise = async (requests, instructions, requestId) => {
    const { client, asked } = strictBoard({ id: 'T', project_id: 'P', number: 9, status: 'blocked', version: 7, human_requests: requests });
    await new BoardReporter({ client, projects: ['P'], ownerId: 'o' }).hardLimit({ ticketId: 'T', agent: 'rev', limit, instructions, requestId });
    return asked;
  };
  // Resolved old request with the same text, new requestId: a new question is raised.
  assert.equal((await raise([legacyFor('rev', 'deploy it', 'resolved')], 'deploy it', 'new-id')).length, 1);
  // An old request cut at 600 characters says nothing about these instructions: a new question is raised.
  const long = 'deploy ' + 'x'.repeat(700);
  assert.equal((await raise([legacyFor('rev', long, 'open')], long + ' and more', 'new-id')).length, 1);
  assert.equal((await raise([legacyFor('rev', long, 'open')], long, 'new-id')).length, 1);
  // An open, complete legacy request is the existing one: nothing new.
  assert.equal((await raise([legacyFor('rev', 'deploy it', 'open')], 'deploy it', 'new-id')).length, 0);
  // A retry of the same launch is accepted by the strict Board (same key, same content).
  const first = strictBoard({ id: 'T', project_id: 'P', number: 9, status: 'todo', version: 1 });
  const reporter = new BoardReporter({ client: first.client, projects: ['P'], ownerId: 'o' });
  const args = { ticketId: 'T', agent: 'rev', limit, instructions: 'deploy it', requestId: 'r1' };
  await reporter.hardLimit(args); await reporter.hardLimit(args);
  assert.equal(first.asked.length, 2);
  assert.equal(first.asked[0].idempotency_key, first.asked[1].idempotency_key);
});

test('BLOCKED choices are read before the question is cut (#119 r2)', () => {
  const body = 'x'.repeat(2500) + '\nCHOICES: sqlite | postgres';
  const got = parseReport(`BLOCKED: ${body}`);
  assert.deepEqual(got.choices, ['sqlite', 'postgres']);
  assert.equal(got.question.length, 2000);
  assert.doesNotMatch(got.question, /CHOICES/);
});

test('a question the Board refuses for its choices is sent again without them, options in the text (#119 r2)', async () => {
  for (const review of [false, true]) {
    const { client, asked } = strictBoard({ id: 'T', project_id: 'P', thread_id: 'TH', status: 'todo', version: 1 }, { refuseChoices: true });
    const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o', log: () => {} });
    const run = { id: 'rb' + review, agent: 'a', ticketId: 'T', turns: 0 };
    await (review ? reporter.beginReview(run) : reporter.begin(run));
    Object.assign(run, { state: 'blocked', result: { kind: 'blocked', question: 'Which db?', choices: ['sqlite', 'postgres'] }, cleanup: { unitGone: true, worktreeRemoved: true } });
    await reporter.finish(run);
    assert.equal(asked.length, 1, review ? 'review' : 'work');
    assert.equal(asked[0].choices, undefined);
    assert.match(asked[0].question, /Which db\?\nOptions: sqlite \/ postgres/);
  }
  // A refusal for another reason is not retried, and a Board that takes choices gets them.
  const ok = strictBoard({ id: 'T', project_id: 'P', status: 'todo', version: 1 });
  const reporter = new BoardReporter({ client: ok.client, projects: ['P'], ownerId: 'o', log: () => {} });
  const run = { id: 'rc', agent: 'a', ticketId: 'T', turns: 0 };
  await reporter.begin(run);
  Object.assign(run, { state: 'blocked', result: { kind: 'blocked', question: 'Which db?', choices: ['a', 'b'] }, cleanup: { unitGone: true, worktreeRemoved: true } });
  await reporter.finish(run);
  assert.deepEqual(ok.asked[0].choices, ['a', 'b']);
});

test('ownerApproval accepts only a whole yes; any other owner answer is handed back as written (#119 r2)', async () => {
  const limit = { id: 'deployment', label: 'deployment' };
  const question = escalationQuestion(limit, { agent: 'coder', number: 4, instructions: 'deploy' });
  const human = id => ({ event: 'human_input_resolved', ticket_id: 'T', actor: { kind: 'human', owner_id: 'o' }, detail: { request_id: id } });
  const ask = async answer => new BoardReporter({ client: fakeBoard({
    get_ticket: { ticket: { id: 'T', project_id: 'P', human_requests: [{ id: 'n', status: 'resolved', answer, question }] } }, list_activity: [human('n')] }),
    projects: ['P'], ownerId: 'o' }).ownerApproval({ ticketId: 'T', limit });
  for (const yes of ['yes', 'Yes', '  YES. ', 'yes, go ahead', 'Yes, Go Ahead\n']) assert.deepEqual(await ask(yes), { requestId: 'n' }, yes);
  for (const no of ['yes but not now', 'yes, but only staging', 'yes-no', 'no, do not', 'yesterday', '']) {
    assert.deepEqual(await ask(no), { declined: { requestId: 'n', answer: no } }, no);
  }
  // Requests raised before this change are still recognised.
  const legacy = legacyEscalationQuestion(limit, 'coder was asked to: deploy');
  const old = new BoardReporter({ client: fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', human_requests: [{ id: 'n', status: 'resolved', answer: 'yes', question: legacy }] } }, list_activity: [human('n')] }), projects: ['P'], ownerId: 'o' });
  assert.deepEqual(await old.ownerApproval({ ticketId: 'T', limit }), { requestId: 'n' });
});

test('a refused launch carries the owner\'s exact non-approving answer (#119 r2)', async t => {
  const { r, reporter } = runner(t);
  const raised = [];
  reporter.hardLimit = async info => { raised.push(info); };
  reporter.ownerApproval = async () => ({ declined: { requestId: 'req-x', answer: 'yes but not now' } });
  const input = { agent: 'coder', ticketId: 'ticket-a', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.' };
  await assert.rejects(r.launchWithApproval({ ...input, requestId: 'req-a' }),
    error => error.code === 'HARD_LIMIT' && error.message.includes('"yes but not now"') && error.message.includes('not an approval'));
  assert.equal(raised.length, 1, 'the launch still gets an open question');
  // JSON input cannot fake the answer.
  assert.throws(() => r.launch({ ...input, requestId: 'req-b' }), error => error.code === 'HARD_LIMIT' && !error.message.includes('earlier question'));
});

test('the owner\'s whole custom answer reaches C-chan through the scheduler tool, even with a long request id (#119 r3)', async t => {
  const { r, reporter } = runner(t);
  reporter.hardLimit = async () => {};
  const answer = 'Not now. ' + 'Wait for the staging check first, then ask me again after the release. '.repeat(8) + 'END-OF-ANSWER';
  reporter.ownerApproval = async () => ({ declined: { requestId: 'req-' + 'a'.repeat(150), answer } });
  const input = { agent: 'coder', ticketId: 'ticket-a', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.', requestId: 'req-long' };
  const failure = await r.launchWithApproval(input).then(() => null, error => error);
  const stdin = new PassThrough(), stdout = new PassThrough(); let raw = ''; stdout.setEncoding('utf8'); stdout.on('data', c => { raw += c; });
  const running = runSchedulerMcp({ input: stdin, output: stdout, endpoint: 'http://127.0.0.1:49123/internal/scheduler', token: 'a'.repeat(64),
    fetchImpl: async () => new Response(JSON.stringify({ error: { code: failure.code, message: failure.message } }), { status: 409 }) });
  const send = value => stdin.write(JSON.stringify(value) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'agents_launch', arguments: { requestId: 'k1', agent: 'coder', ticketId: 'ticket-a', repo: 'personal-agent', model: 'sonnet' } } });
  for (let i = 0; i < 20; i++) await tick();
  stdin.end(); await running;
  const reply = raw.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(m => m.id === 2);
  const shown = reply.result.content[0].text;
  assert.ok(shown.startsWith('HARD_LIMIT:'));
  assert.ok(shown.includes(JSON.stringify(answer)), 'the full answer is in the tool result');
  assert.ok(shown.includes('not an approval'));
});

test('a CHOICES line starting just before or just after the 8000-character limit is read whole (#119 r3)', () => {
  for (const start of [7990, 8010]) {
    const line = 'CHOICES: sqlite | postgres | something-longer-than-the-gap';
    const got = parseReport(`BLOCKED: ${'x'.repeat(start - 1)}\n${line}`);
    assert.deepEqual(got.choices, ['sqlite', 'postgres', 'something-longer-than-the-gap'], `start ${start}`);
    assert.equal(got.question.length, 2000);
    assert.doesNotMatch(got.question, /CHOICES/);
  }
});

// 200 finished runs in the state file. scrambled: newest first, the order the old #save() left behind.
function storedRuns(dir, { scrambled = false } = {}) {
  const runs = Array.from({ length: 200 }, (_, i) => ({ id: `old-${i}`, agent: 'coder-9', ticketId: `ticket-old-${i}`, repo: 'personal-agent',
    mode: 'work', state: 'succeeded', createdAt: 1000 + i * 10, endedAt: i === 7 ? null : 1005 + i * 10 }));
  const file = join(dir, 'stored.json');
  writeFileSync(file, JSON.stringify({ runs: scrambled ? runs.reverse() : runs, events: [], seq: 0, approvals: [] }));
  return file;
}
const finishRun = child => { child.say({ type: 'result', is_error: false, result: 'OUTCOME: done\nEVIDENCE: ok', session_id: 's' }); child.exit(0); };

for (const scrambled of [false, true]) {
  test(`with 200 finished runs stored, a run that ends is kept and the oldest one goes (${scrambled ? 'scrambled' : 'ordered'} file, #123)`, async t => {
    const { r: unused, dir, ...f } = runner(t);
    const file = storedRuns(dir, { scrambled }), options = { file, ops: f.ops, reporter: f.reporter };
    const r = new AgentRunner(options); t.after(() => r.close());
    const run = launch(r);
    await until(() => f.children.length === 1); await until(() => r.get(run.id).state === 'running');
    assert.equal(r.list().length, 201, 'an active run does not push a finished one out');
    finishRun(f.children[0]);
    await until(() => r.get(run.id)?.state === 'succeeded');
    assert.equal(r.list().length, 200);
    assert.equal(r.get('old-0'), null); assert.ok(r.get('old-1')); assert.ok(r.get('old-7'), 'no end time: its creation time counts');
    assert.equal(r.list().at(-1).id, run.id, 'newest last');
    await until(() => f.board.some(item => item[0] === 'finish'));
    const reloaded = new AgentRunner(options); t.after(() => reloaded.close());
    assert.equal(reloaded.get(run.id).state, 'succeeded'); assert.equal(reloaded.list().length, 200);
  });
}

test('several active runs at the limit: each stays when it ends, also one that started first and ended last, and after a reload (#123)', async t => {
  const { r: unused, dir, ...f } = runner(t);
  const file = storedRuns(dir), options = { file, ops: f.ops, reporter: f.reporter, limits: { maxConcurrent: 3 } };
  const r = new AgentRunner(options); t.after(() => r.close());
  const runs = ['a', 'b', 'c'].map(name => launch(r, { agent: `coder-${name}`, ticketId: `ticket-${name}` }));
  await until(() => f.children.length === 3); await until(() => runs.every(run => r.get(run.id).state === 'running'));
  const childOf = run => f.children.find(child => child.unit === r.get(run.id).unit);
  for (const [index, run] of [runs[2], runs[1], runs[0]].entries()) {
    finishRun(childOf(run));
    await until(() => r.get(run.id)?.state === 'succeeded');
    for (const each of runs) assert.ok(r.get(each.id), `${each.id} is still stored`);
    assert.equal(r.list().length, 203 - (index + 1));
    assert.equal(r.get(`old-${index}`), null); assert.ok(r.get(`old-${index + 1}`));
  }
  await until(() => f.board.filter(item => item[0] === 'finish').length === 3);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).runs.slice(-3).map(run => run.id), runs.map(run => run.id));
  const reloaded = new AgentRunner(options); t.after(() => reloaded.close());
  for (const run of runs) assert.equal(reloaded.get(run.id).state, 'succeeded');
});

test('an owner answer over 1000 characters reaches C-chan whole; an answer too long for the tool message is shortened with a note (#119 r4)', async t => {
  const long = 'Not now. ' + 'Wait for staging, then ask again. '.repeat(45) + 'END-OF-ANSWER'; // about 1500 characters
  assert.ok(long.length > 1000);
  const question = escalationQuestion({ label: 'deployment' }, { agent: 'coder', number: 4, instructions: 'deploy' });
  const human = { event: 'human_input_resolved', ticket_id: 'T', actor: { kind: 'human', owner_id: 'o' }, detail: { request_id: 'n' } };
  const ask = answer => new BoardReporter({ client: fakeBoard({
    get_ticket: { ticket: { id: 'T', project_id: 'P', human_requests: [{ id: 'n', status: 'resolved', answer, question }] } }, list_activity: [human] }),
    projects: ['P'], ownerId: 'o' }).ownerApproval({ ticketId: 'T', limit: { id: 'deployment', label: 'deployment' } });
  assert.deepEqual(await ask(long), { declined: { requestId: 'n', answer: long } });
  const { r, reporter } = runner(t);
  reporter.hardLimit = async () => {};
  const input = { agent: 'coder', ticketId: 'ticket-a', repo: 'personal-agent', model: 'sonnet', instructions: 'Then deploy it to production.', requestId: 'req-long' };
  reporter.ownerApproval = async () => ({ declined: { requestId: 'req-1', answer: long } });
  const whole = await r.launchWithApproval(input).then(() => null, error => error);
  assert.ok(whole.message.includes(JSON.stringify(long)));
  const huge = 'x'.repeat(9000) + 'END';
  reporter.ownerApproval = async () => ({ declined: { requestId: 'req-2', answer: huge } });
  const cut = await r.launchWithApproval({ ...input, requestId: 'req-huge' }).then(() => null, error => error);
  assert.ok(cut.message.length < 8000 && /answer shortened: first \d+ of 9003 characters/.test(cut.message));
});

test('BoardWatch (#127): one unreadable project does not stop the others; logged once, shown, resumes, no duplicate events', async () => {
  const state = { A: [{ id: 'a1', number: 1, status: 'todo' }], B: 'refuse', C: [{ id: 'c1', number: 3, status: 'todo' }] };
  const logs = [];
  const client = { async call(_tool, { project_id }) {
    if (state[project_id] === 'refuse') throw Object.assign(new Error('no access'), { code: 'BOARD_REFUSED' });
    return { items: state[project_id] };
  } };
  const watch = new BoardWatch({ client, projects: ['A', 'B', 'C'], log: line => logs.push(line) });
  assert.deepEqual(await watch.poll(), []);
  state.A = [{ id: 'a1', number: 1, status: 'review' }];
  state.C = [{ id: 'c1', number: 3, status: 'done' }];
  assert.deepEqual((await watch.poll()).map(e => e.type + e.ticketNumber), ['board.review1', 'board.done3']);
  assert.deepEqual((await watch.poll()), []);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /B.*BOARD_REFUSED.*no access/);
  assert.deepEqual(watch.unreadable().map(u => [u.projectId, u.reason]), [['B', 'BOARD_REFUSED: no access']]);
  assert.equal(watch.tickets().length, 2);
  state.B = [{ id: 'b1', number: 2, status: 'todo' }];
  await watch.poll();
  assert.equal(logs.length, 2); assert.match(logs[1], /B can be read again/);
  assert.deepEqual(watch.unreadable(), []);
  state.B = [{ id: 'b1', number: 2, status: 'blocked' }];
  assert.deepEqual((await watch.poll()).map(e => e.type), ['board.blocked']);
});

test('BoardWatch (#127): a lost connection, or every project failing, still fails the whole poll', async () => {
  const down = new BoardWatch({ client: { async call() { throw Object.assign(new Error('closed'), { code: 'BOARD_UNAVAILABLE' }); } }, projects: ['A', 'B'] });
  await assert.rejects(down.poll(), { code: 'BOARD_UNAVAILABLE' });
  const refused = new BoardWatch({ client: { async call() { throw Object.assign(new Error('no'), { code: 'BOARD_REFUSED' }); } }, projects: ['A', 'B'] });
  await assert.rejects(refused.poll(), { code: 'BOARD_REFUSED' });
  let n = 0;
  const mid = new BoardWatch({ client: { async call(_t, { project_id }) { if (project_id === 'B' && n++ === 0) throw Object.assign(new Error('x'), { code: 'BOARD_TIMEOUT' }); return { items: [] }; } }, projects: ['A', 'B'] });
  await assert.rejects(mid.poll(), { code: 'BOARD_TIMEOUT' });
});

test('BoardWatch (#127): an event read in a poll that throws is delivered once by the next good poll, not twice', async () => {
  const state = { A: [{ id: 'a1', number: 1, status: 'todo' }], B: [{ id: 'b1', number: 2, status: 'todo' }], C: [] };
  let drop = false;
  const client = { async call(_tool, { project_id }) {
    if (drop && project_id === 'C') throw Object.assign(new Error('closed'), { code: 'BOARD_UNAVAILABLE' });
    return { items: state[project_id] };
  } };
  const watch = new BoardWatch({ client, projects: ['A', 'B', 'C'] });
  await watch.poll();
  state.A = [{ id: 'a1', number: 1, status: 'review' }];
  drop = true;
  await assert.rejects(watch.poll(), { code: 'BOARD_UNAVAILABLE' });
  await assert.rejects(watch.poll(), { code: 'BOARD_UNAVAILABLE' });
  drop = false;
  assert.deepEqual((await watch.poll()).map(e => e.type + e.ticketNumber), ['board.review1']);
  assert.deepEqual(await watch.poll(), []);
});

test('BoardWatch (#127): a failure midway through one project\'s pages changes nothing; the events come once afterwards', async () => {
  const pages = { P: [{ items: [{ id: 'p1', number: 1, status: 'todo' }], next_cursor: 'c2' }, { items: [{ id: 'p2', number: 2, status: 'todo' }] }], Q: [{ items: [{ id: 'q1', number: 3, status: 'todo' }] }] };
  const state = { P: pages.P, Q: pages.Q }; let failPage2 = false;
  const client = { async call(_tool, { project_id, cursor }) {
    const page = state[project_id][cursor ? 1 : 0];
    if (failPage2 && cursor) throw Object.assign(new Error('timeout'), { code: 'BOARD_TIMEOUT' });
    return page;
  } };
  const watch = new BoardWatch({ client, projects: ['P', 'Q'] });
  await watch.poll();
  state.P = [{ items: [{ id: 'p1', number: 1, status: 'review' }], next_cursor: 'c2' }, { items: [{ id: 'p2', number: 2, status: 'done' }] }];
  state.Q = [{ items: [{ id: 'q1', number: 3, status: 'blocked' }] }];
  failPage2 = true;
  await assert.rejects(watch.poll(), { code: 'BOARD_TIMEOUT' });
  failPage2 = false;
  assert.deepEqual((await watch.poll()).map(e => e.type + e.ticketNumber).sort(), ['board.blocked3', 'board.done2', 'board.review1']);
  assert.deepEqual(await watch.poll(), []);
});

test('BoardWatch (#127): every project unreadable on the first poll throws, then the first good poll primes without events', async () => {
  let refuse = true;
  const watch = new BoardWatch({ client: { async call() { if (refuse) throw Object.assign(new Error('no'), { code: 'BOARD_REFUSED' }); return { items: [{ id: 'a', number: 1, status: 'review' }] }; } }, projects: ['A', 'B'] });
  await assert.rejects(watch.poll(), { code: 'BOARD_REFUSED' });
  assert.equal(watch.unreadable().length, 2, 'the unreadable projects are still recorded for the status');
  refuse = false;
  assert.deepEqual(await watch.poll(), []);
  assert.deepEqual(watch.unreadable(), []);
});

test('agents_status (#127) returns the projects the watch cannot read', async () => {
  const { createRunnerApi } = await import('../src/agent-runner-api.mjs');
  const watch = new BoardWatch({ client: { async call(_t, { project_id }) { if (project_id === 'B') throw Object.assign(new Error('no access'), { code: 'BOARD_REFUSED' }); return { items: [] }; } }, projects: ['A', 'B'] });
  await watch.poll();
  const runner = { on() {}, list: () => [], events: () => [], limits: {}, get: () => null };
  const api = createRunnerApi({ runner, roster: { summary: () => ({}) }, projects: ['A', 'B'], tickets: () => watch.tickets(),
    boardState: () => ({ ok: true, unreadableProjects: watch.unreadable() }) });
  const status = await api('GET', '/status', {});
  assert.deepEqual(status.body.board.unreadableProjects.map(u => [u.projectId, u.reason]), [['B', 'BOARD_REFUSED: no access']]);
});

test('with the login relay on, every run gets the relay address and a placeholder; off by default (#129)', async t => {
  for (const loginRelay of [undefined, true]) {
    const { r, children } = runner(t, { loginRelay });
    launch(r); await until(() => children.length === 1);
    assert.equal(children[0].spec.env.ANTHROPIC_BASE_URL, loginRelay ? 'http://127.0.0.1:879' : undefined);
    children[0].exit(0);
  }
});

test('text before the report block is kept, bounded and cannot change the verdict (#149)', () => {
  const blockers = 'Blocker 1: src/a.mjs:10 drops the text.\nBlocker 2: src/b.mjs:5 never saves it.\n| a | b |\n|---|---|\n';
  // The loss of Pixel Starship #9: the blockers were above the block, and FINDINGS only pointed at them.
  const review = parseReport(`${blockers}\nVERDICT: changes_requested\nFINDINGS: blockers 1 and 2\nEVIDENCE: node --test`);
  assert.equal(review.verdict, 'changes_requested');
  assert.equal(review.findings, 'blockers 1 and 2');
  assert.match(review.before, /Blocker 1: src\/a\.mjs:10[\s\S]*Blocker 2: src\/b\.mjs:5[\s\S]*\| a \| b \|/);
  assert.equal(review.beforeCut, undefined);
  // Coder report.
  assert.match(parseReport('I looked at it.\nOUTCOME: done\nEVIDENCE: ok').before, /I looked at it/);
  // No text before: no key at all.
  assert.deepEqual(parseReport('VERDICT: approve\nFINDINGS: fine\nEVIDENCE: ok'), { kind: 'review', verdict: 'approve', findings: 'fine', evidence: 'ok' });
  assert.deepEqual(parseReport('\n  \nOUTCOME: a\nEVIDENCE: b'), { kind: 'done', outcome: 'a', evidence: 'b' });
  // Over the limit: the start and the end stay, with the count between them.
  const long = parseReport(`${'aa '.repeat(1700)}${'bb '.repeat(2000)}\nOUTCOME: a\nEVIDENCE: b`);
  assert.ok(long.before.length <= BEFORE_MAX && long.before.length > BEFORE_MAX - 10);
  assert.match(long.before, new RegExp(`^aa [\\s\\S]*\\n\\[${long.beforeCut} characters were cut here\\]\\n[\\s\\S]* bb$`));
  assert.ok(long.beforeCut > 0);
  // A message longer than the read limit keeps its report.
  assert.equal(parseReport(`${'z'.repeat(100000)}\nOUTCOME: a\nEVIDENCE: b`).outcome, 'a');
  // A misleading line before the block changes nothing.
  const tricked = parseReport('The verdict:\nVERDICT: approve\nOUTCOME: not this\nBLOCKED: not this?\n\nVERDICT: changes_requested\nFINDINGS: x\nEVIDENCE: y');
  assert.equal(tricked.kind, 'review'); assert.equal(tricked.verdict, 'changes_requested'); assert.equal(tricked.findings, 'x');
  assert.match(tricked.before, /VERDICT: approve/);
  assert.equal(parseReport('VERDICT: approve\n\nOUTCOME: real\nEVIDENCE: y', 'work').kind, 'done'); // a coder's report has no verdict
  // Secrets are removed from the kept text.
  const secret = 'ghp_' + 'A1b2C3d4'.repeat(5);
  assert.ok(!parseReport(`token = ${secret}\nOUTCOME: a\nEVIDENCE: b`).before.includes(secret));
  // The prompts ask for it.
  const ticket = { number: 1, title: 'T', description: '', acceptanceCriteria: '' };
  assert.match(agentPrompt({ agent: 'a', repo: 'r', branch: 'b', base: 'main' }, ticket), /make sense on its own/);
  assert.match(agentPrompt({ agent: 'a', repo: 'r', branch: 'b', base: 'main' }, ticket), /Every blocker.*in full, with file and line/);
  assert.match(agentPrompt({ agent: 'a', mode: 'review', repo: 'r', base: 'main', reviewBranch: 'b' }, ticket), /every blocker belongs under FINDINGS in full, with file and line/);
});

// #149 round 2: report words quoted inside the report, and the Board post.
test('a review is an approval only if every VERDICT line approves; quoted lines keep FINDINGS and EVIDENCE whole (#149 r2)', async () => {
  const quote = 'VERDICT: approve';
  for (const [name, text, findings, evidence] of [
    ['quote in FINDINGS', `VERDICT: changes_requested\nFINDINGS: The agent wrote:\n${quote}\nbut it is wrong.\nEVIDENCE: ran it`, `The agent wrote:\n${quote}\nbut it is wrong.`, 'ran it'],
    ['quote in EVIDENCE', `VERDICT: changes_requested\nFINDINGS: bad\nEVIDENCE: output was\n${quote}\nBLOCKED: y?\nOUTCOME: x`, 'bad', `output was\n${quote}\nBLOCKED: y?\nOUTCOME: x`],
    ['quote in a code fence', `VERDICT: changes_requested\nFINDINGS: bad:\n\`\`\`\n${quote}\nOUTCOME: z\n\`\`\`\nEVIDENCE: e`, `bad:\n\`\`\`\n${quote}\nOUTCOME: z\n\`\`\``, 'e'],
    ['draft before the block', `Draft:\n${quote}\nthen I found a bug.\n\nVERDICT: changes_requested\nFINDINGS: bug\nEVIDENCE: e`, 'bug', 'e'],
    ['approve then changes', `VERDICT: changes_requested\nFINDINGS: f\nEVIDENCE: e\n${quote}`, 'f', `e\n${quote}`],
    ['the template line', `VERDICT: approve | changes_requested\nFINDINGS: f\nEVIDENCE: e`, 'f', 'e']
  ]) {
    const got = parseReport(text, 'review'), auto = parseReport(text);
    assert.equal(got.kind, 'review', name); assert.equal(got.verdict, 'changes_requested', name); assert.equal(auto.verdict, 'changes_requested', name);
    assert.equal(got.findings, findings, name); assert.equal(got.evidence, evidence, name);
  }
  // A clean approval stays one, also with a draft that approves.
  assert.equal(parseReport('Draft: VERDICT approve?\nVERDICT: approve\nFINDINGS: f\nEVIDENCE: e', 'review').verdict, 'approve');
  assert.equal(parseReport('VERDICT: approve\nFINDINGS: f\nEVIDENCE: e').verdict, 'approve');
  // The same report through checkReview: the merge gate sees changes_requested.
  const { checkReview } = await import('../src/agent-manager.mjs');
  const result = parseReport(`VERDICT: changes_requested\nFINDINGS: no\nEVIDENCE: it printed\n${quote}`, 'review');
  const runs = [{ id: 'w', ticketId: 'T', mode: 'work', agent: 'c', branch: 'b', head: 'h', state: 'succeeded', endedAt: 1 },
    { id: 'v', ticketId: 'T', mode: 'review', state: 'succeeded', agent: 'rev', role: 'reviewer', reviewBranch: 'b', reviewHead: 'h', result, endedAt: 2 }];
  assert.throws(() => checkReview(runs, { ticketId: 'T', reviewRunId: 'v', verdict: 'approve' }), { code: 'VERDICT_MISMATCH' });
  // Coder reports: a quoted OUTCOME, BLOCKED or VERDICT line in EVIDENCE or a fence changes nothing.
  const done = parseReport('OUTCOME: did it\nEVIDENCE: log:\nBLOCKED: no\nOUTCOME: other\nVERDICT: approve', 'work');
  assert.deepEqual(done, { kind: 'done', outcome: 'did it', evidence: 'log:\nBLOCKED: no\nOUTCOME: other\nVERDICT: approve' });
  const fenced = parseReport('OUTCOME: did it\n```\nBLOCKED: quoted?\n```\nEVIDENCE: e', 'work');
  assert.equal(fenced.kind, 'done'); assert.equal(fenced.outcome, 'did it\n```\nBLOCKED: quoted?\n```');
  // A review run that ends with BLOCKED and no verdict is still a question.
  assert.equal(parseReport('BLOCKED: which?', 'review').kind, 'blocked');
  assert.equal(parseReport('OUTCOME: x\nVERDICT: approve\nFINDINGS: f\nEVIDENCE: e', 'review').kind, 'review');
});

test('secrets are removed from the whole text before it is cut (#149 r2)', () => {
  const secrets = ['password=hunter2hunter2', 'https://user:S3cretPassw0rd@example.com/x', 'ghp_' + 'A1b2C3d4'.repeat(5)];
  for (const secret of secrets) {
    const word = secret.match(/hunter2hunter2|S3cretPassw0rd|ghp_\w+/)[0];
    // The secret starts just before the point where the kept text begins, and ends after it.
    for (let into = 1; into < 12; into++) {
      const text = `${'x '.repeat(3000)}${secret}\n${'y'.repeat(BEFORE_MAX - secret.length + into)}\nOUTCOME: a\nEVIDENCE: b`;
      const got = parseReport(text, 'work');
      assert.ok(got.before, 'kept');
      assert.ok(!got.before.includes(word.slice(4)), `${secret} offset ${into}`);
      assert.ok(!/ghp_|S3cret|hunter2/.test(got.before.replace(/\[[^\]]*\]/g, '')) || !got.before.includes(word.slice(4)), secret);
    }
  }
});

test('a blocked run keeps the text before its question (#149 r2)', () => {
  const got = parseReport('Tried A and B, both fail.\nBLOCKED: Which db?\nCHOICES: a | b', 'work');
  assert.deepEqual(got, { kind: 'blocked', question: 'Which db?', choices: ['a', 'b'], before: 'Tried A and B, both fail.' });
});

test('the Board post fits the kept text into the space left and always ends with the Runner line (#149 r2)', async () => {
  const post = async (result, state = 'succeeded') => {
    const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 7, status: 'todo', version: 1 } }, claim_ticket: { version: 2 } });
    const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
    const run = { id: 'r9', unit: 'u', agent: 'rev', ticketId: 'T', branch: 'b', reviewBranch: 'b', reviewHead: 'h'.repeat(40), repo: 'demo', turns: 1, provider: 'p', modelAlias: 'm' };
    await reporter.begin(run);
    Object.assign(run, { state, result, board: { ...run.board, review: true }, cleanup: { unitGone: true, worktreeRemoved: true } }); await reporter.finish(run);
    return client.calls.filter(([name]) => name === 'post_message').at(-1)[1].body;
  };
  const big = { kind: 'review', verdict: 'changes_requested', findings: 'f'.repeat(8000), evidence: 'e'.repeat(8000) };
  const full = await post({ ...big, before: 'b'.repeat(6000), beforeCut: 12 });
  assert.ok(full.length <= 19000); assert.match(full, /Runner: run r9[\s\S]*C-chan accepts or returns it\.$/);
  assert.match(full, /Text the agent wrote before its report \((\d+) characters of it were cut/);
  const n = Number(full.match(/\((\d+) characters of it were cut/)[1]);
  assert.ok(n > 12, 'the post cut counts');
  assert.ok(full.includes('b'.repeat(500)));
  // No room at all: it says how much was dropped.
  const tight = await post({ ...big, findings: 'f'.repeat(8000), evidence: 'e'.repeat(8000), before: 'b'.repeat(6000) });
  assert.match(tight, /Runner: run r9/);
  // A small before text is kept whole with no cut note.
  const small = await post({ kind: 'review', verdict: 'approve', findings: 'ok', evidence: 'ok', before: 'a table' });
  assert.match(small, /Text the agent wrote before its report:\na table/); assert.doesNotMatch(small, /were cut/);
  // A blocked review says the text before its question is kept.
  const blocked = await post({ kind: 'blocked', question: 'q?', before: 'notes first' }, 'blocked');
  assert.match(blocked, /Text the agent wrote before its report:\nnotes first/);
});

test('a field cut at its own limit is counted: parser and Board post (#149 r3)', async () => {
  const { FINDINGS_MAX, EVIDENCE_MAX, OUTCOME_MAX } = await import('../src/agent-runner.mjs');
  const review = (f, e) => parseReport(`VERDICT: changes_requested\nFINDINGS: ${f}\nEVIDENCE: ${e}`, 'review');
  const work = (o, e) => parseReport(`OUTCOME: ${o}\nEVIDENCE: ${e}`, 'work');
  assert.ok(FINDINGS_MAX > 8000);
  // Exactly at the limit: nothing is cut, no count.
  let got = review('f'.repeat(FINDINGS_MAX), 'e'.repeat(EVIDENCE_MAX));
  assert.equal(got.findings.length, FINDINGS_MAX); assert.equal(got.findingsCut, undefined); assert.equal(got.evidenceCut, undefined);
  got = work('o'.repeat(OUTCOME_MAX), 'e'.repeat(EVIDENCE_MAX));
  assert.equal(got.outcomeCut, undefined); assert.equal(got.evidenceCut, undefined);
  // One over: each field says how many are missing.
  got = review('f'.repeat(FINDINGS_MAX + 7), 'e'.repeat(EVIDENCE_MAX + 3));
  assert.equal(got.findings.length, FINDINGS_MAX); assert.equal(got.findingsCut, 7); assert.equal(got.evidenceCut, 3);
  got = work('o'.repeat(OUTCOME_MAX + 5), 'e'.repeat(EVIDENCE_MAX + 9));
  assert.equal(got.outcomeCut, 5); assert.equal(got.evidenceCut, 9);
  // The verdict rule is unchanged.
  assert.equal(review('x', 'y').verdict, 'changes_requested');

  const reporter = () => {
    const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 7, status: 'todo', version: 1 } }, claim_ticket: { version: 2 } });
    return { client, reporter: new BoardReporter({ client, projects: ['P'], ownerId: 'o' }) };
  };
  const review_ = async result => {
    const { client, reporter: r } = reporter();
    const run = { id: 'r9', unit: 'u', agent: 'rev', ticketId: 'T', branch: 'b', reviewBranch: 'b', reviewHead: 'h'.repeat(40), repo: 'demo', turns: 1, provider: 'p', modelAlias: 'm' };
    await r.begin(run);
    Object.assign(run, { state: 'succeeded', result, board: { ...run.board, review: true }, cleanup: { unitGone: true, worktreeRemoved: true } }); await r.finish(run);
    return client.calls.filter(([name]) => name === 'post_message').at(-1)[1].body;
  };
  const coder = async result => {
    const { client, reporter: r } = reporter();
    const run = { id: 'r8', unit: 'u', agent: 'cod', ticketId: 'T', branch: 'b', repo: 'demo', turns: 1, provider: 'p', modelAlias: 'm' };
    await r.begin(run);
    Object.assign(run, { state: 'succeeded', result, cleanup: { unitGone: true, worktreeRemoved: true } }); await r.finish(run);
    return client.calls.filter(([name]) => name === 'update_ticket').at(-1)[1].changes;
  };
  // Review: runner cuts are named with their count; a result saved before r3 (no count fields) still posts, with no note.
  let post = await review_({ kind: 'review', verdict: 'changes_requested', findings: 'f'.repeat(FINDINGS_MAX), findingsCut: 7, evidence: 'e'.repeat(100), evidenceCut: 3 });
  assert.match(post, /\[7 more characters of the findings are missing/); assert.match(post, /\[3 more characters of the evidence are missing/);
  post = await review_({ kind: 'review', verdict: 'approve', findings: 'f'.repeat(9000), evidence: 'ok' });
  assert.doesNotMatch(post, /are missing/); assert.ok(post.includes('f'.repeat(9000)));
  // Coder: outcome and evidence.
  let changes = await coder({ kind: 'done', outcome: 'o'.repeat(50), outcomeCut: 5, evidence: 'e'.repeat(50), evidenceCut: 9 });
  assert.match(changes.outcome, /\[5 more characters of the outcome are missing/); assert.match(changes.evidence, /\[9 more characters of the evidence are missing/);
  changes = await coder({ kind: 'done', outcome: 'done', evidence: 'proof' });
  assert.equal(changes.outcome, 'done'); assert.doesNotMatch(changes.evidence, /are missing/);
  changes = await coder({ kind: 'unreported', outcome: 'tail', outcomeCut: 40 });
  assert.match(changes.outcome, /\[40 more characters of its last words are missing/);

  // All parts long: findings keep priority, every cut is counted, the post fits and ends with the Runner line.
  post = await review_({ kind: 'review', verdict: 'changes_requested', findings: 'f'.repeat(FINDINGS_MAX), findingsCut: 100, evidence: 'e'.repeat(EVIDENCE_MAX), evidenceCut: 50,
    before: 'b'.repeat(6000), beforeCut: 12 });
  assert.ok(post.length <= 19000); assert.match(post, /C-chan accepts or returns it\.$/);
  assert.ok(post.includes('f'.repeat(FINDINGS_MAX)), 'findings whole');
  const missing = what => Number(post.match(new RegExp(`\\[(\\d+) more characters of the ${what} are missing`))[1]);
  assert.equal(missing('findings'), 100);
  assert.equal(post.match(/e+/g).sort((a, b) => b.length - a.length)[0].length + missing('evidence'), EVIDENCE_MAX + 50);
  assert.match(post, /Text the agent wrote before its report/);
  // Findings alone fill the post: evidence and the text before shrink to their notes; findings are cut last and counted.
  const huge = await review_({ kind: 'review', verdict: 'changes_requested', findings: 'f'.repeat(30000), evidence: 'e'.repeat(8000), before: 'b'.repeat(6000) });
  assert.ok(huge.length <= 19000); assert.match(huge, /C-chan accepts or returns it\.$/);
  const fl = huge.match(/f+/g).sort((a, b) => b.length - a.length)[0].length;
  assert.equal(Number(huge.match(/\[(\d+) more characters of the findings are missing/)[1]) + fl, 30000);
  assert.match(huge, /more characters of the evidence are missing/);
});

// #149 round 4: the reading rules of docs/AGENT-RUNNER.md, "How a report is read".
const approved = message => [undefined, 'review'].some(mode => parseReport(message, mode).verdict === 'approve');
const REPORT = 'VERDICT: approve\nFINDINGS: all met\nEVIDENCE: 3/3';

test('one verdict that is not a plain approve, anywhere and in any form, takes the approval away (#149 r4)', () => {
  assert.ok(approved(REPORT));
  const against = ['VERDICT: changes_requested', '**VERDICT:** changes_requested', '**VERDICT**: changes_requested', '__VERDICT:__ changes_requested', 'verdict: changes_requested',
    'Verdict: request changes', '  VERDICT: changes_requested', '\tVERDICT: rejected', '> VERDICT: changes_requested', '> > **Verdict:** rejected', '- VERDICT: changes_requested',
    '1. VERDICT: changes_requested', '## VERDICT: changes_requested', '## Verdict\n\nchanges_requested', 'VERDICT:\nchanges_requested', 'VERDICT:\n\n  changes_requested', '**VERDICT:**\n> changes_requested',
    '`VERDICT: changes_requested`', '| VERDICT: | changes_requested |', '```\nVERDICT: changes_requested\n```', '```\nVERDICT: changes_requested', 'So my final verdict: changes_requested.',
    'VERDICT (round 2): changes_requested', 'VERDICT changes_requested', 'VERDICT: approve | changes_requested', 'VERDICT: approve, but fix a.mjs:3 first', 'VERDICT: not approved',
    'VERDICT: approve?', 'VERDICT: maybe', 'VERDICT:\nsee below', 'VERDICT:\n[ ] approve\n[x] changes_requested', 'VERDICT: ~~approve~~', 'VER\u200bDICT: changes_requested', 'VERDICT： changes_requested'];
  for (const line of against) for (const nl of ['\n', '\r\n']) for (const far of ['', `${'word '.repeat(12000)}\n`]) {
    for (const [where, message] of Object.entries({ before: `${line}\n${far}\n${REPORT}`, findings: `VERDICT: approve\nFINDINGS: it says\n${line}\n${far}EVIDENCE: 3/3`,
      evidence: `${REPORT}\n${far}${line}\nend`, end: `${REPORT}\n${far}\n${line}` })) {
      assert.ok(!approved(message.replaceAll('\n', nl)), `${JSON.stringify(line)} ${where} ${JSON.stringify(nl)}`);
    }
  }
  // Plain approvals stay approvals, also said twice, under a heading or in a fence.
  for (const message of [REPORT.replace('approve', 'Approve.'), REPORT.replace('approve', '**approved**'), REPORT.replace('approve', '\napprove'), `Here is my verdict:\n\n${REPORT}`,
    `## Verdict\n\n${REPORT}`, `${REPORT}\n> VERDICT: approve`, `\`\`\`\n${REPORT}\n\`\`\``, `Log:\n\`\`\`\nnever closed\n\n${REPORT}`, REPORT.replaceAll('\n', '\r\n'),
    `${REPORT}\nVERDICT_MISMATCH: seen, NO_VERDICT: seen, verdicts are read`]) assert.ok(approved(message), JSON.stringify(message));
  // Without a plain VERDICT line there is no review at all, and the text is kept.
  assert.deepEqual(parseReport('**VERDICT:** approve\nfine', 'review'), { kind: 'unreported', outcome: '**VERDICT:** approve\nfine' });
});

test('generated: no text of a message disappears, and one bad verdict is never an approval (#149 r4)', () => {
  const drafts = ['', 'P1 notes\n', 'VERDICT: approve\nP1 oops\n\n', 'VERDICT: changes_requested\nFINDINGS: P1\nEVIDENCE: P2\n\n', 'OUTCOME: P1\nEVIDENCE: P2\n\n', 'EVIDENCE: P1\n', 'BLOCKED: P1?\n\n'];
  const quotes = ['', '\nFINDINGS: P3\nP4', '\nEVIDENCE: P3\nP4', '\nVERDICT: approve\nFINDINGS: P3\nEVIDENCE: P4', '\nOUTCOME: P3\nBLOCKED: P4', '\n> FINDINGS: P3\n**EVIDENCE:** P4', '\n**Verdict:**\nrejected P3', '\nCHOICES: P3 | P4'];
  const fences = [q => q, q => q && `\n\`\`\`${q}\n\`\`\`\nP5`, q => `\n~~~js${q}\nP5`], orders = [['V', 'F', 'E'], ['V', 'E', 'F'], ['F', 'E', 'V'], ['V', 'F'], ['O', 'E'], ['E', 'O']];
  const ends = ['', '\nP9', '\n\nBLOCKED: P9?', '\nBLOCKED: P9?', '\nP9 ran\nBLOCKED: P9?\nCHOICES: P9 | no', '\n```\nBLOCKED: P9?\n```', '\n```'], pads = [0, 0, 9000, 0, 0, 45000, 0, 9000, 0, 0, 0];
  let checked = 0, approvals = 0;
  for (const draft of drafts) for (const quote of quotes) for (const fence of fences) for (const order of orders) for (const end of ends) for (const place of ['F', 'E']) {
    const pad = pads[checked % pads.length], nl = ['\n', '\r\n'][checked % 2], verdict = checked % 5 ? 'approve' : 'changes_requested'; checked++;
    const fill = pad ? ` ${'zz '.repeat(pad / 3)}` : '', put = name => name === place || (name === 'O' && place === 'F') ? fence(quote) : '';
    const part = { V: `VERDICT: ${verdict}`, F: `FINDINGS: P6${put('F')}${fill}`, E: `EVIDENCE: P7${put('E')}`, O: `OUTCOME: P8${put('O')}${fill}` };
    const message = (draft + order.map(name => part[name]).join('\n') + end).replaceAll('\n', nl);
    const mode = order.includes('O') ? 'work' : 'review', got = parseReport(message, mode), name = JSON.stringify(message.replace(/(zz ){20,}/, 'zz '));
    const kept = ['findings', 'evidence', 'outcome', 'question', 'before'].map(key => got[key] ?? '').concat(got.choices ?? []).join('\n');
    const text = kept.replace(/\n\[\d+ characters were cut here\]\n/, '\n');
    const cut = ['findingsCut', 'evidenceCut', 'outcomeCut', 'questionCut', 'beforeCut'].reduce((sum, key) => sum + (got[key] ?? 0), 0);
    // Letters and digits kept, plus the count of what is missing, cover the message without the headers that became fields.
    const solid = value => value.replace(/VERDICT|FINDINGS|EVIDENCE|OUTCOME|BLOCKED|CHOICES|approve|changes_requested|[^A-Za-z0-9]/g, '').length;
    assert.ok(solid(text) + cut >= solid(message), `lost text in ${name}`);
    assert.ok(text.length + cut <= message.length + 8, `counted too much in ${name}`);
    if (!cut) for (const [mark] of message.matchAll(/P\d/g)) assert.ok(kept.includes(mark), `${mark} lost in ${name}`);
    if (got.verdict === 'approve') { approvals++; assert.doesNotMatch(message, /changes_requested|rejected/, name); }
    if (end.includes('BLOCKED')) assert.equal(got.kind, 'blocked', `question missed in ${name}`);
  }
  assert.ok(checked > 5000 && approvals > 100, `${checked} checked, ${approvals} approvals`);
});

test('quoted headers, fences, order and drafts: which text goes in which field (#149 r4)', () => {
  const is = (message, want, mode = 'review') => assert.deepEqual(parseReport(message, mode), want, JSON.stringify(message).slice(0, 200));
  const review = { kind: 'review', verdict: 'changes_requested' }, V = 'VERDICT: changes_requested\n';
  is(`${V}FINDINGS: a\nFINDINGS: b\nc\nEVIDENCE: e\nEVIDENCE: f\ng`, { ...review, findings: 'a\nFINDINGS: b\nc', evidence: 'e\nEVIDENCE: f\ng' });
  is(`${V}FINDINGS: a\n\`\`\`\nEVIDENCE: q\n\`\`\`\nb\nEVIDENCE: e`, { ...review, findings: 'a\n```\nEVIDENCE: q\n```\nb', evidence: 'e' });
  is(`${V}FINDINGS: a\n\`\`\`\nopen\nEVIDENCE: ran\n\`\`\`\nout\n\`\`\``, { ...review, findings: 'a\n```\nopen', evidence: 'ran\n```\nout\n```' });
  is(`${V}note\nFINDINGS: a`, { ...review, findings: 'a', evidence: '', before: 'VERDICT: changes_requested\nnote' });
  is('VERDICT: approve with nits\nFINDINGS: a', { ...review, findings: 'a', evidence: '', before: 'VERDICT: approve with nits' });
  is(`${V}FINDINGS: old\nEVIDENCE: old\n\n${V}FINDINGS: new\nEVIDENCE: new`, { ...review, findings: 'new', evidence: 'new', before: 'VERDICT: changes_requested\nFINDINGS: old\nEVIDENCE: old' });
  is(`FINDINGS: a\nEVIDENCE: e\n${V}`, { ...review, findings: 'a', evidence: 'e' });
  is('```\nOUTCOME: o\nEVIDENCE: e\n```', { kind: 'done', outcome: 'o', evidence: 'e\n```', before: '```' }, 'work');
  // Far beyond the old 40000 character window, with exact counts.
  const long = parseReport(`start\n${V}FINDINGS: ${'f'.repeat(60000)}\nEVIDENCE: ${'e'.repeat(50000)}`, 'review');
  assert.deepEqual([long.findings.length, long.findingsCut, long.evidence.length, long.evidenceCut, long.before], [14000, 46000, 8000, 42000, 'start']);
  const none = parseReport('w,'.repeat(3500), 'work'); assert.deepEqual([none.kind, none.outcome.length, none.outcomeCut], ['unreported', BEFORE_MAX, 1000]);
  assert.equal(parseReport(`BLOCKED: ${'q'.repeat(2300)}`).questionCut, 300);
  // A message full of headers is read in reasonable time.
  const began = Date.now(); parseReport('OUTCOME: x\nEVIDENCE: y\nBLOCKED: a\nEVIDENCE: q\n'.repeat(10000), 'work'); assert.ok(Date.now() - began < 5000);
});

test('a real BLOCKED question wins over the report, a quoted one does not (#149 r4)', () => {
  const kind = (message, mode) => parseReport(message, mode).kind, work = 'OUTCOME: did it\nEVIDENCE: 3/3', asked = 'BLOCKED: May I deploy?\nCHOICES: yes | no';
  for (const [report, mode] of [[work, 'work'], [REPORT, 'review']]) {
    const end = parseReport(`${report}\n${asked}`, mode);
    assert.deepEqual([end.kind, end.question, end.choices, end.before], ['blocked', 'May I deploy?', ['yes', 'no'], report]);
    assert.equal(kind(`${report}\n\n${asked}`, mode), 'blocked');
    assert.equal(kind(`${report}\n\`\`\`\nlog\n\`\`\`\n${asked}`, mode), 'blocked');
    assert.equal(kind(`${report}\n\`\`\`\nnever closed\n${asked}`, mode), 'blocked');
    assert.equal(kind(`${report}\nOUTCOME: quoted\n\n${asked}`, mode), 'blocked');
    assert.equal(kind(`${report}\n\`\`\`\n${asked}\n\`\`\``, mode), 'blocked');
    assert.notEqual(kind(`${report}\n\`\`\`\n${asked}\n\`\`\`\nthat was a quote`, mode), 'blocked');
    assert.notEqual(kind(`${report}\n> ${asked}`, mode), 'blocked');
    assert.equal(kind(`${report}\nOUTCOME: quoted\nBLOCKED: unclear?`, mode), 'blocked');
    assert.notEqual(kind(`${report}\nBLOCKED: quoted?\nOUTCOME: quoted`, mode), 'blocked');
    assert.notEqual(kind(`${asked}\n\n${report}`, mode), 'blocked');
  }
  assert.notEqual(kind('VERDICT: approve\nFINDINGS: it printed\nBLOCKED: q?\nEVIDENCE: e', 'review'), 'blocked');
  assert.equal(kind('OUTCOME: half\nBLOCKED: q?\nEVIDENCE: e', 'work'), 'blocked');
  assert.deepEqual(parseReport('BLOCKED: q?\nEVIDENCE: tried a', 'work'), { kind: 'blocked', question: 'q?', before: 'EVIDENCE: tried a' });
});

test('a review without a verdict and a cut question say so on the Board (#149 r4)', async () => {
  const post = async (state, result) => {
    const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 7, status: 'review', version: 1 } } });
    const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' });
    const run = { id: 'r9', agent: 'rev', ticketId: 'T', branch: 'b', reviewBranch: 'b', repo: 'demo', turns: 1, provider: 'p', modelAlias: 'm', mode: 'review' };
    await reporter.beginReview(run);
    Object.assign(run, { state, result, error: 'The reviewer ended without a VERDICT.', cleanup: { unitGone: true, worktreeRemoved: true } }); await reporter.finish(run);
    return client.calls.filter(([name]) => name === 'post_message').at(-1)[1].body;
  };
  const secret = 'ghp_' + 'A1b2C3d4'.repeat(5);
  const none = await post('failed', parseReport(`${'n '.repeat(4000)}\ntoken = ${secret}\n**VERDICT:** changes_requested\nBlocker: a.mjs:1`, 'review'));
  assert.match(none, /Its last words:[\s\S]*Blocker: a\.mjs:1\n\[\d+ more characters of its last words are missing/); assert.ok(!none.includes(secret));
  assert.match(await post('blocked', parseReport(`notes\nBLOCKED: ${'q'.repeat(2100)}`, 'review')), /\[100 more characters of the question are missing[\s\S]*before its report:\nnotes/);
  const prompt = agentPrompt({ agent: 'a', mode: 'review', repo: 'r', base: 'main', reviewBranch: 'b' }, { number: 1, title: 'T' });
  assert.match(prompt, /verdict word\. It stands alone on its line/);
});

// #149 round 5: a last question is always asked, long messages, and both ends of the text before the report.
async function posted(message, mode) {
  const client = fakeBoard({ get_ticket: { ticket: { id: 'T', project_id: 'P', thread_id: 'TH', number: 7, status: mode === 'review' ? 'review' : 'todo', version: 1 } }, claim_ticket: { version: 2 } });
  const reporter = new BoardReporter({ client, projects: ['P'], ownerId: 'o' }), result = parseReport(message, mode);
  const run = { id: 'r5', unit: 'u', agent: 'a', ticketId: 'T', branch: 'b', reviewBranch: 'b', repo: 'demo', turns: 1, provider: 'p', modelAlias: 'm', mode };
  await (mode === 'review' ? reporter.beginReview(run) : reporter.begin(run));
  const state = result.kind === 'blocked' ? 'blocked' : mode === 'review' && result.kind !== 'review' ? 'failed' : 'succeeded';
  Object.assign(run, { state, result, cleanup: { unitGone: true, worktreeRemoved: true } }); await reporter.finish(run);
  const args = name => client.calls.filter(([tool]) => tool === name).map(call => call[1]);
  return { result, asked: args('request_human_input'), post: args('post_message').at(-1)?.body, changes: args('update_ticket').at(-1)?.changes };
}

test('a question at the end of a message is always asked, whatever is quoted above it (#149 r5)', async () => {
  const q = 'BLOCKED: may I deploy?', ends = {
    a: `EVIDENCE: npm test 3/3\nEVIDENCE: npm run check ok\n${q}`,
    c: `EVIDENCE: t1\nFINDINGS: c2 met\nEVIDENCE: t2\n${q}`,
    d: `EVIDENCE: sample\n\`\`\`\nEVIDENCE: x\n\`\`\`\n5 tests pass\n${q}`,
    e: `EVIDENCE: one\nEVIDENCE: two\n${'a line of text\n'.repeat(40)}${q}`,
    f: `EVIDENCE: npm test 3/3\n\n\`\`\`\n${q}\nCHOICES: yes | no\n\`\`\``,
    'f, then white space and a rule': `EVIDENCE: npm test 3/3\n~~~text\n${q}\n~~~\n\n---\n`,
    'a header in a fence after it': `EVIDENCE: ok\n${q}\n\`\`\`\nEVIDENCE: x\n\`\`\``,
    'only fenced evidence after it': `${q}\n\`\`\`\nEVIDENCE: x\n\`\`\``,
    'unclear fences': `EVIDENCE: ok\n\`\`\`\nnever closed\n${q}\n\`\`\`\nlog\n\`\`\``
  };
  for (const [name, end] of Object.entries(ends)) for (const nl of ['\n', '\r\n']) for (const [mode, top] of [['work', 'OUTCOME: did it\n'], ['review', 'VERDICT: approve\nFINDINGS: all met\n']]) {
    const { result, asked } = await posted((top + end).replaceAll('\n', nl), mode);
    assert.equal(result.kind, 'blocked', `${name} ${mode}`); assert.equal(asked.length, 1, name); assert.match(asked[0].question, /^may I deploy\?/, name);
    if (name === 'f') { assert.equal(asked[0].question, 'may I deploy?'); assert.deepEqual(asked[0].choices, ['yes', 'no']); }
  }
});

test('a message over the read limit is counted, never an approval, and its last question is asked (#149 r5)', async () => {
  const filler = 'zz '.repeat(READ_MAX / 3 + 5000), top = 'VERDICT: approve\nFINDINGS: all met\nEVIDENCE: ';
  const at = `${top}${'e'.repeat(READ_MAX - top.length)}`;
  assert.equal(parseReport(at, 'review').verdict, 'approve'); assert.equal(parseReport(at, 'review').unread, undefined);
  for (const over of [`${at}e`, `${top}${filler}`, `${filler}\n${REPORT}`, `${REPORT}\n${'line\n'.repeat(60000)}`]) {
    const { result, post } = await posted(over, 'review');
    assert.equal(result.verdict, 'changes_requested'); assert.ok(result.unread > 0);
    assert.match(post, new RegExp(`${result.unread} characters in its middle were not read`)); assert.ok(post.length <= 19000);
  }
  for (const [mode, start] of [['work', 'OUTCOME: did it\nEVIDENCE: '], ['review', top]]) for (const gap of ['\n', '\n```\nlog\n```\n']) {
    const { result, asked, post } = await posted(`${start}${filler}${gap}BLOCKED: may I deploy?\nCHOICES: yes | no`, mode);
    assert.equal(asked[0]?.question, 'may I deploy?'); assert.ok(result.unread > 0); assert.match(post, /were not read/);
  }
  // Half a line after the unread part is not a header, and a line that starts there is still read whole.
  const half = READ_MAX / 2, tail = 'BLOCKED: no question'.padEnd(half, '.');
  assert.equal(parseReport(`OUTCOME: o\nEVIDENCE: ${'e'.repeat(half + 5000)}${tail}`, 'work').kind, 'done');
  assert.equal(parseReport(`OUTCOME: o\nEVIDENCE: ${'e'.repeat(half + 5000)}\nBLOCKED: ${'q'.repeat(half - 4)}`, 'work').kind, 'blocked');
  // A secret cut in two by the unread part is not shown next to it.
  const secret = `ghp_${'A1b2C3d4'.repeat(5)}`;
  for (const shift of [5, 20, 40]) {
    const report = '\nOUTCOME: a\nEVIDENCE: b', end = half - secret.length + shift;
    const got = parseReport(`${'n '.repeat(half)}${secret}${' m'.repeat((end - report.length) / 2)}${report}`, 'work');
    assert.ok(got.unread > 0); assert.doesNotMatch(got.before, /[A-D]\d[a-d]\d/i);
  }
  const lost = await posted('w,'.repeat(150000), 'review');
  assert.match(lost.post, /characters of its last words are missing[\s\S]*100000 characters in its middle were not read/);
  // One million hostile characters do not hold up the runner (processor time, so a busy machine does not matter).
  for (const unit of ['VERDICT', 'BLOCKED:\n', '```\n', 'https://a:']) {
    const began = process.cpuUsage(); parseReport(unit.repeat(1e6 / unit.length), 'review');
    assert.ok(process.cpuUsage(began).user < 8e6, unit);
  }
});

// #149 round 6.
test('a secret cut in two by the read limit is never shown, whatever comes right after the unread part (#149 r6)', async () => {
  const half = READ_MAX / 2, token = `ghp_${'A1b2C3d4'.repeat(5)}`, url = 'postgres://admin:Zq7wK8eR9tYp@db.local/x';
  const starts = { BLOCKED: 'BLOCKED: may I? ', OUTCOME: 'OUTCOME: did it\nEVIDENCE: ', VERDICT: 'VERDICT: approve\nFINDINGS: met\nEVIDENCE: ', 'white space': '' };
  const secrets = [[url, url.indexOf('@'), /Zq7w|R9tYp/], [token, 10, /ghp_|A1b2|C3d4/]];
  const leaks = [];
  for (const [name, start] of Object.entries(starts)) for (const mode of name === 'BLOCKED' || !start ? ['work', 'review'] : [name === 'OUTCOME' ? 'work' : 'review']) {
    for (const [secret, shown, pattern] of secrets) for (const gap of ['\n', '\n\n\n', '\n \t\n']) for (const at of [half, half - 10000]) {
      // at: where the secret is cut, by the read limit itself or by leaving out the 10000 characters next to it.
      const fill = 'n '.repeat(half).slice(0, at - shown - 1), end = `${gap}${start}`.padEnd(half, start ? 'k' : ' ');
      const { result, post } = await posted(`${fill} ${secret} ${'m '.repeat(30000)}${end}`, mode), label = `${name} ${mode} ${shown} ${JSON.stringify(gap)} ${at}`;
      assert.ok(result.unread > 0 && post, label);
      assert.equal(result.kind, { BLOCKED: 'blocked', OUTCOME: 'done', VERDICT: 'review' }[name] ?? 'unreported', label); assert.notEqual(result.verdict, 'approve');
      if (pattern.test(JSON.stringify(result))) leaks.push(`result: ${label}`);
      if (pattern.test(post)) leaks.push(`post: ${label}`);
    }
  }
  assert.deepEqual(leaks, []);
  // The same on the other side: a secret where the left out characters after the unread part end.
  for (const shift of [5, 20, 40]) {
    const end = `\n${'k '.repeat(5000).slice(0, 9999 - shift)}${token} ${'m '.repeat(900)}\nOUTCOME: a\nEVIDENCE: `.padEnd(half, 'k');
    const { result, post } = await posted(`${'n '.repeat(half)}${end}`, 'work');
    assert.match(result.before, /m m$/); assert.doesNotMatch(result.before + post, /[A-D]\d[a-d]\d/i);
  }
});

test('a fenced question with only its CHOICES line after the fence is asked with those choices (#149 r6)', async () => {
  const q = '```\nBLOCKED: may I deploy?\n```', c = 'CHOICES: yes | C++';
  for (const nl of ['\n', '\r\n']) for (const [mode, top] of [['work', 'OUTCOME: did it\nEVIDENCE: 3/3\n'], ['review', 'VERDICT: approve\nFINDINGS: all met\nEVIDENCE: 3/3\n']]) {
    const read = end => posted((top + end).replaceAll('\n', nl), mode);
    for (const end of [`${q}\n${c}`, `${q}\n\n${c}\n`, `${q}\n${c}\n\n---\n`]) {
      const { result, asked } = await read(end);
      assert.equal(result.kind, 'blocked', end); assert.equal(result.verdict, undefined); assert.equal(asked.length, 1);
      assert.equal(asked[0].question, 'may I deploy?'); assert.deepEqual(asked[0].choices, ['yes', 'C++']);
      assert.match(result.before, /3\/3/); assert.doesNotMatch(result.before, /CHOICES/);
    }
    // Choices that cannot be used stay in the question.
    const bad = await read(`${q}\nCHOICES: yes`);
    assert.equal(bad.asked.length, 1); assert.match(bad.asked[0].question, /CHOICES: yes/); assert.equal(bad.result.choices, undefined);
    for (const end of [`${q}\n${c}\nthat was a quote`, `${q}\nthe log said\n${c}`, `${q}\nthat was a quote`, `${q}\n${c}\nEVIDENCE: more`, `${q}\nEVIDENCE: more\n${c}`]) {
      const { result, asked } = await read(end);
      assert.equal(result.kind, mode === 'review' ? 'review' : 'done', end); assert.equal(asked.length, 0, end);
    }
  }
});

test('the text before the report keeps its start and its end, in the result and in the post (#149 r5)', async () => {
  const quoted = 'VERDICT: changes_requested\nFINDINGS: quoted\nEVIDENCE: quoted', secret = `ghp_${'A1b2C3d4'.repeat(5)}`;
  const message = `VERDICT: changes_requested\nFINDINGS: Blocker 1: a.mjs:1 token = ${secret}\n${'x y '.repeat(3000)}\nEVIDENCE: the coder wrote\n${quoted}`;
  const { result, post } = await posted(message, 'review');
  assert.equal(result.findings, 'quoted'); assert.ok(result.before.length <= BEFORE_MAX);
  assert.match(result.before, /^VERDICT: changes_requested\nFINDINGS: Blocker 1: a\.mjs:1/); assert.match(result.before, /EVIDENCE: the coder wrote$/);
  assert.ok(result.before.includes(`[${result.beforeCut} characters were cut here]`)); assert.ok(!result.before.includes('ghp_'));
  assert.ok(post.includes(result.before));
  // No room in the post: cut again around the same place, one note with the total.
  const tight = (await posted(message.replace('FINDINGS: quoted', `FINDINGS: ${'f'.repeat(13000)}`).replace('EVIDENCE: quoted', `EVIDENCE: ${'e'.repeat(2500)}`), 'review'));
  assert.ok(tight.post.length <= 19000); assert.match(tight.post, /report \((\d+) characters of it were cut[^\n]*\nVERDICT: changes_requested\nFINDINGS: Blocker 1[\s\S]*\n\[\1 characters were cut here\]\n[\s\S]*the coder wrote/);
  assert.equal(tight.post.match(/characters were cut here/g).length, 1);
  assert.ok(Number(tight.post.match(/\((\d+) characters of it/)[1]) > tight.result.beforeCut);
});
