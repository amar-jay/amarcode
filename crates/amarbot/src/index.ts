import { controlChannel, parseServerControl } from "./protocol";
import type { ClientControl, InterruptAcknowledgement } from "./protocol";

export type {
  ClientControl,
  InterruptAcknowledgement,
  InterruptReason,
  InterruptScope,
  SpeechSource,
} from "./protocol";

export type VoiceTiming =
  | {
      phase: "local_description" | "remote_description" | "control_ready";
      elapsedMs: number;
    }
  | { phase: "control_rtt"; elapsedMs: number };

export interface VoicePeerOptions {
  offerUrl: string;
  microphone: MediaStreamTrack;
  rtcConfiguration?: RTCConfiguration;
  timeoutMs?: number;
  signal?: AbortSignal;
  onRemoteAudio?: (track: MediaStreamTrack) => void;
  onConnectionState?: (state: RTCPeerConnectionState) => void;
  onTiming?: (timing: VoiceTiming) => void;
  onInterruptAcknowledgement?: (event: InterruptAcknowledgement) => void;
  onControlError?: (message: string) => void;
}

export interface VoicePeer {
  send(event: ClientControl): void;
  probeLatency(): void;
  close(): void;
}

function waitForState(
  target: EventTarget,
  events: string[],
  ready: () => boolean,
  failed: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      for (const event of events) target.removeEventListener(event, check);
      signal.removeEventListener("abort", abort);
    };
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const check = () => {
      if (ready()) {
        cleanup();
        resolve();
      } else if (failed()) {
        cleanup();
        reject(
          new Error("Amarbot WebRTC connection closed before it was ready"),
        );
      }
    };
    if (signal.aborted) {
      abort();
      return;
    }
    for (const event of events) target.addEventListener(event, check);
    signal.addEventListener("abort", abort, { once: true });
    check();
  });
}

export async function connectVoicePeer(
  options: VoicePeerOptions,
): Promise<VoicePeer> {
  if (
    options.microphone.kind !== "audio" ||
    options.microphone.readyState === "ended"
  ) {
    throw new Error("Amarbot requires a live audio track");
  }
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 15_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeout])
    : timeout;
  signal.throwIfAborted();

  const startedAt = performance.now();
  const peer = new RTCPeerConnection(options.rtcConfiguration);
  const close = () => {
    pendingProbe = undefined;
    peer.close();
  };
  let pendingProbe: { id: string; sentAt: number } | undefined;
  const mark = (phase: Exclude<VoiceTiming["phase"], "control_rtt">) =>
    options.onTiming?.({ phase, elapsedMs: performance.now() - startedAt });

  try {
    peer.addTransceiver(options.microphone, { direction: "sendrecv" });
    const control = peer.createDataChannel(controlChannel);
    peer.ontrack = ({ track }) => {
      if (track.kind === "audio") options.onRemoteAudio?.(track);
    };
    peer.onconnectionstatechange = () =>
      options.onConnectionState?.(peer.connectionState);
    control.onmessage = ({ data }) => {
      const message = parseServerControl(data);
      if (message?.type === "interrupt_ack")
        options.onInterruptAcknowledgement?.(message);
      if (message?.type === "error") options.onControlError?.(message.message);
      if (message?.type === "pong" && pendingProbe?.id === message.id) {
        const elapsedMs = performance.now() - pendingProbe.sentAt;
        pendingProbe = undefined;
        options.onTiming?.({ phase: "control_rtt", elapsedMs });
      }
    };

    await peer.setLocalDescription(await peer.createOffer());
    await waitForState(
      peer,
      ["icegatheringstatechange", "signalingstatechange"],
      () => peer.iceGatheringState === "complete",
      () => peer.signalingState === "closed",
      signal,
    );
    mark("local_description");
    const response = await fetch(options.offerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(peer.localDescription),
      signal,
    });
    if (!response.ok)
      throw new Error(`Amarbot signaling failed (HTTP ${response.status})`);
    await peer.setRemoteDescription(await response.json());
    mark("remote_description");
    await waitForState(
      control,
      ["open", "close", "error"],
      () => control.readyState === "open",
      () => control.readyState === "closed" || control.readyState === "closing",
      signal,
    );
    mark("control_ready");

    function send(message: ClientControl | { type: "ping"; id: string }) {
      if (control.readyState !== "open")
        throw new Error("Amarbot control channel is closed");
      control.send(JSON.stringify(message));
    }

    return {
      send,
      probeLatency() {
        const id = crypto.randomUUID();
        const sentAt = performance.now();
        send({ type: "ping", id });
        pendingProbe = { id, sentAt };
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
