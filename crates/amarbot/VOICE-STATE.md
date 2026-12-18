# Issue: Amarbot keeps talking about the previous request after the agent has answered

Status: investigation write-up, no code changed.
Scope: `crates/amarbot` (TS client + Go Pion peer) and the daemon's voice intent
judging in `crates/daemon/src/service/voice_intent.rs` + `crates/daemon/src/rpc/handler.rs`.

> Part 1 below is the current state and the real problem. Part 2 is context on
> the intended two-model architecture, appended afterwards so it does not
> replace the problem statement.

## Part 1 — the problem as it stands

### What the user hears

1. They ask something hands-free. The agent works on it and returns a result
   (the chat shows the reply, the reply is spoken or partly spoken).
2. They then say something new — a follow-up, a correction, or a fresh request.
3. Instead of the new speech being handled as *new* input, Amarbot carries on
   about the **previous** request: it resumes/continues the old reply, answers a
   "status"-style sentence about the old task, or the new instruction is quietly
   swallowed while old narration plays.

It is intermittent, which fits a state-machine bug rather than a prompt bug: it
depends on what the client's local turn state looks like at the moment the new
speech arrives.

### How routing works today

Every hands-free utterance is routed by one of four states. The state is the
cross product of two booleans: `screen` (is this hands-free speech?) and
`interrupting` (did the speech start over agent work or a playing reply?).

| # | `screen` | `interrupting` | Daemon call | What the model may answer |
|---|----------|----------------|-------------|---------------------------|
| 1 | yes | no | `classify_voice_intent` | `YES` / `NO` — addressed or not |
| 2 | yes | yes | `classify_interruption(screen = true)` | `STATUS, PROMPT, REPLACE, STOP, QUIET, WAIT, CONTINUE, ACK, NO` |
| 3 | no | yes | `classify_interruption(screen = false)` | same labels, `NO` becomes `backchannel` |
| 4 | no | no | nothing — prompt goes straight to the agent | — |

Where each part is decided:

- `screen` — `intent_chat_id.is_some()` in `transcribe_audio_rpc`,
  `crates/daemon/src/rpc/handler.rs:633`. The client passes `intent_chat_id`
  only for `voice_activity` speech (`crates/amarbot/src/recording-conversation.ts`,
  `runBrowserVoiceTurn`'s `checkIntent`).
- `interrupting` — **the client's claim**, taken verbatim:
  `let interrupting = p.interrupting;` (`handler.rs:632`).
- The prompts that make the two classifiers behave differently live in
  `crates/daemon/src/service/voice_intent.rs`: `SYSTEM_PROMPT` (YES/NO screening)
  and `INTERRUPTION_PROMPT`, whose first sentence is
  "You classify speech a user said to an AI coding agent **while the agent was
  busy working on a request or reading its reply aloud**".

So the whole semantic intent layer is conditioned on a boolean that the browser
computes from its own local guess. The daemon has the real state
(`session_state.turn.status`, `pending_requests`, `prompt_queue`) and never
compares it with the claim.

### Where the client's `interrupting` guess comes from

Both client paths compute the same expression:

- WebRTC peer client, `crates/amarbot/src/conversation.ts:463`
- Recording/browser client, `crates/amarbot/src/recording-conversation.ts:232`

```ts
const interrupting =
  previous !== undefined ||
  background.size > 0 ||
  hold.pending() ||                                  // <- sticky, see below
  (options.playback?.isPlaying?.() ?? false);
```

and the Go peer adds its own fallback on top:

```go
// crates/amarbot/pion/voice/session.go:118
interrupting := event.Interrupting || s.turn != nil || len(s.background) > 0
```

None of these four inputs is the agent's actual turn status. They are all
"something of mine is still alive", which is not the same question as "is there
work or speech to interrupt". That is the conditioning problem: the state is
inferred, not observed.

### Concrete mechanisms that produce the reported behaviour

#### 1. `pause` is sticky, and stale held sentences are flushed late (highest suspicion)

`crates/amarbot/src/speech-hold.ts` keeps spoken replies in `held` and a
`paused` flag:

- `apply("pause")` sets `paused = true` (`speech-hold.ts:126`).
- `paused` is only cleared by `clear()` or by `apply()` with any other action
  (`speech-hold.ts:135`). A turn ending does **not** clear it.
- `pending()` returns `paused || held.length > 0` (`speech-hold.ts`), and
  `pending()` is part of `interrupting`.

Sequence:

1. User says "wait" while reply A is playing → `paused = true`, the rest of
   reply A is parked in `held`.
2. Turn A ends. The chat shows the answer. Nothing resets `paused`.
3. User speaks again — a normal new request B. `interrupting` is now `true`
   from `hold.pending()` alone, so state #2/#3 runs instead of #1.
4. The interruption classifier judges B against reply A and usually returns
   `PROMPT`, which `apply()` treats as the `default` branch → `paused = false;
   flush()` → **the parked sentences of reply A are spoken now**, while B is
   only being queued.

Result: the agent has already answered, the user asked something new, and
Amarbot is audibly still narrating the old answer.

#### 2. A new request is judged as an interruption of a task that already finished

If any of `background`, `hold.pending()`, or playback state is stale, the daemon
runs `classify_interruption`. That prompt asserts the agent is busy and offers
labels such as `STATUS`, `ACK`, `QUIET`. The model then legitimately answers
about the old request:

- `STATUS` → the peer replies from its pre-captured snapshot
  (`session.go:366-380`): "The agent is still working." / "The task has
  finished." — a sentence about the previous request, not the new one.
- `ACK` / `QUIET` / `WAIT` → `finish(current, "ignored", …)`
  (`session.go:362`), so the new speech is dropped and the old reply resumes.
- `NO` (state #3) → `action = "backchannel"`, again ignored.

Only `PROMPT`/`REPLACE` ever reach the agent. A correct new request can never be
routed correctly when it is classified in the wrong state.

#### 3. `REPLACE`/`STOP` against a finished turn silently discards the instruction

`processAudio` (`session.go:326-345`) pins a chat snapshot before recognition and
cancels only when `state.Turn.Status == "started"`. If nothing is running:

- `failed` stays `false`, so `action` stays `replace`;
- `finish(current, "ignored", …)` drops the speech (`session.go:362`), and
- the voice panel only surfaces `ignored` text when the action is `prompt` or
  absent (`amarbot-voice-panel.tsx`, the `event.phase === "ignored"` branch).

So "actually, forget that — do X instead" said right after a completed turn is
thrown away with no feedback and nothing sent, which the user experiences as the
assistant staying on the previous request.

Note the `failed = true` at `session.go:332` looks inverted: it presets failure
when a turn *is* running, then clears it if the cancel succeeds. Any path that
skips the cancel block keeps a stale `failed` meaning.

#### 4. Detached turns keep speaking after the screen moved on

A turn whose capture ended is detached and left in `background`
(`conversation.ts`, `recording-conversation.ts`) so its prompt still arrives and
its reply still plays. Its audio is deliberately released only when the newer
speech resolves. If the newer speech resolves to `backchannel`/`prompt`, the old
turn's remaining sentences play — which is intended for a genuine "mm-hmm", but
indistinguishable from the bug above once the state is wrong.

#### 5. The judgement fails open to the *interrupting* branch

`VOICE_INTENT_TIMEOUT` is 1500 ms (`voice_intent.rs`). On timeout:

- non-interrupting speech → `addressed = true`, `checked = false`, sent anyway
  (fine);
- interrupting speech → `action = Some(Prompt)` (`voice_intent.rs`,
  `classify_interruption` error arm) — so a failed check silently becomes a
  queued prompt against the old context.

The two error paths therefore disagree about what "unknown" means, and the
interrupting one is the one that can pile onto finished work.

#### 6. Two clients, two copies of the state machine

`crates/amarbot/src/conversation.ts` and
`crates/application/src/lib/amarbot-browser-turn.ts` + the Go peer
(`pion/voice/session.go`) each re-derive the same state, and only one of them
talks to the daemon per session. Desktop WebRTC, desktop recordings, and remote
web therefore disagree about when a turn is "over", which is why the symptom is
hard to reproduce.

### Why fixing the prompt alone will not work

`INTERRUPTION_PROMPT` is not wrong — it is asked an impossible question when the
state is stale. Prioritising "answer about the previous request" over "route the
new request" is the correct behaviour *given* `interrupting = true`. The state
has to be right before the classifier can be.

### Suggested direction (not implemented)

1. **Let the daemon own the state.** `transcribe_audio` should derive it from
   `session_state.turn.status`, `pending_requests`, and `prompt_queue`, not
   trust `interrupting` from the caller. Keep the field for compatibility, but
   treat it as a hint and reconcile it: if the chat says no turn is `started`
   and nothing is queued, judge state #1/#4 regardless of what the client sent.
2. **Return the state with the result**, so the client can correct itself
   (`idle | working | awaiting_input | speaking`), and the client's hold/playback
   logic can reset on it.
3. **Reset the conversation's spoken-reply state on terminal events.**
   `hold.clear()`/`paused = false` when the last turn ends, so `pending()` cannot
   leak into the next utterance.
4. **Never drop a `replace`/`stop_work` classification.** If there is nothing to
   cancel, send the speech as a normal prompt instead of `ignored`, and tell the
   client it was routed that way.
5. **Make "unknown" mean the safe branch** in both classifiers, consistently.
6. **Add regressions** next to the existing fixtures:
   - `crates/amarbot/tests/conversation-lifecycle.test.ts` and
     `recording-conversation.test.ts`: speak after a completed turn while a
     previous reply is paused/held, assert the next utterance is *not*
     `interrupting` and that no old sentences are replayed.
   - `pion/voice/session_test.go`: `interrupting` must be false after
     `finish`, including when a detached turn finished first.
   - `voice_intent.rs`: a case where the client claims `interrupting` but the
     chat's last turn is `completed`.

---

## Part 2 — context: the two models (intended architecture)

Part 1 is the current state. This part is what the system is meant to be, so the
fixes above can be read as steps toward it rather than as local patches.

### 2.1 There are two models, and they are not interchangeable

| | Conversational model ("the small model") | Agent model ("the agent") |
|---|---|---|
| Role | First point of contact. Decides what the speech *is* and answers what it can. | Does the actual work: reads files, runs commands, edits code, reasons for a long time. |
| Identity | `deepseek/deepseek-v4.1-flash-1017` through Amarcode's keyless gateway (`crates/daemon/src/service/voice_intent.rs`) | Whatever ACP agent is selected for the chat (Claude, Codex, Gemini, …), configured on the Amarbot screen |
| Speed | Sub-second, small context (4 recent messages, 400 chars each) | Seconds to minutes, full workspace |
| Should own | chit-chat, quick questions ("how far along?", "what are you doing?"), acknowledgements, screening (is this even for the agent?), routing/hand-off, control intent ("stop", "wait", "forget that, do X") | the task itself, plus narration of its own work |
| Woken by | every utterance | only a decision made by the small model |

Supporting cast, not decision makers: Whisper (`openai/whisper-large-v3-turbo`)
turns audio into text, Qwen TTS (`qwen/qwen-audio-3.1-tts-flash`) turns text back
into speech. Both go through the same gateway as the small model
(`crates/model-gateway/src/index.ts` proxies `/chat/completions`,
`/audio/transcriptions`, `/audio/speech`).

**The rule that should hold everywhere:** speech is transcribed, then handed to
the small model. The small model either answers it itself, or hands it to the
agent. The agent is never the first thing that hears a sentence.

### 2.2 The routing decision, as it should be shaped

```
mic → TEN VAD (local, no upload) → WAV/Ogg → whisper → transcript
                                                          │
                                              ┌───────────▼────────────┐
                                              │ conversational model   │
                                              │ + current chat state   │
                                              └───────────┬────────────┘
        ┌──────────────┬──────────────┬────────────────────┼─────────────┐
        ▼              ▼              ▼                    ▼             ▼
   withhold        answer itself   control              hand off      narration
 (not for the    (chit-chat,     (stop / wait /      (new task →     while the
  agent)          status, quick   resume / replace)   enqueue for      agent
                  questions)                          the agent)       works
```

Hand-off carries `voiceContext` (`crates/amarbot/src/voice-turn.ts`). That guidance –
"your reply is read aloud, lead with a short conversational answer" — is the only
thing that keeps agent output speakable. It is a prompt-level trick, and it is
the reason hand-off quality varies by agent.

Compare with Part 1: today only the top half of this picture exists, and the
"interrupting" bit of it is guessed by the client instead of read from the chat.

### 2.3 What "organic" concretely means here

1. **No dead air.** Something answers within a second, even if the only correct
   answer is "still digging, give me a minute." Today the small model never
   speaks, so the only sounds are the agent's, which arrive late.
2. **Cheap turns stay cheap.** "Mm-hmm", "okay", "hold on", "what did you just
   say?" should not create chats, runs, or messages. Today they either become
   agent prompts or get silently dropped (Part 1, mechanisms 2 and 3).
3. **Barge-in is graceful, not destructive.** When the user talks over a reply,
   playback pauses on a sentence boundary and the reply is *kept* so it can
   resume from that sentence (`speech-hold.ts`). The design is right; its only
   flaw is that the hold outlives the turn that created it (mechanism 1).
4. **The user can always tell who is talking.** Acknowledgements and status from
   the small model, work narration from the agent. When the two blur, the user
   hears old work narrated after asking something new.

### 2.4 How to read the gap

The small model is currently wired in as a **classifier only** — it answers
`YES`/`NO`, or picks one of nine actions. It is never a responder, and its
opinion is conditioned on a boolean the browser invents. Meanwhile the quick
answers it should be giving are hardcoded English strings in the Go peer
(`pion/voice/session.go` ~366–380, mirrored in `amarbot-browser-turn.ts`).

The target: the daemon computes `idle | working | speaking | awaiting-input`
from the chat snapshot and passes it to the small model as input, and the small
model returns a structured decision — `{ kind: "chat" | "task" | "control" |
"withhold", action?, reply?, task? }` — instead of a single word. Fixes 1–5 in
Part 1 are the minimum needed for that decision to be trustworthy.

### 2.5 Open questions

1. Does the small model also decide **queue vs replace** for a new task while
   one is running, or is that purely a user command?
2. Who speaks during a long run — the small model with stall messages ("still
   on it"), or only the agent's own narration?
3. Does `chat` speech leave a transcript line in the chat, or stay voice-only?
4. Should the small model stream (first token < 300 ms) so acknowledgements can
   start before the sentence is complete?

---

## How this was verified

Read-only inspection: `crates/daemon/src/rpc/handler.rs`,
`crates/daemon/src/service/voice_intent.rs`, `crates/protocol/src/rpc.rs`,
`crates/amarbot/src/{conversation,recording-conversation,speech-hold,voice-turn}.ts`,
`crates/application/src/lib/amarbot-browser-turn.ts`,
`crates/application/src/components/amarbot-voice-panel.tsx`,
`crates/amarbot/pion/voice/session.go`, `crates/model-gateway/src/index.ts`, and
`crates/amarbot/README.md`.

No tests were run and no behaviour was changed; the sequences in Part 1 are
traced from the source, not from a captured session. A recorded session with the
`transcript`/`ignored`/`action` events for the failing turns would confirm which
of mechanisms 1–3 is firing.
