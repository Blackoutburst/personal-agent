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
Use HTTP/1.1 against the app's public HTTPS origin (the examples show the plain request).

### Send: `POST /api/chat/send`

Headers: `Authorization`, `Idempotency-Key` (the retry key, 1 to 64 characters of `A-Za-z0-9._-`),
`Content-Type: text/plain; charset=utf-8`, `Content-Length`. Body: the message text, UTF-8, 1 to 8000 characters
(32768 bytes), no control characters other than tab, newline and carriage return.

```
POST /api/chat/send HTTP/1.1
Host: companion.example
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

`id` is the message's id (a cursor value, see below). **Retries:** pick a new key for each new message, and repeat the
same key and text if you did not see the answer. The message is posted once; a repeat answers `duplicate 1` with the same
`id`. The same key with different text answers `409 error CONFLICT`. Keys are remembered for as long as the
conversation exists, so never reuse one for a different message.

The companion's reply is not in this response: it arrives later and is read with the next call.

### Read: `GET /api/chat/messages?after=<cursor>`

`after` is `0` (from the start), a cursor from an earlier response, or `now` (no messages, only the current cursor, to
start a client at the present). Any other parameter is refused.

```
GET /api/chat/messages?after=0 HTTP/1.1
Host: companion.example
Authorization: Bearer cc_chat_XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX
Connection: close

```
```
HTTP/1.1 200 OK
Content-Type: text/plain; charset=utf-8
Content-Length: 106

ok
cursor 2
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
* Feeling tags are removed. A message that is empty after that is left out.
* Bounds: at most 20 messages and about 32 KB of text per response (one message of at most 8000 bytes beyond that
  is possible), so a response is under about 41 KB. Page with `more`.
* Poll every few seconds at most. Companion replies are added to the conversation when they are complete.
* Only the owner's main conversation is read. Cursors are ordered numbers, but do not do arithmetic on them.

## Errors

A failure is a non-200 status and a body of the form `error <CODE>`:

| Status | Code | Meaning |
| --- | --- | --- |
| 400 | `BAD_REQUEST` | Missing or invalid key, text, or query |
| 401 | `UNAUTHORIZED` | Token missing, malformed, unknown or revoked (the answer does not say which) |
| 404 | `NOT_FOUND` | Not one of the two paths |
| 405 | `METHOD_NOT_ALLOWED` | `POST` for send, `GET` for messages |
| 408 | `TIMEOUT` | The body did not arrive in 5 seconds |
| 409 | `CONFLICT` | Same retry key, different text |
| 409 | `BUSY` | The conversation cannot take a message right now; retry later with the same key |
| 413 | `TOO_LARGE` | Body over 40000 bytes |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Send needs `text/plain` |
| 429 | `RATE_LIMITED` | Too many requests; wait `Retry-After` seconds |
| 503 | `UNAVAILABLE` | Try again later |

After an error the server closes the connection (`Connection: close`); open a new one.

## Limits

Per token: 120 requests and 30 sends per minute. Per connecting address: after 20 requests with unknown or revoked
tokens in a minute, further requests from that address (even with a good token) answer 429 until the minute is over.

## Where it lives

`src/chat-tokens.mjs` (tokens and limits), `src/chat-api.mjs` (the two requests), `Conversations.clientSend` and
`clientRead` (`src/conversations.mjs`), routed in `server.mjs`; owner actions `chatTokenCreate` and `chatTokenRevoke` in
`src/companion-http.mjs`. Tests: `test/chat-api.test.mjs`.
