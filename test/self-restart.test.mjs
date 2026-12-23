// The companion's side of its own restart (#122, docs/SELF-RESTART.md): the confirmation turn through the real server, the real
// tool process and a fake provider; held messages; the owner's one message; and both halves together with the real guard
// program and a fake systemctl. Every wait is for an event; nothing real is restarted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../server.mjs';
import { SelfRestart, endText, failureCode } from '../src/self-restart.mjs';
import { ServerActions } from '../src/server-actions.mjs';
import { serverActionOperation } from '../src/agent-runner-client.mjs';
import { DiscordBridge } from '../src/discord.mjs';

const ID = '0f8fad5b-d9cb-469f-a165-70867728950e', CODE = 'c'.repeat(32), ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = t => { const dir = realpathSync(mkdtempSync(join(tmpdir(), 'self-restart-app-'))); t.after(() => rmSync(dir, { recursive: true, force: true })); return dir; };
// Waits for an event, as long as it takes; the test runner's own limit is the only clock.
const until = async check => { for (;;) { const value = await check(); if (value) return value; await new Promise(r => setTimeout(r, 10)); } };

function share(dir) {
  mkdirSync(dir, { recursive: true });
  return { put: (name, value) => writeFileSync(join(dir, name), JSON.stringify(value)), get: name => { try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return null; } } };
}
// A SelfRestart without a server: tick() by hand, and its effects in a list.
function part(t, { turn = async () => {}, ...options } = {}) {
  const dir = join(tmp(t), 'self-restart'), files = share(dir), seen = [], kept = new Map();
  const store = { get: (space, key) => kept.get(key) ?? null, put: (space, key, value) => kept.set(key, value) };
  const conversations = { hold: () => seen.push('hold'), release: () => seen.push('release'), notice: (id, text) => seen.push(text) };
  const make = () => { const one = new SelfRestart({ dir, conversations, store, turn, owner: () => 'me', pollMs: 3_600_000, retryMs: 0, ...options }); t.after(() => one.close()); return one; };
  return { files, seen, make };
}

test('the old process holds messages while armed and never confirms; a called-off restart lets them run and says why', t => {
  let turns = 0; const { files, seen, make } = part(t, { turn: async () => { turns++; } }), app = make();
  files.put('wake.json', { id: ID, code: CODE }); files.put('status.json', { id: ID, state: 'armed', at: 1 });
  app.watch(ID); app.tick(); files.put('status.json', { id: ID, state: 'restarting', at: 2 }); app.tick();
  assert.equal(turns, 0); assert.deepEqual(seen, ['hold']);
  files.put('status.json', { id: ID, state: 'refused', reason: 'TURN_RUNNING', at: 3 }); app.tick(); app.tick();
  assert.equal(seen.length, 3); assert.match(seen[1], /^I did not restart\./); assert.equal(seen[2], 'release');
});

test('the owner is told once, also over later starts; every ending has its own words', t => {
  const { files, seen, make } = part(t); make().start(); assert.deepEqual(seen, []);
  files.put('status.json', { id: ID, state: 'rolled_back', reason: 'USAGE_LIMIT', at: 5 }); make().start(); make().start();
  assert.equal(seen.length, 1); assert.match(seen[0], /last working state is back.*usage limit.*not proven wrong/);
  files.put('status.json', { id: ID, state: 'rolled_back', reason: 'BY_HAND', at: 6 }); make().start(); assert.match(seen[1], /by hand/);
  assert.match(endText({ state: 'confirmed' }), /I work/); assert.match(endText({ state: 'rolled_back', reason: 'NOT_SIGNED_IN' }), /sign me in/);
  assert.match(endText({ state: 'rolled_back', reason: 'constructor' }), /did not answer/); assert.match(endText({ state: 'rollback_failed', reason: 'NO_ANSWER' }), /journalctl/);
});

test('the end came while no companion ran: the next start also reads what was missed, once', async t => {
  const after = [], { files, seen, make } = part(t, { after: status => { after.push(status.downSince); } });
  files.put('status.json', { id: ID, state: 'rollback_failed', reason: 'NO_ANSWER', downSince: 77, at: 5 });
  make().start(); assert.equal(seen.length, 1); assert.deepEqual(after, [], 'not before the rest of the start'); await new Promise(setImmediate); assert.deepEqual(after, [77]);
  make().start(); await new Promise(setImmediate); assert.deepEqual(after, [77]); assert.equal(seen.length, 1);
});

test('a guard that is gone does not hold messages forever', t => {
  let clock = 0; const { files, seen, make } = part(t, { now: () => clock }), app = make();
  files.put('status.json', { id: ID, state: 'armed', at: 1 }); app.start(); clock = 14 * 60_000; app.tick(); assert.deepEqual(seen, ['hold']);
  clock = 15 * 60_000; app.tick(); app.tick(); assert.deepEqual(seen, ['hold', 'release']);
  files.put('status.json', { id: ID, state: 'rolled_back', reason: 'NO_ANSWER', at: 2 }); clock = 90 * 60_000; app.tick(); assert.match(seen[2], /last working state is back/, 'a late result is still told');
});

test('a failed confirmation turn is reported and tried again; limits and outages are told apart', async t => {
  const errors = [{ code: 'PROVIDER_ERROR', detail: 'API Error: 529 overloaded_error' }, { code: 'USAGE_LIMIT' }, { code: 'NOT_SIGNED_IN' }, { code: 'PROVIDER_ERROR', detail: 'model: no-such-model not found' }, null], reports = [];
  const { files, make } = part(t, { turn: async (id, { signal }) => { const report = files.get('report.json'); if (report) reports.push(report.code); if (turns === errors.length) return new Promise(done => signal.addEventListener('abort', done)); const error = errors[turns++]; if (error) throw error; } });
  let turns = 0; const app = make();
  files.put('wake.json', { id: ID, code: CODE }); files.put('status.json', { id: ID, state: 'waiting', at: 1 }); app.start();
  await until(() => reports.length === 5);
  assert.deepEqual(reports, ['PROVIDER_DOWN', 'USAGE_LIMIT', 'NOT_SIGNED_IN', 'TURN_FAILED', 'NOT_CALLED']);
  assert.equal(failureCode(new Error('x')), 'TURN_FAILED'); await app.close();
});

const FAKE = `const fs=require('node:fs'),path=require('node:path'),{spawn}=require('node:child_process');const args=process.argv.slice(2),home=process.env.CLAUDE_CONFIG_DIR;
if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:true,subscriptionType:'synthetic'}));process.exit(0);}
let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',async()=>{
 const server=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.restart,answers=[];
 if(server){const child=spawn(server.command,server.args,{env:{...process.env,...server.env},stdio:['pipe','pipe','inherit']});let text='';
  const say=(id,method,params)=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\\n');
  const next=()=>new Promise(done=>{const look=()=>{const at=text.indexOf('\\n');if(at<0)return child.stdout.once('data',c=>{text+=c;look();});const line=text.slice(0,at);text=text.slice(at+1);done(JSON.parse(line));};look();});
  say(1,'initialize',{});await next();say(2,'tools/list');answers.push((await next()).result.tools.map(x=>x.name).join());
  const code=/code: (\\S+)/.exec(prompt)[1];
  for(const value of ['wrong',code]){say(3,'tools/call',{name:'confirm_restart',arguments:{code:value}});answers.push((await next()).result.content[0].text);}
  child.stdin.end();}
 const own=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.server;
 if(prompt.startsWith('restart yourself')){const r=await fetch(own.env.COMPANION_SERVER_ACTIONS_URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+own.env.COMPANION_SERVER_ACTIONS_TOKEN},body:JSON.stringify({action:'restartCompanion',input:{requestId:'r'}})});answers.push(r.status);}
 fs.appendFileSync(path.join(home,'calls.jsonl'),JSON.stringify({args,prompt,answers,env:server&&server.env})+'\\n');
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s1'}));console.log(JSON.stringify({type:'result',is_error:false,result:'ok',session_id:'s1'}));
});`;

test('through the real server: the confirmation comes first, by the tool only; then the waiting message and one notice', async t => {
  const dir = tmp(t), fake = join(dir, 'fake.cjs'), runtimeFile = join(dir, 'owners.json'), subject = { issuer: 'https://synthetic.invalid', subject: 's' };
  writeFileSync(fake, FAKE); writeFileSync(runtimeFile, JSON.stringify({ owners: [{ ...subject, label: 'blackout', provider: 'claude', model: 'opus' }] }));
  const records = [], client = { call: async (method, path, body) => { if (path === '/server-actions') records.push(body); return { status: 200, body: { record: { id: ID, requestId: 'r', action: 'restartCompanion', state: 'running', result: { state: 'started' } } } }; } };
  const start = () => startServer({ dataDir: join(dir, 'data'), mode: 'account', port: 0, pilotSubjects: [subject], runtimeFile, runtimeDir: join(dir, 'runtimes'), binaries: { claude: fake }, validateAccount: async () => subject,
    runnerOptions: { spawnImpl: (binary, args, options) => spawn(process.execPath, [fake, ...args], options) }, conversationOptions: { flushMs: 1 }, schedulerOptions: { pollMs: 3_600_000, proactiveByDefault: false }, boardOptions: { poll: false }, weatherOptions: { poll: false },
    discordOptions: { connect: false }, agentRunnerOptions: { client, owners: ['blackout'], poll: false }, selfRestartOptions: { pollMs: 10, retryMs: 3_600_000 } });
  let app = await start(); t.after(() => app.close());
  const post = async (path, body, headers = {}) => { const r = await fetch(app.url + path, { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json', Cookie: `__Secure-blackout_session=${'A'.repeat(43)}`, ...headers }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  await post('/api/session', {}); assert.equal((await post('/api/companion', { action: 'setProfile', profile: { name: 'C', character: 'pip', color: 'mint', timezone: 'UTC' } })).status, 200);
  const threadId = (await post('/api/conversation', { action: 'createThread', requestId: 't1', title: 'x' })).body.thread.id;
  const files = share(join(dir, 'data', 'self-restart')), log = join(dir, 'runtimes', 'blackout', 'claude-home', 'calls.jsonl');
  const calls = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];

  // The old process: armed. A message is stored and waits, and the process ends with it still waiting.
  files.put('status.json', { id: ID, state: 'armed', at: 1 }); app.selfRestart.watch(ID);
  assert.equal((await post('/api/conversation', { action: 'submit', requestId: 'm1', threadId, text: 'sent during the restart' })).status, 200);
  const state = () => app.store.db.prepare("SELECT state FROM conv_turns WHERE request_id='m1'").get().state;
  await app.close(); app = null; assert.equal(calls().length, 0);

  // The new process: the message still waits, and the guard here answers like the real one.
  files.put('wake.json', { id: ID, code: CODE }); files.put('status.json', { id: ID, state: 'waiting', at: 2 });
  app = await start(); assert.equal(state(), 'queued');
  const outside = await post('/internal/self-restart', { code: CODE }, { Authorization: 'Bearer ' + 'a'.repeat(64) });
  assert.equal(outside.status, 401, 'the right code without the turn\'s token does nothing'); assert.equal((await post('/internal/self-restart', { code: CODE })).status, 401);
  const wrong = await until(() => files.get('confirm.json')); assert.equal(wrong.code, 'wrong'); assert.equal(wrong.id, ID);
  files.put('status.json', { id: ID, state: 'waiting', at: 3, attempt: { id: wrong.attempt, ok: false } });
  const right = await until(() => { const value = files.get('confirm.json'); return value.attempt !== wrong.attempt && value; }); assert.equal(right.code, CODE);
  assert.equal(state(), 'queued', 'nothing else ran before the confirmation');
  files.put('status.json', { id: ID, state: 'confirming', at: 4, attempt: { id: right.attempt, ok: true } });
  const turn = await until(() => calls()[0]);
  assert.deepEqual(turn.answers, ['confirm_restart', 'WRONG_CODE: That is not the code of this restart.', 'Confirmed.']);
  assert.ok(turn.args.includes('opus'), 'her normal model'); assert.ok(turn.args.join(' ').includes('mcp__restart__confirm_restart'));
  files.put('status.json', { id: ID, state: 'confirmed', at: 5 });
  await until(() => state() === 'complete'); await app.conversations.idle();
  assert.equal((await post('/internal/self-restart', { code: CODE }, { Authorization: 'Bearer ' + turn.env.COMPANION_SELF_RESTART_TOKEN })).status, 401, 'the token ended with the turn');
  assert.equal(calls().length, 2); assert.match(calls()[1].prompt, /^sent during the restart/); assert.ok(!calls()[1].args.join(' ').includes('confirm_restart'));
  assert.equal(app.store.db.prepare("SELECT count(*) AS n FROM conv_messages WHERE text LIKE 'I restarted and checked%'").get().n, 1);
  assert.equal(app.store.db.prepare('SELECT count(*) AS n FROM conv_messages WHERE text LIKE ?').get(`%${CODE}%`).n, 0);

  // The request itself, from her own turn through the server: from then on this process holds new messages, until the end.
  const before = records.length, submit = (requestId, text) => post('/api/conversation', { action: 'submit', requestId, threadId, text });
  const stateOf = id => app.store.db.prepare('SELECT state FROM conv_turns WHERE request_id=?').get(id).state;
  files.put('status.json', { id: ID, state: 'armed', at: 6 });
  let holds = 0; const hold = app.conversations.hold; app.conversations.hold = function () { holds++; return hold.call(this); };
  await submit('m2', 'restart yourself'); await until(() => stateOf('m2') === 'complete');
  assert.deepEqual(calls().at(-1).answers, [200]); assert.equal(records.length, before + 1); assert.equal(records.at(-1).action, 'restartCompanion');
  assert.equal(holds, 1, 'the request alone starts the hold');
  await submit('m3', 'sent after the request'); assert.equal(stateOf('m3'), 'queued'); assert.equal(calls().length, 3);
  files.put('status.json', { id: ID, state: 'refused', reason: 'TURN_RUNNING', at: 7 }); await until(() => stateOf('m3') === 'complete');
});

test('both halves: the real guard program, a fake systemctl, and the companion part confirm, or go back by hand', async t => {
  for (const good of [true, false]) {
    const dir = tmp(t), sha = 'a'.repeat(40), path = (...names) => join(dir, ...names), data = path('data');
    for (const name of ['data', 'units', 'state', `release/releases/${sha}`]) mkdirSync(path(name), { recursive: true });
    symlinkSync(`releases/${sha}`, path('release', 'current')); writeFileSync(path('release', 'releases', sha, 'server.mjs'), ''); writeFileSync(path('units', 'personal-agent-account.service'), 'unit');
    writeFileSync(path('owners.json'), 'working'); writeFileSync(path('boot'), 'b1'); writeFileSync(path('run'), '1');
    // The service "started" far in the future of every file, so the files on disk count as the working ones.
    writeFileSync(path('systemctl'), `#!/bin/sh\ncd ${dir}\ncase "$1 $2" in "restart --no-block") ;; show*) printf 'ActiveState=active\\nInvocationID=run%s\\nExecMainStartTimestampMonotonic=9000000000000000\\n' "$(cat run)";; restart*) echo x >> run;; esac\n`); chmodSync(path('systemctl'), 0o755);
    const conf = { owner: userInfo().username, root: path('state'), release_root: path('release'), data, files: [path('owners.json')], units: path('units'), systemctl: path('systemctl'), boot_id: path('boot'), health: 'http://127.0.0.1:1/', health_wait: 0, stay: 0.1, poll: 0.02 };
    let child; const guard = (...args) => new Promise(done => { child = spawn(join(ROOT, 'ops', 'server-actions', 'cchan-companion-restart'), args, { env: { PATH: '/usr/bin:/bin', CCHAN_RESTART_TEST: JSON.stringify(conf) }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = ''; child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { err += c; }); child.on('close', status => done({ status, out, err })); });
    const armed = await guard('arm', '600', ID); assert.equal(armed.status, 0, armed.out + armed.err);
    writeFileSync(path('owners.json'), 'edited');
    const seen = [], kept = {}, code = share(join(data, 'self-restart')).get('wake.json').code;
    const app = new SelfRestart({ dir: join(data, 'self-restart'), pollMs: 10, retryMs: 3_600_000, owner: () => 'me', store: { get: () => kept.told, put: (a, b, value) => { kept.told = value; } },
      conversations: { hold: () => seen.push('hold'), release: () => seen.push('release'), notice: (id, text) => seen.push(text) },
      turn: async (id, { token, prompt }) => { assert.ok(prompt.includes(code)); seen.push((await app.confirm(token, { code: good ? code : 'wrong' })).status); } });
    app.start(); const driven = guard('drive');
    if (good) {
      const result = await driven; assert.equal(result.status, 0, result.err); assert.ok(!result.err.includes(code)); await until(() => seen.includes('release'));
      assert.deepEqual(seen, ['hold', 200, 'I restarted and checked myself: I work.', 'release']); assert.equal(readFileSync(path('owners.json'), 'utf8'), 'edited');
    } else {
      await until(() => seen.includes(409)); assert.equal(share(join(data, 'self-restart')).get('status.json').state, 'waiting', 'a wrong code ends nothing');
      child.kill('SIGKILL'); await driven; // what the real systemctl does to the countdown's unit
      const byHand = await guard('restore'); assert.deepEqual(JSON.parse(byHand.out), { ok: false, state: 'rollback_failed' }, 'nothing answers the health check here');
      await until(() => seen.includes('release')); assert.match(seen[2], /by hand/); assert.equal(readFileSync(path('owners.json'), 'utf8'), 'working'); assert.equal(readFileSync(path('run'), 'utf8'), '1x\nx\n');
    }
    await app.close();
  }
});

test('a failed rollback, then a restore by hand: one message to the owner, and what was written on Discord in the whole outage is read', async t => {
  for (const early of [true, false]) { // the companion comes up before or after the restore ended
    const dir = tmp(t), sha = 'a'.repeat(40), path = (...names) => join(dir, ...names), folder = path('data', 'self-restart');
    for (const name of ['data', 'units', 'state', `release/releases/${sha}`]) mkdirSync(path(name), { recursive: true });
    symlinkSync(`releases/${sha}`, path('release', 'current')); writeFileSync(path('release', 'releases', sha, 'server.mjs'), ''); writeFileSync(path('units', 'personal-agent-account.service'), 'unit');
    writeFileSync(path('owners.json'), 'working'); writeFileSync(path('boot'), 'b1'); writeFileSync(path('run'), '1');
    // Every restart fails until the file `repaired` is there; the health check answers once `up` is there.
    writeFileSync(path('systemctl'), `#!/bin/sh\ncd ${dir}\ncase "$1 $2" in "restart --no-block") ;; show*) printf 'ActiveState=active\\nInvocationID=run%s\\nExecMainStartTimestampMonotonic=9000000000000000\\n' "$(cat run)";; restart*) [ -e repaired ] || exit 1; echo x >> run;; esac\n`); chmodSync(path('systemctl'), 0o755);
    const web = createServer((req, res) => res.writeHead(existsSync(path('up')) ? 200 : 503).end(JSON.stringify({ service: { mode: 'account' }, storage: { state: 'ready' } })));
    await new Promise(done => web.listen(0, '127.0.0.1', done)); t.after(() => web.close());
    const conf = { owner: userInfo().username, root: path('state'), release_root: path('release'), data: path('data'), files: [path('owners.json')], units: path('units'), systemctl: path('systemctl'), boot_id: path('boot'), health: `http://127.0.0.1:${web.address().port}/`, poll: 0.02 };
    const guard = (...args) => new Promise(done => { const child = spawn(join(ROOT, 'ops', 'server-actions', 'cchan-companion-restart'), args, { env: { PATH: '/usr/bin:/bin', CCHAN_RESTART_TEST: JSON.stringify(conf) }, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = ''; child.stdout.on('data', c => { out += c; }); child.on('close', () => done(out)); });
    const status = () => share(folder).get('status.json');
    assert.equal(JSON.parse(await guard('arm', '180', ID)).ok, true); await guard('drive'); const failed = status(); assert.equal(failed.state, 'rollback_failed'); assert.ok(failed.downSince);

    const link = { companion_id: 'me', token: 'T', user_id: '100001', channel_id: '200001', problem: null }, seen = [], said = [], asked = [], kept = {};
    const bridge = new DiscordBridge({ links: { all: () => [link], get: () => link }, files: { asr: null }, log: text => assert.fail(text), conversations: { taken: () => false, ongoingThread: () => 'th', handle: async (id, op) => { said.push(op.text); } },
      fetchImpl: async url => { asked.push(String(url)); return new Response(JSON.stringify(/messages\?/.test(url) ? [{ id: '300002', author: { id: '100001' }, content: 'sent during the outage' }] : {}), { status: 200 }); } }); t.after(() => bridge.stop());
    let caught = 0; const make = () => { const app = new SelfRestart({ dir: folder, pollMs: 10, owner: () => 'me', store: { get: () => kept.told, put: (a, b, value) => { kept.told = value; } }, turn: () => assert.fail('nothing to confirm'),
      conversations: { hold: () => {}, release: () => {}, notice: (id, text) => seen.push(text) }, after: async ({ downSince }) => { await bridge.catchUp(downSince * 1000 - 5000); caught++; } }); t.after(() => app.close()); app.start(); return app; };
    writeFileSync(path('repaired'), ''); const restored = guard('restore');
    await until(() => status().state === 'checking'); if (early) make();
    writeFileSync(path('up'), ''); assert.deepEqual(JSON.parse(await restored), { ok: true, state: 'rolled_back' });
    if (!early) make();
    await until(() => caught); bridge.settled({ companionId: 'me', requestId: 'discord-300002', state: 'cancelled' });
    assert.equal(status().downSince, failed.downSince); assert.deepEqual(said, ['sent during the outage']);
    assert.equal(/after=(\d+)/.exec(asked[0])[1], String(BigInt(Math.floor(failed.downSince * 1000 - 5000) - 1420070400000) << 22n), 'from the start of the outage');
    assert.equal(seen.length, 1); assert.match(seen[0], /last working state is back.*by hand/); make(); assert.equal(seen.length, 1);

    // Restored once more while the companion works: only the seconds of that restart are read again.
    const before = Date.now() / 1000; await guard('restore'); assert.ok(status().downSince >= before);
    writeFileSync(path('state', 'state.json'), JSON.stringify(failed)); await guard('restore'); assert.ok(status().downSince >= before, 'it came up by itself after the failed rollback and has read them');
  }
});

test('the runner: seconds and id go to the helper; the end of the countdown is the result, also for a restarted runner', async t => {
  const dir = tmp(t), helper = join(dir, 'helper'); writeFileSync(helper, '');
  const file = join(dir, 'actions.json'), files = share(dir), asked = [];
  const make = () => { const one = new ServerActions({ runner: { busy: () => true, hold: () => assert.fail('agents go on') }, file, changeFile: join(dir, 'change.json'), restartFile: join(dir, 'status.json'), helper, offFile: join(dir, 'off'), pollMs: 5,
    start: async (verb, value) => { asked.push([verb, value]); return { ok: true, stdout: '{"ok": true, "state": "started"}' }; } }); t.after(() => one.close()); return one; };
  const actions = make(), { record } = await actions.run('restartCompanion', { requestId: 'a' });
  await until(() => record.result); assert.deepEqual(asked, [['restart-companion', `180\n${record.id}`]]); assert.equal(record.state, 'running');
  const call = async (method, path, body) => ({ status: 200, body: { record: actions.get('a') } });
  assert.equal((await serverActionOperation({ call }, { current: () => true }, { action: 'restartCompanion', input: { requestId: 'a' } }, { sleep: () => assert.fail('the turn has to end for the restart') })).body.record.state, 'running');
  await assert.rejects(actions.run('restartCompanion', { requestId: 'b' }), { code: 'BUSY' });
  for (const confirmSeconds of [59, 601, 90.5, '180', null]) await assert.rejects(actions.run('restartCompanion', { requestId: 'c', confirmSeconds }), { code: 'INVALID' });
  actions.close(); const next = make(); next.recover();
  files.put('status.json', { id: record.id, state: 'rolled_back', reason: 'NO_ANSWER' }); await until(() => next.get('a').state !== 'running');
  assert.deepEqual([next.get('a').state, next.get('a').code], ['failed', 'NO_ANSWER']); assert.match(next.get('a').message, /last working state is back/);
  const { record: second } = await next.run('restartCompanion', { requestId: 'd', confirmSeconds: 300 }); await until(() => second.result); assert.equal(asked.at(-1)[1], `300\n${second.id}`);
  files.put('status.json', { id: second.id, state: 'confirmed', reason: null }); await until(() => second.state === 'done');
});

test('Discord: what the owner wrote while no process was connected is read once, oldest first', async () => {
  const link = { companion_id: 'me', token: 'T', user_id: '100001', channel_id: '200001', problem: null }, said = [], asked = [], known = new Set(['discord-300001']);
  const message = (id, author, content) => ({ id, author: { id: author }, content });
  const conversations = { taken: (id, request) => known.has(request), ongoingThread: () => 'th', handle: async (id, op) => { said.push(op.text); known.add(op.requestId); } };
  const bridge = new DiscordBridge({ links: { all: () => [link], get: () => link }, conversations, files: { asr: null }, log: text => assert.fail(text),
    fetchImpl: async url => { asked.push(String(url)); return new Response(JSON.stringify(/messages\?/.test(url) ? [message('300003', '100001', 'second'), message('300002', '100001', 'first'), message('300004', '999999', 'someone else'), message('300001', '100001', 'known')] : {}), { status: 200 }); } });
  const since = Date.UTC(2026, 11, 23); await bridge.catchUp(since); await bridge.catchUp(since); bridge.stop();
  for (const id of ['300002', '300003']) bridge.settled({ companionId: 'me', requestId: 'discord-' + id, state: 'cancelled' }); // ends the typing signal
  assert.deepEqual(said, ['first', 'second']); assert.match(asked[0], new RegExp(`/channels/200001/messages\\?after=${(BigInt(since - 1420070400000) << 22n)}&limit=100$`));
});
