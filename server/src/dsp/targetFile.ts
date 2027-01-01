/**
 * Target-curve file import / export.
 *
 * Accepts the REW "house curve" text format (`freq dB` pairs, tabs or spaces,
 * optional `*` comment lines and header text) — the same shape as the UMIK-1
 * calibration file, so any curve found online or exported from REW/Dirac can
 * be loaded.
 */

import type { TargetOptions } from './targetCurve.js';

export class TargetFileError extends Error {}

const MAX_FILE_BYTES = 256 * 1024;

export interface TargetPoints {
  points: { freq: number; db: number }[];
}

export function parseTargetText(text: string): TargetPoints {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new TargetFileError('target file is empty');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
    throw new TargetFileError(`target file larger than ${MAX_FILE_BYTES} bytes`);
  }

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
    if (!Number.isFinite(freq) || !Number.isFinite(db)) continue;
    if (freq <= 0 || freq > 100000) continue;
    points.push({ freq, db });
  }

  if (points.length < 3) {
    throw new TargetFileError(
      `not a target curve: found ${points.length} frequency/dB pairs (need at least 3)`
    );
  }

  points.sort((a, b) => a.freq - b.freq);
  const deduped: { freq: number; db: number }[] = [];
  for (const p of points) {
    if (deduped.length === 0 || p.freq !== deduped[deduped.length - 1].freq) deduped.push(p);
  }
  return { points: deduped };
}

/** TargetOptions wrapping imported points (normalised to 0 dB at 1 kHz). */
export function targetOptionsFromPoints(points: { freq: number; db: number }[]): TargetOptions {
  const ref = interp(points, 1000);
  return { customPoints: points.map((p) => ({ freq: p.freq, db: Math.round((p.db - ref) * 100) / 100 })) };
}

/** Serialise a target curve (sampled from TargetOptions) as REW house-curve text. */
export function serializeTargetText(opts: TargetOptions, evaluate: (f: number, o: TargetOptions) => number): string {
  const lines = ['* CamillaEQ room target'];
  const steps = 24 * Math.log2(20000 / 20);
  for (let i = 0; i <= Math.round(steps); i++) {
    const f = 20 * Math.pow(2, i / 24);
    lines.push(`${f.toFixed(2)}\t${evaluate(f, opts).toFixed(2)}`);
  }
  return lines.join('\n') + '\n';
}

function interp(points: { freq: number; db: number }[], f: number): number {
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
