# Amarbot

Amarbot is a real-time voice client and a Pion WebRTC peer. The TypeScript package is UI-independent so Amarcode Desktop, the web app, or another browser client can host it. The Go module provides signaling and the hooks where voice processing and agent integration can attach.

## Run the scaffold

From the repository root, run `bun install` and `bun run --cwd crates/amarbot check`. Then start the signaling server:

```sh
cd crates/amarbot/pion
go run ./cmd/amarbot
```

The development server listens on `127.0.0.1:8788`. It serves `GET /healthz` and accepts an SDP offer at `POST /offer`. Point the host application's development proxy at the offer route so the browser uses a same-origin URL.

```ts
import { connectVoicePeer } from "@amarcode/amarbot";

async function startVoice(audioElement: HTMLAudioElement) {
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  try {
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("Microphone returned no audio track");

    const peer = await connectVoicePeer({
      offerUrl: "/offer",
      microphone: track,
      onRemoteAudio: (track) => {
        audioElement.srcObject = new MediaStream([track]);
      },
      onTiming: (timing) => console.log(timing),
    });

    return {
      peer,
      disconnect() {
        peer.close();
        audioElement.srcObject = null;
        stream.getTracks().forEach((track) => track.stop());
      },
    };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
}
```

The host owns microphone permission, playback, and track cleanup. The default Go command consumes incoming audio and leaves the outbound Opus track silent. An application can provide a per-peer handler through `OfferHandler.NewSession` to receive audio and write outbound Opus RTP.

## Media and turn control

- Audio uses WebRTC media tracks. The ordered, reliable `amarbot.control.v1` data channel carries speech boundaries, interrupt requests, acknowledgements, and timing probes.
- A speech event carries a turn ID and says whether its boundary came from a manual control or voice activity detection. The host supplies those boundaries.
- An interrupt carries a request ID, target ID, scope (`playback`, `response`, or `agent`), and reason (`barge_in`, `user_stop`, or `superseded`). The target identifies the playback item, response, or agent run. Playback can stop immediately in the client. The Go hook decides whether it accepts cancellation for the specified target. An acknowledgement reports acceptance only. The default peer declines all interrupts.
- Timing callbacks report local offer readiness, remote answer application, control-channel readiness, and control round-trip time. Future voice processing can measure speech end to first audible response and interruption to silence independently.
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

The default Pion command still runs the transport scaffold. Voice activity detection, playback buffering, speech models, and wiring a specific chat into a Pion session are implementation points for the next slice.
