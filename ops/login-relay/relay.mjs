// Login relay (#129, docs/AGENT-REACH.md "The login relay"). It holds the sandbox agents' Claude login outside the sandbox
// and adds it to their model requests. It runs as its own systemd user (cchan-login-relay.service); the agents' CLI
// reaches it through ANTHROPIC_BASE_URL and only ever holds a placeholder.
//   - only the sandbox user can use it: the kernel's owner of each connection is checked
//   - it only talks to the provider, and only to the paths a model request needs
//   - it never logs the login, and takes it out of every answer in which the provider repeats it (an exact copy; the forms
//     it cannot see are listed in the docs)
// No renewal here: the login is a one-year token from `claude setup-token`, replaced by the owner.
import http from 'node:http';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline, Transform } from 'node:stream';

export const PROVIDER = 'https://api.anthropic.com';
export const PORT = 879; // below 1024: no agent can take the port and pose as the relay while it is down
const SANDBOX_USER = 'cchan-agents';
const ROUTES = new Set(['HEAD /', 'HEAD /api/hello', 'POST /v1/messages', 'POST /v1/messages?beta=true',
  'POST /v1/messages/count_tokens', 'POST /v1/messages/count_tokens?beta=true']);
const LOGIN = /^sk-ant-oat[\w-]{10,500}$/; // a subscription token only: an API key would cost money per request
const MAX_ACTIVE = 64;
// Never passed on: the client's own credentials, a request for part of an answer, and headers that belong to one connection.
const DROP = new Set(['authorization', 'x-api-key', 'proxy-authorization', 'proxy-authenticate', 'cookie', 'set-cookie', 'host', 'connection',
  'keep-alive', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'expect', 'range']);

function forwarded(headers) {
  const named = String(headers.connection ?? '').toLowerCase().split(',').map(name => name.trim());
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !DROP.has(name) && !named.includes(name)));
}

// Takes the login out of an answer's body: each copy becomes as many '*', so Content-Length stays right. Everything is passed
// on at once, except an end of a chunk that could be the start of the login; that waits for the next chunk. A streamed
// event ends with an empty line, so it never waits.
export function withoutLogin(login) {
  const needle = Buffer.from(login);
  let held = Buffer.alloc(0);
  return new Transform({
    transform(chunk, encoding, done) {
      const data = Buffer.concat([held, chunk]);
      for (let at = data.indexOf(needle); at !== -1; at = data.indexOf(needle, at + needle.length)) data.fill('*', at, at + needle.length);
      let keep = Math.min(needle.length - 1, data.length);
      while (keep > 0 && !data.subarray(data.length - keep).equals(needle.subarray(0, keep))) keep -= 1;
      held = data.subarray(data.length - keep);
      done(null, data.subarray(0, data.length - keep));
    },
    flush(done) { done(null, held); }
  });
}

// The user that owns the other end of a loopback connection, from the kernel's table; null when it is not there (any more).
export function peerUid(socket, table = readFileSync('/proc/self/net/tcp', 'utf8')) {
  const end = (address, port) => Buffer.from(address.split('.').map(Number)).reverse().toString('hex').toUpperCase()
    + ':' + port.toString(16).toUpperCase().padStart(4, '0');
  const client = end(socket.remoteAddress, socket.remotePort), relay = end(socket.localAddress, socket.localPort);
  for (const line of table.split('\n').slice(1)) {
    const field = line.trim().split(/\s+/);
    if (field[1] === client && field[2] === relay) return Number(field[7]);
  }
  return null;
}

export function createRelay({ login, allowedUid, upstream = PROVIDER, log = () => {} }) {
  const target = new URL(upstream), client = target.protocol === 'https:' ? https : http;
  const usable = LOGIN.test(login ?? '');
  const allowed = new WeakSet();
  let active = 0;
  const server = http.createServer((request, response) => {
    const refuse = (status, type, message) => {
      log(`refused ${status} ${type}`);
      response.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close' });
      response.end(JSON.stringify({ type: 'error', error: { type, message: `Login relay: ${message}` } }));
    };
    if (!allowed.has(request.socket)) return refuse(403, 'permission_error', 'only the agent sandbox may use this.');
    if (!ROUTES.has(`${request.method} ${request.url}`)) return refuse(404, 'not_found_error', 'this path is not relayed.');
    if (request.method === 'HEAD') { response.writeHead(200); return response.end(); }
    if (!usable) return refuse(401, 'authentication_error', 'not logged in. The owner must install a login (docs/AGENT-REACH.md).');
    if (active >= MAX_ACTIVE) return refuse(529, 'overloaded_error', 'too many requests at once.');
    active += 1;
    response.on('close', () => { active -= 1; outgoing.destroy(); });
    const outgoing = client.request({ protocol: target.protocol, hostname: target.hostname, port: target.port, method: 'POST', path: request.url,
      agent: false, headers: { ...forwarded(request.headers), host: target.host, 'accept-encoding': 'identity', authorization: `Bearer ${login}` } });
    outgoing.on('response', incoming => {
      log(`POST ${request.url} ${incoming.statusCode}${incoming.statusCode === 401 ? ' (the provider refused the login: the owner must renew it)' : ''}`);
      // The login cannot be found in a compressed answer. The request asks for none, so one is refused, not unpacked.
      if (!/^(identity)?$/i.test(incoming.headers['content-encoding'] ?? '') || !/^(chunked)?$/i.test(incoming.headers['transfer-encoding'] ?? '')) {
        outgoing.destroy();
        return refuse(502, 'api_error', 'the provider sent a compressed answer, which cannot be checked for the login.');
      }
      // A header with the login in its name or value is left out. Names arrive in lower case.
      const headers = Object.entries(forwarded(incoming.headers)).filter(header => !header.join('\n').toLowerCase().includes(login.toLowerCase()));
      response.writeHead(incoming.statusCode, Object.fromEntries(headers));
      pipeline(incoming, withoutLogin(login), response, () => {}); // a broken answer closes the connection to the CLI
    });
    outgoing.on('error', error => {
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      refuse(502, 'api_error', `the provider cannot be reached (${error.code ?? 'error'}).`);
    });
    request.pipe(outgoing);
  });
  server.on('connection', socket => { try { if (peerUid(socket) === allowedUid) allowed.add(socket); } catch { /* stays refused */ } });
  server.on('upgrade', (request, socket) => socket.destroy());
  return server;
}

if (import.meta.main) {
  const login = readFileSync(join(process.env.CREDENTIALS_DIRECTORY, 'login'), 'utf8').trim();
  const allowedUid = Number(execFileSync('/usr/bin/id', ['-u', SANDBOX_USER], { encoding: 'utf8' }));
  const log = message => process.stdout.write(message + '\n');
  createRelay({ login, allowedUid, log }).listen(PORT, '127.0.0.1', () =>
    log(`listening on 127.0.0.1:${PORT} for uid ${allowedUid}; login ${LOGIN.test(login) ? 'present' : 'MISSING OR NOT A setup-token LOGIN'}`));
}
