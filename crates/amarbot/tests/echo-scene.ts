// Synthetic rooms for echo cancellation tests: a reply played through a
// room into the microphone, optional background noise, and optionally the
// user talking over it. All audio is 16 kHz mono.

export const rate = 16_000;
export const frame = 256;

export type Scene = {
  delayMs: number;
  /** Echo level; 0 is headphones. Above about 1.5 the microphone clips. */
  echo: number;
  noise?: number;
  /** When the user starts talking over the reply, in seconds. */
  userAt?: number;
  /** Echo begins only at this time, as when headphones are unplugged. */
  echoFrom?: number;
  seconds?: number;
};

export type BuiltScene = {
  microphone: Int16Array;
  reference: Int16Array;
  /** Playback starts after a quiet lead-in of this many samples. */
  lead: number;
  userStart: number;
  userEnd: number;
};

export async function loadFixture(name: string): Promise<Int16Array> {
  return new Int16Array(
    await Bun.file(new URL(`./fixtures/${name}`, import.meta.url)).arrayBuffer(),
  );
}

export function noise(samples: number, amplitude: number, seed: number) {
  const out = new Float32Array(samples);
  let state = seed;
  for (let i = 0; i < samples; i++) {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    out[i] = ((state / 0x7fffffff) * 2 - 1) * amplitude;
  }
  return out;
}

/** Low-frequency background noise, like a fan, at about `amplitude` RMS·√3. */
export function fan(samples: number, amplitude: number, seed: number) {
  const white = noise(samples, 1, seed);
  const out = new Float32Array(samples);
  let state = 0;
  let energy = 0;
  for (let i = 0; i < samples; i++) {
    state = 0.95 * state + 0.05 * white[i]!;
    out[i] = state;
    energy += state * state;
  }
  // Match the white noise's level: amplitude / √3 RMS.
  const scale = amplitude / Math.sqrt(3) / Math.sqrt(energy / samples || 1);
  for (let i = 0; i < samples; i++) out[i] = out[i]! * scale;
  return out;
}

/** Direct path after `delay` samples plus a decaying, scattered tail. */
export function room(delay: number, tail = 1_200, seed = 5) {
  const taps = new Float32Array(delay + tail);
  const scatter = noise(tail, 1, seed);
  for (let i = 0; i < tail; i++)
    taps[delay + i] = scatter[i]! * Math.exp(-i / (tail / 5)) * 0.3;
  taps[delay] = 1;
  return taps;
}

export function convolve(signal: Float32Array, taps: Float32Array, gain: number) {
  const nonzero: number[] = [];
  taps.forEach((tap, index) => tap !== 0 && nonzero.push(index));
  const out = new Float32Array(signal.length);
  for (let i = 0; i < signal.length; i++) {
    let sum = 0;
    for (const k of nonzero) {
      if (k > i) break;
      sum += taps[k]! * signal[i - k]!;
    }
    out[i] = sum * gain;
  }
  return out;
}

export function buildScene(
  scene: Scene,
  reply: Int16Array,
  user: Int16Array,
): BuiltScene {
  const samples = rate * (scene.seconds ?? 12);
  const lead = rate;
  const far = new Float32Array(samples);
  for (let i = lead; i < samples; i++)
    far[i] = reply[(i - lead) % reply.length]! * 0.8;
  const echo = scene.echo
    ? convolve(far, room(Math.round((scene.delayMs * rate) / 1000)), scene.echo)
    : new Float32Array(samples);
  if (scene.echoFrom !== undefined)
    echo.fill(0, 0, Math.min(samples, Math.round(scene.echoFrom * rate)));
  const background = fan(samples, scene.noise ?? 100, 9);
  const near = new Float32Array(samples);
  const userStart =
    scene.userAt === undefined ? Infinity : Math.round(scene.userAt * rate);
  for (let i = 0; i < user.length && userStart + i < samples; i++)
    near[userStart + i] = user[i]!;
  return {
    microphone: Int16Array.from(echo, (value, i) =>
      Math.max(-32768, Math.min(32767, Math.round(value + background[i]! + near[i]!))),
    ),
    reference: Int16Array.from(far, Math.round),
    lead,
    userStart,
    userEnd: userStart + user.length,
  };
}
