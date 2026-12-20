/**
 * Automatic preamp gain calculation.
 *
 * Boosting any band can push the summed EQ response above 0 dB and clip the
 * DAC. The safe preamp is the negative of the highest point of the combined
 * filter response, so the loudest frequency ends up at unity gain.
 */

import { sumResponseDb, generateLogFrequencies, type EqBand } from './filterResponse';
import { clampGainDb } from '../lib/eqParamClamp';

const F_MIN = 20;
const F_MAX = 20000;
const POINTS = 512;

/** Log-spaced sweep used for the peak search (computed once). */
const SWEEP = generateLogFrequencies(F_MIN, F_MAX, POINTS);

/** Highest gain (dB) of the combined response, never above 0. */
export function peakResponseDb(bands: EqBand[]): number {
  let peak = 0;
  for (const f of SWEEP) {
    const db = sumResponseDb(f, bands);
    if (db > peak) peak = db;
  }
  return peak;
}

/**
 * Preamp gain (dB) that keeps the combined EQ response at or below 0 dB.
 *
 * Returns 0 when the EQ only cuts (no headroom needed), otherwise the negative
 * peak rounded *up* to 0.1 dB so rounding never leaves a boost above unity.
 * Clamped to the ±24 dB the preamp fader supports.
 */
export function computeAutoPreampGain(bands: EqBand[]): number {
  const peak = peakResponseDb(bands);
  if (peak <= 0) return 0;
  return clampGainDb(-Math.ceil(peak * 10) / 10);
}
