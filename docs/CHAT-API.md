# Chat client API (#118)

A small chat surface for native clients that cannot hold a platform login, such as the UnholyC OS client. The owner
creates a **chat token** in the app (Me › Connectors › Chat client). The token works on the two requests below and
nowhere else: it can send a text message to, and read messages from, that owner's own main conversation. Every other
route (files, memories, settings, Board, mail, calendar, groups, schedules, the platform session) refuses it.

## The token

* Created, listed and revoked by the owner in **Me › Connectors › Chat client**. At most five are active at once.
* Shown **once**, at creation. The server keeps only a SHA-256 hash, a label and times of creation and last use.
* Looks like `cc_chat_` followed by 43 characters of `A-Za-z0-9_-`. Revoking takes effect on the very next request.
* Sent only as `Authorization: Bearer <token>`. It is never accepted in a URL, never logged (the server does not log
  requests), and never returned by any call. Keep it in a plain file on the client's disk; a leaked token is revoked in
  the app and gives nothing but chat.

## Requests

All responses are `text/plain; charset=utf-8` with a `Content-Length` (no chunking). Lines end in `\n`.

**Where it is.** The deployed app is `https://blackoutburst.com/personal-agent-preview/`, so the two requests are
`https://blackoutburst.com/personal-agent-preview/api/chat/send` and `.../api/chat/messages` (nginx, see
`ops/personal-agent-preview.conf`, strips the `/personal-agent-preview` prefix before the app sees it). Send `Host:
blackoutburst.com`. **The client needs TLS (HTTPS, port 443).** The token is a bearer credential: over plain HTTP
anyone on the path could read and reuse it, and the server is only reachable over HTTPS. The examples below show the
request as it is written on the TLS connection. Send no `Origin` header (native clients have none).

### Send: `POST /api/chat/send`

Headers: `Authorization`, `Idempotency-Key` (the retry key, 1 to 64 characters of `A-Za-z0-9._-`),
`Content-Type: text/plain; charset=utf-8`, `Content-Length`. Body: the message text, UTF-8, 1 to 8000 characters
(32768 bytes), no control characters other than tab, newline and carriage return.

```
POST /personal-agent-preview/api/chat/send HTTP/1.1
Host: blackoutburst.com
Authorization: Bearer cc_chat_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
Idempotency-Key: boot-0001
Content-Type: text/plain; charset=utf-8
Content-Length: 11
Connection: close

hello there
```
```
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8
Content-Length: 20

ok
duplicate 0
id 1
```

`id` is the message's id (informational: use the `cursor` from a read, not this, to continue reading). **Retries:** pick a new key for each new message, and repeat the
same key and text if you did not see the answer. The message is posted once; a repeat answers `duplicate 1` with the same
`id`. The same key with different text answers `409 error CONFLICT`. Keys are remembered for as long as the
conversation exists, so never reuse one for a different message.

The companion's reply is not in this response: it arrives later and is read with the next call.

### Read: `GET /api/chat/messages?after=<cursor>`

`after` is `0` (from the start), a cursor from an earlier response, or `now` (no messages, only the current cursor, to
start a client at the present). Any other parameter is refused.

**Starting at the end: `GET /api/chat/messages?last=<n>`**, with `n` a whole number from 1 to 100 (no sign, no leading
zero). It answers the newest `n` messages that would really be returned (messages without text are left out and do not
count), oldest first, in the format below. If they do not fit in one answer (20 messages or about 32 KB), `more` is `1`:
continue with `after=<cursor>` until `more` is `0`. You then have exactly those `n` messages and later only newer ones, none
missing, none twice. If the conversation has fewer than `n`, you get all of them. `last` together with `after`, a repeated
`last`, or any other value answers `400 BAD_REQUEST`. A reply still being written is held back as below, and the cursor stays
before it. Use it for the first read of a client instead of `after=0`, which pages through the whole history (20 per request).
The work of the request does not grow with the length of the conversation: the server reads from the end through indexes
(created when the service starts, and kept up to date) and never sorts or scans the whole history. This includes the check
for a reply still being written, which looks only at the replies that are open (a small index of its own). Measured on
conversations of 1,000, 10,000 and 50,000 messages, one read took well under a millisecond of database time at every
size. The first start after an update builds the indexes once (seconds on 100,000 messages); later starts take no time. Messages without text
(empty or only spaces, tabs and line breaks) are skipped by the index, however many there are in a row, and the cursor
passes them in the same answer. The server looks at no more than 1000 candidate messages to find the start: if a very odd
conversation needs more (for example many messages made only of other whitespace), you get fewer than `n` messages, never
an error, and `more` and the cursor still lead to everything newer.

```
GET /personal-agent-preview/api/chat/messages?last=2 HTTP/1.1
```
answers like the example below (`count 2`, the two newest messages, `more 0`).

A cursor is an opaque token of the form `xxxxxxxx-n` (8 hex digits, a dash, a number). Store it as text and send it back
unchanged. It belongs to one main conversation: if the owner deletes the main chat, a new conversation starts, and an old
cursor is recognised as belonging to the old one, so the next read starts from the beginning of the new conversation
(nothing is skipped; the answer carries the new cursor).

```
GET /personal-agent-preview/api/chat/messages?after=0 HTTP/1.1
Host: blackoutburst.com
Authorization: Bearer cc_chat_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
Connection: close

```
```
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8
Content-Length: 115

ok
cursor 3b9c1a2e-2
more 0
count 2
msg 1 you 1766456298 11 0
hello there
msg 2 companion 1766456301 9 0
Hi there!
```

Format, line by line:

```
ok
cursor <n>        keep this; send it as ?after=<n> next time
more <0|1>        1: more messages wait, ask again at once; 0: you are up to date
count <k>         the number of msg records that follow
msg <id> <sender> <unix-seconds> <bytes> <cut>
<exactly <bytes> bytes of UTF-8 text, then one \n>
...
```

* `sender` is `you` (the owner, from this client or any other) or `companion`.
* `bytes` is the byte length of the text, which may contain newlines: read exactly that many bytes, then one `\n`.
  No escaping is used.
* `cut` is `1` when a very long message was shortened to 8000 bytes.
* Feeling tags are removed. A message that is empty after that is left out. Messages that consist only of a file,
  image or voice note (no text) are left out too; this API carries text only.
* Bounds: at most 20 messages and about 32 KB of text per response (one message of at most 8000 bytes beyond that
  is possible), so a response is under about 41 KB. Page with `more`.
* Poll every few seconds at most.
* **Replies appear whole.** A companion reply is saved while it is still being written (in bubbles, and changed in
  place). The server never hands out a reply whose turn is still running, and it holds the cursor *before* it, so
  messages that came after it (for example one you sent meanwhile) also wait until the reply is finished. The reply then
  arrives complete in a later read with the same cursor. A turn that fails or is stopped releases the cursor (whatever
  it had written stays as the reply); a turn still running after 30 minutes is released too. While a reply is being
  written, a read can therefore answer `count 0` with an unchanged cursor: just poll again.
* Only the owner's main conversation is read. Cursors are ordered numbers, but do not do arithmetic on them.

## Errors

A failure is a non-200 status and, for the chat requests themselves, a body of the form `error <CODE>`:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | Missing or invalid key, text, or query |
| 401 | `UNAUTHORIZED` | Token missing, malformed, unknown or revoked, or its owner is no longer admitted (the answer does not say which) |
| 404 | `NOT_FOUND` | Not one of the two paths |
| 405 | `METHOD_NOT_ALLOWED` | `POST` for send, `GET` for messages |
| 408 | `TIMEOUT` | The body did not arrive in 5 seconds |
| 409 | `CONFLICT` | Same retry key, different text |
| 409 | `BUSY` | The conversation cannot take a message right now; retry later with the same key |
| 413 | `TOO_LARGE` | Body over 40000 bytes |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Send needs `text/plain` |
| 429 | `RATE_LIMITED` | Too many requests; wait `Retry-After` seconds |
| 503 | `UNAVAILABLE` | Try again later |

Connections: after an error the server closes the connection (`Connection: close`; open a new one) **except** a bad read
query (`400` on `GET /api/chat/messages`), which leaves the connection open because nothing was sent in a body.

Two failures come before the chat code and are **JSON, not `error <CODE>`**, with `Content-Type: application/json`:

* `403 {"error":{"code":"HOST_REJECTED",...}}` (the request reached the app with a wrong `Host`; through nginx this
  does not happen) and `403 ORIGIN_REJECTED` (an `Origin` header the app does not accept: do not send one).
* `503 {"error":{"code":"CHAT_UNAVAILABLE","message":"The chat API is not available."}}` while the server is starting
  and the chat API is not ready yet. Retry in a few seconds.

A client should treat any non-200 as a failure and read the status first; the body is for people.

## Limits

Per token: 120 requests and 30 sends per minute. Per connecting address: after 20 requests with unknown, revoked or
malformed tokens in a minute, further *bad* tokens from that address answer 429 until the minute is over. A valid token
is not affected by this (behind nginx every client shares one address, so other callers' mistakes must not block it);
it only has its own limits above.

## Where it lives

`src/chat-tokens.mjs` (tokens and limits), `src/chat-api.mjs` (the two requests), `Conversations.clientSend` and
`clientRead` (`src/conversations.mjs`), routed in `server.mjs`; owner actions `chatTokenCreate` and `chatTokenRevoke` in
`src/companion-http.mjs`. Tests: `test/chat-api.test.mjs`.
