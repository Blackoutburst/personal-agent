import test from 'node:test';
import assert from 'node:assert/strict';
import { hardLimit, needsYouBatchPrompt, escalationQuestion, escalationSummary, legacyEscalationQuestion, splitBlockedChoices, shorten, HARD_LIMIT_CHOICES, AGENT_HARD_LIMITS } from '../src/escalation.mjs';

test('each hard limit is recognised (#74)', () => {
  const cases = { deployment: 'Deploy the site to production', spending: 'Upgrade the plan, it costs $20', deletion: 'Delete the old database',
    credentials: 'Rotate the API key', security: 'Disable the sandbox for this test' };
  for (const [id, text] of Object.entries(cases)) assert.equal(hardLimit(text)?.id, id, text);
});

test('ordinary work is not a hard limit', () => {
  for (const text of ['Fix the flaky test in board-inbox', 'Keep the change small and add tests', 'Rename the helper', '',
    'Delete the old test and the unused helper', 'Count the tokens of each reply', 'Use the design tokens from the theme', 'Delete stale cache entries in memory']) assert.equal(hardLimit(text), null, text);
  assert.equal(hardLimit(null), null);
  for (const text of ['Delete the user accounts', 'delete all backups', 'Store the GitHub token in the config', 'force-push main'])
    assert.notEqual(hardLimit(text), null, text);
  assert.equal(hardLimit({ a: 1 }), null);
});

test('the escalation question names the limit and shows the instructions, with no Choices line', () => {
  const limit = hardLimit('deploy it');
  const q = escalationQuestion(limit, { agent: 'coder-1', mode: 'work', number: 7, instructions: 'deploy it' });
  assert.match(q, /^Needs your decision \(deployment is a hard limit; /);
  assert.match(q, /coder-1 was asked to work on #7/);
  assert.match(q, /Instructions: deploy it$/);
  assert.doesNotMatch(q, /Choices/);
  assert.deepEqual(HARD_LIMIT_CHOICES, ['yes, go ahead', 'no, do not']);
  const long = escalationQuestion(limit, { agent: 'a', instructions: 'word '.repeat(300) });
  assert.match(long, /word…$/);
  assert.ok(long.length < 900);
  assert.match(escalationQuestion(limit, { agent: 'r', mode: 'review', number: 3, instructions: 'x' }), /review #3/);
});

test('the summary is one short line: agent, work or review, ticket, limit; no instructions', () => {
  const limit = hardLimit('deploy it');
  assert.equal(escalationSummary(limit, { agent: 'coder-2', mode: 'work', number: 118 }), 'Let coder-2 work on #118? (flagged: deployment)');
  assert.equal(escalationSummary(limit, { agent: 'rev-1', mode: 'review', number: 5 }), 'Let rev-1 review #5? (flagged: deployment)');
});

test('shorten cuts at a word boundary with a visible ellipsis', () => {
  assert.equal(shorten('short', 10), 'short');
  const out = shorten('alpha beta gamma delta', 14);
  assert.equal(out, 'alpha beta…');
  assert.ok(out.length <= 14);
});

test('the legacy question keeps the old text, so older requests are still recognised', () => {
  const q = legacyEscalationQuestion({ label: 'deployment' }, 'c was asked to: deploy');
  assert.match(q, /^Needs your decision \(deployment is a hard limit;/);
  assert.match(q, /Choices: yes, go ahead/);
});

test('BLOCKED choices: only one explicit, unambiguous CHOICES line is sent', () => {
  assert.deepEqual(splitBlockedChoices('Which db?\nCHOICES: sqlite | postgres'), { question: 'Which db?', choices: ['sqlite', 'postgres'] });
  const none = text => assert.deepEqual(splitBlockedChoices(text).choices, [], text);
  none('Which db? sqlite or postgres?');
  none('Which?\nCHOICES: only one');
  none('Which?\nCHOICES: a | A');
  none('Which?\nCHOICES: a | b | c | d | e | f | g');
  none('Which?\nCHOICES: a | | b');
  none('Which?\nCHOICES: a | b\nCHOICES: c | d');
  none('Which?\nCHOICES: a | ' + 'x'.repeat(61));
  assert.equal(splitBlockedChoices('Which?\nCHOICES: a | b | c | d | e | f').choices.length, 6);
  assert.match(splitBlockedChoices('Which?\nCHOICES: a').question, /CHOICES: a/);
});

test('a batch prompt is one message with numbered items, flags hard limits and carries ids only', () => {
  const prompt = needsYouBatchPrompt([{ id: 'r1', ticket_id: 't1', ticket_number: 12 }, { id: 'r2', ticket_id: 't2', ticket_number: null, hard: 'deployment' }]);
  assert.match(prompt, /2 Board "Needs you" requests/);
  assert.match(prompt, /1\. request r1 on #12/);
  assert.match(prompt, /2\. request r2 on ticket t2 \(HARD LIMIT: deployment/);
  assert.match(prompt, /ONE short message/);
  assert.match(prompt, /resolve_human_request/);
  assert.match(AGENT_HARD_LIMITS, /BLOCKED/);
});
