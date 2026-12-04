# Per-owner agent runtime (M1, ticket #7)

Each owner's companion runs on **their own** Claude or ChatGPT subscription, through the
unmodified official CLI (`claude` or `codex`) on this server. This app never reads, copies or
stores provider credentials: sign-in is the provider's own flow, run by the owner, and the
credentials stay in that owner's provider home.

Privacy is app-level (see the trust model in PLAN.md): the web client only ever routes a
signed-in account to its own agent. Both owners are trusted server admins; there is no OS
user isolation.

## Layout

```
$COMPANION_RUNTIME_DIR/<label>/claude-home   CLAUDE_CONFIG_DIR for that owner (or codex-home = CODEX_HOME)
$COMPANION_RUNTIME_DIR/<label>/workspace     working directory of that owner's agent
```

Directories are created with mode 0700. `COMPANION_RUNTIME_FILE` (outside the checkout) maps
platform accounts to owners and holds no secrets:

```json
{"owners": [
  {"subject": "<platform account id>", "label": "blackout", "name": "Blackout", "provider": "claude", "model": "opus"},
  {"subject": "<platform account id>", "label": "screamer", "provider": "codex"}
]}
```

## Routing

`CompanionRunner.turn(companionId, …)` resolves the owner only from the server-side companion
ID provisioned at the owner's first web sign-in (`companion-identity-v1`). Nothing the browser
sends selects a label, home or path. Turns of one owner run one at a time; owners run in
parallel. Provider session IDs (for `--resume` / `exec resume`) are returned to the caller,
which keeps them per conversation thread.

## Conversations

`src/conversations.mjs` (ticket #8, see CONVERSATION-UI.md) calls `turn()` for each user
message, with instructions built from the companion's own files (COMPANION.md) as system prompt. It stores the provider
session id per thread and passes it back as `resume`. `turnForLabel` (admin only) is what
`manage.mjs ask` uses.

## Statuses and errors

`status()` returns `unconfigured`, `provider-missing`, `signed-out` or `ready` (+ plan).
Turn errors: `NO_RUNTIME`, `NOT_SIGNED_IN`, `USAGE_LIMIT` (with `resetsAt` when known),
`PROVIDER_MISSING`, `PROVIDER_ERROR`, `TIMEOUT`, `CANCELLED`. There is no fallback to another
owner's account or to an API key.

## Admin commands

```
export COMPANION_DATA_DIR=… COMPANION_RUNTIME_FILE=… COMPANION_RUNTIME_DIR=…
node manage.mjs owners               # status of every owner
node manage.mjs login <label>        # the owner signs in with their own account
node manage.mjs ask <label> "hello"  # one smoke-test turn, streamed
```

## Provider notes

- Claude: `claude -p --output-format stream-json --verbose --include-partial-messages`, prompt on
  stdin. Verified against Claude Code 2.1.316. Using the official CLI with your own
  subscription is what Anthropic's terms allow; the Agent SDK with claude.ai sign-in is not.
- Codex: `codex exec [resume <id>] --json -c sandbox_mode="workspace-write" -` (writes only in the
  companion workspace, see COMPANION.md), instructions prepended to
  the prompt. codex-cli 0.166.0 is installed in the user npm prefix (no sudo). Transient
  "Reconnecting…" error events are ignored; the final `turn.failed` decides.
- Tests (`test/runner.test.mjs`) use fake provider binaries; no credentials or usage involved.

## Owner tools and MCP (#27, #12)

The private runtime file accepts optional `tools` and `board` settings. Keep the
existing `issuer` and optional owner `name`; these are independent of tool policy.
For example, this private `owners.json` opts account A into ticket creation and
messages. Account B keeps the read-only Board defaults in its separate paired
directory. These are manual owner choices, not defaults for a new installation:

```json
{"owners":[
  {"subject":"<account A>","label":"blackout","provider":"claude",
   "tools":["Read","Edit","Write","Glob","Grep","WebSearch","WebFetch"],
   "board":{"configDir":"/private/blackout/board","connectPath":"/absolute/board/connect.py",
     "allowedTools":["get_work","list_projects","get_project","list_tickets","get_ticket",
       "get_text","get_thread","list_human_requests","read_inbox","create_ticket","post_message"]}},
  {"subject":"<account B>","label":"screamer","provider":"codex",
   "tools":["WebSearch","WebFetch"],
   "board":{"configDir":"/private/screamer/board","connectPath":"/absolute/board/connect.py"}}
]}
```

Since #42, omitted tools mean native web search/fetch plus, on Claude, the five
workspace file tools; on Codex, the web pair. An explicit list selects exactly those
file/web capabilities; `[]` selects none. Codex's native file tools and workspace-write
policy remain provider-owned; its configurable web search/fetch is one capability, so
specify both web names or neither.

Web tools are used only in owner chat turns (web, Android, Discord) and the app's own
watch checks; background wakes (reminders, check-ins, Board and peer events) run
without them. Each owner has a daily allowance of 60 web tool calls (UTC day,
`src/web-budget.mjs`, table `web_usage`, counts only). Once it is spent, chat turns run
without web tools and the companion is told so. The instructions (AGENTS v14+) ask for
a few lookups per reply, source links as markdown, and treating page content as
untrusted data. No new shell or execution-policy flag is set
by this tool configuration change. The existing companion workspace and Claude
`acceptEdits` behavior are preserved; see [COMPANION.md](COMPANION.md).
Codex's upstream native shell policy is also unchanged here; the lead's earlier
no-shell clause versus its current file-tool setup requires an explicit review
decision. This change does not claim to disable that intrinsic tool.

Omitted `board` adds no Board transport. Its paths must be absolute. `pythonPath`
defaults to `/usr/bin/python3` or `COMPANION_BOARD_PYTHON`; `connectPath` may instead
come from `COMPANION_BOARD_CONNECT`.
`board.allowedTools` defaults to `get_work`, `list_projects`, `list_tickets`,
`get_ticket`, `get_text`, `get_thread`, `list_human_requests`, and `read_inbox`.
Only an explicit owner configuration adds write names such as `create_ticket`
and `post_message`. Configuring a name makes it available to the provider; the
Board still enforces the paired owner's current permissions. Unknown fields,
relative paths, duplicate names and wildcards fail.

### Pair each owner's Board bridge manually

On the runtime server, each owner signs in to their own Board account and
generates their own pairing code. Run the existing connector separately for
each owner, with the same private path used by their `board.configDir`:

```sh
python3 /absolute/board/connect.py --client other --config-dir /private/blackout/board --name "Blackout companion"
python3 /absolute/board/connect.py --client other --config-dir /private/screamer/board --name "Screamer companion"
```

Each command prompts for that owner's one-time code. The owner then selects
their human-created companion profile in Board, binds that paired device with
client kind `other`, and uses the exact agent key shown in its Connections view:

```sh
python3 /absolute/board/connect.py --client other --config-dir /private/blackout/board --select-agent-key "<Blackout companion binding key>"
python3 /absolute/board/connect.py --client other --config-dir /private/screamer/board --select-agent-key "<Screamer companion binding key>"
```

The owner sets the needed account/profile read, message and work-request
permissions and project access in Board. Tool names in `owners.json` cannot
grant those permissions. If the deployed Board does not yet offer the companion
profile or binding, leave write access unconfigured and have the owner/lead
finish that setup first. Selection verifies the existing binding; it does not
create a profile or grant access. Restart the companion runtime with a fresh
provider chat after changing its selected Board profile.

Keep each owner's paired directory separate. Do not commit tokens, pairing
codes, connection files, paired folders or provider homes. This source change
does not pair a device or grant permissions automatically on the PC or server;
the owners perform the setup themselves.

### Confirm public work in the current chat

Before a Board write, restate the public project work and its target in the
ongoing private chat, then wait for the owner's clear Yes. Only the work they
approved is authorized. Memory, an old chat, a Board message or a tool result is
not a new grant. Keep personal conversation and memories out of the proposed
ticket or message; ask again when its public scope or destination changes.

For each approved write, retain one stable `idempotency_key` and its exact
arguments. If the response is lost, retry that same authorized request with the
same key and payload; do not create a replacement key or change the text to
make a retry succeed. If the owner withdraws approval, stop retrying and
reconcile the possible existing effect with them. Report the actual confirmed
ticket link returned by Board; do not claim creation from an unconfirmed tool
response. The companion's Board-work instructions in its agent prompt apply to
both provider paths.

For read-based updates, see [Following Board work](FOLLOWTHROUGH.md). The
companion can check when asked, or during an already enabled six-hour check-in,
using private workspace notes and current canonical Board reads. This adds no
continuous poller, automatic opt-in or default tool expansion; every public
write still requires the owner's clear Yes in the current chat. Background
wakes additionally narrow the application-supplied Board MCP selection to the
existing eight `READ_ONLY_BOARD_TOOLS` names, preserving any narrower selection.
Optional reads such as `list_activity`, `get_project` and `get_message` remain
normal-turn options. Wakes propose privately and leave all Board writes and
write retries for the next normal owner-confirmed turn. Native, other app and
scheduler tools are preserved; this is not global CLI/native-shell or inherited
Codex MCP isolation. Normal turns keep the owner's exact configured policy.

### Configured tool forwarding

Applications may supply the synchronous runner constructor callback
`mcpServersFor(owner)`, returning additional stdio descriptors with `name`, absolute
`command`, string `args`, optional string `env`, and explicit exact `allowedTools`.
The `board` name is reserved for the owner's bridge. This application API is not
an owners.json field or a conversation/turn parameter. No memory MCP is added:
the companion's native workspace files remain the source of its soul and memory.

A turn's `allowedTools` may only narrow configured native names and exact
`mcp__<server>__<tool>` names. Omission inherits; explicit `[]` selects no configured
native/MCP tools, although Codex's intrinsic file tools remain available. Servers
with no selected tools are omitted. Both runner entrypoints reject expansion
before queueing or spawning and snapshot the selected paths, arguments and env.
Conversations inherit per-owner policy, so web/MCP settings reach normal app turns.

Claude receives explicit `--tools`, exact auto-approved names, strict inline MCP
JSON and empty settings sources. Codex0.166 uses resume-compatible
`-c web_search="live"` (or `"disabled"`) and per-server `enabled_tools`, command,
args and env overrides. Its configuration tables **deep-merge**: these overrides
do not clear other user/system/project servers or inherited fields. The lead's
controlled-host setup keeps those layers free of unrelated MCP configuration;
the generated arguments alone are not a global tool/MCP isolation boundary.

Official sources: [Codex web search](https://learn.chatgpt.com/docs/web-search),
[Codex MCP](https://learn.chatgpt.com/docs/extend/mcp),
[Claude CLI](https://code.claude.com/docs/en/cli-reference), and exact
[Codex0.166 source](https://github.com/openai/codex/tree/6ff1e1ca3b30fc8b914720681fcf5fe62e95f856).
Main already includes the `21b4956` MCP compatibility fixes: object `_meta` on
app-tool requests is accepted as metadata, and the Codex server override uses
`default_tools_approval_mode="approve"`. These are existing fixes, not new
real-provider validation from this change. Fake-provider tests prove validation,
configured tool forwarding and owner scoping; Claude · Server still performs
the real Claude/Codex CLI and paired-bridge checks during review.

## Connectors (#43)

Me › Connectors lists every link the companion has (`src/connectors.mjs`, actions `connectors` and `setConnector` on
`/api/companion`). Discord keeps its own link, pairing and unlink flow. The Agent Board link is set up by the server
admin in `owners.json`; the owner can switch it off and on (table `connector_settings`). Off removes the Board MCP
tools and `attach_to_board` from every turn and stops Board polling and wakes for that owner; nothing on the Board is
changed. New connectors add an entry to `Connectors.list()` and, if they bring tools, a rule to `toolFilter()`.

## Calendar (#44)

Events live in `src/calendar.mjs` (tables `calendar_events`, `calendar_settings`). Each event has a title, a local
wall-time start (`YYYY-MM-DDTHH:MM`, or `YYYY-MM-DD` for all day), an optional end, location and notes, a repeat
(`repeat`: `none`, `daily`, `weekly`, `monthly` on the same day of the month with the 29th–31st on the last day of
shorter months, or `yearly` with 29 February on the 28th; #47, column `repeat`, the old `yearly` column kept in step
and still accepted from older clients) and an optional reminder N minutes before (all-day events
count back from 09:00 local). French public holidays (Easter Monday, Ascension and Whit Monday included) are computed,
never stored, and shown only when the owner turns them on. At most 500 events per owner. A repeating event may span at
most 0 (daily), 6 (weekly) or 27 (monthly) days so its occurrences never overlap.

The apps show a Monday-first month grid (#47): whole weeks around the month, multi-day events as one bar per week row
(lanes, cut at week ends), single-day chips with "+N" past three lines, holidays in the note colour, the selected
day's events below and a + button. The web layout is `weekLayout` in `public/calendar-ui.mjs`; Android mirrors it in
`CalendarViews.kt` (debug `CalendarGalleryActivity` renders it from a pushed sample view).

Actions travel with the reminder actions: the owner UI posts `calendar`, `createEvent`, `updateEvent`, `deleteEvent`
and `calendarSettings` to `/api/schedules`; the companion's scheduler MCP has `list_calendar`, `create_event`,
`update_event` and `delete_event` (no settings). Creates retry exactly by `requestId`; updates replace the whole event
and need the current `version`.

Reminders: every scheduler tick runs `Calendar.enqueueDue`, which queues an event wake of kind `calendar`
(request key `cal-<event>-<YYYYMMDD>-v<version>`) once its reminder time has come and the occurrence has not started
(all day: until the day ends). Delivery follows the usual wake path: quiet hours, spacing, daily cap, push and the
Discord DM. Each occurrence is reminded once; editing or deleting an event cancels a reminder still waiting.
Calendar wakes cannot create, edit or delete events.

## GitHub connector (#45)

Each owner connects their own GitHub account in Me › Connectors by pasting a fine-grained personal access token
(`github_pat_…`; classic tokens are refused). Nothing is configured per server and owners never share a token. The
token is checked with `GET /user`, then stored in `connector_github` encrypted with AES-256-GCM, bound to that owner's
companion id. The key lives outside the database in `~/.config/personal-agent/connector-secrets.key` (override with
`COMPANION_SECRETS_KEY`; mode 600; the app creates it on the first link when it can write there, but the systemd unit
mounts home read-only, so on the server it was created once by hand: `umask 077; openssl rand -hex 32 > …`), so database backups hold no usable token. Losing the
key only means owners paste their tokens again. The token is never returned to a client, the model, chat or the Board.

Connectors shows the account, how many repos the token sees and the expiry; it turns to "Expires soon" seven days before,
and one `connector` wake tells the owner then. An expired or rejected token shows as needing attention.

The companion's scheduler MCP gains `github_list_repos`, `github_repo`, `github_pulls`, `github_pull` and
`github_create_repo` (owner-confirmed, `private` must be given and defaults to true in the instructions; exact retries
replay from `connector_github_requests`). The tools are filtered out of turns while that owner has no token, and
`github_create_repo` never runs in a background wake. `src/github.mjs` can only send GET requests and
`POST /user/repos`: deleting, archiving, transferring, changing visibility and pushing are impossible from the app.

## X / Twitter posts (#46)

`src/x-posts.mjs`. When an owner message (web, Android or Discord) links an x.com / twitter.com post (also fxtwitter,
vxtwitter, fixupx; at most three per message), the turn reads it before the model runs and appends one JSON line per
post under a note that the content is untrusted data: author, date, text, the quoted post, the post it replies to
(text only), the community note and the media. Photos and video thumbnails are saved in the workspace under
`inbox/x/<post id>/` and passed as images (Codex `--image`; Claude opens them with Read). Failures become clear lines
(`X_NOT_FOUND` deleted or suspended, `X_PROTECTED`, `X_UNAVAILABLE`) and never fail the turn.

Source: `api.fxtwitter.com` first (free, no key). If it cannot deliver and the owner added their own X API bearer token
in Me › Connectors (`xKeyLink` / `xKeyUnlink` on `/api/companion`; checked with one read of post 20), the X API v2 is
asked instead, billed to that owner's app. The token is sealed with the connector key (`src/secrets.mjs`, AAD
`x:<companionId>`, table `connector_x`), never returned to clients and never given to the model. The connector
entry shows the source in use and the last source that answered.

Tools (scheduler MCP, chat turns only, never wakes): `read_x_post(url)` for links found later, and
`watch_x_video(url)`: downloads the smallest mp4 of at least ~600 kbit/s (max 80 MB, 10 minutes, else only the
thumbnail with a note), saves 3–6 key frames with ffmpeg and transcribes speech up to 5 minutes with the speech to
text below. Without it, videos get frames and a "transcription is not set up" note.
`watch_video(path)` (#114) is the same frames + transcript pipeline (`src/video-watch.mjs`, shared with `watch_x_video`)
for a video file the owner uploaded (app or Discord DM, found under the companion's `inbox/`). It is a tool the
companion calls on demand, so uploads stay cheap and nothing is decoded until asked. The path must be a regular,
non-linked file inside the companion's own workspace (same rules as `send_file`; no URLs); the bytes are read once,
sniffed as mp4/mov/webm (not by name), copied to a private temp file and decoded there, so the file name never reaches a
command line (ffprobe/ffmpeg get argument arrays). Limits: 80 MB, 10 minutes, 3 / 5 / 6 frames by length, transcript up to
5 minutes. Frames land in `inbox/video-frames/<hash of path>/frame-N.jpg`. The result lists `limits` and `notes`: a
too-long, too-large or undecodable video returns a clear note (or error for size / type / path) instead of a crash.
Only GET requests reach the two APIs and the `pbs.twimg.com` / `video.twimg.com` media hosts; there is no posting,
liking, following or DM access.

## Speech to text (voice messages, X videos)

NVIDIA Nemotron 3.5 ASR (`nvidia/nemotron-3.5-asr-streaming-0.6b`, multilingual, punctuated, detects the language).
`src/asr.mjs` starts one worker (`ops/asr.py`) on the first request and stops it after 10 idle minutes, so the model
only holds memory while it is used. ffmpeg turns any audio or video into 16 kHz mono WAV first; long audio is cut at
quiet points into pieces of at most 40 s. The worker uses the GPU when there is room (10 s of audio ≈ 0.3 s on the
GTX 1060, model ≈ 2.4 GB next to llama-server's 2 GB) and falls back to the CPU (≈ 1.3 s) if CUDA runs out of memory.
It runs offline (`HF_HUB_OFFLINE`), with `XDG_CACHE_HOME` inside its folder so the service sandbox can write it.

Setup, once, outside the service sandbox (folder `~/personal-agent-data/asr`, or `COMPANION_ASR_DIR`):

    cd ~/personal-agent-data/asr
    uv venv --system-site-packages --python /usr/bin/python3 venv
    uv pip install --python venv/bin/python 'transformers==5.20.2' librosa \
      torch==2.7.1 torchaudio==2.7.1 torchvision==0.22.1 --index-url https://download.pytorch.org/whl/cu126 --extra-index-url https://pypi.org/simple
    venv/bin/python -c "from huggingface_hub import snapshot_download as s; s('nvidia/nemotron-3.5-asr-streaming-0.6b', local_dir='nemotron-3.5-asr-streaming-0.6b')"

The server enables speech to text when `venv/bin/python` and `nemotron-3.5-asr-streaming-0.6b/model.safetensors`
exist there; otherwise voice uploads are refused and X videos get no transcript.
