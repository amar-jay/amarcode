# Issues

## 1. Keep remote voice audio off the daemon tunnel

A remote daemon does not transcribe: it relays each recording to Amarcode's transcription gateway, so audio crossed the tunnel and then the internet again after the user stopped speaking. Remote connections are also not persistent (one connection per RPC), so streaming audio over them is a poor fit.

In remote mode, the client sends the recording straight to the gateway, with recognition hints fetched from the daemon ahead of time, and sends the daemon only the transcript. Sending audio to the daemon remains the fallback when the gateway is unreachable or the daemon predates `transcription_hints`. Local desktop voice is unchanged.

The client uploads Ogg/Opus (WebCodecs, 24 kb/s, about a tenth of WAV) where the runtime can encode it, verified in Chromium and WebKitGTK 2.52, and WAV elsewhere. The daemon fallback stays WAV, so a gateway model that rejects Opus still recovers.

Next: confirm the AssemblyAI fallback model accepts Opus, check Safari, and compare end-of-speech to first useful audio on real remote connections.

## 2. Make Amarbot a conversational proxy for one Amarcode chat

Amarbot is the voice assistant the user talks to. It has its own conversation, scoped to one Amarcode chat. The coding agent handles work in that chat, and Amarbot follows its ACP events and can act on them. The Amarcode chat is the anchor even if its ACP session changes.

- **From user to agent.** Amarbot receives transcribed speech and interprets it using the conversation, earlier requests, and the known workspace state. When the intent is clear, it corrects likely transcription errors and writes a precise technical prompt for the agent, preserving the user's intent and constraints.
- **Clarification and authority.** If Amarbot cannot understand the request, cannot resolve what the user is referring to, or sees a consequential departure from the established scope, it asks a focused question before sending work. The farther a decision is from the prior request and current workspace state, the more it needs explicit direction from the user.
- **From agent to user.** Amarbot turns ACP progress, questions, and results into conversational replies. It relays the user's answers to the agent with the relevant context. If the user asks why the agent took an approach and the available events do not explain it, Amarbot asks the agent and relays its explanation.
- **Working memory.** Keep enough recent context to track references, clarifications, and what Amarbot already relayed. Saving a separate Amarbot transcript across reopenings is optional.

## 3. Persist Amarbot voice sessions

Amarbot's conversation exists only inside the daemon process. `VoiceConversations` in
`crates/daemon/src/service/voice_intent.rs` keeps a
`HashMap<chat_id, Arc<Mutex<VoiceMemory>>>`, and `VoiceMemory` holds `history`,
`summary`, `clarification`, `active_handoff`, `constraints`, `summarized_until`,
`compacting`, and `retry_after`. Nothing there is written to the `store`: there is no
voice aggregate under `crates/daemon/src/store/`, and migrations `0001`–`0011` define
no voice table. A daemon restart, a release update (`crates/daemon/src/update/`), or a
switch to another daemon instance therefore starts Amarbot with no memory of the
conversation, even though the chat it was scoped to is still there.

The memory is also dropped under pressure rather than spilled: `judge()` evicts an
otherwise unreferenced chat entry as soon as `chats.len() >= 64`, and each entry's
`history` is trimmed by `foreground_start()`/`MAX_UNSUMMARIZED_CONTEXT_CHARS` into a
`SUMMARY_CHARS` summary. The client keeps nothing either: `VoiceTurnEvent` phases in
`crates/amarbot/src/protocol.ts` drive the panel's live display, and the transcript is
only spoken and emitted — the chat stores the agent's prompt, not what Amarbot heard.

So a session cannot be inspected after the fact, and the only record of what the user
said is the prompt Amarbot wrote. Persisting the exchanges per chat would also let a
reopened window show the voice conversation, and would make issue 2's optional
transcript a store read rather than new plumbing.

Next: add a voice aggregate to `store/` (exchanges, summary, clarification, handoff,
constraints, keyed by chat), write it before the turn's reply is spoken, and hydrate
`VoiceMemory` from it in `judge()`. Decide whether a daemon-predating client may read it.

## 4. Report Amarbot failures to the daemon log

Amarbot runs in the webview, so its warnings and errors died with the window: nothing
in `crates/amarbot` logs at all, and `createRecordingConversation` reports failures
only through callbacks (`onControlError`, `onHandsFreeError`, `onTurn` with an `error`
phase, `onEchoWarning`, `onSilentInput`). The panel in
`crates/application/src/components/amarbot-voice-panel.tsx` decides what the user sees;
until now it had no way to leave a trace on the daemon host.

The working tree adds that path — `crates/application/src/lib/amarbot-log.ts` posting
`client_log` to `crates/daemon/src/rpc/client_log.rs` under the
`amarcode_daemon::client` target, rate limited to 120 entries per 60 s and bounded per
field. It is uncommitted, and the gaps it leaves are the real work:

- The `@amarcode/amarbot` package still has no logger, so capture and echo failures are
  only visible if the panel forwards them. Its own state — echo delay, `stats`,
  `echoWarning`, a turn that opened on echo — is measured but not reported.
- `amarbotLog` drops its queue when the daemon predates `client_log`, and caps pending
  entries at 50. A daemon that fails mid-turn loses the entries explaining why.
- Transcription and intent failures are reported (`amarbot-browser-turn.ts`), but the
  daemon side of a failed turn — a `judge()` timeout at 2.5 s that silently fails open
  to `TASK`, a gateway summary failure — is only in the app's console unless the client
  says so.

Next: forward every `onControlError`/`onHandsFreeError`/`onEchoWarning` and each failed
`judge()` from the panel, log the echo `stats` when barge-in stays off, and confirm the
daemon log keeps enough detail to diagnose a turn without the client's console.

## 5. Stop over-elaborating prompts sent to the agent

The intent model rewrites the user's speech into the prompt the agent receives. `JUDGE_PROMPT`
(`crates/daemon/src/service/voice_intent.rs`) tells it to "Write TASK: followed by a precise
technical prompt", and `crates/application/src/lib/amarbot-browser-turn.ts` then submits
`prompt ?? transcript` — the original transcript is never sent, so the rewrite is not an
addition to the user's words, it replaces them. With `JUDGE_MAX_TOKENS = 400` to spend, a
short request can arrive as a page of restated context.

Constraints compound it. The model may append `CONSTRAINTS:` with the full updated set,
which `judge()` keeps in `VoiceMemory.constraints` and re-injects on every later turn as
"Explicit user constraints carried forward from this conversation". A one-line addition
like "also run the tests" can therefore reach the agent as a rewritten spec plus the
entire constraint history.

The user's own words are already grounded: `voiceContext` in
`crates/amarbot/src/voice-turn.ts` warns the agent that the text came from speech
recognition and that identifiers may be misheard. That guidance makes the elaborate
rewrite largely redundant, and it costs latency and tokens on every turn.

Next: limit the rewrite to what recognition cannot supply — resolved references, corrected
identifiers, and the intent verb — and keep it proportionate to the transcript. Send the
transcript alongside the prompt so the agent can see what was actually said, and measure
prompt length against transcript length per turn before changing the prompt text.

## 6. Make the spoken answer sufficient but still concise

The reply is read aloud, so the spoken summary is the entire answer a voice user gets.
There is no chat to fall back on: the panel may be the only surface open, and in a
hands-free or remote session there may be no screen at all.

The requirement is a compression, not a cap. The summary must be sufficient — enough
detail for the user to understand what the agent actually did and what it means for
them — and at the same time still concise *relative to the agent's reply*: a long,
tool-heavy answer should come back as a few sentences rather than a paragraph per step,
and a one-line answer should be spoken almost as-is, not padded into a summary.

`summarizeAgentReply` (`crates/application/src/lib/amarbot-agent-summary.ts`) measures
the wrong thing. It asks for "one or two short sentences", caps the gateway call at
`max_tokens: 160`, and rejects any answer longer than a fixed `maxSpokenLength = 360`,
a constant that does not depend on how long the agent's reply was. Replies already
under that length with no formatting are spoken raw and never summarized. So the budget
is fixed rather than proportional: the same 360 characters for a two-line answer and
for a fifty-step one, which is more than enough for the first and far too little for the
second.

When the gateway is slow, fails, or returns something unusable, the fallback is the
first paragraph of the agent's Markdown, and then — line 78 — "The agent finished. Its
reply is in the chat." That is wrong on its face, since the user has no access to the
chat. The agent-facing `voiceContext` in `crates/amarbot/src/voice-turn.ts` says the
same thing ("leave code, long lists, and details to the chat"), which is fine for an
incidental answer but not for the result of the work.

Two sentences are sufficient when two sentences carry the outcome — what was asked, what
changed, what it means, and whether anything is left open. "Check the chat" is never one
of them, and neither is a bare "done" that leaves the user unable to say what was done.

Next: scale the spoken budget with the agent's reply — a short reply stays short, a long
one is compressed rather than truncated at a fixed 360 characters — and keep the
summary proportionate to what it summarizes. Each summary should say what was done and
where, what it means for the user, and any blocker, failure, or unverified step, in plain
prose with no Markdown, no code listing, and no paths that are unreadable aloud. Replace
the "reply is in the chat" fallback with an account of the outcome that stands on its own
even when the gateway is unavailable. Test it against a reply that is mostly tool output
and a diff, where the opening paragraph says nothing, and against a one-line reply, where
the raw text is already sufficient and the summary must not subtract anything.


