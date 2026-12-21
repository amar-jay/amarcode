import slow from "./recovery-slow.wav?inline";
import missed from "./recovery-missed.wav?inline";
import again from "./recovery-again.wav?inline";
import type { VoiceTurnEvent } from "@amarcode/amarbot";
import type { ChatDetail } from "@/generated/protocol";
import { renderVoiceAmbience, voiceAmbienceCount } from "./voice-ambience";

type Playback = {
  play(
    text: string,
    id: string,
    started?: () => void,
    ended?: () => void,
  ): void;
  enqueue(
    text: string,
    id: string,
    started?: () => void,
    ended?: () => void,
  ): void;
  isPlaying(): boolean;
  stop(): void;
};

export function progress(detail: ChatDetail) {
  const turn = detail.session_state.turn;
  if (!turn) return;
  const index = detail.messages.findIndex(
    (m) => m.message.id === turn.user_message_id,
  );
  if (index < 0) return;
  const seen = new Set<string>();
  for (const message of detail.messages.slice(index + 1).reverse()) {
    if (message.message.role === "user") return;
    for (const part of [...message.parts].reverse()) {
      if (part.kind !== "tool_call") continue;
      try {
        const tool = JSON.parse(part.content_json);
        const id = tool.toolCallId ?? tool.tool_call_id;
        if (!id || seen.has(id) || !tool.status) continue;
        seen.add(id);
        if (tool.status !== "in_progress") continue;
        switch (tool.kind) {
          case "read":
            return "I'm reading through the files.";
          case "search":
            return "I'm searching the workspace.";
          case "edit":
            return "I'm making changes to the files.";
          case "execute":
            return /\b(test|tests|pytest|vitest|jest)\b/i.test(tool.title ?? "")
              ? "I'm running tests."
              : "I'm running a command.";
          case "fetch":
            return "I'm fetching information.";
        }
      } catch {
        /* Ignore incomplete tool metadata. */
      }
    }
  }
}

function ambience(context: AudioContext, output: AudioNode, buffer: AudioBuffer) {
  const volume = context.createGain();
  volume.gain.value = 0;
  volume.connect(output);
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.loop = true;
  source.connect(volume);
  source.onended = () => {
    source.disconnect();
    volume.disconnect();
  };
  source.start();
  volume.gain.linearRampToValueAtTime(0.04, context.currentTime + 1.5);
  return () => {
    const now = context.currentTime;
    volume.gain.cancelScheduledValues(now);
    volume.gain.setTargetAtTime(0, now, 0.025);
    source.stop(now + 0.15);
  };
}

export function voicePresence(
  engine: Playback | undefined,
  audio: AudioContext | undefined,
  activity: (() => Promise<string | undefined>) | undefined,
  status: (text: string) => void,
  playingChanged: () => void = () => {},
  /** Where cues and ambience play; defaults to the speakers. */
  output: AudioNode | undefined = audio?.destination,
) {
  let recovering: AudioBufferSourceNode | undefined;
  let transcribing = false;
  let failures = 0;
  const clips = new Map<string, Promise<AudioBuffer | undefined>>();
  if (audio?.decodeAudioData) {
    for (const url of [slow, missed, again]) {
      clips.set(
        url,
        fetch(url)
          .then((r) => r.arrayBuffer())
          .then((bytes) => audio.decodeAudioData(bytes))
          .catch(() => undefined),
      );
    }
  }
  async function recover(url: string, label: string) {
    if (quiet || engine?.isPlaying()) return;
    const token = generation;
    status(label);
    later(4500, () => status(""));
    const buffer = await clips.get(url);
    if (!audio || !buffer || token !== generation || engine?.isPlaying())
      return;
    const source = audio.createBufferSource();
    source.buffer = buffer;
    source.connect(output ?? audio.destination);
    source.onended = () => {
      source.disconnect();
      if (recovering === source) {
        recovering = undefined;
        playingChanged();
      }
    };
    recovering = source;
    source.start();
    playingChanged();
  }
  // Playback engines replace their queue on ID change. Keep one ID until
  // an explicit stop so resumed and newly arriving replies play in order.
  let narration: string | undefined;
  let current = "";
  let waiting = false;
  let enabled = false;
  let quiet = false;
  let cue = false;
  let speakingNotice: string | undefined;
  let completedNotice: { text: string; at: number } | undefined;
  let last = "";
  let pendingProgress: string | undefined;
  let generation = 0;
  let ambientReady = false;
  let ambientBuffer: AudioBuffer | undefined;
  const ambientTracks: AudioBuffer[] = [];
  let nextTrack = 0;
  let fade: (() => void) | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  function later(ms: number, callback: () => void) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      callback();
    }, ms);
    timers.add(timer);
  }
  function sync() {
    if (enabled && waiting && ambientReady && audio && !engine?.isPlaying()) {
      if (!ambientBuffer) {
        ambientTracks[nextTrack] ??= renderVoiceAmbience(audio, nextTrack);
        ambientBuffer = ambientTracks[nextTrack];
        nextTrack = (nextTrack + 1) % voiceAmbienceCount;
      }
      fade ??= ambience(audio, output ?? audio.destination, ambientBuffer);
    } else {
      fade?.();
      fade = undefined;
    }
  }
  function cancel() {
    generation++;
    transcribing = false;
    if (recovering) {
      recovering.stop();
      recovering = undefined;
      playingChanged();
    }
    waiting = ambientReady = false;
    ambientBuffer = undefined;
    pendingProgress = undefined;
    timers.forEach(clearTimeout);
    timers.clear();
    if (cue) engine?.stop();
    cue = false;
    speakingNotice = undefined;
    sync();
    status("");
  }
  function say(text: string) {
    if (!waiting || engine?.isPlaying() || text === last) return;
    last = text;
    status(text);
    cue = Boolean(engine);
    const token = generation;
    engine?.play(
      text,
      `presence-${  current}`,
      () => {
        if (token === generation) speakingNotice = text;
      },
      () => {
        if (token !== generation) return;
        speakingNotice = undefined;
        completedNotice = { text, at: performance.now() };
      },
    );
    later(4500, () => status(""));
  }
  function start() {
    if (waiting || quiet) return;
    waiting = true;
    const token = generation;
    later(5000, () => {
      ambientReady = true;
      sync();
    });
    async function check() {
      const text = activity
        ? await activity().catch(() => undefined)
        : pendingProgress;
      if (token !== generation) return;
      if (text) say(text);
      later(20000, check);
    }
    later(7000, check);
  }
  return {
    sync,
    progress(text: string | undefined) {
      if (waiting && !quiet) pendingProgress = text;
    },
    recovering: () => Boolean(recovering),
    ambient(value: boolean) {
      enabled = value;
      sync();
    },
    silence() {
      quiet = true;
      cancel();
    },
    cancel,
    turn(event: VoiceTurnEvent) {
      if (event.phase === "listening" || !current) {
        cancel();
        current = event.turnId;
        quiet = false;
        last = "";
      }
      if (event.turnId !== current) return;
      if (event.phase === "transcribing") {
        if (transcribing) return;
        cancel();
        transcribing = true;
        later(2200, () => void recover(slow, "One second, please."));
        return;
      }
      if (event.phase === "error" && transcribing) {
        cancel();
        failures++;
        if (failures > 1)
          void recover(
            again,
            "I'm having trouble transcribing. Please try again in a moment.",
          );
        else void recover(missed, "I missed that. Could you say it again?");
        return;
      }
      if (event.phase === "transcript") {
        failures = 0;
      }
      if (event.phase === "agent_started" || event.phase === "agent_resumed")
        start();
      else if (event.phase !== "reply_reconnected") cancel();
    },
    playback: engine && {
      ...engine,
      isPlaying: () => Boolean(recovering) || engine.isPlaying(),
      narrationContext: () => ({
        playing: speakingNotice,
        completed: completedNotice,
      }),
      stop() {
        cancel();
        narration = undefined;
        engine.stop();
      },
      play(text: string, id: string, started?: () => void, ended?: () => void) {
        cancel();
        narration = id;
        engine.play(text, id, started, ended);
      },
      enqueue(
        text: string,
        id: string,
        started?: () => void,
        ended?: () => void,
      ) {
        cancel();
        narration ??= id;
        engine.enqueue(text, narration, started, ended);
      },
    },
  };
}
