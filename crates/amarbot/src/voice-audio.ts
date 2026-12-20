/**
 * One audio context for a voice session. All of Amarbot's playback goes
 * through `output` on its way to the speakers, and capture taps `output` as
 * its reference, so microphone audio and what is playing share one clock.
 * That is what an echo canceller needs. Browser speech synthesis cannot be
 * routed here, so it has no reference.
 */
export interface VoiceAudio {
  readonly context: AudioContext;
  /** Connect playback here instead of `context.destination`. */
  readonly output: AudioNode;
  /** Pass to capture: `connectRecordingConversation({ audio: … })`. */
  readonly capture: { context: AudioContext; reference: AudioNode };
  resume(): Promise<void>;
  close(): void;
}

/** Create it from a user gesture so audio can start without another one. */
export function createVoiceAudio(): VoiceAudio {
  const context = new AudioContext();
  const output = context.createGain();
  output.connect(context.destination);
  // Unlock audio while the gesture that created it is still active.
  void context.resume().catch(() => {});
  return {
    context,
    output,
    capture: { context, reference: output },
    resume: () => context.resume(),
    close() {
      output.disconnect();
      if (context.state !== "closed") void context.close().catch(() => {});
    },
  };
}
