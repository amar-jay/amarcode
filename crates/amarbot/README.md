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

Voice activity detection, playback buffering, speech models, and Amarcode daemon integration are implementation points for the next slice.
