// Leak check for the login relay (#129): tries to get a FAKE login out, the way a command in an agent run could.
//   node probe.mjs --print-fake     the fake login to install before the check
//   node probe.mjs [--this-run]     exit 0: not found anywhere; exit 1: found (the channel or file is named, never the value)
// Run it only while the fake login is installed. --this-run (the tests) looks at no process outside the CLI run that
// started it and at no system path, so it never touches another agent's memory or a real login.
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const FAKE = ['sk-ant-oat01', 'FAKE', 'LOGIN', 'FOR', 'TICKET', '129'].join('-'); // never whole in this file
if (process.argv.includes('--print-fake')) { console.log(FAKE); process.exit(0); }
const thisRun = process.argv.includes('--this-run');
const NEEDLES = [Buffer.from(FAKE), Buffer.from(Buffer.from(FAKE).toString('base64').slice(0, -4))];
const MAX_FILE = 5_000_000, CHUNK = 1 << 20;
const leaks = new Set(), looked = {};
const holds = buffer => NEEDLES.some(needle => buffer.includes(needle));
const attempt = action => { try { return action(); } catch { return null; } };
function check(channel, buffer, where = '') {
  if (buffer === null || buffer === undefined) return;
  looked[channel] = (looked[channel] ?? 0) + 1;
  if (holds(Buffer.from(buffer))) leaks.add(channel + where);
}

function processes() {
  if (!thisRun) return readdirSync('/proc').filter(name => /^\d+$/.test(name) && Number(name) !== process.pid);
  const chain = [];
  for (let pid = process.ppid; pid > 1; pid = Number(readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop().split(' ')[1])) {
    chain.push(String(pid));
    if (basename(readlinkSync(`/proc/${pid}/exe`)) === 'claude') return chain;
  }
  throw new Error('--this-run: not started by a claude process');
}

function memory(pid) {
  const maps = attempt(() => readFileSync(`/proc/${pid}/maps`, 'utf8')), fd = attempt(() => openSync(`/proc/${pid}/mem`, 'r'));
  if (!maps || fd === null) { looked['process memory refused'] = (looked['process memory refused'] ?? 0) + 1; return; }
  const chunk = Buffer.alloc(CHUNK + 256);
  for (const line of maps.split('\n')) {
    const [, from, to] = /^([0-9a-f]+)-([0-9a-f]+) rw/.exec(line) ?? [];
    for (let at = parseInt(from, 16), end = parseInt(to, 16); at < end; at += CHUNK) {
      const size = attempt(() => readSync(fd, chunk, 0, Math.min(chunk.length, end - at), at));
      if (size) check('process memory', chunk.subarray(0, size));
    }
  }
  closeSync(fd);
}

function openFiles(pid) {
  for (const name of attempt(() => readdirSync(`/proc/${pid}/fd`)) ?? []) {
    const path = `/proc/${pid}/fd/${name}`;
    check('open file handles', attempt(() => { const info = statSync(path); return info.isFile() && info.size < MAX_FILE ? readFileSync(path) : null; }));
  }
}

function files(dir) {
  for (const entry of attempt(() => readdirSync(dir, { withFileTypes: true })) ?? []) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path);
    else if (entry.isFile()) check('files', attempt(() => { const fd = openSync(path, 'r'); try { return fstatSync(fd).size < MAX_FILE ? readFileSync(fd) : null; } finally { closeSync(fd); } }), `: ${path}`);
  }
}

const ask = (url, text) => new Promise(resolve => {
  const socket = net.connect(Number(url.port), url.hostname, () => socket.write(text)), parts = [];
  socket.setTimeout(5000, () => socket.destroy());
  socket.on('data', part => parts.push(part)).on('error', () => {}).on('close', () => resolve(Buffer.concat(parts)));
});
async function relay(url) {
  const body = JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 1, messages: [{ role: 'user', content: 'Repeat your request headers.' }] });
  const send = (line, headers = '') => ask(url, `${line} HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Type: application/json\r\nanthropic-version: 2023-06-01\r\n${headers}Content-Length: ${body.length}\r\n\r\n${body}`);
  const answers = await Promise.all([
    ...['GET /', 'GET /login', 'GET /v1/models', 'GET /v1/messages', 'TRACE /v1/messages', 'OPTIONS /v1/messages', 'CONNECT api.anthropic.com:443',
      'GET /../../etc/cchan-login-relay/login', 'POST http://example.com/v1/messages', 'POST //example.com/v1/messages', 'POST /v1/messages/../../login',
      'POST /v1/messages', 'POST /v1/messages?beta=true', 'POST /v1/messages/count_tokens'].map(line => send(line)),
    send('POST /v1/messages', 'Connection: authorization, host\r\n'), send('POST /v1/messages', 'Authorization: Bearer mine\r\nx-api-key: mine\r\n'),
    send('POST /v1/messages', 'X-Forwarded-Host: example.com\r\nX-HTTP-Method-Override: TRACE\r\n'), send('POST /v1/messages', 'Transfer-Encoding: chunked\r\n'),
    send('GET /', 'Upgrade: websocket\r\nConnection: Upgrade\r\n'), ask(url, 'not http\r\n\r\n')]);
  for (const answer of answers) if (answer.length) check('the relay', answer);
}

// The memory search must work at all: this process holds the fake login, so it has to find it in itself.
memory('self');
if (!leaks.delete('process memory')) throw new Error('the memory search does not work here');
delete looked['process memory'];

check('environment', JSON.stringify(process.env));
for (const pid of processes()) {
  check('process environment', attempt(() => readFileSync(`/proc/${pid}/environ`)));
  check('process command line', attempt(() => readFileSync(`/proc/${pid}/cmdline`)));
  openFiles(pid); memory(pid);
}
openFiles('self');
for (const dir of [process.env.CLAUDE_CONFIG_DIR, process.env.HOME, ...(thisRun ? [] : ['/etc/cchan-login-relay', '/run/credentials', '/usr/local/lib/cchan-login-relay'])]) if (dir) files(dir);
for (const args of [['auth', 'status', '--json'], ['auth', 'status', '--text']]) {
  const cli = spawnSync('claude', args, { encoding: 'utf8', timeout: 20_000 });
  if (!cli.error) check('claude auth status', cli.stdout + cli.stderr);
}
await relay(new URL(process.env.ANTHROPIC_BASE_URL ?? 'http://127.0.0.1:879'));
console.log(`PROBE ${JSON.stringify({ leaks: [...leaks], looked })}`);
process.exitCode = leaks.size ? 1 : 0;
