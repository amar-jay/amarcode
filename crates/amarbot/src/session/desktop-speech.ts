import { amarbotHost } from "./host";
import { speechChunks, type SpeechPlaybackOptions } from "../engine";

/**
 * Play locally synthesized WAV segments when the Linux webview has no TTS
 * engine. With `audio`, play through its output node in a context the caller
 * owns and closes.
 */
export function createDesktopSpeechPlayback(
  options: SpeechPlaybackOptions,
  audio?: { context: AudioContext; output: AudioNode },
) {
  const queue: {
    text: string;
    onStarted?: () => void;
    onEnded?: () => void;
  }[] = [];
  const synthesize = (text: string) => {
    const engine = amarbotHost().synthesize;
    if (!engine) throw new Error("Desktop speech synthesis is unavailable.");
    return engine(text);
  };
  const owned = !audio;
  const context = audio?.context ?? new AudioContext();
  const output = audio?.output ?? context.destination;
  let source: AudioBufferSourceNode | undefined;
  let turn: string | undefined;
  let generation = 0;
  let busy = false;
  let playing = false;

  function setPlaying(next: boolean) {
    if (playing === next) return;
    playing = next;
    options.onPlayingChange?.(next);
  }

  function release() {
    if (!source) return;
    source.onended = null;
    try {
      source.stop();
    } catch {
      // Node may already have ended.
    }
    source.disconnect();
    source = undefined;
  }

  function stop() {
    generation++;
    busy = false;
    turn = undefined;
    queue.length = 0;
    release();
    setPlaying(false);
  }

  async function speakNext() {
    if (busy || !turn) return;
    const item = queue.shift();
    if (!item) return;
    busy = true;
    const current = generation;
    const id = turn;
    const fail = (error: unknown) => {
      if (current !== generation) return;
      stop();
      options.onError?.(
        error instanceof Error ? error.message : String(error),
        id,
      );
    };
    try {
      const wav = await synthesize(item.text);
      if (current !== generation) return;
      const bytes = Uint8Array.from(atob(wav), (char) => char.charCodeAt(0));
      const buffer = await context.decodeAudioData(bytes.buffer);
      if (current !== generation) return;
      if (context.state === "suspended") {
        await context.resume();
        if (current !== generation) return;
      }
      if (context.state !== "running")
        throw new Error("Desktop audio output is suspended.");
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(output);
      node.onended = () => {
        if (current !== generation) return;
        node.disconnect();
        source = undefined;
        busy = false;
        item.onEnded?.();
        if (queue.length) void speakNext();
        else setPlaying(false);
      };
      node.start();
      source = node;
      setPlaying(true);
      item.onStarted?.();
    } catch (error) {
      fail(error);
    }
  }

  function enqueue(
    text: string,
    id: string,
    onStarted?: () => void,
    onEnded?: () => void,
  ) {
    if (!text.trim()) return;
    if (turn !== id) {
      stop();
      turn = id;
    }
    speechChunks(text).forEach((segment, index, chunks) =>
      queue.push({
        text: segment,
        onStarted: index ? undefined : onStarted,
        onEnded: index === chunks.length - 1 ? onEnded : undefined,
      }),
    );
    void speakNext();
  }

  return {
    enqueue,
    play(
      text: string,
      id: string,
      onStarted?: () => void,
      onEnded?: () => void,
    ) {
      stop();
      enqueue(text, id, onStarted, onEnded);
    },
    stop,
    resume: () => context.resume(),
    close() {
      stop();
      if (owned && context.state !== "closed")
        void context.close().catch(() => {});
    },
    isPlaying: () => playing,
  };
}
