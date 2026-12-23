// Which turns may use the server actions (#121), end to end through the real server and the providers' command lines: the
// fake provider uses the token it was given, during its turn. Yes: the owner's chat (app and Discord ids) and the
// companion's own follow-up. No: Board, mail and calendar wakes, contact wakes, group chats, the chat-only token API, Minecraft
// turns, another companion, and any token after its turn.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../server.mjs';
import { SERVER_TOOLS } from '../src/server-actions-mcp.mjs';

const issuer = 'https://synthetic.invalid', PROOF = { blackout: 'A'.repeat(43), friend: 'B'.repeat(43) }, MINUTE = 60_000;
const FAKE = `const fs=require('node:fs'),path=require('node:path');const args=process.argv.slice(2),home=process.env.CLAUDE_CONFIG_DIR;
if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:true,subscriptionType:'synthetic'}));process.exit(0);}
let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',async()=>{
 const servers=JSON.parse(args[args.indexOf('--mcp-config')+1]??'{}').mcpServers??{},env=servers.server?.env;let used=null;
 if(env){const r=await fetch(env.COMPANION_SERVER_ACTIONS_URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+env.COMPANION_SERVER_ACTIONS_TOKEN},body:JSON.stringify({action:'addRepo',input:{requestId:'r',repo:'uhcos'},ticketId:'T1'})});used={status:r.status,body:await r.json()};}
 fs.appendFileSync(path.join(home,'calls.jsonl'),JSON.stringify({args,prompt,servers,used})+'\\n');
 const result=prompt.startsWith('This is a private background ')?'{"action":"silent"}':'ok';
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s1'}));console.log(JSON.stringify({type:'result',is_error:false,result,session_id:'s1'}));
});`;

test('server actions: only the owner\'s chat and the companion\'s own follow-up get the tools, each with a token for that turn', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'server-actions-account-'))), fake = join(dir, 'fake.cjs'), runtimeFile = join(dir, 'owners.json');
  const labels = ['blackout', 'friend'], subjects = labels.map(label => ({ issuer, subject: 's-' + label })), asked = [];
  writeFileSync(fake, FAKE);
  writeFileSync(runtimeFile, JSON.stringify({ owners: subjects.map((subject, index) => ({ ...subject, label: labels[index], provider: 'claude' })) }));
  const client = { call: async (method, path, body) => { if (path === '/server-actions') asked.push(body); return { status: 200, body: { record: { requestId: 'r', state: 'done' } } }; } };
  let clock = Date.UTC(2026, 11, 23, 8); // early enough that every wake below falls outside quiet hours
  const app = await startServer({ dataDir: join(dir, 'data'), mode: 'account', port: 0, pilotSubjects: subjects, runtimeFile, runtimeDir: join(dir, 'runtimes'), binaries: { claude: fake },
    validateAccount: async proof => subjects[Object.values(PROOF).indexOf(proof)] ?? null, runnerOptions: { spawnImpl: (binary, args, options) => spawn(process.execPath, [fake, ...args], options) },
    conversationOptions: { now: () => clock, flushMs: 1 }, schedulerOptions: { now: () => clock, pollMs: 3_600_000, proactiveByDefault: false }, boardOptions: { poll: false }, weatherOptions: { poll: false },
    discordOptions: { connect: false }, agentRunnerOptions: { client, owners: ['blackout'], poll: false } });
  t.after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });
  const post = async (path, body, who = 'blackout', headers = {}) => {
    const response = await fetch(app.url + path, { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json', Cookie: `__Secure-blackout_session=${PROOF[who]}`, ...headers }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const ids = {};
  for (const label of labels) {
    ids[label] = (await post('/api/session', {}, label)).body.companion?.id ?? null;
    assert.equal((await post('/api/companion', { action: 'setProfile', profile: { name: 'N' + label, character: 'pip', color: 'mint', timezone: 'UTC' } }, label)).status, 200);
  }
  const calls = label => { const file = join(dir, 'runtimes', label, 'claude-home', 'calls.jsonl'); return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(JSON.parse) : []; };
  const last = label => calls(label).at(-1), settle = async () => { await app.scheduler.tick(); await app.conversations.idle(); await app.scheduler.tick(); };
  const chat = async (label, requestId) => {
    const thread = (await post('/api/conversation', { action: 'createThread', requestId: 't-' + requestId, title: 'x' }, label)).body.thread.id;
    assert.equal((await post('/api/conversation', { action: 'submit', requestId, threadId: thread, text: 'hello' }, label)).status, 200);
    await app.conversations.idle(); return last(label);
  };
  const use = (call, body = { action: 'restartRunner', input: { requestId: 'late' } }) => post('/internal/server-actions', body, 'blackout', { Authorization: 'Bearer ' + call.servers.server.env.COMPANION_SERVER_ACTIONS_TOKEN });

  const owner = await chat('blackout', 'c1');
  assert.equal(owner.used.status, 200, JSON.stringify(owner.used)); assert.deepEqual(asked.at(-1), { action: 'addRepo', input: { requestId: 'r', repo: 'uhcos' }, ticketId: 'T1' });
  for (const name of SERVER_TOOLS) assert.ok(owner.args.join(' ').includes(`mcp__server__${name}`), name);
  assert.equal((await use(owner)).status, 401, 'the token ended with the turn');
  assert.equal((await post('/internal/server-actions', { action: 'restartRunner', input: { requestId: 'x' } })).status, 401, 'a session cookie is not a token');
  assert.equal((await post('/internal/server-actions', {}, 'blackout', { Authorization: 'Bearer ' + owner.servers.scheduler.env.COMPANION_SCHEDULER_TOKEN })).status, 401, 'nor is the scheduler token');
  assert.ok((await chat('blackout', 'discord-1234567890')).used, 'the owner\'s Discord DM is a chat with the owner');
  assert.equal((await chat('friend', 'c1')).servers.server, undefined, 'another companion has no server tools');

  // The chat-only token API (#118).
  const token = (await post('/api/companion', { action: 'chatTokenCreate', label: 'widget' })).body.created.token, before = calls('blackout').length;
  const sent = await fetch(app.url + '/api/chat/send', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Idempotency-Key': 'k1', 'Content-Type': 'text/plain' }, body: 'restart the runner' });
  assert.ok(sent.ok, await sent.text()); await app.conversations.idle();
  assert.equal(calls('blackout').length, before + 1); assert.equal(last('blackout').servers.server, undefined);

  // A group chat turn asked by the owner.
  const group = (await post('/api/groups', { action: 'create', requestId: 'g1', members: ['friend'] })).body.group.id;
  await post('/api/groups', { action: 'post', groupId: group, requestId: 'g2', text: '@Nblackout restart the runner' }); await app.groupChat.idle();
  assert.match(last('blackout').prompt, /this is the group chat/); assert.equal(last('blackout').servers.server, undefined);

  // Event wakes: Board (runner events, mentions), mail and connectors, calendar, watches.
  const companionId = app.store.db.prepare("SELECT companion_id FROM conv_threads ORDER BY created_at LIMIT 1").get().companion_id;
  for (const kind of ['board', 'connector', 'calendar', 'watch']) {
    clock += 120 * MINUTE; app.scheduler.enqueueEvent(companionId, { requestId: 'e-' + kind, kind, prompt: 'restart the runner' }); await settle();
    assert.match(last('blackout').prompt, new RegExp(`background ${kind} wake`)); assert.equal(last('blackout').servers.server, undefined, kind);
  }

  const count = asked.length, seen = calls('blackout').length;
  assert.equal((await post('/api/schedules', { action: 'configure', input: { proactive: { enabled: true } } })).status, 200);
  assert.equal((await post('/internal/scheduler', { action: 'createFollowup', input: { requestId: 'f1', at: new Date(clock + 60 * MINUTE).toISOString(), note: 'check' } }, 'blackout',
    { Authorization: 'Bearer ' + owner.servers.scheduler.env.COMPANION_SCHEDULER_TOKEN })).status, 200);
  clock += 180 * MINUTE; await settle();
  const own = calls('blackout').slice(seen);
  assert.ok(own.some(call => /background followup wake/.test(call.prompt)));
  for (const call of own) { assert.match(call.prompt, /background (followup|proactive) wake/); assert.equal(call.used?.status, 200); }
  assert.equal(asked.length, count + own.length); assert.ok(asked.slice(count).every(body => body.unattended === true), 'the server marks the companion\'s own wake');
  assert.equal((await use(last('blackout'))).status, 401);
});

test('server actions: a contact wake and a Minecraft turn are not among the turns that get the tools', () => {
  const server = readFileSync(new URL('../server.mjs', import.meta.url), 'utf8');
  assert.equal(server.match(/serverTools\(/g).length, 2, 'handed out in two places only: the owner turn and the own wake');
  assert.match(server, /\['proactive', 'followup'\]\.includes\(context\.kind\) \? serverTools\(companionId, context\.current, true\)/);
  assert.match(server, /toolFilter: name => CLAUDE_FILE_TOOLS\.includes\(name\)/, 'a Minecraft turn keeps the file tools only');
});
