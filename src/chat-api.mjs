// The chat client API (#118, docs/CHAT-API.md): two plain-text requests for small native clients.
//   POST /api/chat/send      body = the message text; header Idempotency-Key = the retry key
//   GET  /api/chat/messages  ?after=<cursor>|0|now, or ?last=<1..100> (the newest n messages)
// Authenticated only by a chat token (src/chat-tokens.mjs) in the Authorization header. This module never reads cookies,
// never takes a companion or thread id from the request, and reaches nothing but the owner's main conversation.
// Responses are text/plain lines with length-prefixed message bodies, easy to parse without a JSON library.
import { ConversationError } from './conversations.mjs';

const KEY = /^[A-Za-z0-9._-]{1,64}$/, AFTER = /^(0|now|[0-9a-f]{8}-(0|[1-9][0-9]{0,15}))$/;
const LAST = /^(?:[1-9][0-9]?|100)$/;
export const BODY_LIMIT = 40000;
const ERRORS = { UNAUTHORIZED: 401, RATE_LIMITED: 429, BAD_REQUEST: 400, TOO_LARGE: 413, UNSUPPORTED_MEDIA_TYPE: 415, TIMEOUT: 408,
  METHOD_NOT_ALLOWED: 405, NOT_FOUND: 404, CONFLICT: 409, BUSY: 409, UNAVAILABLE: 503 };

const fail = (code, extra = {}) => ({ status: ERRORS[code], text: `error ${code}\n`, close: true, ...extra });
const headerValues = (request, name) => {
  const values = [];
  for (let index = 0; index < request.rawHeaders.length; index += 2) if (request.rawHeaders[index].toLowerCase() === name) values.push(request.rawHeaders[index + 1]);
  return values;
};

function readText(request) {
  if (Number(request.headers['content-length']) > BODY_LIMIT) return Promise.resolve({ failure: fail('TOO_LARGE') });
  return new Promise(resolve => {
    const chunks = []; let bytes = 0, settled = false;
    const deadline = setTimeout(() => finish({ failure: fail('TIMEOUT') }), 5000);
    function finish(result) {
      if (settled) return; settled = true; clearTimeout(deadline);
      request.removeListener('data', onData); request.removeListener('end', onEnd); request.removeListener('error', onError); request.removeListener('aborted', onError);
      if (result.failure) { request.pause(); request.once('error', () => {}); }
      resolve(result);
    }
    const onError = () => finish({ failure: fail('BAD_REQUEST') });
    const onData = chunk => { bytes += chunk.length; if (bytes > BODY_LIMIT) return finish({ failure: fail('TOO_LARGE') }); chunks.push(chunk); };
    const onEnd = () => {
      try { finish({ value: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)) }); } catch { finish({ failure: fail('BAD_REQUEST') }); }
    };
    request.on('data', onData); request.once('end', onEnd); request.once('error', onError); request.once('aborted', onError);
  });
}

// tokens: ChatTokens; conversations: Conversations. Returns async (request) -> { status, text, close?, retryAfter? }.
export function createChatApi({ tokens, conversations }) {
  return async function chat(request) {
    const path = request.url.split('?')[0];
    if (path !== '/api/chat/send' && path !== '/api/chat/messages') return fail('NOT_FOUND');
    const sending = path === '/api/chat/send';
    if (request.method !== (sending ? 'POST' : 'GET')) return fail('METHOD_NOT_ALLOWED');
    // The token is read from the Authorization header only; a query string never carries it.
    const auth = headerValues(request, 'authorization');
    const presented = auth.length === 1 ? /^Bearer (\S+)$/.exec(auth[0])?.[1] ?? null : null;
    const who = tokens.authenticate(presented, request.socket.remoteAddress ?? '');
    if (who.refused) return fail(who.refused, who.retryAfter ? { retryAfter: who.retryAfter } : {});
    const { companionId, tokenId } = who;
    try {
      if (sending) {
        const keys = headerValues(request, 'idempotency-key'), types = headerValues(request, 'content-type');
        if (keys.length !== 1 || !KEY.test(keys[0])) return fail('BAD_REQUEST');
        if (types.length !== 1 || !/^text\/plain(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(types[0])) return fail('UNSUPPORTED_MEDIA_TYPE');
        const wait = tokens.sendAllowed(tokenId);
        if (wait) return fail('RATE_LIMITED', { retryAfter: wait });
        const body = await readText(request);
        if (body.failure) return body.failure;
        // Revoked or removed while the body was arriving: nothing is posted.
        if (!tokens.stillValid(tokenId)) return fail('UNAUTHORIZED');
        const sent = conversations.clientSend(companionId, keys[0], body.value);
        return { status: 200, text: `ok\nduplicate ${sent.duplicate ? 1 : 0}\nid ${sent.id}\n` };
      }
      const query = new URLSearchParams(request.url.split('?')[1] ?? '');
      const after = query.get('after') ?? '0', lastText = query.get('last');
      const bad = [...query.keys()].some(name => name !== 'after' && name !== 'last') || query.getAll('after').length > 1 || query.getAll('last').length > 1
        || (lastText !== null && (query.has('after') || !LAST.test(lastText))) || !AFTER.test(after);
      if (bad) return fail('BAD_REQUEST', { close: false });
      const read = conversations.clientRead(companionId, after, lastText === null ? {} : { last: Number(lastText) });
      let text = `ok\ncursor ${read.cursor}\nmore ${read.more ? 1 : 0}\ncount ${read.messages.length}\n`;
      for (const message of read.messages) text += `msg ${message.id} ${message.sender} ${message.at} ${Buffer.byteLength(message.text)} ${message.cut ? 1 : 0}\n${message.text}\n`;
      return { status: 200, text };
    } catch (error) {
      if (error instanceof ConversationError) {
        if (error.code === 'INVALID_REQUEST') return fail('BAD_REQUEST');
        if (error.code === 'CONFLICT') return fail('CONFLICT');
        if (error.code === 'BUSY' || error.code === 'ARCHIVED') return fail('BUSY');
      }
      return fail('UNAVAILABLE');
    }
  };
}
