/**
 * Target (house) curves for room correction.
 *
 * A target is the desired in-room magnitude at the listening position,
 * expressed in dB relative to 1 kHz (the same reference the measured curve
 * uses), so `target(f) − measured(f)` is the correction to apply directly.
 */

export interface TargetOptions {
  /** Overall downward tilt in dB per octave above 1 kHz (0 = flat). */
  tiltDbPerOct?: number;
  /** Bass shelf: extra dB at low frequencies (e.g. +4 dB for a warmer curve). */
  bassShelfDb?: number;
  /** Frequency where the bass shelf starts (default 100 Hz). */
  bassShelfFreq?: number;
  /** Treble shelf in dB above `trebleShelfFreq`. */
  trebleShelfDb?: number;
  trebleShelfFreq?: number;
  /** Explicit points overriding the parametric curve (freq ascending). */
  customPoints?: { freq: number; db: number }[];
}

export type TargetPreset = 'flat' | 'harman' | 'bk' | 'xcurve' | 'warm' | 'custom';

/**
 * Evaluate the target curve at frequency `f` (Hz).
 *
 * Parametric target: a −tilt dB/octave slope centred on 1 kHz (so target(1 kHz)
 * = 0), an optional low shelf below `bassShelfFreq`, and an optional high shelf
 * above `trebleShelfFreq`. Custom points (if given) are log-interpolated.
 */
export function targetDb(f: number, opts: TargetOptions = {}): number {
  const {
    tiltDbPerOct = 0,
    bassShelfDb = 0,
    bassShelfFreq = 100,
    trebleShelfDb = 0,
    trebleShelfFreq = 8000,
    customPoints,
  } = opts;

  if (customPoints && customPoints.length > 0) {
    return interpPoints(customPoints, f);
  }

  let db = 0;

  // Slope: zero at 1 kHz, falling (or rising) with the frequency in log space.
  // Applied as a gentle tilt everywhere rather than only above 1 kHz so the
  // curve stays continuous across the bass.
  db += -tiltDbPerOct * Math.log2(Math.max(f, 1) / 1000);

  // First-order shelves (smooth, no Q ringing — a target is not a filter).
  if (bassShelfDb !== 0) {
    db += bassShelfDb / (1 + Math.pow(f / Math.max(1, bassShelfFreq), 2));
  }
  if (trebleShelfDb !== 0) {
    db += trebleShelfDb / (1 + Math.pow(Math.max(1, trebleShelfFreq) / f, 2));
  }

  return db;
}

/** Named starting points used by the UI dropdown. */
export const TARGET_PRESETS: Record<TargetPreset, TargetOptions> = {
  flat: {},
  // Rough in-room "Harman-like" preference: slight bass lift, slight treble tilt
  harman: { tiltDbPerOct: 0.8, bassShelfDb: 4, bassShelfFreq: 100, trebleShelfDb: -1.5, trebleShelfFreq: 8000 },
  // B&K / Toole-style: near-flat mids, gentle bass lift, slight downward tilt
  bk: { tiltDbPerOct: 0.7, bassShelfDb: 4, bassShelfFreq: 120, trebleShelfDb: -1.0, trebleShelfFreq: 8000 },
  // Cinema X-curve-ish: more downward tilt and a stronger treble roll-off
  xcurve: { tiltDbPerOct: 1.3, bassShelfDb: 2, bassShelfFreq: 120, trebleShelfDb: -3.0, trebleShelfFreq: 4000 },
  // Gentle downward tilt for a softer room sound
  warm: { tiltDbPerOct: 1.0, bassShelfDb: 3, bassShelfFreq: 120, trebleShelfDb: -3, trebleShelfFreq: 6000 },
  custom: {},
};

/** Human-readable labels for the built-in targets. */
export const TARGET_PRESET_LABELS: Record<TargetPreset, string> = {
  flat: 'Flat',
  harman: 'Harman-ish (slight bass lift, treble tilt)',
  bk: 'B&K / Toole (bass lift, gentle tilt)',
  xcurve: 'Cinema X-curve (stronger tilt)',
  warm: 'Warm (downward tilt)',
  custom: 'Custom',
};

function interpPoints(points: { freq: number; db: number }[], f: number): number {
  if (f <= points[0].freq) return points[0].db;
  const last = points[points.length - 1];
  if (f >= last.freq) return last.db;
  const x = Math.log2(f);
  for (let i = 1; i < points.length; i++) {
    if (f <= points[i].freq) {
      const x0 = Math.log2(points[i - 1].freq);
      const x1 = Math.log2(points[i].freq);
      const t = (x - x0) / (x1 - x0);
      return points[i - 1].db + t * (points[i].db - points[i - 1].db);
    }
  }
  return last.db;
}
