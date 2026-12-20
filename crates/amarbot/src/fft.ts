/**
 * In-place radix-2 complex FFT for power-of-two sizes, with real-signal
 * helpers that follow speexdsp's conventions: the forward transform is
 * scaled by 1/N and the inverse is not, so forward then inverse is identity.
 * Spectra of real signals keep bins 0..N/2 only.
 */
export interface Fft {
  readonly size: number;
  /** Spectrum (N/2 + 1 bins) of `input`, scaled by 1/N. */
  forward(input: Float32Array, re: Float32Array, im: Float32Array): void;
  /** Real signal from a half spectrum (N/2 + 1 bins), unscaled. */
  inverse(re: Float32Array, im: Float32Array, output: Float32Array): void;
  /** Full complex transform in place; `inverse` uses e^{+i}, unscaled. */
  complex(re: Float64Array, im: Float64Array, inverse: boolean): void;
}

const cache = new Map<number, Fft>();

export function createFft(size: number): Fft {
  const cached = cache.get(size);
  if (cached) return cached;
  if (size < 2 || (size & (size - 1)) !== 0)
    throw new RangeError("FFT size must be a power of two");
  const bits = Math.log2(size);
  const reverse = new Uint32Array(size);
  for (let index = 0; index < size; index++) {
    let value = 0;
    for (let bit = 0; bit < bits; bit++)
      value |= ((index >> bit) & 1) << (bits - 1 - bit);
    reverse[index] = value;
  }
  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let index = 0; index < size / 2; index++) {
    cos[index] = Math.cos((2 * Math.PI * index) / size);
    sin[index] = Math.sin((2 * Math.PI * index) / size);
  }
  const workRe = new Float64Array(size);
  const workIm = new Float64Array(size);
  const half = size / 2;

  function complex(re: Float64Array, im: Float64Array, inverse: boolean) {
    for (let index = 0; index < size; index++) {
      const other = reverse[index]!;
      if (other > index) {
        const r = re[index]!;
        re[index] = re[other]!;
        re[other] = r;
        const i = im[index]!;
        im[index] = im[other]!;
        im[other] = i;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let length = 2; length <= size; length <<= 1) {
      const step = size / length;
      const span = length >> 1;
      for (let start = 0; start < size; start += length) {
        for (let k = 0; k < span; k++) {
          const wr = cos[k * step]!;
          const wi = sign * sin[k * step]!;
          const a = start + k;
          const b = a + span;
          const br = re[b]! * wr - im[b]! * wi;
          const bi = re[b]! * wi + im[b]! * wr;
          re[b] = re[a]! - br;
          im[b] = im[a]! - bi;
          re[a] = re[a]! + br;
          im[a] = im[a]! + bi;
        }
      }
    }
  }

  const fft: Fft = {
    size,
    forward(input, re, im) {
      for (let index = 0; index < size; index++) {
        workRe[index] = input[index]!;
        workIm[index] = 0;
      }
      complex(workRe, workIm, false);
      const scale = 1 / size;
      for (let bin = 0; bin <= half; bin++) {
        re[bin] = workRe[bin]! * scale;
        im[bin] = workIm[bin]! * scale;
      }
      // A real signal's DC and Nyquist bins are real.
      im[0] = 0;
      im[half] = 0;
    },
    inverse(re, im, output) {
      workRe[0] = re[0]!;
      workIm[0] = 0;
      workRe[half] = re[half]!;
      workIm[half] = 0;
      for (let bin = 1; bin < half; bin++) {
        workRe[bin] = re[bin]!;
        workIm[bin] = im[bin]!;
        workRe[size - bin] = re[bin]!;
        workIm[size - bin] = -im[bin]!;
      }
      complex(workRe, workIm, true);
      for (let index = 0; index < size; index++) output[index] = workRe[index]!;
    },
    complex,
  };
  cache.set(size, fft);
  return fft;
}
