/**
 * Room-correction fit engine: target − measured → a handful of parametric bands.
 *
 * Greedy placement followed by coordinate-descent refinement:
 *
 *   need(f) = target(f) − measured(f) − existing(f)      "what we still want"
 *
 * 1. find the largest remaining deviation of `need` inside [fMin, fMax]
 * 2. place a band there: gain = −deviation clamped to [−maxCut, +maxBoost],
 *    Q estimated from the width where need is at half the deviation
 *    (LowShelf/HighShelf when the extremum sits on a range edge)
 * 3. repeat until max deviation < tolerance or maxBands reached
 * 4. refine every band (freq, gain, Q) by coordinate descent on the weighted
 *    squared residual
 *
 * The result is ordinary EqBand-compatible bands (freqHz/gainDb/q/type) that
 * compose with whatever is already loaded.
 */

import { bandResponseDb, type RoomBand, type RoomBandType } from './response.js';
import { logGrid } from './measurementSchema.js';
import { targetDb, type TargetOptions } from './targetCurve.js';
import { refineBandsLM } from './roomFilterLM.js';

export interface FitConstraints {
  fMin?: number;      // Hz, default 20
  fMax?: number;      // Hz, default 300
  maxBands?: number;  // default 10
  maxBoostDb?: number; // default +6
  maxCutDb?: number;   // default −12
  qMin?: number;       // default 0.5
  qMax?: number;       // default 10
  /** Stop when the worst deviation is below this (dB). Default 0.75. */
  toleranceDb?: number;
  /** Boost dips narrower than this (octaves) is suppressed (null protection). Default 1/6 oct. */
  minBoostWidthOct?: number;
  sampleRate?: number;
  /** Refinement algorithm. 'lm' (default) = Levenberg–Marquardt, 'coordinate' = stepwise. */
  algorithm?: 'lm' | 'coordinate';
  /** Constraint preset; explicit fields above override the preset. */
  mode?: FitMode;
}

export type FitMode = 'balanced' | 'notchOnly' | 'gentle';

/** Ready-made correction styles offered in the UI. */
export const FIT_MODE_PRESETS: Record<FitMode, Partial<FitConstraints>> = {
  // Default: cut peaks, allow modest boosts where the dip is wide enough
  balanced: {},
  // Cuts only — never boost. The safe option in an untreated room.
  notchOnly: { maxBoostDb: 0, qMin: 0.8 },
  // Fewer, smaller corrections with a coarser tolerance
  gentle: { maxBoostDb: 3, maxCutDb: 8, maxBands: 6, toleranceDb: 1 },
};

export const DEFAULT_FIT_CONSTRAINTS: Required<Omit<FitConstraints, 'mode'>> = {
  fMin: 20,
  fMax: 300,
  maxBands: 10,
  maxBoostDb: 6,
  maxCutDb: 12,
  qMin: 0.5,
  qMax: 10,
  toleranceDb: 0.75,
  minBoostWidthOct: 1 / 6,
  sampleRate: 48000,
  algorithm: 'lm',
};

export interface MeasuredCurve {
  freq: number[];
  db: number[];
}

export interface FitInput {
  measured: MeasuredCurve;
  /** Target options, or a function giving target dB at a frequency. */
  target: TargetOptions | ((f: number) => number);
  existingBands?: RoomBand[];
  constraints?: FitConstraints;
  /** Optional weights per frequency (same length as measured.freq). Default 1. */
  weights?: number[];
}

export interface FitResult {
  bands: RoomBand[];
  /** Max |residual| (dB) on the fitted grid after refinement */
  maxResidualDb: number;
  /** RMS residual (dB) on the fitted grid after refinement */
  rmsResidualDb: number;
  /** The grid used for fitting (inside [fMin, fMax]) */
  grid: number[];
}

function interp(freq: number[], db: number[], at: number): number {
  if (at <= freq[0]) return db[0];
  if (at >= freq[freq.length - 1]) return db[db.length - 1];
  const x = Math.log2(at);
  for (let i = 1; i < freq.length; i++) {
    if (at <= freq[i]) {
      const x0 = Math.log2(freq[i - 1]);
      const x1 = Math.log2(freq[i]);
      const t = (x - x0) / (x1 - x0);
      return db[i - 1] + t * (db[i] - db[i - 1]);
    }
  }
  return db[db.length - 1];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

function roundFreq(v: number): number {
  return Math.max(20, Math.round(v));
}

function roundQ(v: number): number {
  return Math.round(clamp(v, 0.1, 20) * 10) / 10;
}

/** Summed response of a list of bands at frequency f. */
function bandsDb(f: number, bands: RoomBand[], sampleRate: number): number {
  let sum = 0;
  for (const b of bands) sum += bandResponseDb(f, b, sampleRate);
  return sum;
}

/**
 * Width (in octaves) around index `peakIdx` where `arr` has fallen to half the
 * peak deviation. Returns the lower and upper frequency bounds.
 */
function halfHeightBounds(grid: number[], dev: number[], peakIdx: number): { lo: number; hi: number } {
  const peak = Math.abs(dev[peakIdx]);
  const half = peak / 2;
  let lo = peakIdx;
  while (lo > 0 && Math.abs(dev[lo]) > half) lo--;
  let hi = peakIdx;
  while (hi < grid.length - 1 && Math.abs(dev[hi]) > half) hi++;
  return { lo: grid[lo], hi: grid[hi] };
}

export function fitRoomCorrection(input: FitInput): FitResult {
  const rawConstraints = input.constraints ?? {};
  const modePreset = rawConstraints.mode ? FIT_MODE_PRESETS[rawConstraints.mode] ?? {} : {};
  const c = {
    ...DEFAULT_FIT_CONSTRAINTS,
    ...modePreset,
    ...rawConstraints,
    // 'mode' is a selector, not a numeric constraint — keep the resolved algorithm
    algorithm: rawConstraints.algorithm ?? DEFAULT_FIT_CONSTRAINTS.algorithm,
  };
  const sampleRate = c.sampleRate;
  const existing = input.existingBands ?? [];
  const targetFn = typeof input.target === 'function'
    ? input.target
    : (f: number) => targetDb(f, input.target as TargetOptions);

  // Fit grid: 1/24 octave inside [fMin, fMax] — fine enough for Q≈10 bands
  const fullGrid = logGrid(c.fMin, c.fMax, 24);
  const grid = fullGrid;
  const measuredAt = grid.map((f) => interp(input.measured.freq, input.measured.db, f));
  const targetAt = grid.map((f) => targetFn(f));
  const weights = grid.map((_, i) => (input.weights ? interp(input.measured.freq, input.weights, grid[i]) : 1));

  // What we still want: target − measured − existing
  const need: number[] = grid.map(
    (f, i) => targetAt[i] - measuredAt[i] - bandsDb(f, existing, sampleRate)
  );

  let fitted: RoomBand[] = [];

  // Null protection: a narrow dip must never be boosted — the correct move is
  // to leave it alone. Mask the whole half-height region of any dip narrower
  // than `minBoostWidthOct` (not just its centre, or the shoulders would sneak
  // a boost in), then: never pick a band there, and weight the region out of
  // the refinement objective so the fitter does not waste bands on it.
  const needNarrow: boolean[] = new Array(grid.length).fill(false);
  for (let i = 1; i < grid.length - 1; i++) {
    if (need[i] <= 0) continue;
    if (!(need[i] >= need[i - 1] && need[i] >= need[i + 1])) continue;
    const b = halfHeightBounds(grid, need, i);
    if (Math.log2(b.hi / Math.max(b.lo, 1)) >= c.minBoostWidthOct) continue;
    // Mask the dip's whole influence: everything above the fit tolerance,
    // not only the half-height core — the shoulders would otherwise get a
    // boost band and drag the null back up.
    for (let j = i; j >= 0 && need[j] > c.toleranceDb; j--) needNarrow[j] = true;
    for (let j = i; j < grid.length && need[j] > c.toleranceDb; j++) needNarrow[j] = true;
  }
  if (c.maxBoostDb <= 0) {
    // Notch-only: nothing to gain from boosting — mask every dip region
    for (let i = 0; i < grid.length; i++) {
      if (need[i] > 0) needNarrow[i] = true;
    }
  }
  for (let i = 0; i < grid.length; i++) {
    if (needNarrow[i]) weights[i] = 0;
  }

  // ---- Greedy placement -------------------------------------------------
  for (let iter = 0; iter < c.maxBands; iter++) {
    // Residual = need − already fitted
    let worstIdx = -1;
    let worstAbs = 0;
    for (let i = 0; i < grid.length; i++) {
      if (needNarrow[i]) continue; // uncorrectable: leave the null alone
      const r = need[i] - bandsDb(grid[i], fitted, sampleRate);
      if (c.maxBoostDb <= 0 && r > 0) continue; // notch-only: no boosts
      const a = Math.abs(r);
      if (a > worstAbs) {
        worstAbs = a;
        worstIdx = i;
      }
    }
    if (worstIdx < 0 || worstAbs < c.toleranceDb) break;

    const resid = grid.map((f, i) => need[i] - bandsDb(f, fitted, sampleRate));
    const f0 = grid[worstIdx];
    const dev = resid[worstIdx];

    const { lo, hi } = halfHeightBounds(grid, resid, worstIdx);
    const widthHz = Math.max(hi - lo, f0 / c.qMax);
    let q = f0 / widthHz;

    // Range-edge residuals are usually tonal tilt → shelves, not peaking bands
    const edgeLow = f0 <= grid[0] * Math.pow(2, 1 / 3);
    const edgeHigh = f0 >= grid[grid.length - 1] * Math.pow(2, -1 / 3);
    let type: RoomBandType = 'Peaking';
    if (edgeLow && !edgeHigh) type = 'LowShelf';
    else if (edgeHigh && !edgeLow) type = 'HighShelf';

    // `need` is the correction still wanted (target − measured − existing):
    // positive means the room is too quiet there → boost, negative → cut.
    const want = dev;
    let gain = want;
    if (gain > 0) {
      gain = Math.min(gain, c.maxBoostDb);
    } else {
      gain = Math.max(gain, -c.maxCutDb);
    }
    if (Math.abs(gain) < 0.15) break;

    q = clamp(q, c.qMin, c.qMax);
    fitted.push({ type, freqHz: roundFreq(f0), gainDb: round1(gain), q: roundQ(q) });
  }

  // ---- Coordinate-descent refinement ------------------------------------
  // Optimise (log-freq, gain, Q) of each band to minimise the weighted squared
  // error between `need` and the summed fitted response.
  const cost = (bands: RoomBand[]): number => {
    let sum = 0;
    for (let i = 0; i < grid.length; i++) {
      const r = need[i] - bandsDb(grid[i], bands, sampleRate);
      sum += weights[i] * r * r;
    }
    return sum;
  };

  if (c.algorithm === 'lm') {
    fitted = refineBandsLM(fitted, {
      grid,
      need,
      weights,
      fMin: c.fMin,
      fMax: c.fMax,
      maxBoostDb: c.maxBoostDb,
      maxCutDb: c.maxCutDb,
      qMin: c.qMin,
      qMax: c.qMax,
      sampleRate,
      noBoost: needNarrow,
    });
  } else {
  const steps = [
    [1.06, 0.5, 1.1],
    [1.03, 0.25, 1.05],
  ];

  for (const [freqMul, gainStep, qMul] of steps) {
    for (let pass = 0; pass < 2; pass++) {
      let improved = false;
      for (let bi = 0; bi < fitted.length; bi++) {
        const band = fitted[bi];
        let best = { ...band };
        let bestCost = cost(fitted);

        const trials: RoomBand[] = [
          { ...band, freqHz: clamp(band.freqHz * freqMul, c.fMin, c.fMax) },
          { ...band, freqHz: clamp(band.freqHz / freqMul, c.fMin, c.fMax) },
          { ...band, gainDb: band.gainDb + gainStep },
          { ...band, gainDb: band.gainDb - gainStep },
          { ...band, q: clamp(band.q * qMul, c.qMin, c.qMax) },
          { ...band, q: clamp(band.q / qMul, c.qMin, c.qMax) },
        ];

        const trialBands = fitted.slice();
        for (const t of trials) {
          // Respect constraints during refinement
          t.gainDb = clamp(t.gainDb, -c.maxCutDb, c.maxBoostDb);
          t.q = roundQ(t.q);
          t.freqHz = roundFreq(t.freqHz);
          if (Math.abs(t.gainDb) < 0.15) continue;
          if (t.gainDb > 0 && needNarrow[nearestIndex(grid, t.freqHz)]) continue;
          trialBands[bi] = t;
          const tc = cost(trialBands);
          if (tc < bestCost - 1e-9) {
            bestCost = tc;
            best = { ...t };
            improved = true;
          }
        }
        fitted[bi] = best;
      }
      if (!improved) break;
    }
  }
  }

  // Drop negligible bands and round for the UI/preset format
  const finalBands = fitted
    .filter((b) => Math.abs(b.gainDb) >= 0.15)
    .map((b) => ({
      type: b.type,
      freqHz: roundFreq(b.freqHz),
      gainDb: round1(b.gainDb),
      q: roundQ(b.q),
    }))
    .sort((a, b) => a.freqHz - b.freqHz);

  // Residual metrics AFTER rounding (what the user actually hears). Masked
  // points (uncorrectable narrow nulls) are excluded — we left them alone on
  // purpose, so they are not a fit error.
  let maxAbs = 0;
  let sq = 0;
  for (let i = 0; i < grid.length; i++) {
    if (weights[i] === 0) continue;
    const r = need[i] - bandsDb(grid[i], finalBands, sampleRate);
    maxAbs = Math.max(maxAbs, Math.abs(r));
    sq += weights[i] * r * r;
  }
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;

  return {
    bands: finalBands,
    maxResidualDb: maxAbs,
    rmsResidualDb: Math.sqrt(sq / totalW),
    grid,
  };
}

function nearestIndex(grid: number[], f: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < grid.length; i++) {
    const d = Math.abs(Math.log(grid[i] / f));
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}
