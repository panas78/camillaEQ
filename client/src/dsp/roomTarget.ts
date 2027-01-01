/**
 * Client-side room target helpers: presets, evaluation, REW text parsing and
 * serialisation. Mirrors server/src/dsp/targetCurve.ts so the chart can show
 * the target before a fit is run; keep the two in step.
 */

export interface TargetOptions {
  tiltDbPerOct?: number;
  bassShelfDb?: number;
  bassShelfFreq?: number;
  trebleShelfDb?: number;
  trebleShelfFreq?: number;
  customPoints?: { freq: number; db: number }[];
}

export type TargetPresetId = 'flat' | 'harman' | 'bk' | 'xcurve' | 'warm' | 'custom';

export const TARGET_PRESETS: Record<TargetPresetId, TargetOptions> = {
  flat: {},
  harman: { tiltDbPerOct: 0.8, bassShelfDb: 4, bassShelfFreq: 100, trebleShelfDb: -1.5, trebleShelfFreq: 8000 },
  bk: { tiltDbPerOct: 0.7, bassShelfDb: 4, bassShelfFreq: 120, trebleShelfDb: -1.0, trebleShelfFreq: 8000 },
  xcurve: { tiltDbPerOct: 1.3, bassShelfDb: 2, bassShelfFreq: 120, trebleShelfDb: -3.0, trebleShelfFreq: 4000 },
  warm: { tiltDbPerOct: 1.0, bassShelfDb: 3, bassShelfFreq: 120, trebleShelfDb: -3, trebleShelfFreq: 6000 },
  custom: {},
};

export const TARGET_PRESET_LABELS: Record<TargetPresetId, string> = {
  flat: 'Flat',
  harman: 'Harman-ish (slight bass lift, treble tilt)',
  bk: 'B&K / Toole (bass lift, gentle tilt)',
  xcurve: 'Cinema X-curve (stronger tilt)',
  warm: 'Warm (downward tilt)',
  custom: 'Custom…',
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

export function targetDb(f: number, opts: TargetOptions = {}): number {
  const {
    tiltDbPerOct = 0,
    bassShelfDb = 0,
    bassShelfFreq = 100,
    trebleShelfDb = 0,
    trebleShelfFreq = 8000,
    customPoints,
  } = opts;

  if (customPoints && customPoints.length > 0) return interpPoints(customPoints, f);

  let db = 0;
  db += -tiltDbPerOct * Math.log2(Math.max(f, 1) / 1000);
  if (bassShelfDb !== 0) db += bassShelfDb / (1 + Math.pow(f / Math.max(1, bassShelfFreq), 2));
  if (trebleShelfDb !== 0) db += trebleShelfDb / (1 + Math.pow(Math.max(1, trebleShelfFreq) / f, 2));
  return db;
}

/** Sample the target on a log grid for plotting. */
export function targetPoints(opts: TargetOptions, perOctave = 24, fMin = 20, fMax = 20000): { freq: number; db: number }[] {
  const steps = Math.round(perOctave * Math.log2(fMax / fMin));
  const out: { freq: number; db: number }[] = [];
  for (let i = 0; i <= steps; i++) {
    const f = fMin * Math.pow(2, i / perOctave);
    out.push({ freq: f, db: targetDb(f, opts) });
  }
  return out;
}

/** Parse REW house-curve text (`freq dB` pairs) into normalised options (0 dB at 1 kHz). */
export function parseTargetText(text: string): TargetOptions {
  const points: { freq: number; db: number }[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('*') || line.startsWith('#') || line.startsWith(';')) continue;
    const cleaned = line.replace(/"/g, ' ').replace(/[;,\t]/g, ' ').trim();
    const cols = cleaned.split(/\s+/);
    if (cols.length !== 2) continue;
    if (!/^[+-]?\d/.test(cols[0]) || !/^[+-]?\d/.test(cols[1])) continue;
    const freq = Number(cols[0]);
    const db = Number(cols[1]);
    if (!Number.isFinite(freq) || !Number.isFinite(db) || freq <= 0 || freq > 100000) continue;
    points.push({ freq, db });
  }
  if (points.length < 3) throw new Error('not a target curve (need at least 3 freq/dB pairs)');
  points.sort((a, b) => a.freq - b.freq);
  const ref = interpPoints(points, 1000);
  return { customPoints: points.map((p) => ({ freq: p.freq, db: Math.round((p.db - ref) * 100) / 100 })) };
}

/** Serialise a target as REW house-curve text. */
export function serializeTargetText(opts: TargetOptions): string {
  const lines = ['* CamillaEQ room target'];
  for (const p of targetPoints(opts)) {
    lines.push(`${p.freq.toFixed(2)}\t${p.db.toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}
