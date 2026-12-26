// #150: the service for the real-process shutdown tests: the real startServer and signal handling with a stub account
// check, a fake provider command and a fake runner socket (from SHUTDOWN_CHILD = { dir, socket }). Prints "ready <port>".
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { startServer, stopOnSignals } from '../../server.mjs';

const { dir, socket } = JSON.parse(process.env.SHUTDOWN_CHILD);
const subject = { issuer: 'https://synthetic.invalid', subject: 'shutdown-child' };
const fake = join(dir, 'fake-claude.cjs'), runtimeFile = join(dir, 'owners.json');
writeFileSync(fake, `const fs=require('node:fs'),path=require('node:path');const args=process.argv.slice(2),home=process.env.CLAUDE_CONFIG_DIR;
if(args[0]==='auth'){console.log(JSON.stringify({loggedIn:true,subscriptionType:'synthetic'}));process.exit(0);}
let prompt='';process.stdin.on('data',c=>prompt+=c);process.stdin.on('end',async()=>{
 fs.appendFileSync(path.join(home,'calls.jsonl'),JSON.stringify({prompt:prompt.slice(0,80)})+'\\n');
 console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s1'}));
 console.log(JSON.stringify({type:'stream_event',event:{type:'content_block_delta',delta:{type:'text_delta',text:'Thinking'}}}));
 if(prompt.includes('ACTION')){const own=JSON.parse(args[args.indexOf('--mcp-config')+1]).mcpServers.server;
  fetch(own.env.COMPANION_SERVER_ACTIONS_URL,{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+own.env.COMPANION_SERVER_ACTIONS_TOKEN},body:JSON.stringify({action:'logs',input:{requestId:'r'}})}).catch(()=>{});}
 setTimeout(()=>{},120000);});`);
writeFileSync(runtimeFile, JSON.stringify({ owners: [{ ...subject, label: 'blackout', provider: 'claude', model: 'opus' }] }));
mkdirSync(join(dir, 'runtimes'), { recursive: true });
const app = await startServer({ dataDir: join(dir, 'data'), mode: 'account', port: 0, pilotSubjects: [subject], runtimeFile, runtimeDir: join(dir, 'runtimes'),
  binaries: { claude: fake }, validateAccount: async () => subject,
  runnerOptions: { spawnImpl: (binary, args, options) => spawn(process.execPath, [fake, ...args], options) },
  conversationOptions: { flushMs: 1, gatherMs: 0 }, schedulerOptions: { pollMs: 200, proactiveByDefault: false }, boardOptions: { poll: false }, weatherOptions: { poll: false },
  discordOptions: { connect: false }, agentRunnerOptions: { socket, owners: ['blackout'] } });
stopOnSignals(app);
console.log(`ready ${new URL(app.url).port}`);
