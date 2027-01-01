/**
 * Deconvolve a recorded sweep to obtain the room + speaker impulse response.
 *
 *   R(f) = Y(f)·conj(X(f)) / (|X(f)|² + ε)
 *   ir  = IFFT(R)
 *
 * Wiener regularisation (ε) keeps the division from blowing up where the
 * sweep has (almost) no energy — outside 20 Hz–20 kHz.
 */

import { fft, nextPowerOfTwo } from './fft.js';

export interface DeconvolveResult {
  /** Impulse response (real), length = FFT size */
  ir: Float64Array;
  /** Index of the absolute peak in `ir` */
  peakIndex: number;
  /** Value at the peak (signed) — useful for diagnostics */
  peakValue: number;
}

export interface DeconvolveOptions {
  /** Wiener regularisation relative to the sweep's mean |X|². Default 1e-6. */
  epsilon?: number;
}

export function deconvolve(
  recorded: Float32Array | Float64Array,
  sweep: Float32Array | Float64Array,
  options: DeconvolveOptions = {}
): DeconvolveResult {
  const eps = options.epsilon ?? 1e-6;

  if (recorded.length < sweep.length) {
    throw new Error(
      `deconvolve: recording (${recorded.length}) shorter than sweep (${sweep.length})`
    );
  }

  // Enough room for the linear convolution so nothing wraps around.
  const n = nextPowerOfTwo(recorded.length + sweep.length);

  const yRe = new Float64Array(n);
  const yIm = new Float64Array(n);
  const xRe = new Float64Array(n);
  const xIm = new Float64Array(n);

  for (let i = 0; i < recorded.length; i++) yRe[i] = recorded[i];
  for (let i = 0; i < sweep.length; i++) xRe[i] = sweep[i];

  fft(yRe, yIm, false);
  fft(xRe, xIm, false);

  // Mean power of the sweep, to scale ε so it is independent of sweep length/gain
  let meanPower = 0;
  for (let k = 0; k < n; k++) meanPower += xRe[k] * xRe[k] + xIm[k] * xIm[k];
  meanPower /= n;
  const reg = eps * meanPower + 1e-20;

  const rRe = new Float64Array(n);
  const rIm = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const numRe = yRe[k] * xRe[k] + yIm[k] * xIm[k]; // Y · conj(X)
    const numIm = yIm[k] * xRe[k] - yRe[k] * xIm[k];
    const den = xRe[k] * xRe[k] + xIm[k] * xIm[k] + reg;
    rRe[k] = numRe / den;
    rIm[k] = numIm / den;
  }

  fft(rRe, rIm, true);

  const ir = rRe; // inverse transform of a real-valued result lives in re
  let peakIndex = 0;
  let peakAbs = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(ir[i]);
    if (a > peakAbs) {
      peakAbs = a;
      peakIndex = i;
    }
  }

  return { ir, peakIndex, peakValue: ir[peakIndex] };
}
