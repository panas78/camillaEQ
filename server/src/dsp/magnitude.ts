/**
 * Impulse response → magnitude response curve (dB), plus mic calibration.
 *
 * Magnitude only: latency is unknown (sweep playback + capture) and
 * uncompensated, so time/phase is deliberately not reported.
 */

import { fft, nextPowerOfTwo } from './fft.js';
import {
  FREQ_MIN,
  FREQ_MAX,
  POINTS_PER_OCTAVE,
  logGrid,
  type MeasurementCurve,
  type MicCalibration,
} from './measurementSchema.js';

export interface MagnitudeOptions {
  /** Window length in samples taken from the IR peak (default 131072 ≈ 2.7 s @48k). */
  windowSamples?: number;
  fMin?: number;
  fMax?: number;
  pointsPerOctave?: number;
  /** Frequency the curve is normalised to 0 dB at (default 1000 Hz). */
  refFreq?: number;
}

/**
 * Compute the magnitude response on a log frequency grid from an impulse
 * response. A Hann window is applied to the IR window so the truncated tail
 * does not produce ripple. The result is normalised to 0 dB at `refFreq`.
 */
export function irToMagnitude(
  ir: Float64Array | Float32Array,
  peakIndex: number,
  sampleRate: number,
  options: MagnitudeOptions = {}
): MeasurementCurve {
  const {
    windowSamples = 131072,
    fMin = FREQ_MIN,
    fMax = FREQ_MAX,
    pointsPerOctave = POINTS_PER_OCTAVE,
    refFreq = 1000,
  } = options;

  const avail = Math.min(windowSamples, ir.length - peakIndex);
  if (avail <= 0) {
    throw new Error(`irToMagnitude: peakIndex ${peakIndex} outside IR (length ${ir.length})`);
  }

  // Zero-pad to a power of two so the spectrum is smoothly interpolated
  const n = Math.max(nextPowerOfTwo(avail), 1024);
  const re = new Float64Array(n);
  const im = new Float64Array(n);

  for (let i = 0; i < avail; i++) {
    // Tukey window: flat over the first half (the direct sound sits right at
    // the peak and must not be attenuated), cosine taper over the tail so the
    // truncation does not ripple.
    const taperStart = Math.floor(avail / 2);
    let w = 1;
    if (i > taperStart && avail > 1) {
      w = 0.5 * (1 + Math.cos((Math.PI * (i - taperStart)) / (avail - 1 - taperStart)));
    }
    re[i] = ir[peakIndex + i] * w;
  }

  fft(re, im, false);

  const binHz = sampleRate / n;
  const half = n / 2;

  const magDbAt = (freq: number): number => {
    const bin = freq / binHz;
    if (bin >= half - 1) return -240;
    const i0 = Math.floor(bin);
    const frac = bin - i0;
    const m0 = Math.hypot(re[i0], im[i0]);
    const m1 = Math.hypot(re[i0 + 1], im[i0 + 1]);
    const m = m0 * (1 - frac) + m1 * frac;
    return 20 * Math.log10(Math.max(m, 1e-12));
  };

  const grid = logGrid(fMin, fMax, pointsPerOctave);
  const raw = grid.map((f) => magDbAt(f));

  // Normalise to the reference frequency so target curves compare directly
  const refDb = interpolateLog(grid, raw, refFreq);
  const db = raw.map((v) => v - refDb);

  return { freq: grid, db };
}

/** Linear interpolation in log-frequency, clamped at the ends. */
export function interpolateLog(freq: number[], values: number[], at: number): number {
  if (at <= freq[0]) return values[0];
  if (at >= freq[freq.length - 1]) return values[values.length - 1];
  const x = Math.log2(at);
  for (let i = 1; i < freq.length; i++) {
    if (at <= freq[i]) {
      const x0 = Math.log2(freq[i - 1]);
      const x1 = Math.log2(freq[i]);
      const t = (x - x0) / (x1 - x0);
      return values[i - 1] + t * (values[i] - values[i - 1]);
    }
  }
  return values[values.length - 1];
}

/**
 * Apply a mic calibration file to a curve.
 *
 * Microphone calibration files list the correction to be **subtracted** from
 * the measured response, so corrected = measured − cal(f).
 */
export function applyMicCalibration(
  curve: MeasurementCurve,
  cal: Pick<MicCalibration, 'points'>
): MeasurementCurve {
  if (cal.points.length === 0) return { freq: [...curve.freq], db: [...curve.db] };
  const calFreq = cal.points.map((p) => p.freq);
  const calDb = cal.points.map((p) => p.db);
  return {
    freq: [...curve.freq],
    db: curve.db.map((db, i) => db - interpolateLog(calFreq, calDb, curve.freq[i])),
  };
}
