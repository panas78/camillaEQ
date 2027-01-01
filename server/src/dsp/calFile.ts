/**
 * Parser for miniDSP UMIK-1 calibration files (uploaded from the UI).
 *
 * The file is plain text: an optional quoted header line
 *
 *   "Sens Factor =-2.010dB, SERNO: 7012345"
 *
 * followed by lines of `freq<TAB or space>dB` pairs (0-degree or 90-degree
 * file). The listed value is the correction to subtract from the measurement.
 */

import type { MicCalibration, MeasurementPoint } from './measurementSchema.js';

const MAX_FILE_BYTES = 256 * 1024;

export class CalFileError extends Error {}

export function parseUmikCal(text: string): MicCalibration {
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new CalFileError('calibration file is empty');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) {
    throw new CalFileError(`calibration file larger than ${MAX_FILE_BYTES} bytes`);
  }

  let serial: string | undefined;
  let sensFactorDb: number | undefined;
  const points: MeasurementPoint[] = [];

  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (serial === undefined) {
      const s = line.match(/SERNO\s*:\s*([0-9A-Za-z-]+)/i);
      if (s) serial = s[1];
    }
    if (sensFactorDb === undefined) {
      const sf = line.match(/Sens\s*Factor\s*=\s*(-?\d+(?:\.\d+)?)\s*dB/i);
      if (sf) sensFactorDb = Number(sf[1]);
    }

    // Data rows: two numbers separated by tab/space/semicolon/comma. Minidsp
    // files use tabs; some exports quote the pairs and separate with ';'.
    const cleaned = raw.replace(/"/g, ' ').replace(/[;,\t]/g, ' ').trim();
    if (!cleaned) continue;
    const cols = cleaned.split(/\s+/);
    if (cols.length !== 2) continue;
    const freq = Number(cols[0]);
    const db = Number(cols[1]);
    if (!/^[+-]?\d/.test(cols[0]) || !/^[+-]?\d/.test(cols[1])) continue;
    if (!Number.isFinite(freq) || !Number.isFinite(db)) continue;
    if (freq <= 0 || freq > 100000) continue;
    points.push({ freq, db });
  }

  if (points.length < 4) {
    throw new CalFileError(
      `not a calibration file: found ${points.length} frequency/data pairs (need at least 4)`
    );
  }

  // Sort ascending and drop duplicate frequencies (keep the first)
  points.sort((a, b) => a.freq - b.freq);
  const deduped: MeasurementPoint[] = [];
  for (const p of points) {
    if (deduped.length === 0 || p.freq !== deduped[deduped.length - 1].freq) deduped.push(p);
  }

  return {
    serial: serial ?? 'unknown',
    ...(sensFactorDb !== undefined ? { sensFactorDb } : {}),
    points: deduped,
  };
}
