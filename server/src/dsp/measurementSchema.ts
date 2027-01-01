/**
 * Room measurement data model.
 *
 * A measurement is stored raw: a magnitude curve (dB, relative to the 1 kHz
 * level) on a fixed 1/48-octave grid from 20 Hz to 20 kHz. Smoothing and mic
 * calibration are applied at analysis time, so re-smoothing or correcting a
 * curve after uploading the mic's calibration file never needs a re-measure.
 */

export const FREQ_MIN = 20;
export const FREQ_MAX = 20000;
export const POINTS_PER_OCTAVE = 48;

export interface MeasurementPoint {
  freq: number; // Hz
  db: number;   // dB
}

export interface MeasurementCurve {
  freq: number[];
  db: number[];
}

export interface MicCalibration {
  serial: string;
  /** From the `Sens Factor =…dB` header line, if present */
  sensFactorDb?: number;
  points: MeasurementPoint[]; // freq ascending
}

export interface MeasurementV1 {
  schemaVersion: 1;
  id: string;
  name: string;
  createdAt: string; // ISO-8601
  channel: 'L' | 'R' | 'mono';

  sweep: {
    fStart: number;
    fEnd: number;
    durationSec: number;
    sampleRate: number;
  };

  mic: {
    device: string;                 // e.g. hw:CARD=Umik1
    serial?: string;
    calibrationFile?: string;       // name of the cal file used, if any
  };

  levels: {
    peakDb: number;       // recorded peak, dBFS
    noiseFloorDb: number; // lead-in noise floor, dBFS
  };

  /** Raw curve, 1/48-oct grid, dB relative to 1 kHz, calibration NOT applied */
  points: MeasurementPoint[];
  sampleRate: number;
}

export function isMeasurementV1(value: unknown): value is MeasurementV1 {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as MeasurementV1).schemaVersion === 1 &&
    Array.isArray((value as MeasurementV1).points)
  );
}

/** Log-spaced frequency grid, 1/48 octave by default (20 Hz – 20 kHz ≈ 480 points). */
export function logGrid(
  fMin = FREQ_MIN,
  fMax = FREQ_MAX,
  pointsPerOctave = POINTS_PER_OCTAVE
): number[] {
  if (!(fMin > 0) || !(fMax > fMin) || !(pointsPerOctave > 0)) {
    throw new Error(`logGrid: invalid range ${fMin}..${fMax}`);
  }
  const steps = Math.round(pointsPerOctave * Math.log2(fMax / fMin));
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    out.push(fMin * Math.pow(2, i / pointsPerOctave));
  }
  return out;
}
