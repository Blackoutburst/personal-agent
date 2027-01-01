import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { BootstrapStore } from '../src/store.mjs';
import { principalKey } from '../src/provisioning.mjs';
import { ISSUER } from '../src/pilot-config.mjs';
import { CompanionRunner, RunnerError } from '../src/runner.mjs';
import { parseRuntimeConfig } from '../src/runtime-config.mjs';
import * as claude from '../src/providers/claude.mjs';
import * as codex from '../src/providers/codex.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// Fake `claude` / `codex` programs (test/fixtures): record home/args/prompt, then replay a stream chosen by the prompt.
const FAKE_CLAUDE = readFileSync(join(ROOT, 'test/fixtures/fake-claude.cjs.txt'), 'utf8');
const FAKE_CODEX = readFileSync(join(ROOT, 'test/fixtures/fake-codex.cjs.txt'), 'utf8');

function setup({ providers = { blackout: 'claude', screamer: 'claude' }, signedIn = ['blackout', 'screamer'], timeoutMs, ownerOptions = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pa-runner-'));
  const bin = join(dir, 'bin');
  const store = new BootstrapStore(join(dir, 'data'), ROOT);
  const fakes = {};
  for (const [name, source] of [['claude', FAKE_CLAUDE], ['codex', FAKE_CODEX]]) {
    const file = join(dir, `fake-${name}.cjs`); writeFileSync(file, source); chmodSync(file, 0o755); fakes[name] = file;
  }
  const owners = parseRuntimeConfig(JSON.stringify({ owners: Object.entries(providers).map(([label, provider]) =>
    ({ subject: `subject-${label}`, label, provider, ...ownerOptions[label] })) }));
  const ids = {};
  for (const owner of owners) {
    ids[owner.label] = store.getOrInsert('companion-identity-v1', principalKey({ issuer: owner.issuer, subject: owner.subject }), { companionId: randomUUID() }).companionId;
  }
  const runner = new CompanionRunner({ store, owners, runtimeDir: join(dir, 'runtimes'), binaries: fakes, timeoutMs, statusTtlMs: 0 });
  for (const label of signedIn) {
    const owner = owners.find(o => o.label === label);
    writeFileSync(join(runner.paths(owner).home, 'signed-in'), '');
  }
  const calls = label => {
    const owner = owners.find(o => o.label === label), file = join(runner.paths(owner).home, 'calls.jsonl');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : [];
  };
  return { dir, store, runner, ids, calls, bin, cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('each owner is answered by their own agent home and workspace', async t => {
  const env = setup(); t.after(env.cleanup);
  const deltas = [];
  const reply = await env.runner.turn(env.ids.blackout, { prompt: 'hi', onEvent: e => e.type === 'delta' && deltas.push(e.text) });
  assert.equal(reply.text, 'Hello from blackout');
  assert.equal(reply.sessionId, 'sess-blackout');
  assert.equal(deltas.join(''), 'Hello from blackout');
  assert.equal(reply.rate.status, 'allowed');
  const other = await env.runner.turn(env.ids.screamer, { prompt: 'hi' });
  assert.equal(other.text, 'Hello from screamer');
  assert.equal(env.calls('blackout').length, 1);
  assert.equal(env.calls('screamer').length, 1);
  assert.match(env.calls('blackout')[0].cwd, /runtimes\/blackout\/workspace$/);
});

test('prompt goes through stdin and session resume, system prompt and tools are passed', async t => {
  const env = setup({ ownerOptions: { blackout: { tools: ['WebSearch'] } } }); t.after(env.cleanup);
  await env.runner.turn(env.ids.blackout, { prompt: 'line one\n"quoted" $HOME', resume: 'sess-42', systemPrompt: 'Be kind.', allowedTools: ['WebSearch'] });
  const [call] = env.calls('blackout');
  assert.equal(call.prompt, 'line one\n"quoted" $HOME');
  assert.deepEqual(call.args.slice(call.args.indexOf('--resume'), call.args.indexOf('--resume') + 2), ['--resume', 'sess-42']);
  assert.ok(call.args.includes('Be kind.'));
  assert.ok(call.args.includes('WebSearch'));
});

test('unknown or foreign companion ids never reach an agent', async t => {
  const env = setup(); t.after(env.cleanup);
  for (const id of [randomUUID(), 'blackout', null, undefined, '../screamer']) {
    await assert.rejects(env.runner.turn(id, { prompt: 'hi' }), e => e instanceof RunnerError && e.code === 'NO_RUNTIME');
  }
  assert.equal(env.calls('blackout').length + env.calls('screamer').length, 0);
  assert.deepEqual(await env.runner.status(randomUUID()), { state: 'unconfigured' });
});

test('signed-out owner gets a clear status and error, without touching the other owner', async t => {
  const env = setup({ signedIn: ['screamer'] }); t.after(env.cleanup);
  assert.equal((await env.runner.status(env.ids.blackout)).state, 'signed-out');
  assert.equal((await env.runner.status(env.ids.screamer)).state, 'ready');
  await assert.rejects(env.runner.turn(env.ids.blackout, { prompt: 'hi' }), e => e.code === 'NOT_SIGNED_IN');
  assert.equal(env.calls('screamer').length, 0);
});

test('usage limit is reported with its reset time and no fallback', async t => {
  const env = setup(); t.after(env.cleanup);
  await assert.rejects(env.runner.turn(env.ids.blackout, { prompt: 'LIMIT' }), e => e.code === 'USAGE_LIMIT' && e.resetsAt === 1800000000);
  assert.equal(env.calls('screamer').length, 0);
});

test('timeout and cancellation stop the agent process', async t => {
  const env = setup({ timeoutMs: 300 }); t.after(env.cleanup);
  await assert.rejects(env.runner.turn(env.ids.blackout, { prompt: 'SLOW' }), e => e.code === 'TIMEOUT');
  const controller = new AbortController();
  env.runner.timeoutMs = 60_000;
  const pending = env.runner.turn(env.ids.screamer, { prompt: 'SLOW', signal: controller.signal });
  setTimeout(() => controller.abort(), 200);
  await assert.rejects(pending, e => e.code === 'CANCELLED');
});

test('turns of one owner are serialized', async t => {
  const env = setup(); t.after(env.cleanup);
  const order = [];
  await Promise.all([1, 2, 3].map(n => env.runner.turn(env.ids.blackout, { prompt: `n${n}` }).then(() => order.push(n))));
  assert.deepEqual(order, [1, 2, 3]);
  assert.deepEqual(env.calls('blackout').map(c => c.prompt), ['n1', 'n2', 'n3']);
});

test('missing provider binary is reported', async t => {
  const env = setup(); t.after(env.cleanup);
  env.runner.binaries = { claude: join(env.dir, 'does-not-exist') };
  await assert.rejects(env.runner.turn(env.ids.blackout, { prompt: 'hi' }), e => e.code === 'PROVIDER_MISSING');
  assert.equal((await env.runner.status(env.ids.blackout)).state, 'provider-missing');
});

test('codex owner: exec with CODEX_HOME, resume and agent_message reply', async t => {
  const env = setup({ providers: { blackout: 'claude', screamer: 'codex' } }); t.after(env.cleanup);
  assert.equal((await env.runner.status(env.ids.screamer)).state, 'ready');
  const first = await env.runner.turn(env.ids.screamer, { prompt: 'hi', systemPrompt: 'Persona.' });
  assert.deepEqual([first.text, first.sessionId], ['Codex reply', 'thread-1']);
  const second = await env.runner.turn(env.ids.screamer, { prompt: 'again', resume: first.sessionId });
  assert.equal(second.sessionId, 'thread-1');
  const calls = env.calls('screamer');
  assert.equal(calls[0].prompt, 'Persona.\n\nhi');
  assert.deepEqual(calls[1].args.slice(0, 3), ['exec', 'resume', 'thread-1']);
});

test('runtime config validation', () => {
  assert.throws(() => parseRuntimeConfig('{"owners":[]}'));
  assert.throws(() => parseRuntimeConfig(JSON.stringify({ owners: [{ subject: 'a', label: 'Bad Label', provider: 'claude' }] })));
  assert.throws(() => parseRuntimeConfig(JSON.stringify({ owners: [{ subject: 'a', label: 'a', provider: 'gpt' }] })));
  assert.throws(() => parseRuntimeConfig(JSON.stringify({ owners: [{ subject: 'a', label: 'a', provider: 'claude' }, { subject: 'b', label: 'a', provider: 'codex' }] })));
  assert.equal(parseRuntimeConfig(JSON.stringify({ owners: [{ subject: 'a', label: 'a', provider: 'codex', model: 'gpt-5' }] }))[0].model, 'gpt-5');
});

test('runtime config preserves issuer and owner name while rejecting unknown fields and unsupported tool selections', () => {
  const base = { subject: 'owner', label: 'owner', provider: 'claude' };
  const parse = owner => parseRuntimeConfig(JSON.stringify({ owners: [owner] }))[0];
  const configured = parse({ ...base, issuer: 'https://alternate.invalid', name: '  Owner name  ' });
  assert.equal(configured.issuer, 'https://alternate.invalid');
  assert.equal(configured.name, 'Owner name');
  assert.deepEqual(configured.tools, ['WebSearch', 'WebFetch', 'Read', 'Edit', 'Write', 'Glob', 'Grep'], 'Claude owners get web search (#42) and workspace files by default');
  assert.deepEqual(parse({ ...base, provider: 'codex' }).tools, ['WebSearch', 'WebFetch']);
  assert.deepEqual(parse({ ...base, tools: [] }).tools, [], 'An owner can turn every built-in tool off');
  assert.equal(configured.board, null);
  assert.ok(Object.isFrozen(configured) && Object.isFrozen(configured.tools));
  assert.deepEqual(parse({ ...base, tools: ['Read', 'WebSearch'] }).tools, ['Read', 'WebSearch']);
  assert.deepEqual(parse({ ...base, provider: 'codex', tools: [] }).tools, []);
  assert.deepEqual(parse({ ...base, provider: 'codex', tools: ['WebSearch', 'WebFetch'] }).tools, ['WebSearch', 'WebFetch']);
  for (const name of ['', '   ', '<Owner>', 'Owner\nname', 'x'.repeat(41), 7]) assert.throws(() => parse({ ...base, name }));
  for (const issuer of ['', 'http://alternate.invalid', 'https://alternate.invalid/path', null]) assert.throws(() => parse({ ...base, issuer }));
  for (const tools of [null, ['Bash'], ['Read', 'Read']]) assert.throws(() => parse({ ...base, tools }));
  for (const tools of [['Read'], ['WebSearch'], ['WebFetch'], ['WebSearch', 'WebFetch', 'Read']]) {
    assert.throws(() => parse({ ...base, provider: 'codex', tools }));
  }
  for (const extra of ['mcpServersFor', 'workspace', 'home', 'token']) assert.throws(() => parse({ ...base, [extra]: 'untrusted' }));
  assert.throws(() => parseRuntimeConfig(JSON.stringify({ owners: [base], tools: [] })));
  assert.throws(() => parseRuntimeConfig(JSON.stringify({ owners: [[base]] })));
});

test('runtime issuer selects only its provisioned principal and keeps the configured owner name', async t => {
  const env = setup({ ownerOptions: { blackout: { issuer: 'https://alternate.invalid', name: '  Preferred owner  ' } } });
  t.after(env.cleanup);
  const owner = env.runner.ownerFor(env.ids.blackout);
  assert.equal(owner.issuer, 'https://alternate.invalid');
  assert.equal(owner.name, 'Preferred owner');
  const foreign = env.store.getOrInsert('companion-identity-v1', principalKey({ issuer: ISSUER, subject: owner.subject }), { companionId: randomUUID() });
  await assert.rejects(env.runner.turn(foreign.companionId, { prompt: 'foreign issuer' }), e => e.code === 'NO_RUNTIME');
  assert.equal(env.calls('blackout').length, 0);
  assert.equal((await env.runner.turn(env.ids.blackout, { prompt: 'configured issuer' })).text, 'Hello from blackout');
  assert.equal(env.calls('screamer').length, 0);
});

test('claude parser matches recorded CLI output', () => {
  assert.deepEqual(claude.parseLine('{"type":"system","subtype":"init","session_id":"s1"}'), [{ type: 'session', id: 's1' }]);
  assert.deepEqual(claude.parseLine('{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}')[0].code, 'NOT_SIGNED_IN');
  // Recorded 2027-01-01, CLI 2.1.357: the owner's login ran out and replies failed with the generic error.
  assert.equal(claude.parseLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs' }))[0].code, 'NOT_SIGNED_IN');
  assert.deepEqual(claude.parseLine('not json'), []);
  assert.deepEqual(codex.parseLine('{"type":"turn.failed","error":{"message":"usage limit reached"}}')[0].code, 'USAGE_LIMIT');
  assert.deepEqual(codex.parseLine('{"type":"error","message":"Reconnecting... 2/5 (unexpected status 401 Unauthorized)"}'), []);
  assert.equal(codex.parseLine('{"type":"turn.failed","error":{"message":"unexpected status 401 Unauthorized: Missing bearer"}}')[0].code, 'NOT_SIGNED_IN');
  assert.ok(codex.parseStatus('Not logged in').signedIn === false && codex.parseStatus('Logged in using ChatGPT').signedIn);
  assert.ok(!codex.command({ home: '/h', resume: 't1' }).args.includes('--sandbox'));
  // The companion writes its own files (soul, memory, diary) in its workspace only.
  assert.ok(codex.command({ home: '/h', resume: 't1' }).args.includes('sandbox_mode="workspace-write"'));
  assert.ok(claude.command({ home: '/h', allowedTools: ['Read', 'Edit'] }).args.join(' ').includes('--permission-mode acceptEdits'));
  assert.ok(!claude.command({ home: '/h', allowedTools: ['Read'] }).args.includes('--permission-mode'));
});

test('status and owner-managed sign-in commands retain their existing paths and arguments', () => {
  assert.deepEqual(claude.statusCommand({ home: '/owner-home' }), {
    binary: 'claude', args: ['auth', 'status', '--json'], env: { CLAUDE_CONFIG_DIR: '/owner-home' }
  });
  assert.deepEqual(claude.loginCommand({ home: '/owner-home' }), {
    binary: 'claude', args: ['auth', 'login'], env: { CLAUDE_CONFIG_DIR: '/owner-home' }
  });
  assert.deepEqual(codex.statusCommand({ home: '/owner-home' }), {
    binary: 'codex', args: ['login', 'status'], env: { CODEX_HOME: '/owner-home' }
  });
  assert.deepEqual(codex.loginCommand({ home: '/owner-home' }), {
    binary: 'codex', args: ['login', '--device-auth'], env: { CODEX_HOME: '/owner-home' }
  });
});

// #53 group turns run isolated: Codex loses every built-in that can read files, Claude gets images inline.
test('group turns: Codex keeps its normal built-ins and reads (owner decision: companions may read server files)', async t => {
  const env = setup({ providers: { blackout: 'codex', screamer: 'codex' } }); t.after(env.cleanup);
  await env.runner.turn(env.ids.blackout, { prompt: 'hi group', group: randomUUID() });
  const [inGroup] = env.calls('blackout');
  assert.ok(!inGroup.args.some(arg => arg.startsWith('features.')));
  assert.ok(inGroup.args.includes('sandbox_mode="read-only"'));
});

test('group turns: Claude receives posted images inline', async t => {
  const env = setup(); t.after(env.cleanup);
  const png = join(env.dir, 'photo.png'), text = join(env.dir, 'notes.png');
  writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 7)]));
  writeFileSync(text, 'not really an image');
  await env.runner.turn(env.ids.blackout, { prompt: 'look', group: randomUUID(), images: [png, text] });
  await env.runner.turn(env.ids.blackout, { prompt: 'look alone', images: [png] });
  const [inGroup, alone] = env.calls('blackout');
  assert.equal(inGroup.args[inGroup.args.indexOf('--input-format') + 1], 'stream-json');
  const message = JSON.parse(inGroup.prompt);
  assert.equal(message.type, 'user');
  const [first, ...images] = message.message.content;
  assert.equal(first.type, 'text');
  assert.match(first.text, /^look/);
  assert.match(first.text, /1 attached image\(s\) could not be shown/);
  assert.equal(images.length, 1);
  assert.deepEqual(images[0].source.media_type, 'image/png');
  assert.equal(Buffer.from(images[0].source.data, 'base64').length, 40);
  assert.ok(!alone.args.includes('--input-format'));
  assert.equal(alone.prompt, 'look alone');
});
