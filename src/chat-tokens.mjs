// Chat client tokens (#118). A small native client (the UnholyC OS one, for example) cannot hold a platform login, which is a
// full account session. The owner creates a chat-only token in Me › Connectors instead. It works on exactly two requests of
// src/chat-api.mjs (send a text message to, and read messages from, the owner's own main conversation) and nowhere else.
//
// Only a SHA-256 hash is stored (the token is 256 random bits, so a plain hash is enough); the token itself is shown once,
// when it is created. Revoking is immediate. The token travels only in the Authorization header, never in a URL.
import { createHash, randomBytes, randomUUID } from 'node:crypto';

export class ChatTokenError extends Error {
  constructor(code, status = 400) { super(code); this.name = 'ChatTokenError'; this.code = code; this.status = status; }
}

export const TOKEN_SHAPE = /^cc_chat_[A-Za-z0-9_-]{43}$/;
const MAX_ACTIVE = 5, LABEL_CHARS = 40, USED_WRITE_MS = 60_000;
export const RATE = Object.freeze({ windowMs: 60_000, perToken: 120, sendsPerToken: 30, failuresPerSource: 20 });
const hash = token => createHash('sha256').update(token).digest('hex');

// A fixed-window counter map with bounded memory.
class Window {
  #hits = new Map(); #ms;
  constructor(ms) { this.#ms = ms; }
  // Counts one hit for key; returns the seconds to wait when over `limit`, else 0.
  hit(key, limit, now) {
    if (this.#hits.size > 2000) for (const [name, entry] of this.#hits) if (entry.until <= now) this.#hits.delete(name);
    let entry = this.#hits.get(key);
    if (!entry || entry.until <= now) { entry = { until: now + this.#ms, count: 0 }; this.#hits.set(key, entry); }
    entry.count++;
    return entry.count > limit ? Math.max(1, Math.ceil((entry.until - now) / 1000)) : 0;
  }
  over(key, limit, now) { const entry = this.#hits.get(key); return entry && entry.until > now && entry.count >= limit ? Math.max(1, Math.ceil((entry.until - now) / 1000)) : 0; }
}

export class ChatTokens {
  #db; #now; #use = new Window(RATE.windowMs); #sends = new Window(RATE.windowMs); #failures = new Window(RATE.windowMs); #written = new Map();
  // admitted(companionId) -> boolean says whether the owner may still use the app (the pilot list); default: always.
  #admitted;
  constructor({ store, now = Date.now, admitted = () => true }) {
    this.#db = store.db; this.#now = now; this.#admitted = admitted;
    this.#db.exec(`CREATE TABLE IF NOT EXISTS chat_tokens(id TEXT PRIMARY KEY, companion_id TEXT NOT NULL, label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER);
      CREATE INDEX IF NOT EXISTS chat_tokens_owner ON chat_tokens(companion_id)`);
  }

  // Creates a token for this owner. Returns { id, token }: the token exists in clear only in this return value.
  create(companionId, label) {
    const name = typeof label === 'string' ? label.trim() : '';
    if (!name || name.length > LABEL_CHARS || !name.isWellFormed() || /[\u0000-\u001f\u007f]/.test(name)) throw new ChatTokenError('INVALID_REQUEST');
    if (this.#db.prepare('SELECT COUNT(*) AS n FROM chat_tokens WHERE companion_id=? AND revoked_at IS NULL').get(companionId).n >= MAX_ACTIVE) throw new ChatTokenError('TOKEN_LIMIT', 409);
    const token = 'cc_chat_' + randomBytes(32).toString('base64url'), id = randomUUID();
    this.#db.prepare('INSERT INTO chat_tokens(id,companion_id,label,token_hash,created_at) VALUES(?,?,?,?,?)').run(id, companionId, name, hash(token), this.#now());
    return { id, token };
  }

  // The owner's active tokens: never the token or its hash.
  list(companionId) {
    return this.#db.prepare('SELECT id,label,created_at,last_used_at FROM chat_tokens WHERE companion_id=? AND revoked_at IS NULL ORDER BY created_at,id').all(companionId)
      .map(row => ({ id: row.id, label: row.label, createdAt: row.created_at, lastUsedAt: row.last_used_at }));
  }

  revoke(companionId, id) {
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/.test(id)) throw new ChatTokenError('INVALID_REQUEST');
    const result = this.#db.prepare('UPDATE chat_tokens SET revoked_at=? WHERE id=? AND companion_id=? AND revoked_at IS NULL').run(this.#now(), id, companionId);
    if (!result.changes) throw new ChatTokenError('NOT_FOUND', 404);
  }

  // A presented token (or null) from a request coming from `source`. Returns { companionId, tokenId } or { refused, retryAfter }.
  // Refused: 'UNAUTHORIZED' (malformed, unknown or revoked: nothing tells which) or 'RATE_LIMITED'. A source that keeps
  // presenting bad tokens is held off before its token is even looked at.
  authenticate(token, source = '') {
    const now = this.#now();
    const row = typeof token === 'string' && TOKEN_SHAPE.test(token)
      ? this.#db.prepare('SELECT id,companion_id FROM chat_tokens WHERE token_hash=? AND revoked_at IS NULL').get(hash(token)) : null;
    if (!row || !this.#admitted(row.companion_id)) {
      // Only bad tokens count against, and are held off by, the source: behind a proxy every client shares one address,
      // so a valid token is never refused because of what other callers sent.
      const held = this.#failures.over(source, RATE.failuresPerSource, now);
      if (held) return { refused: 'RATE_LIMITED', retryAfter: held };
      this.#failures.hit(source, RATE.failuresPerSource, now);
      return { refused: 'UNAUTHORIZED' };
    }
    const wait = this.#use.hit(row.id, RATE.perToken, now);
    if (wait) return { refused: 'RATE_LIMITED', retryAfter: wait };
    if (now - (this.#written.get(row.id) ?? 0) >= USED_WRITE_MS) {
      this.#written.set(row.id, now);
      this.#db.prepare('UPDATE chat_tokens SET last_used_at=? WHERE id=?').run(now, row.id);
    }
    return { companionId: row.companion_id, tokenId: row.id };
  }

  // Is this token still active and its owner still admitted? Checked again right before a message is posted.
  stillValid(tokenId) {
    const row = this.#db.prepare('SELECT companion_id FROM chat_tokens WHERE id=? AND revoked_at IS NULL').get(tokenId);
    return Boolean(row && this.#admitted(row.companion_id));
  }

  // Sends have their own, lower limit. Returns seconds to wait, or 0.
  sendAllowed(tokenId) { return this.#sends.hit(tokenId, RATE.sendsPerToken, this.#now()); }
}
