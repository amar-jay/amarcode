import { controlChannel, parseServerControl } from "./protocol";
import type {
  ClientControl,
  InterruptAcknowledgement,
  VoiceTurnEvent,
} from "./protocol";

export type VoiceTiming =
  | {
      phase: "local_description" | "remote_description" | "control_ready";
      elapsedMs: number;
    }
  | { phase: "control_rtt"; elapsedMs: number };

/**
 * Delivers the local offer to the Amarbot peer and returns its answer. Hosts
 * that cannot reach the peer over same-origin HTTP (for example a desktop
 * webview) provide this instead of an offer URL. Throw `VoiceOfferError` to
 * report a peer HTTP status.
 */
export type VoiceOfferExchange = (
  offer: RTCSessionDescriptionInit,
  signal: AbortSignal,
) => Promise<RTCSessionDescriptionInit>;

export interface VoicePeerOptions {
  /** Same-origin URL that accepts the offer. Ignored when `exchangeOffer` is set. */
  offerUrl?: string;
  exchangeOffer?: VoiceOfferExchange;
  microphone: MediaStreamTrack;
  rtcConfiguration?: RTCConfiguration;
  timeoutMs?: number;
  /** Aborts setup or closes an established peer. The caller owns the input track. */
  signal?: AbortSignal;
  onRemoteAudio?: (track: MediaStreamTrack) => void;
  onConnectionState?: (state: RTCPeerConnectionState) => void;
  /** Reports unexpected transport loss after setup. */
  onDisconnect?: (error: Error) => void;
  onTiming?: (timing: VoiceTiming) => void;
  onInterruptAcknowledgement?: (event: InterruptAcknowledgement) => void;
  onTurn?: (event: VoiceTurnEvent) => void;
  onControlError?: (message: string) => void;
}

export interface VoicePeer {
  send(event: ClientControl): void;
  probeLatency(): void;
  close(): void;
}

export class VoiceOfferError extends Error {
  constructor(readonly status: number) {
    super(`Amarbot signaling failed (HTTP ${status})`);
    this.name = "VoiceOfferError";
  }
}

function httpOfferExchange(offerUrl: string): VoiceOfferExchange {
  return async (offer, signal) => {
    const response = await fetch(offerUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(offer),
      signal,
    });
    if (!response.ok) throw new VoiceOfferError(response.status);
    return (await response.json()) as RTCSessionDescriptionInit;
  };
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
  const exchangeOffer =
    options.exchangeOffer ??
    (options.offerUrl ? httpOfferExchange(options.offerUrl) : undefined);
  if (!exchangeOffer) {
    throw new Error("Amarbot requires an offer URL or an offer exchange");
  }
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
  let receivedControl: RTCDataChannel | undefined;
  let pendingProbe: { id: string; sentAt: number } | undefined;
  let closed = false;
  let connected = false;
  const close = () => {
    if (closed) return;
    closed = true;
    options.signal?.removeEventListener("abort", close);
    pendingProbe = undefined;
    if (receivedControl) {
      receivedControl.onmessage = null;
      receivedControl.onclose = null;
    }
    peer.ontrack = null;
    peer.onconnectionstatechange = null;
    peer.close();
  };
  const lost = (message: string) => {
    if (closed) return;
    close();
    if (connected) options.onDisconnect?.(new Error(message));
  };
  const mark = (phase: Exclude<VoiceTiming["phase"], "control_rtt">) =>
    options.onTiming?.({ phase, elapsedMs: performance.now() - startedAt });

  try {
    options.signal?.addEventListener("abort", close, { once: true });
    peer.addTransceiver(options.microphone, { direction: "sendrecv" });
    const control = peer.createDataChannel(controlChannel);
    receivedControl = control;
    peer.ontrack = ({ track }) => {
      if (!closed && track.kind === "audio") options.onRemoteAudio?.(track);
    };
    peer.onconnectionstatechange = () => {
      if (closed) return;
      const state = peer.connectionState;
      try {
        options.onConnectionState?.(state);
      } finally {
        if (state === "failed" || state === "closed")
          lost("The Amarbot peer connection closed.");
      }
    };
    control.onclose = () => lost("The Amarbot voice control channel closed.");
    control.onmessage = ({ data }) => {
      if (closed) return;
      const message = parseServerControl(data);
      if (message?.type === "turn") options.onTurn?.(message);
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
    const offer = peer.localDescription;
    if (!offer) throw new Error("The voice offer was not created.");
    const answer = await exchangeOffer(
      { type: offer.type, sdp: offer.sdp },
      signal,
    );
    signal.throwIfAborted();
    await peer.setRemoteDescription(answer);
    mark("remote_description");
    await waitForState(
      control,
      ["open", "close", "error"],
      () => control.readyState === "open",
      () => control.readyState === "closed" || control.readyState === "closing",
      signal,
    );
    mark("control_ready");
    signal.throwIfAborted();
    if (closed)
      throw new Error("The Amarbot voice connection closed during setup.");
    connected = true;

    function send(message: ClientControl | { type: "ping"; id: string }) {
      if (closed || control.readyState !== "open")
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
    signal.throwIfAborted();
    throw error;
  }
}
