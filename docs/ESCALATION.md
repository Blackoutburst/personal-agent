# Escalation (#74)

Super agent plan, part 5/7. C-chan resolves most blocked/review deadlocks herself: unblock, reassign, escalate the model,
accept or return a review. Only what truly needs the owner reaches them.

## Hard limits (always the owner, even in manager mode)

Deployments, spending, deleting things, credentials, security. `src/escalation.mjs` (`hardLimit(text)`) is a deliberately
broad keyword check: a false positive costs one short question, a false negative lets an agent act alone.

- **Launches.** `AgentRunner.launch` refuses instructions that ask for a hard-limit action (`HARD_LIMIT`, HTTP 403). The
  run is never queued. The runner's Board reporter raises a **Needs-you** on the ticket, with `choices` "yes, go ahead" and
  "no, do not" (the Board's own custom reply covers "something else"), once per `requestId`. The card's summary is one line
  ("Let coder-2 work on #118? (flagged: deployment)"); the question says what was flagged and shows the instructions, cut at
  a word boundary with "…". `ownerApproval` recognises the
  question by its opening ("Needs your decision (<label> is a hard limit;") and accepts only a **whole** answer from the
  owner in person, trimmed and ignoring case: "yes", "yes." or "yes, go ahead". Everything else is not an approval:
  "yes but not now", "yes, but only staging", "yes-no", "no, do not". The launch then stays refused and the refusal gives
  C-chan the owner's exact answer to read (whole; only an answer too long for the scheduler tool's 8000-character message
  is shortened, and the text then says so). A request raised before this change (text with a "Choices:" line) is still
  recognised by the same opening, so an owner's "yes" on it approves as before; on a retry of the same refused launch it
  is found by its exact old text, but only while it is open and its text was not cut at 600 characters, so nothing new is
  raised. A resolved or cut old request never counts as the existing one: a new launch (new `requestId`) without an open
  question gets a new Needs-you.
- **Agents.** Every agent prompt carries the hard limits. An agent that needs one ends with `BLOCKED: <question>`, which
  already becomes a Needs-you for the owner (#72). If the answer is a pick from a short list, the agent adds one last line
  `CHOICES: <answer 1> | <answer 2>` (2 to 6 answers, at most 60 characters, all different); only then are `choices` sent.
  Anything else sends none: the runner never guesses choices from prose.
- **C-chan.** A new Needs-you request whose text hits a hard limit is flagged in her wake (a fixed label, never Board
  text) and she must not answer it herself.

Not enforced in code: ticket text read by agents, and C-chan's own `resolve_human_request` calls (the Board bridge cannot
see the request text). Those rely on the prompts above.

## Batching

New Needs-you requests found in one 2-minute check become **one** wake (`needsYouBatchPrompt`), not one per request. It
lists numbered requests (ids and ticket numbers only), tells C-chan to resolve the safe ones herself, and send the rest in
one short numbered message with choices ("1 yes, 2 no"). A single request keeps the per-ticket topic routing from #55;
a batch goes to the general chat.

## Answering resolves the Board

C-chan's wake tells her to resolve each matching request with `resolve_human_request`, using the owner's answer for that
number, then confirm in one line. This is model-driven; there is no code path that resolves from chat text.
