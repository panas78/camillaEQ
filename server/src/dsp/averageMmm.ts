/**
 * Multi-point measurement (MMM — "moving microphone method") support.
 *
 * Several measurements taken at nearby positions are combined into one curve.
 * Magnitudes are averaged in the power domain (linear power, not dB): the
 * average of dB values under-reads dips, while power averaging matches what a
 * spatially-averaged listening position actually hears and is what REW's MMM
 * does.
 */

import type { MeasurementPoint } from './measurementSchema.js';

export interface CurveLike {
  freq: number[];
  db: number[];
}

export class AverageError extends Error {}

function interpLog(curve: CurveLike, at: number): number {
  const { freq, db } = curve;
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

/** Shared frequency grid: the coarsest common log grid covering all inputs. */
export function commonGrid(curves: CurveLike[]): number[] {
  if (curves.length === 0) throw new AverageError('no measurements to average');
  const fMin = Math.max(...curves.map((c) => c.freq[0]));
  const fMax = Math.min(...curves.map((c) => c.freq[c.freq.length - 1]));
  if (!(fMax > fMin * 1.5)) {
    throw new AverageError(
      `measurements do not overlap enough to average (common range ${fMin.toFixed(0)}–${fMax.toFixed(0)} Hz)`
    );
  }
  const perOctave = 48;
  const steps = Math.round(perOctave * Math.log2(fMax / fMin));
  const grid: number[] = [];
  for (let i = 0; i <= steps; i++) grid.push(fMin * Math.pow(2, i / perOctave));
  return grid;
}

/**
 * Power-average several magnitude curves (dB → linear power, mean, back to dB).
 * The result is normalised to 0 dB at 1 kHz, like a single measurement.
 */
export function averageMmM(curves: CurveLike[], refFreq = 1000): MeasurementPoint[] {
  if (curves.length < 2) throw new AverageError('multi-point averaging needs at least 2 measurements');

  const grid = commonGrid(curves);
  const n = curves.length;

  const power = grid.map((f) => {
    let sum = 0;
    for (const c of curves) {
      const db = interpLog(c, f);
      sum += Math.pow(10, db / 10); // dB → linear power
    }
    return sum / n;
  });

  const db = power.map((p) => 10 * Math.log10(Math.max(p, 1e-20)));

  // Normalise to the 1 kHz level (log-interpolated)
  const ref = interpLog({ freq: grid, db }, refFreq);
  return grid.map((f, i) => ({
    freq: Math.round(f * 100) / 100,
    db: Math.round((db[i] - ref) * 100) / 100,
  }));
}
