import { promises as fs } from 'fs';
import { join } from 'path';
import { AppError, ErrorCode } from '../types/errors.js';
import { getConfigDir } from '../configPaths.js';
import { parseMicCal, CalFileError } from '../dsp/calFile.js';
import type { MeasurementV1, MicCalibration } from '../dsp/measurementSchema.js';

export interface MeasurementMeta {
  id: string;
  name: string;
  createdAt: string;
  channel: string;
  points: number;
}

export interface StoredMic {
  serial: string;
  sensFactorDb?: number;
  points: number;
  uploadedAt: string;
  /** Original text, kept so the file can be re-downloaded / re-parsed */
  text: string;
}

export interface MeasurementsLibraryConfig {
  measurementsDir?: string;
  micsDir?: string;
}

function safeId(raw: string): string {
  const id = String(raw)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!id || id === '.' || id === '..') {
    throw new AppError('Invalid id', ErrorCode.ERR_BAD_REQUEST, 400);
  }
  return id;
}

async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/**
 * CRUD for room measurements and uploaded microphone calibration files.
 *
 * Measurements live in `<configDir>/measurements/<id>.json` as MeasurementV1.
 * Calibration files live in `<configDir>/mics/<serial>.json` as StoredMic
 * (the parsed points plus the original text).
 */
export class MeasurementsLibrary {
  private measurementsDir: string;
  private micsDir: string;

  constructor(config: MeasurementsLibraryConfig = {}) {
    const base = getConfigDir();
    this.measurementsDir = config.measurementsDir || join(base, 'measurements');
    this.micsDir = config.micsDir || join(base, 'mics');
  }

  // ---- measurements ----------------------------------------------------

  async listMeasurements(): Promise<MeasurementMeta[]> {
    await ensureDir(this.measurementsDir);
    const files = (await fs.readdir(this.measurementsDir)).filter((f) => f.endsWith('.json'));
    const out: MeasurementMeta[] = [];
    for (const f of files) {
      try {
        const data = JSON.parse(await fs.readFile(join(this.measurementsDir, f), 'utf8')) as MeasurementV1;
        out.push({
          id: f.replace(/\.json$/, ''),
          name: data.name || f.replace(/\.json$/, ''),
          createdAt: data.createdAt || '',
          channel: data.channel || 'mono',
          points: Array.isArray(data.points) ? data.points.length : 0,
        });
      } catch {
        // Unreadable measurement: skip rather than fail the listing
      }
    }
    out.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    return out;
  }

  async getMeasurement(id: string): Promise<MeasurementV1> {
    const path = join(this.measurementsDir, `${safeId(id)}.json`);
    try {
      return JSON.parse(await fs.readFile(path, 'utf8')) as MeasurementV1;
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new AppError(`Measurement not found: ${id}`, ErrorCode.ERR_NOT_FOUND, 404);
      }
      throw err;
    }
  }

  async saveMeasurement(measurement: MeasurementV1): Promise<string> {
    await ensureDir(this.measurementsDir);
    const id = safeId(measurement.id);
    const path = join(this.measurementsDir, `${id}.json`);
    await fs.writeFile(path, JSON.stringify({ ...measurement, id }, null, 2));
    return id;
  }

  async deleteMeasurement(id: string): Promise<void> {
    const path = join(this.measurementsDir, `${safeId(id)}.json`);
    try {
      await fs.unlink(path);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new AppError(`Measurement not found: ${id}`, ErrorCode.ERR_NOT_FOUND, 404);
      }
      throw err;
    }
  }

  // ---- microphone calibration files ------------------------------------

  async listMics(): Promise<Omit<StoredMic, 'text'>[]> {
    await ensureDir(this.micsDir);
    const files = (await fs.readdir(this.micsDir)).filter((f) => f.endsWith('.json'));
    const out: Omit<StoredMic, 'text'>[] = [];
    for (const f of files) {
      try {
        const data = JSON.parse(await fs.readFile(join(this.micsDir, f), 'utf8')) as StoredMic;
        out.push({
          serial: data.serial,
          ...(data.sensFactorDb !== undefined ? { sensFactorDb: data.sensFactorDb } : {}),
          points: data.points,
          uploadedAt: data.uploadedAt,
        });
      } catch {
        // skip unreadable
      }
    }
    out.sort((a, b) => a.serial.localeCompare(b.serial));
    return out;
  }

  async getMic(serial: string): Promise<StoredMic> {
    const path = join(this.micsDir, `${safeId(serial)}.json`);
    try {
      return JSON.parse(await fs.readFile(path, 'utf8')) as StoredMic;
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new AppError(`Microphone calibration not found: ${serial}`, ErrorCode.ERR_NOT_FOUND, 404);
      }
      throw err;
    }
  }

  /** Parse and store a microphone calibration file (any mic). Returns the parsed summary. */
  async saveMicCal(text: string, serialOverride?: string): Promise<Omit<StoredMic, 'text'>> {
    let cal: MicCalibration;
    try {
      cal = parseMicCal(text);
    } catch (err) {
      if (err instanceof CalFileError) {
        throw new AppError(err.message, ErrorCode.ERR_BAD_REQUEST, 400);
      }
      throw err;
    }
    await ensureDir(this.micsDir);
    const serial = safeId(serialOverride || cal.serial || 'unknown');
    const stored: StoredMic = {
      serial,
      ...(cal.sensFactorDb !== undefined ? { sensFactorDb: cal.sensFactorDb } : {}),
      points: cal.points.length,
      uploadedAt: new Date().toISOString(),
      text,
    };
    await fs.writeFile(join(this.micsDir, `${serial}.json`), JSON.stringify(stored, null, 2));
    const { text: _omitted, ...summary } = stored;
    return summary;
  }

  async deleteMic(serial: string): Promise<void> {
    const path = join(this.micsDir, `${safeId(serial)}.json`);
    try {
      await fs.unlink(path);
    } catch (err: any) {
      if (err?.code === 'ENOENT') {
        throw new AppError(`Microphone calibration not found: ${serial}`, ErrorCode.ERR_NOT_FOUND, 404);
      }
      throw err;
    }
  }
}
