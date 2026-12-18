# Amarbot

Amarbot is a real-time voice client and a Pion WebRTC peer. The TypeScript package is UI-independent so Amarcode Desktop, the web app, or another browser client can host it. The Go module provides signaling and the hooks where voice processing and agent integration can attach.

## Preview voice in Amarcode Desktop

With a local Amarcode daemon running, start the desktop development app from the repository root:

```sh
bun run app:dev
```

`scripts/prepare-desktop-daemon.ts` builds the Pion peer as a bundled sidecar (Go is required). The desktop app starts it on the first **Start voice**, on an ephemeral loopback port with a per-launch token, and relays the WebRTC offer through the `amarbot_offer` command. The peer exits when the app does. It uses the desktop app's `AMARCODE_DAEMON_ADDR`.

Desktop webviews can use WebRTC or submit completed 16 kHz mono WAV recordings through the native app. Both paths capture microphone audio in an `AudioWorklet` and run the bundled TEN VAD WebAssembly speech detector locally, so turns without detected speech are never uploaded. The panel disables **Start voice** and explains the limitation when Web Audio (`AudioWorklet`) or WebAssembly is unavailable.

Spoken replies stream from Amarcode's gateway (`/v1/audio/speech`, `qwen/qwen-audio-3.1-tts-flash`) as 24 kHz PCM through `createStreamingSpeechPlayback`, which plays audio as it arrives and requests the next sentence while the current one plays. If the gateway fails, the rest of the turn falls back to browser speech synthesis, and the gateway is skipped for a minute. On Linux webviews without speech synthesis, the fallback synthesizes replies locally using FFmpeg with the `flite` filter and its English `slt` voice. FFmpeg must be installed on the desktop host for this fallback.

To preview voice in a browser instead, start the peer and the web development server in separate terminals. Vite proxies `/amarbot/offer` to the peer:

```sh
(cd crates/amarbot/pion && AMARBOT_ALLOW_LOCAL_CHAT_SELECTION=1 go run ./cmd/amarbot)
VITE_AMARBOT_VOICE=1 bun run dev
```

Open **Amarbot** from the sidebar, choose a workspace and an available agent, and select **Start voice**. Amarbot creates a new conversation for the session. Use **Talk** and **Send recording** for manual turns, or enable **Hands-free** after connecting. **Mute microphone** discards an unfinished recording and blocks new speech input while replies can continue. **Silence reply** clears voice playback while the agent continues in the chat. **End voice** releases the microphone.

Before a hands-free turn reaches the agent, the daemon checks whether it was meant for the agent as part of transcription, using the transcript and the chat's last few messages (`transcribe_audio` with `intent_chat_id`, judged by DeepSeek through Amarcode's model gateway), so a remote client makes no extra round trip. Speech for someone else, such as a phone call or a side conversation, is not sent: the Amarbot screen shows it as **Not sent** with a **Send anyway** button, which queues it as a written prompt whose reply appears in the chat. Push-to-talk turns are never checked, since pressing **Talk** already says the speech is for the agent. If the check fails or takes longer than 1.5 seconds, the speech is sent.

Amarbot uses the selected workspace and agent. The Amarbot screen shows the agent's session options, such as model, reasoning level, and mode. By default Amarbot picks the lowest reasoning level and the most permissive mode the agent offers, and **Approvals** approves every request the agent still sends. Choices made on the Amarbot screen are remembered per agent and do not change the chat composer's options. With **Approve edits** or **Ask me**, respond to remaining requests directly on the Amarbot screen. **Stop voice turn** stops recording or waiting for the spoken reply. Once the prompt reaches the daemon, the agent can keep working. In WebRTC mode, **Cancel prompt** removes a queued voice request and **Stop agent** targets the exact running turn. Both leave other queued turns in place. Leaving the Amarbot screen ends voice capture and playback.

## Run a voice conversation

Start the Pion peer beside a running Amarcode daemon. Set `AMARBOT_CHAT_ID` to an existing chat and `AMARBOT_AGENT_ID` to an available agent. Set `AMARCODE_DAEMON_ADDR` if the daemon uses a nondefault loopback TCP listener.

```sh
cd crates/amarbot/pion
AMARBOT_CHAT_ID=your-chat-id AMARBOT_AGENT_ID=your-agent-id go run ./cmd/amarbot
```

The peer listens on `127.0.0.1:8788` unless `AMARBOT_ADDR` names another loopback address; port `0` picks a free port, which the peer prints as `AMARBOT_LISTENING <addr>` on stdout. Set `AMARBOT_TOKEN` to require `Authorization: Bearer <token>` on every request, and `AMARBOT_EXIT_WITH_STDIN=1` to exit when stdin closes. Point the host application's development proxy at `POST /offer` and preserve the original loopback Host header. Browser offers must use the same origin as the host application. Closing the voice control channel releases the server-side session.

```ts
import {
  connectVoiceConversation,
  createBrowserSpeechPlayback,
} from "@amarcode/amarbot";

async function startVoice() {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  try {
    const microphone = stream.getAudioTracks()[0];
    if (!microphone) throw new Error("Microphone returned no audio track");

    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone,
      handsFree: true,
      playback: createBrowserSpeechPlayback(),
      onTurn: (event) => console.log(event.phase, event.text, event.elapsedMs),
      onTurnTiming: (timing) => console.log(timing.phase, timing.elapsedMs),
    });
    return {
      conversation,
      disconnect() {
        conversation.close();
        stream.getTracks().forEach((track) => track.stop());
      },
    };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
}
```

Call `startSpeaking()` and `finishSpeaking()` for push-to-talk. For hands-free mode, call `await conversation.setHandsFreeEnabled(true)` from a user interaction after connecting. The browser detects speech with TEN VAD and closes the turn after ~800 ms of silence by default. Starting a new turn stops playback immediately. Call `setHandsFreeEnabled(false)` to return to manual operation.

Passing an `AbortSignal` lets the host end the voice session during setup or after connecting. A failed connection or closed control channel also stops playback and releases Amarbot's outgoing track. The host owns the original microphone track and can use `onDisconnect` to release it after unexpected transport loss.

Speech detection runs locally in the browser using an `AudioWorklet` downsampling to 16 kHz mono PCM and the vendored TEN VAD WebAssembly model (`vendor/ten-vad`). Both hands-free and push-to-talk turns are checked for real speech before upload; if the microphone delivers no audio or only digital silence, Amarbot reports it and uploads nothing. Recorded turns trim leading and trailing silence to the speech plus a 300 ms margin before encoding WAV. On WebRTC, the outgoing microphone track stays muted between turns and uses a 160 ms local delay line to preserve speech onset while the detector confirms a new turn. During reply playback, voice barge-in requires more confident speech and defaults to off when the microphone track does not report echo cancellation. Amarbot captures Opus RTP while a WebRTC turn is open, accepts a short media tail, and sends in-memory Ogg audio to the daemon's transcription RPC. The transcript becomes an ordinary prompt in the configured chat. The browser begins speaking complete sentences as the agent produces them. Playback reads link labels and points you to fenced code in the chat, where the full Markdown remains available. An older daemon falls back to speaking the completed reply. Without chat and agent configuration, the Go command runs the transport scaffold.

## Media and turn control

- Audio uses WebRTC media tracks. The ordered, reliable `amarbot.control.v1` data channel carries speech boundaries, interrupt requests, acknowledgements, and timing probes.
- A speech event carries a turn ID and says whether its boundary came from a manual control or voice activity detection. The host supplies those boundaries.
- An interrupt carries a request ID, target ID, scope (`playback`, `response`, or `agent`), and reason (`barge_in`, `user_stop`, or `superseded`). The target identifies the voice turn. An explicit agent stop resolves it to the daemon chat, run, and user-message IDs. Playback can stop immediately in the client. The Go hook decides whether it accepts cancellation for the specified target. An acknowledgement reports acceptance only. The default peer declines all interrupts.
- Timing callbacks report local offer readiness, remote answer application, control-channel readiness, and control round-trip time. Server turn events measure time from the server receiving the speech boundary. The client exposes separate `onTurnTiming` samples for transcript receipt, first reply text, and the speech engine reporting playback start. They use the same browser clock, starting at manual release or the hands-free stop decision. The playback sample includes the synthesis queue and excludes approval announcements.
- The local scaffold exchanges full SDP in one HTTP request. A hosted deployment needs authenticated signaling and a decision about trickle ICE and TURN.

## Connect to an Amarcode daemon

Go session implementations can import `github.com/amar-jay/amarcode/crates/amarbot/pion/daemon`. Call `daemon.NewLocal("")` for the daemon's default TCP listener at `127.0.0.1:43821`, or pass an explicit loopback address. The adapter uses the daemon's local JSON-line RPC.

The adapter's wire types, method names, protocol version, and message limit are generated from `crates/protocol`. Run `bun run protocol:generate` after changing the Rust contract and `bun run protocol:check` to check both generated clients.

For a voice session attached to a chat:

1. Use `ListChats` or `CreateChat` and choose an agent from `ListAgents`.
2. Open `Subscribe(ctx, daemon.EventFilter{ChatID: chatID})` before submitting. Read events with `Next` and use `GetChat` to recover history, the current session snapshot, and the queue after reconnecting. Set `ChatQuery.MessageLimit` to limit the history loaded.
3. Send recognized text with `EnqueuePrompt` and a caller-generated request ID. Keep that ID if delivery is uncertain. `Prompt` is also available for callers that want to wait for turn completion.
4. Use `CancelChat` for an explicit stop of the current daemon chat turn. It also pauses queued follow-ups, which `ResumeQueue` releases. The adapter also exposes `RespondPermission` and `RespondInput` for an application that surfaces pending requests to the user.

Commands and subscriptions use separate connections. Closing a subscription or canceling a Go context releases the connection. An explicit daemon stop is a separate RPC. Bind the chat and agent to the Go session when integrating with Pion. Keep playback and voice-response interruptions local to their respective handlers, since daemon cancellation is chat-wide.

When speech overlaps work or narration, AmarBot holds earlier replies during
recognition. Acknowledgments and follow-ups resume narration. “Wait” pauses
it and “stop” silences it. Progress questions use a session snapshot without
enqueuing another task. Explicit work cancellation and replacement target only
the run and user message observed before transcription. If cancellation cannot
be confirmed, the replacement is withheld and the client reports the failure.
Other queued tasks remain in place.

Streaming playback follows the queued request ID advertised by the daemon. Silencing a reply clears queued speech for the current turn, and a new utterance interrupts playback. The agent can still complete its work in the chat.

If the daemon event connection drops after the agent starts work, Amarbot resubscribes and checks that the daemon still reports the same turn. It resumes without resending chunks already queued for playback. If the daemon restarted or the turn can no longer be identified, the panel directs you to the chat. Reconnecting does not resubmit prompts.

## Voice regression checks

The Go fixture opens a real WebRTC connection, sends synthetic Opus audio, and uses a scripted daemon RPC peer. It checks Ogg framing, prompt correlation, streaming reply chunks during pauses, and interruption without talking to a transcription provider. The daemon's existing ACP integration suite also checks that the request ID reaches the turn event after the user message is stored.

```sh
(cd crates/amarbot/pion && go test ./voice)
cargo test -p amarcode-daemon --test vertical_slice create_chat_prompt_store_and_events
bun test crates/amarbot/tests
```

With Playwright Chromium installed, `bun run --cwd crates/amarbot test:browser` exercises the actual browser `AudioWorklet`, TEN VAD WebAssembly model, WebRTC, and WAV recording paths. It feeds synthesized speech audio and checks hands-free start, mute, unmute, barge-in, push-to-talk, and end detection. The fixture uses neither a microphone nor the daemon.