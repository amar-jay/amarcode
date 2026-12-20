/*
 * TypeScript port of the floating-point build of speexdsp's echo canceller,
 * libspeexdsp/mdf.c (xiph/speexdsp, master, sha256 a0962978…d22a8), single
 * microphone and single loudspeaker. Variable names and structure follow the
 * original so the two can be compared line by line; spectra are stored as
 * separate real and imaginary arrays of N/2 + 1 bins instead of speexdsp's
 * packed half-complex layout, and the playback buffering
 * (speex_echo_playback/capture) is left out because callers align frames.
 *
 * Copyright (C) 2003-2008 Jean-Marc Valin
 *
 * Redistribution and use in source and binary forms, with or without
 * modification, are permitted provided that the following conditions are
 * met:
 *
 * 1. Redistributions of source code must retain the above copyright notice,
 * this list of conditions and the following disclaimer.
 *
 * 2. Redistributions in binary form must reproduce the above copyright
 * notice, this list of conditions and the following disclaimer in the
 * documentation and/or other materials provided with the distribution.
 *
 * 3. The name of the author may not be used to endorse or promote products
 * derived from this software without specific prior written permission.
 *
 * THIS SOFTWARE IS PROVIDED BY THE AUTHOR ``AS IS'' AND ANY EXPRESS OR
 * IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES
 * OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
 * DISCLAIMED. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY DIRECT,
 * INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
 * (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
 * SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION)
 * HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT,
 * STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN
 * ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE
 * POSSIBILITY OF SUCH DAMAGE.
 *
 * The echo canceller is based on the MDF algorithm described in:
 * J. S. Soo, K. K. Pang Multidelay block frequency adaptive filter,
 * IEEE Trans. Acoust. Speech Signal Process., Vol. ASSP-38, No. 2,
 * February 1990. It uses the Alternatively Updated MDF (AUMDF) variant, and
 * a two-path (foreground/background) filter with a variable learning rate
 * for robustness to double-talk: Valin, J.-M., On Adjusting the Learning
 * Rate in Frequency Domain Echo Cancellation With Double-Talk. IEEE
 * Transactions on Audio, Speech and Language Processing, Vol. 15, No. 3,
 * pp. 1030-1034, 2007.
 */

import { createFft } from "./fft";

const MIN_LEAK = 0.005;
/* Constants for the two-path filter */
const VAR1_SMOOTH = 0.36;
const VAR2_SMOOTH = 0.7225;
const VAR1_UPDATE = 0.5;
const VAR2_UPDATE = 0.25;
const VAR_BACKTRACK = 4;

/** speexdsp's float WORD2INT: round and saturate to 16 bits. */
function word2int(x: number): number {
  return x < -32767.5 ? -32768 : x > 32766.5 ? 32767 : Math.floor(0.5 + x);
}

function innerProd(x: Float32Array, xo: number, y: Float32Array, yo: number, len: number) {
  let sum = 0;
  for (let i = 0; i < len; i++) sum += x[xo + i]! * y[yo + i]!;
  return sum;
}

export interface SpeexEchoState {
  readonly frameSize: number;
  /** Echo leak estimate in [MIN_LEAK, 1]: how much echo the filter leaves. */
  readonly leakEstimate: number;
  /** The filter has passed its minimal adaptation phase. */
  readonly adapted: boolean;
  /**
   * speex_echo_cancellation: remove from `input` (microphone, `frameSize`
   * samples) the echo of `farEnd` (what was played, aligned with it) and
   * write the result to `output`.
   */
  cancel(input: Int16Array, farEnd: Int16Array, output: Int16Array): void;
  /**
   * speex_echo_get_residual: power spectrum (frameSize + 1 bins) of the echo
   * left after cancellation, for an echo post-filter.
   */
  residual(out: Float32Array): void;
  reset(): void;
}

/**
 * speex_echo_state_init followed by SPEEX_ECHO_SET_SAMPLING_RATE.
 * `filterLength` is the echo tail in samples covered by the filter.
 */
export function createSpeexEchoState(
  frameSize: number,
  filterLength: number,
  samplingRate: number,
): SpeexEchoState {
  const n = frameSize;
  const N = 2 * frameSize;
  const M = Math.floor((filterLength + frameSize - 1) / frameSize);
  const B = n + 1;
  const fft = createFft(N);

  let cancel_count = 0;
  let sum_adapt = 0;
  let saturated = 0;
  let screwed_up = 0;
  const spec_average = frameSize / samplingRate;
  const beta0 = (2.0 * frameSize) / samplingRate;
  const beta_max = (0.5 * frameSize) / samplingRate;
  let leak_estimate = 0;

  const e = new Float32Array(N);
  const x = new Float32Array(N);
  const input = new Float32Array(n);
  const y = new Float32Array(N);
  const last_y = new Float32Array(N);
  const Yf = new Float32Array(B);
  const Rf = new Float32Array(B);
  const Xf = new Float32Array(B);
  const Yh = new Float32Array(B);
  const Eh = new Float32Array(B);
  // Far-end spectra, M + 1 blocks, newest first.
  const Xr = new Float32Array((M + 1) * B);
  const Xi = new Float32Array((M + 1) * B);
  const Yr = new Float32Array(B);
  const Yi = new Float32Array(B);
  const Er = new Float32Array(B);
  const Ei = new Float32Array(B);
  // Background filter (W) and foreground filter, M blocks each.
  const Wr = new Float32Array(M * B);
  const Wi = new Float32Array(M * B);
  const Fr = new Float32Array(M * B);
  const Fi = new Float32Array(M * B);
  let Davg1 = 0;
  let Davg2 = 0;
  let Dvar1 = 0;
  let Dvar2 = 0;
  const power = new Float32Array(B);
  const power_1 = new Float32Array(B).fill(1);
  const wtmp = new Float32Array(N);
  const tmpRe = new Float32Array(B);
  const tmpIm = new Float32Array(B);
  let Pey = 1;
  let Pyy = 1;
  const window = new Float32Array(N);
  for (let i = 0; i < N; i++) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const prop = new Float32Array(M);
  {
    /* Ratio of ~10 between adaptation rate of first and last block */
    const decay = Math.exp(-(2.4 / M));
    prop[0] = 0.7;
    let sum = prop[0];
    for (let i = 1; i < M; i++) {
      prop[i] = prop[i - 1]! * decay;
      sum += prop[i]!;
    }
    for (let i = M - 1; i >= 0; i--) prop[i] = (0.8 * prop[i]!) / sum;
  }
  let memX = 0;
  let memD = 0;
  let memE = 0;
  const preemph = 0.9;
  const notch_radius =
    samplingRate < 12000 ? 0.9 : samplingRate < 24000 ? 0.982 : 0.992;
  const notch_mem = new Float32Array(2);
  let adapted = false;

  /* Apply a notch filter to make sure DC doesn't end up causing problems */
  function filter_dc_notch16(inp: Int16Array, radius: number, out: Float32Array, len: number, mem: Float32Array) {
    const den2 = radius * radius + 0.7 * (1 - radius) * (1 - radius);
    for (let i = 0; i < len; i++) {
      const vin = inp[i]!;
      const vout = mem[0]! + vin;
      mem[0] = mem[1]! + 2 * (-vin + radius * vout);
      mem[1] = vin - den2 * vout;
      out[i] = radius * vout;
    }
  }

  /** Accumulate |S|^2 of one spectrum into ps. */
  function power_spectrum_accum(re: Float32Array, im: Float32Array, offset: number, ps: Float32Array) {
    for (let k = 0; k < B; k++) {
      const r = re[offset + k]!;
      const i = im[offset + k]!;
      ps[k] = ps[k]! + r * r + i * i;
    }
  }

  /** acc = sum over blocks j < M of X[j] * F[j]. */
  function spectral_mul_accum(fr: Float32Array, fi: Float32Array, accRe: Float32Array, accIm: Float32Array) {
    accRe.fill(0);
    accIm.fill(0);
    for (let j = 0; j < M; j++) {
      const o = j * B;
      for (let k = 0; k < B; k++) {
        const xr = Xr[o + k]!;
        const xi = Xi[o + k]!;
        const wr = fr[o + k]!;
        const wi = fi[o + k]!;
        accRe[k] = accRe[k]! + (xr * wr - xi * wi);
        accIm[k] = accIm[k]! + (xi * wr + xr * wi);
      }
    }
    // DC and Nyquist are real in speexdsp's packed layout.
    accIm[0] = 0;
    accIm[n] = 0;
  }

  function mdf_adjust_prop() {
    let max_sum = 1;
    let prop_sum = 1;
    for (let i = 0; i < M; i++) {
      let tmp = 1;
      const o = i * B;
      for (let k = 0; k < B; k++) {
        const r = Wr[o + k]!;
        const im = Wi[o + k]!;
        tmp += r * r + im * im;
      }
      prop[i] = Math.sqrt(tmp);
      if (prop[i]! > max_sum) max_sum = prop[i]!;
    }
    for (let i = 0; i < M; i++) {
      prop[i] = prop[i]! + 0.1 * max_sum;
      prop_sum += prop[i]!;
    }
    for (let i = 0; i < M; i++) prop[i] = (0.99 * prop[i]!) / prop_sum;
  }

  function reset() {
    cancel_count = 0;
    screwed_up = 0;
    Wr.fill(0);
    Wi.fill(0);
    Fr.fill(0);
    Fi.fill(0);
    Xr.fill(0);
    Xi.fill(0);
    power.fill(0);
    power_1.fill(1);
    Eh.fill(0);
    Yh.fill(0);
    for (let i = 0; i < n; i++) last_y[i] = 0;
    Er.fill(0);
    Ei.fill(0);
    x.fill(0);
    notch_mem.fill(0);
    memD = memE = 0;
    memX = 0;
    saturated = 0;
    adapted = false;
    sum_adapt = 0;
    Pey = Pyy = 1;
    Davg1 = Davg2 = 0;
    Dvar1 = Dvar2 = 0;
  }

  function cancel(inp: Int16Array, far_end: Int16Array, out: Int16Array) {
    let Sxx: number, See: number, Sff: number, Dbf: number;
    let Pey_ = 1;
    let Pyy_ = 1;
    cancel_count++;
    const ss = 0.35 / M;
    const ss_1 = 1 - ss;

    filter_dc_notch16(inp, notch_radius, input, n, notch_mem);
    /* Copy input data to buffer and apply pre-emphasis */
    for (let i = 0; i < n; i++) {
      const tmp32 = input[i]! - preemph * memD;
      memD = input[i]!;
      input[i] = tmp32;
    }
    for (let i = 0; i < n; i++) {
      x[i] = x[i + n]!;
      const tmp32 = far_end[i]! - preemph * memX;
      x[i + n] = tmp32;
      memX = far_end[i]!;
    }
    /* Shift memory */
    Xr.copyWithin(B, 0, M * B);
    Xi.copyWithin(B, 0, M * B);
    /* Convert x (echo input) to frequency domain */
    fft.forward(x, tmpRe, tmpIm);
    Xr.set(tmpRe, 0);
    Xi.set(tmpIm, 0);

    Sxx = innerProd(x, n, x, n, n);
    power_spectrum_accum(Xr, Xi, 0, Xf);

    /* Compute foreground filter */
    spectral_mul_accum(Fr, Fi, Yr, Yi);
    fft.inverse(Yr, Yi, e);
    for (let i = 0; i < n; i++) e[i] = input[i]! - e[i + n]!;
    Sff = innerProd(e, 0, e, 0, n);

    /* Adjust proportional adaption rate */
    if (adapted) mdf_adjust_prop();
    /* Compute weight gradient */
    if (saturated === 0) {
      for (let j = M - 1; j >= 0; j--) {
        const p = prop[j]!;
        const xo = (j + 1) * B;
        const wo = j * B;
        for (let k = 0; k < B; k++) {
          const W = p * power_1[k]!;
          const xr = Xr[xo + k]!;
          const xi = Xi[xo + k]!;
          const er = Er[k]!;
          const ei = Ei[k]!;
          // PHI = W * conj(X) * E
          Wr[wo + k] = Wr[wo + k]! + W * (xr * er + xi * ei);
          if (k !== 0 && k !== n)
            Wi[wo + k] = Wi[wo + k]! + W * (-xi * er + xr * ei);
        }
      }
    } else {
      saturated--;
    }

    /* Update weight to prevent circular convolution (MDF / AUMDF) */
    for (let j = 0; j < M; j++) {
      /* This is a variant of the Alternatively Updated MDF (AUMDF) */
      if (j === 0 || cancel_count % (M - 1) === j - 1) {
        const o = j * B;
        tmpRe.set(Wr.subarray(o, o + B));
        tmpIm.set(Wi.subarray(o, o + B));
        fft.inverse(tmpRe, tmpIm, wtmp);
        for (let i = n; i < N; i++) wtmp[i] = 0;
        fft.forward(wtmp, tmpRe, tmpIm);
        Wr.set(tmpRe, o);
        Wi.set(tmpIm, o);
      }
    }

    /* So we can use power_spectrum_accum */
    Rf.fill(0);
    Yf.fill(0);
    Xf.fill(0);
    Dbf = 0;
    See = 0;
    /* Difference in response, this is used to estimate the variance of our residual power estimate */
    spectral_mul_accum(Wr, Wi, Yr, Yi);
    fft.inverse(Yr, Yi, y);
    for (let i = 0; i < n; i++) e[i] = e[i + n]! - y[i + n]!;
    Dbf += 10 + innerProd(e, 0, e, 0, n);
    for (let i = 0; i < n; i++) e[i] = input[i]! - y[i + n]!;
    See += innerProd(e, 0, e, 0, n);

    /* Logic for updating the foreground filter */
    /* For two time windows, compute the mean of the energy difference, as well as the variance */
    Davg1 = 0.6 * Davg1 + 0.4 * (Sff - See);
    Davg2 = 0.85 * Davg2 + 0.15 * (Sff - See);
    Dvar1 = VAR1_SMOOTH * Dvar1 + 0.4 * Sff * (0.4 * Dbf);
    Dvar2 = VAR2_SMOOTH * Dvar2 + 0.15 * Sff * (0.15 * Dbf);

    let update_foreground = false;
    /* Check if we have a statistically significant reduction in the residual echo */
    /* Note that this is *not* Gaussian, so we need to be careful about the longer tail */
    if ((Sff - See) * Math.abs(Sff - See) > Sff * Dbf) update_foreground = true;
    else if (Davg1 * Math.abs(Davg1) > VAR1_UPDATE * Dvar1) update_foreground = true;
    else if (Davg2 * Math.abs(Davg2) > VAR2_UPDATE * Dvar2) update_foreground = true;

    if (update_foreground) {
      Davg1 = Davg2 = 0;
      Dvar1 = Dvar2 = 0;
      /* Copy background filter to foreground filter */
      Fr.set(Wr);
      Fi.set(Wi);
      /* Apply a smooth transition so as to not introduce blocking artifacts */
      for (let i = 0; i < n; i++)
        e[i + n] = window[i + n]! * e[i + n]! + window[i]! * y[i + n]!;
    } else {
      let reset_background = false;
      /* Otherwise, check if the background filter is significantly worse */
      if (-(Sff - See) * Math.abs(Sff - See) > VAR_BACKTRACK * (Sff * Dbf)) reset_background = true;
      if (-Davg1 * Math.abs(Davg1) > VAR_BACKTRACK * Dvar1) reset_background = true;
      if (-Davg2 * Math.abs(Davg2) > VAR_BACKTRACK * Dvar2) reset_background = true;
      if (reset_background) {
        /* Copy foreground filter to background filter */
        Wr.set(Fr);
        Wi.set(Fi);
        /* We also need to copy the output so as to get correct adaptation */
        for (let i = 0; i < n; i++) y[i + n] = e[i + n]!;
        for (let i = 0; i < n; i++) e[i] = input[i]! - y[i + n]!;
        See = Sff;
        Davg1 = Davg2 = 0;
        Dvar1 = Dvar2 = 0;
      }
    }

    /* Compute error signal (for the output with de-emphasis) */
    for (let i = 0; i < n; i++) {
      let tmp_out = input[i]! - e[i + n]!;
      tmp_out = tmp_out + preemph * memE;
      /* This is an arbitrary test for saturation in the microphone signal */
      if (inp[i]! <= -32000 || inp[i]! >= 32000) {
        if (saturated === 0) saturated = 1;
      }
      out[i] = word2int(tmp_out);
      memE = tmp_out;
    }
    /* Compute error signal (filter update version) */
    for (let i = 0; i < n; i++) {
      e[i + n] = e[i]!;
      e[i] = 0;
    }
    /* Compute a bunch of correlations */
    const Sey = innerProd(e, n, y, n, n);
    const Syy = innerProd(y, n, y, n, n);
    const Sdd = innerProd(input, 0, input, 0, n);
    /* Convert error to frequency domain */
    fft.forward(e, Er, Ei);
    for (let i = 0; i < n; i++) y[i] = 0;
    fft.forward(y, Yr, Yi);
    /* Compute power spectrum of echo (X), error (E) and filter response (Y) */
    power_spectrum_accum(Er, Ei, 0, Rf);
    power_spectrum_accum(Yr, Yi, 0, Yf);

    /* Do some sanity check */
    if (
      !(Syy >= 0 && Sxx >= 0 && See >= 0) ||
      !(Sff < N * 1e9 && Syy < N * 1e9 && Sxx < N * 1e9)
    ) {
      /* Things have gone really bad */
      screwed_up += 50;
      out.fill(0, 0, n);
    } else if (Sff > Sdd + N * 10000) {
      /* AEC seems to add lots of echo instead of removing it, let's see if it will improve */
      screwed_up++;
    } else {
      /* Everything's fine */
      screwed_up = 0;
    }
    if (screwed_up >= 50) {
      /* The echo canceller started acting funny and got slapped (reset). */
      reset();
      return;
    }

    /* Add a small noise floor to make sure not to have problems when dividing */
    See = Math.max(See, N * 100);
    Sxx += innerProd(x, n, x, n, n);
    power_spectrum_accum(Xr, Xi, 0, Xf);

    /* Smooth far end energy estimate over time */
    for (let j = 0; j <= n; j++) power[j] = ss_1 * power[j]! + 1 + ss * Xf[j]!;

    /* Compute filtered spectra and (cross-)correlations */
    for (let j = n; j >= 0; j--) {
      const Ehj = Rf[j]! - Eh[j]!;
      const Yhj = Yf[j]! - Yh[j]!;
      Pey_ = Pey_ + Ehj * Yhj;
      Pyy_ = Pyy_ + Yhj * Yhj;
      Eh[j] = (1 - spec_average) * Eh[j]! + spec_average * Rf[j]!;
      Yh[j] = (1 - spec_average) * Yh[j]! + spec_average * Yf[j]!;
    }
    Pyy_ = Math.sqrt(Pyy_);
    Pey_ = Pey_ / Pyy_;

    /* Compute correlation updatete rate */
    let tmp32 = beta0 * Syy;
    if (tmp32 > beta_max * See) tmp32 = beta_max * See;
    const alpha = tmp32 / See;
    const alpha_1 = 1 - alpha;
    /* Update correlations (recursive average) */
    Pey = alpha_1 * Pey + alpha * Pey_;
    Pyy = alpha_1 * Pyy + alpha * Pyy_;
    if (Pyy < 1) Pyy = 1;
    /* We don't really hope to get better than 33 dB (MIN_LEAK-3dB) attenuation anyway */
    if (Pey < MIN_LEAK * Pyy) Pey = MIN_LEAK * Pyy;
    if (Pey > Pyy) Pey = Pyy;
    /* leak_estimate is the linear regression result */
    leak_estimate = Pey / Pyy;

    /* Compute Residual to Error Ratio */
    let RER = (0.0001 * Sxx + 3 * leak_estimate * Syy) / See;
    /* Check for y in e (lower bound on RER) */
    if (RER < (Sey * Sey) / (1 + See * Syy)) RER = (Sey * Sey) / (1 + See * Syy);
    if (RER > 0.5) RER = 0.5;

    /* We consider that the filter has had minimal adaptation if the following is true*/
    if (!adapted && sum_adapt > M && leak_estimate * Syy > 0.03 * Syy) adapted = true;

    if (adapted) {
      /* Normal learning rate calculation once we're past the minimal adaptation phase */
      for (let i = 0; i <= n; i++) {
        /* Compute frequency-domain adaptation mask */
        let r = leak_estimate * Yf[i]!;
        const ee = Rf[i]! + 1;
        if (r > 0.5 * ee) r = 0.5 * ee;
        r = 0.7 * r + 0.3 * (RER * ee);
        power_1[i] = r / (ee * (power[i]! + 10));
      }
    } else {
      /* Temporary adaption rate if filter is not yet adapted enough */
      let adapt_rate = 0;
      if (Sxx > N * 1000) {
        tmp32 = 0.25 * Sxx;
        if (tmp32 > 0.25 * See) tmp32 = 0.25 * See;
        adapt_rate = tmp32 / See;
      }
      for (let i = 0; i <= n; i++) power_1[i] = adapt_rate / (power[i]! + 10);
      /* How much have we adapted so far? */
      sum_adapt = sum_adapt + adapt_rate;
    }

    for (let i = 0; i < n; i++) last_y[i] = last_y[n + i]!;
    if (adapted) {
      /* If the filter is adapted, take the filtered echo */
      for (let i = 0; i < n; i++) last_y[n + i] = inp[i]! - out[i]!;
    }
  }

  const residualRe = new Float32Array(B);
  const residualIm = new Float32Array(B);
  const windowed = new Float32Array(N);

  return {
    frameSize,
    get leakEstimate() {
      return leak_estimate;
    },
    get adapted() {
      return adapted;
    },
    cancel,
    residual(out) {
      /* Apply hanning window */
      for (let i = 0; i < N; i++) windowed[i] = window[i]! * last_y[i]!;
      /* Compute power spectrum of the echo */
      fft.forward(windowed, residualRe, residualIm);
      const leak2 = leak_estimate > 0.5 ? 1 : 2 * leak_estimate;
      /* Estimate residual echo */
      for (let k = 0; k < B; k++)
        out[k] = leak2 * (residualRe[k]! * residualRe[k]! + residualIm[k]! * residualIm[k]!);
    },
    reset,
  };
}
