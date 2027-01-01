/**
 * Parser for microphone calibration files (uploaded from the UI).
 *
 * Any plain-text file of `frequency dB` pairs works — UMIK-1/UMIK-2, Dayton,
 * Behringer, Earthworks, REW exports, etc. Accepted shapes:
 *
 *   "Sens Factor =-2.010dB, SERNO: 7012345"   optional quoted header
 *   20<TAB -0.5                                tab / space / comma / semicolon
 *   "100, -0.2"                                quoted, comma-separated
 *   1000 0.0                                   plain two columns
 *
 * Header lines are skipped; a serial (SERNO / S/N / Serial) and Sens Factor
 * are read when present but not required. Values are the correction to
 * subtract from the measurement.
 */

import type { MicCalibration, MeasurementPoint } from './measurementSchema.js';

const MAX_FILE_BYTES = 256 * 1024;

export class CalFileError extends Error {}

export function parseMicCal(text: string): MicCalibration {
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
      const s =
        line.match(/SERNO\s*[:=]\s*([0-9A-Za-z][0-9A-Za-z._-]*)/i) ||
        line.match(/(?:serial|S\s*\/\s*N|SN)\s*[:=#]\s*([0-9A-Za-z][0-9A-Za-z._-]*)/i);
      if (s) serial = s[1];
    }
    if (sensFactorDb === undefined) {
      const sf = line.match(/Sens\s*Factor\s*=\s*(-?\d+(?:\.\d+)?)\s*dB/i);
      if (sf) sensFactorDb = Number(sf[1]);
    }

    // Skip comment lines
    if (line.startsWith('#') || line.startsWith('*') || line.startsWith(';')) continue;

    // Data rows: first two numbers, separated by tab/space/semicolon/comma.
    // Minidsp files use tabs; others quote the pairs, use ';' or ',' or add
    // trailing columns (e.g. a second mic angle) — only the first two matter.
    const cleaned = raw.replace(/"/g, ' ').replace(/[;,\t]/g, ' ').trim();
    if (!cleaned) continue;
    const numeric = cleaned.split(/\s+/).filter((c) => /^[+-]?\d/.test(c));
    if (numeric.length < 2) continue;
    const cols = numeric;
    const freq = Number(cols[0]);
    const db = Number(cols[1]);
    if (!/^[+-]?\d/.test(cols[0]) || !/^[+-]?\d/.test(cols[1])) continue;
    if (!Number.isFinite(freq) || !Number.isFinite(db)) continue;
    if (freq <= 0 || freq > 100000) continue;
    points.push({ freq, db });
  }

  if (points.length < 4) {
    throw new CalFileError(
      `not a calibration file: found ${points.length} frequency/dB pairs (need at least 4)`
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

/** Backwards-compatible alias — the parser is generic (any microphone). */
export const parseUmikCal = parseMicCal;
