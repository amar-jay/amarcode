const arrangements = [
  {
    bpm: 64,
    chords: [
      [36, 52, 55, 59],
      [33, 48, 52, 55],
      [29, 48, 52, 57],
      [31, 50, 53, 57],
    ],
  },
  {
    bpm: 60,
    chords: [
      [38, 53, 57, 60],
      [31, 50, 53, 59],
      [36, 52, 55, 59],
      [33, 48, 52, 55],
    ],
  },
  {
    bpm: 68,
    chords: [
      [41, 52, 57, 60],
      [40, 52, 55, 60],
      [38, 53, 57, 60],
      [36, 52, 55, 58],
    ],
  },
  {
    bpm: 62,
    chords: [
      [33, 48, 52, 59],
      [29, 48, 52, 55],
      [36, 50, 52, 55],
      [31, 50, 55, 57],
    ],
  },
] as const;

export const voiceAmbienceCount = arrangements.length;

/** Render four bars of mellow keys and bass, with note tails wrapped at the loop point. */
export function renderVoiceAmbience(
  context: AudioContext,
  arrangement: number,
): AudioBuffer {
  const { bpm, chords } = arrangements[arrangement % voiceAmbienceCount]!;
  const beat = 60 / bpm;
  const sampleRate = 22050;
  const length = Math.round(chords.length * 4 * beat * sampleRate);
  const buffer = context.createBuffer(1, length, sampleRate);
  const samples = buffer.getChannelData(0);

  function note(start: number, midi: number, duration: number, gain: number) {
    const angularFrequency = 2 * Math.PI * 440 * 2 ** ((midi - 69) / 12);
    const offset = Math.round(start * sampleRate);
    const frames = Math.round(duration * sampleRate);
    for (let frame = 0; frame < frames; frame++) {
      const time = frame / sampleRate;
      const envelope =
        Math.min(1, time / 0.045, (duration - time) / 0.22) *
        Math.exp(-1.6 * time);
      const phase = angularFrequency * time;
      const tone =
        Math.sin(phase) + 0.12 * Math.sin(2 * phase) * Math.exp(-4 * time);
      const index = (offset + frame) % length;
      samples[index] = samples[index]! + gain * envelope * tone;
    }
  }

  chords.forEach(([bass, low, middle, high], bar) => {
    const start = bar * 4 * beat;
    note(start, bass, 2 * beat, 0.14);
    note(start + 2.5 * beat, bass, beat, 0.09);
    [low, middle, high].forEach((midi, index) => {
      note(start + 0.17 * index * beat, midi, 2.4 * beat, 0.09);
    });
    note(start + 2.55 * beat, middle, 1.2 * beat, 0.067);
    note(start + 3.35 * beat, bar % 2 === 0 ? high : low, beat, 0.055);
  });
  return buffer;
}
