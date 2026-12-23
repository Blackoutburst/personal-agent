// The one tool of the confirmation turn after the companion's own restart (#122, docs/SELF-RESTART.md). The app starts it only
// for that turn, with a token that ends with it.
import { createInterface } from 'node:readline';

const url = process.env.COMPANION_SELF_RESTART_URL, token = process.env.COMPANION_SELF_RESTART_TOKEN;
const TOOL = { name: 'confirm_restart', description: 'Confirm that you work after your restart, with the one-time code from this turn.',
  inputSchema: { type: 'object', properties: { code: { type: 'string', maxLength: 100 } }, required: ['code'], additionalProperties: false } };
const VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');

async function call(args) {
  let text, isError = true;
  try {
    const response = await fetch(url, { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify(args), signal: AbortSignal.timeout(30_000) });
    const body = await response.json();
    isError = !response.ok; text = response.ok ? 'Confirmed.' : `${body.error?.code}: ${body.error?.message}`;
  } catch { text = 'The confirmation could not be passed on. Call again.'; }
  return { content: [{ type: 'text', text }], isError };
}

if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/internal\/self-restart$/.test(url ?? '') || !/^[a-f0-9]{64}$/.test(token ?? '')) { process.stderr.write('Unavailable.\n'); process.exit(1); }
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request = null;
  if (line.length <= 4096) try { request = JSON.parse(line); } catch { /* ignored below */ }
  if (typeof request?.method !== 'string' || request.id === undefined) continue; // notifications and noise
  const { id, method, params } = request;
  if (method === 'initialize') write({ id, result: { protocolVersion: VERSIONS.includes(params?.protocolVersion) ? params.protocolVersion : VERSIONS.at(-1),
    capabilities: { tools: {} }, serverInfo: { name: 'companion-self-restart', version: '1.0.0' } } });
  else if (method === 'ping') write({ id, result: {} });
  else if (method === 'tools/list') write({ id, result: { tools: [TOOL] } });
  else if (method === 'tools/call' && params?.name === TOOL.name) write({ id, result: await call(params.arguments ?? {}) });
  else write({ id, error: { code: -32601, message: 'Method not found.' } });
}
