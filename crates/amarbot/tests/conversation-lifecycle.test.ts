import { expect, test } from "bun:test";
import { connectVoiceConversation } from "../src/conversation";
import type { VoiceTurnTiming } from "../src/conversation";
import { VoiceOfferError } from "../src/peer";
import type {
  SpeechInput,
  SpeechInputOptions,
  SpeechTurnResult,
} from "../src/speech-input";
import {
  cannotHearMessage,
  noSpeechMessage,
  silentMicrophoneMessage,
  turnLimitMessage,
} from "../src/speech-turns";

class Microphone {
  readonly kind = "audio";
  readyState: MediaStreamTrackState = "live";
  enabled = true;

  clone() {
    return new Microphone();
  }

  stop() {
    this.readyState = "ended";
  }
}

class ControlChannel extends EventTarget {
  readyState: RTCDataChannelState = "open";
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: unknown[] = [];

  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
}

class Peer extends EventTarget {
  readonly iceGatheringState = "complete";
  readonly signalingState = "stable";
  ontrack: unknown = null;
  onconnectionstatechange: unknown = null;
  readonly channel = new ControlChannel();
  outgoing?: Microphone;
  closeCount = 0;
  localDescription?: RTCSessionDescriptionInit;

  addTransceiver(microphone: Microphone) {
    this.outgoing = microphone;
  }

  createDataChannel() {
    return this.channel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "test offer" };
  }

  async setLocalDescription(offer: RTCSessionDescriptionInit) {
    this.localDescription = offer;
  }

  async setRemoteDescription() {}

  close() {
    this.closeCount++;
  }
}

async function withPeer(test: (getPeer: () => Peer) => Promise<void>) {
  const oldPeer = Object.getOwnPropertyDescriptor(
    globalThis,
    "RTCPeerConnection",
  );
  const oldFetch = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  let created: Peer | undefined;
  Object.defineProperty(globalThis, "RTCPeerConnection", {
    configurable: true,
    value: class extends Peer {
      constructor() {
        super();
        created = this;
      }
    },
  });
  Object.defineProperty(globalThis, "fetch", {
    configurable: true,
    value: async () => Response.json({ type: "answer", sdp: "test answer" }),
  });
  try {
    await test(() => {
      if (!created) throw new Error("No WebRTC peer was created");
      return created;
    });
  } finally {
    if (oldPeer)
      Object.defineProperty(globalThis, "RTCPeerConnection", oldPeer);
    else Reflect.deleteProperty(globalThis, "RTCPeerConnection");
    if (oldFetch) Object.defineProperty(globalThis, "fetch", oldFetch);
    else Reflect.deleteProperty(globalThis, "fetch");
  }
}

test("a rejected offer preserves the HTTP status and releases the outgoing track", async () => {
  await withPeer(async (getPeer) => {
    globalThis.fetch = (async () =>
      new Response(null, { status: 409 })) as typeof fetch;
    const original = new Microphone();
    const pending = connectVoiceConversation({
      offerUrl: "/offer",
      microphone: original as unknown as MediaStreamTrack,
    });
    await expect(pending).rejects.toMatchObject({
      name: VoiceOfferError.name,
      status: 409,
    });
    expect(getPeer().outgoing?.readyState).toBe("ended");
    expect(original.readyState).toBe("live");
  });
});

test("a host offer exchange replaces HTTP signaling", async () => {
  await withPeer(async (getPeer) => {
    let fetched = false;
    globalThis.fetch = (async () => {
      fetched = true;
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;
    const offers: RTCSessionDescriptionInit[] = [];
    const conversation = await connectVoiceConversation({
      microphone: new Microphone() as unknown as MediaStreamTrack,
      exchangeOffer: async (offer) => {
        offers.push(offer);
        return { type: "answer", sdp: "host answer" };
      },
    });
    expect(offers).toEqual([{ type: "offer", sdp: "test offer" }]);
    expect(fetched).toBe(false);
    conversation.close();
    expect(getPeer().closeCount).toBeGreaterThan(0);

    const rejected = connectVoiceConversation({
      microphone: new Microphone() as unknown as MediaStreamTrack,
      exchangeOffer: async () => {
        throw new VoiceOfferError(404);
      },
    });
    await expect(rejected).rejects.toMatchObject({ status: 404 });
  });
});

test("aborting an active session stops the transport and discards late replies", async () => {
  await withPeer(async (getPeer) => {
    const original = new Microphone();
    const abort = new AbortController();
    const spoken: string[] = [];
    const phases: string[] = [];
    let stopped = 0;
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: original as unknown as MediaStreamTrack,
      signal: abort.signal,
      playback: {
        play: (text) => spoken.push(text),
        enqueue: (text) => spoken.push(text),
        stop: () => stopped++,
      },
      onTurn: (event) => phases.push(event.phase),
    });

    const peer = getPeer();
    const turnId = conversation.startSpeaking();
    expect(peer.outgoing?.enabled).toBe(true);
    const receive = peer.channel.onmessage;
    const event = (text: string) =>
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId,
          phase: "reply_delta",
          elapsedMs: 3,
          text,
        }),
      });
    receive?.(event("Already streaming."));
    expect(spoken).toEqual(["Already streaming."]);

    const stopsBeforeAbort = stopped;
    abort.abort();
    expect(peer.outgoing?.enabled).toBe(false);
    expect(peer.outgoing?.readyState).toBe("ended");
    expect(original.readyState).toBe("live");
    expect(peer.closeCount).toBe(1);
    expect(stopped).toBe(stopsBeforeAbort + 1);

    receive?.(event("Late sentence."));
    expect(spoken).toEqual(["Already streaming."]);
    expect(phases).toEqual(["reply_delta"]);
    expect(() => conversation.startSpeaking()).toThrow();
    conversation.close();
    expect(peer.closeCount).toBe(1);
  });
});

test("losing the voice control channel releases audio and reports one disconnect", async () => {
  await withPeer(async (getPeer) => {
    const errors: Error[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      onDisconnect: (error) => errors.push(error),
    });
    const peer = getPeer();
    conversation.startSpeaking();
    const loseChannel = peer.channel.onclose;
    expect(loseChannel).not.toBeNull();
    loseChannel?.();
    loseChannel?.();
    expect(peer.outgoing?.readyState).toBe("ended");
    expect(peer.closeCount).toBe(1);
    expect(errors.map(({ message }) => message)).toEqual([
      "The Amarbot voice control channel closed.",
    ]);
  });
});

test("aborting during the final handshake closes the pending peer", async () => {
  await withPeer(async (getPeer) => {
    const abort = new AbortController();
    const original = new Microphone();
    const reason = new Error("View closed during setup");
    const pending = connectVoiceConversation({
      offerUrl: "/offer",
      microphone: original as unknown as MediaStreamTrack,
      signal: abort.signal,
      onTiming: ({ phase }) => {
        if (phase === "control_ready") abort.abort(reason);
      },
    });
    await expect(pending).rejects.toBe(reason);
    expect(getPeer().outgoing?.readyState).toBe("ended");
    expect(getPeer().closeCount).toBe(1);
    expect(original.readyState).toBe("live");
  });
});

test("closes the peer if the end of a recording cannot be sent", async () => {
  await withPeer(async (getPeer) => {
    const disconnects: Error[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      onDisconnect: (error) => disconnects.push(error),
    });
    conversation.startSpeaking();
    getPeer().channel.readyState = "closing";
    expect(() => conversation.finishSpeaking()).toThrow("Could not end");
    expect(getPeer().outgoing?.enabled).toBe(false);
    expect(getPeer().outgoing?.readyState).toBe("ended");
    expect(getPeer().closeCount).toBe(1);
    expect(disconnects).toHaveLength(1);
  });
});

test("reports transcript, reply, and actual playback timing once per turn", async () => {
  await withPeer(async (getPeer) => {
    const timings: VoiceTurnTiming[] = [];
    const playbackStarts: (() => void)[] = [];
    const queuedSpeech: string[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      onTurnTiming: (timing) => timings.push(timing),
      playback: {
        play: (_text, _turnId, onStarted) => {
          if (onStarted) playbackStarts.push(onStarted);
        },
        enqueue: (text, _turnId, onStarted) => {
          queuedSpeech.push(text);
          if (onStarted) playbackStarts.push(onStarted);
        },
        stop: () => {},
      },
    });
    const first = conversation.startSpeaking();
    conversation.finishSpeaking();
    const receive = (turnId: string, phase: string, text: string) =>
      getPeer().channel.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "turn",
            turnId,
            phase,
            elapsedMs: 100,
            text,
          }),
        }),
      );

    receive(first, "transcript", "What changed?");
    receive(first, "reply_delta", "First sentence.");
    receive(first, "approval_required", "");
    receive(first, "reply_delta", "Second sentence.");
    receive(first, "reply", "First sentence. Second sentence.");
    expect(queuedSpeech).toEqual([
      "First sentence.",
      "The agent is waiting for your approval.",
      "Second sentence.",
    ]);
    expect(timings.map(({ phase }) => phase)).toEqual([
      "transcript_ready",
      "reply_text_ready",
    ]);
    // Every sentence, notices included, reports its start so a barge-in
    // can resume from the sentence it cut.
    expect(playbackStarts).toHaveLength(3);

    for (const started of playbackStarts) started();
    expect(timings.map(({ phase }) => phase)).toEqual([
      "transcript_ready",
      "reply_text_ready",
      "playback_started",
    ]);
    expect(
      timings.every(
        ({ turnId, elapsedMs }) => turnId === first && elapsedMs >= 0,
      ),
    ).toBe(true);

    const second = conversation.startSpeaking();
    conversation.finishSpeaking();
    receive(second, "input_required", "");
    receive(second, "reply", "A different reply.");
    expect(queuedSpeech.slice(-2)).toEqual([
      "The agent has a question for you.",
      "A different reply.",
    ]);
    conversation.stopPlayback();
    for (const started of playbackStarts.slice(3)) started();
    expect(
      timings.filter(({ phase }) => phase === "playback_started"),
    ).toHaveLength(1);
    conversation.close();
  });
});

test("when the peer ends a long capture mid-speech, a new turn keeps listening", async () => {
  await withPeer(async (getPeer) => {
    const notices: string[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      onControlError: (message) => notices.push(message),
    });
    const turnId = conversation.startSpeaking();
    const peer = getPeer();
    expect(peer.outgoing?.enabled).toBe(true);
    peer.channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId,
          phase: "transcribing",
          elapsedMs: 0,
        }),
      }),
    );
    const next = peer.channel.sent.at(-1) as { turnId: string };
    expect(next).toMatchObject({ type: "speech", phase: "started" });
    expect(next.turnId).not.toBe(turnId);
    expect(peer.outgoing?.enabled).toBe(true);
    expect(notices).toEqual([turnLimitMessage]);

    conversation.finishSpeaking();
    expect(peer.channel.sent.at(-1)).toMatchObject({
      type: "speech",
      turnId: next.turnId,
      phase: "ended",
    });
    expect(peer.channel.sent).toHaveLength(3);
    conversation.close();
  });
});

test("agent stop is an explicit request scoped to the started voice turn", async () => {
  await withPeer(async (getPeer) => {
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
    });
    const first = conversation.startSpeaking();
    const peer = getPeer();
    expect(conversation.stopAgent()).toBeUndefined();
    conversation.finishSpeaking();
    peer.channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId: first,
          phase: "agent_started",
          elapsedMs: 0,
        }),
      }),
    );
    const stopId = conversation.stopAgent();
    expect(typeof stopId).toBe("string");
    expect(peer.channel.sent.at(-1)).toEqual({
      type: "interrupt",
      id: stopId,
      targetId: first,
      scope: "agent",
      reason: "user_stop",
    });

    const second = conversation.startSpeaking("voice_activity");
    expect(second).not.toBe(first);
    expect(peer.channel.sent.at(-1)).toEqual({
      type: "speech",
      turnId: second,
      phase: "started",
      source: "voice_activity",
      interrupting: true,
    });
    // Talking over the agent leaves its work running, so it can still be stopped.
    const laterStop = conversation.stopAgent();
    expect(peer.channel.sent.at(-1)).toEqual({
      type: "interrupt",
      id: laterStop,
      targetId: first,
      scope: "agent",
      reason: "user_stop",
    });
    conversation.close();
  });
});

test("explicit response interruptions notify observers once", async () => {
  await withPeer(async (getPeer) => {
    const interrupted: string[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      onTurn(event) {
        if (event.phase === "interrupted") interrupted.push(event.turnId);
      },
    });
    const turnId = conversation.startSpeaking();
    conversation.interruptResponse();
    expect(interrupted).toEqual([turnId]);
    getPeer().channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId,
          phase: "interrupted",
          elapsedMs: 1,
        }),
      }),
    );
    expect(interrupted).toEqual([turnId]);
    conversation.close();
  });
});

test("microphone mute discards live capture but lets a submitted reply play", async () => {
  await withPeer(async (getPeer) => {
    const spoken: string[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      playback: {
        play: (text) => spoken.push(text),
        stop: () => {},
      },
    });
    const peer = getPeer();
    const abandoned = conversation.startSpeaking();
    conversation.setMicrophoneMuted(true);
    expect(peer.outgoing?.enabled).toBe(false);
    expect(() => conversation.startSpeaking()).toThrow("muted");
    expect(peer.channel.sent.at(-1)).toMatchObject({
      type: "interrupt",
      targetId: abandoned,
      scope: "response",
    });
    conversation.finishSpeaking();
    expect(peer.channel.sent).toHaveLength(2);

    conversation.setMicrophoneMuted(false);
    const submitted = conversation.startSpeaking();
    conversation.finishSpeaking();
    conversation.setMicrophoneMuted(true);
    expect(peer.channel.sent).toHaveLength(4);
    expect(peer.channel.sent.at(-1)).toMatchObject({
      type: "speech",
      turnId: submitted,
      phase: "ended",
    });
    peer.channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId: submitted,
          phase: "reply",
          elapsedMs: 20,
          text: "Here is your answer.",
        }),
      }),
    );
    expect(spoken).toEqual(["Here is your answer."]);
    conversation.close();
  });
});

test("voice playback omits code while reply events retain their full text", async () => {
  await withPeer(async (getPeer) => {
    const spoken: string[] = [];
    const received: string[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      playback: {
        play: (text) => spoken.push(text),
        enqueue: (text) => spoken.push(text),
        stop: () => {},
      },
      onTurn: ({ text }) => {
        if (text) received.push(text);
      },
    });
    const turnId = conversation.startSpeaking();
    conversation.finishSpeaking();
    const sections = [
      "I made the change.\n",
      "```sh\n",
      "bun test\n",
      "```\n",
      "Read the [run log](https://example.test/report).",
    ];
    const channel = getPeer().channel;
    for (const text of sections) {
      channel.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "turn",
            turnId,
            phase: "reply_delta",
            elapsedMs: 1,
            text,
          }),
        }),
      );
    }
    const full = sections.join("");
    channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId,
          phase: "reply",
          elapsedMs: 2,
          text: full,
        }),
      }),
    );
    expect(received).toEqual([...sections, full]);
    expect(spoken).toEqual([
      "I made the change.",
      "The code is in the chat.",
      "Read the run log.",
    ]);
    conversation.close();
  });
});

test("a paused voice prompt can be cancelled before the agent starts", async () => {
  await withPeer(async (getPeer) => {
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
    });
    const turnId = conversation.startSpeaking();
    conversation.finishSpeaking();
    const peer = getPeer();
    peer.channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId,
          phase: "agent_queue_paused",
          elapsedMs: 0,
        }),
      }),
    );
    const requestId = conversation.stopAgent();
    expect(typeof requestId).toBe("string");
    expect(peer.channel.sent.at(-1)).toEqual({
      type: "interrupt",
      id: requestId,
      targetId: turnId,
      scope: "agent",
      reason: "user_stop",
    });
    peer.channel.onmessage?.(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "turn",
          turnId,
          phase: "interrupted",
          elapsedMs: 1,
        }),
      }),
    );
    expect(conversation.stopAgent()).toBeUndefined();
    conversation.close();
  });
});

function fakeSpeechInput(
  nextResult: () => SpeechTurnResult,
  captureSilentCallback?: (cb: (() => void) | undefined) => void,
) {
  return async (
    _microphone: MediaStreamTrack,
    options: SpeechInputOptions,
  ): Promise<SpeechInput> => {
    captureSilentCallback?.(options.onSilentInput);
    const outgoing = new Microphone();
    return {
      outgoing: outgoing as unknown as MediaStreamTrack,
      delayMs: 10,
      async resume() {},
      setMuted() {},
      async start() {},
      stop() {},
      beginTurn() {
        return { stop: nextResult };
      },
      close() {
        outgoing.stop();
      },
    };
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

for (const scenario of [
  {
    name: "a silent push-to-talk turn is discarded before upload",
    result: { heard: true, voicedMs: 0, audio: new Int16Array(0) },
    uploads: false,
    expectedError: noSpeechMessage,
  },
  {
    name: "a spoken push-to-talk turn is sent for transcription",
    result: { heard: true, voicedMs: 320, audio: new Int16Array([1000]) },
    uploads: true,
    expectedError: undefined,
  },
  {
    name: "a turn the detector could not hear is not blindly uploaded",
    result: { heard: false, voicedMs: 0, audio: new Int16Array(0) },
    uploads: false,
    expectedError: cannotHearMessage,
  },
] as const) {
  test(scenario.name, async () => {
    await withPeer(async (getPeer) => {
      const events: { phase: string; text?: string }[] = [];
      const notices: string[] = [];
      let triggerSilent: (() => void) | undefined;
      const conversation = await connectVoiceConversation({
        microphone: new Microphone() as unknown as MediaStreamTrack,
        offerUrl: "/amarbot/offer",
        handsFree: true,
        speechInput: fakeSpeechInput(
          () => scenario.result,
          (cb) => (triggerSilent = cb),
        ),
        onTurn: (event) => events.push(event),
        onControlError: (message) => notices.push(message),
      });
      const turnId = conversation.startSpeaking();
      conversation.finishSpeaking();
      await wait(30);
      const sent = getPeer().channel.sent as Record<string, unknown>[];
      const ended = sent.some(
        (message) =>
          message.type === "speech" &&
          message.phase === "ended" &&
          message.turnId === turnId,
      );
      expect(ended).toBe(scenario.uploads);
      if (!scenario.uploads) {
        expect(sent.at(-1)).toMatchObject({
          type: "interrupt",
          targetId: turnId,
        });
        expect(events.at(-1)).toMatchObject({
          phase: "error",
          text: scenario.expectedError,
        });
      }
      triggerSilent?.();
      expect(notices).toEqual([silentMicrophoneMessage]);
      conversation.close();
    });
  });
}

test("holds earlier replies until newer speech is understood", async () => {
  await withPeer(async (getPeer) => {
    const spoken: string[] = [];
    const observed: string[] = [];
    const conversation = await connectVoiceConversation({
      offerUrl: "/offer",
      microphone: new Microphone() as unknown as MediaStreamTrack,
      onTurn: (event) => observed.push(`${event.turnId}:${event.phase}`),
      playback: {
        play: (text) => spoken.push(text),
        enqueue: (text) => spoken.push(text),
        stop: () => {},
      },
    });
    const receive = (
      turnId: string,
      phase: string,
      text = "",
      action?: string,
    ) =>
      getPeer().channel.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({
            type: "turn",
            turnId,
            phase,
            elapsedMs: 0,
            text,
            ...(action ? { action } : {}),
          }),
        }),
      );

    const first = conversation.startSpeaking();
    conversation.finishSpeaking();
    receive(first, "transcribing");
    // More speech before the first prompt reached the daemon.
    const second = conversation.startSpeaking();
    receive(first, "agent_started");
    receive(first, "reply_delta", "Earlier answer. ");
    expect(spoken).toEqual([]);
    conversation.finishSpeaking();
    // Still held: the newer speech might be "stop talking".
    expect(spoken).toEqual([]);
    receive(second, "transcript", "Also check the tests.", "prompt");
    expect(spoken).toEqual(["Earlier answer."]);
    receive(first, "reply", "Earlier answer.");
    receive(second, "reply", "Newer answer.");
    expect(spoken).toEqual(["Earlier answer.", "Newer answer."]);
    // The screen follows only the newest turn once the first is detached.
    expect(observed.filter((e) => e.startsWith(first))).toEqual([
      `${first}:transcribing`,
    ]);

    // A delivered reply keeps going through an acknowledgement...
    const third = conversation.startSpeaking();
    conversation.finishSpeaking();
    receive(third, "agent_started");
    const fourth = conversation.startSpeaking();
    receive(third, "reply_delta", "Third answer. ");
    conversation.finishSpeaking();
    expect(spoken).toHaveLength(2);
    receive(fourth, "ignored", "Mm-hmm.", "backchannel");
    expect(spoken.at(-1)).toBe("Third answer.");

    // ...and ends only when the user asks.
    const fifth = conversation.startSpeaking();
    receive(third, "reply_delta", "Too late. ");
    conversation.finishSpeaking();
    receive(fifth, "ignored", "Stop talking.", "stop_speaking");
    receive(third, "reply_delta", "Still too late. ");
    expect(spoken).toEqual([
      "Earlier answer.",
      "Newer answer.",
      "Third answer.",
    ]);
    expect(fourth).not.toBe(third);
    conversation.close();
  });
});
