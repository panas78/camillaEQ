import { FastifyInstance } from 'fastify';
import { MeasurementsLibrary } from '../services/measurementsLibrary.js';
import { fitRoomCorrection, DEFAULT_FIT_CONSTRAINTS, FIT_MODE_PRESETS, type FitConstraints } from '../dsp/roomFilterFit.js';
import { targetDb, TARGET_PRESETS, type TargetOptions, type TargetPreset } from '../dsp/targetCurve.js';
import { sumResponseDb, type RoomBand } from '../dsp/response.js';
import { logGrid, type MeasurementV1, type MeasurementPoint } from '../dsp/measurementSchema.js';
import { averageMmM, AverageError } from '../dsp/averageMmm.js';
import { AppError, ErrorCode } from '../types/errors.js';
import { listInputs, capture, levelCheck, startLevelMeter, getMeter, stopMeter, type CaptureOptions } from '../services/roomMeasure.js';
import { applyMicCalibration } from '../dsp/magnitude.js';
import { parseMicCal } from '../dsp/calFile.js';

const DEMO_ID = 'demo-room';

/**
 * Synthetic "room": a few boomy/nulled low-frequency modes plus a gentle
 * treble roll-off. Lets the Room Correction page be exercised before a real
 * microphone is attached. Clearly labelled as a demo.
 */
function buildDemoMeasurement(): MeasurementV1 {
  const room: RoomBand[] = [
    { type: 'Peaking', freqHz: 55, gainDb: 9, q: 4 },
    { type: 'Peaking', freqHz: 90, gainDb: -5, q: 5 },
    { type: 'Peaking', freqHz: 130, gainDb: 6, q: 4 },
    { type: 'Peaking', freqHz: 220, gainDb: -4, q: 3 },
    { type: 'HighShelf', freqHz: 9000, gainDb: -2.5, q: 0.7 },
  ];
  const freq = logGrid(20, 20000, 48);
  const points: MeasurementPoint[] = freq.map((f) => ({
    freq: Math.round(f * 100) / 100,
    db: Math.round(sumResponseDb(f, room, 48000) * 100) / 100,
  }));

  return {
    schemaVersion: 1,
    id: DEMO_ID,
    name: 'Demo room (synthetic)',
    createdAt: new Date(0).toISOString(),
    channel: 'mono',
    sweep: { fStart: 20, fEnd: 20000, durationSec: 5.5, sampleRate: 48000 },
    mic: { device: 'demo' },
    levels: { peakDb: -12, noiseFloorDb: -80 },
    points,
    sampleRate: 48000,
  };
}

interface FitBody {
  measurementId?: string;
  points?: MeasurementPoint[];
  target?: TargetOptions | { preset?: TargetPreset };
  existingBands?: RoomBand[];
  constraints?: FitConstraints;
}

function isValidPoints(v: unknown): v is MeasurementPoint[] {
  return (
    Array.isArray(v) &&
    v.length >= 8 &&
    v.every(
      (p) => p && typeof p.freq === 'number' && typeof p.db === 'number' &&
        Number.isFinite(p.freq) && Number.isFinite(p.db) && p.freq > 0
    )
  );
}

interface CaptureJob {
  id: string;
  state: 'running' | 'done' | 'error';
  name: string;
  startedAt: string;
  measurementId?: string;
  points?: number;
  error?: string;
}

export function registerMeasurementsRoutes(app: FastifyInstance): void {
  const lib = new MeasurementsLibrary();
  const jobs = new Map<string, CaptureJob>();

  // Allow posting a calibration file as text/plain (as well as JSON {text})
  if (!app.hasContentTypeParser('text/plain')) {
    app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => {
      done(null, body);
    });
  }

  app.get('/api/measurements', async () => lib.listMeasurements());

  // Demo room — registered before /:id so the static path wins
  app.get('/api/measurements/demo', async () => buildDemoMeasurement());

  // Fit target − measured → parametric bands (no write, no state change)
  app.post('/api/measurements/fit', {
    schema: {
      body: {
        type: 'object',
        properties: {
          measurementId: { type: 'string' },
          points: { type: 'array' },
          target: { type: 'object' },
          existingBands: { type: 'array' },
          constraints: { type: 'object' },
        },
        additionalProperties: false,
      },
    },
  }, async (request) => {
    const body = request.body as FitBody;

    let points = body.points;
    if (!points && body.measurementId) {
      const m = body.measurementId === DEMO_ID
        ? buildDemoMeasurement()
        : await lib.getMeasurement(body.measurementId);
      points = m.points;
    }
    if (!isValidPoints(points)) {
      // Fastify validation of the outer shape is loose; reject bad data here
      return { error: 'valid measurement points are required (or a measurementId)' };
    }

    const sorted = [...points].sort((a, b) => a.freq - b.freq);
    const measured = { freq: sorted.map((p) => p.freq), db: sorted.map((p) => p.db) };

    let target: TargetOptions;
    const rawTarget = body.target as any;
    if (rawTarget && typeof rawTarget.preset === 'string' && rawTarget.preset in TARGET_PRESETS) {
      target = { ...TARGET_PRESETS[rawTarget.preset as TargetPreset], ...rawTarget };
      delete (target as any).preset;
    } else {
      target = rawTarget && typeof rawTarget === 'object' ? rawTarget : {};
    }

    const rawConstraints = body.constraints ?? {};
    const modePreset = rawConstraints.mode ? FIT_MODE_PRESETS[rawConstraints.mode] ?? {} : {};
    const constraints = { ...DEFAULT_FIT_CONSTRAINTS, ...modePreset, ...rawConstraints };
    const existingBands = Array.isArray(body.existingBands) ? body.existingBands : [];

    const result = fitRoomCorrection({ measured, target, existingBands, constraints: rawConstraints });

    // Predicted curve after applying the fitted bands (for the UI preview)
    const preview = logGrid(20, 20000, 24).map((f) => ({
      freq: Math.round(f * 100) / 100,
      measuredDb: Math.round(interpMeasured(measured, f) * 100) / 100,
      targetDb: Math.round(targetDb(f, target) * 100) / 100,
      predictedDb: Math.round((interpMeasured(measured, f) + sumResponseDb(f, result.bands, 48000)) * 100) / 100,
    }));

    return {
      bands: result.bands,
      rmsResidualDb: result.rmsResidualDb,
      maxResidualDb: result.maxResidualDb,
      constraints,
      preview,
    };
  });

  // Store a measurement (used later by the capture flow and by imports)
  app.post('/api/measurements', {
    schema: {
      body: {
        type: 'object',
        required: ['name', 'points'],
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          channel: { type: 'string' },
          points: { type: 'array' },
          createdAt: { type: 'string' },
        },
        additionalProperties: true,
      },
    },
  }, async (request, reply) => {
    const body = request.body as any;
    if (!isValidPoints(body.points)) {
      return reply.status(400).send({ error: 'valid points are required' });
    }
    const now = new Date();
    const id = body.id || `measurement-${now.toISOString().replace(/[:.]/g, '-')}`;
    const measurement: MeasurementV1 = {
      schemaVersion: 1,
      id,
      name: body.name,
      createdAt: body.createdAt || now.toISOString(),
      channel: (body.channel === 'L' || body.channel === 'R') ? body.channel : 'mono',
      sweep: body.sweep || { fStart: 20, fEnd: 20000, durationSec: 5.5, sampleRate: 48000 },
      mic: body.mic || { device: 'unknown' },
      levels: body.levels || { peakDb: 0, noiseFloorDb: -100 },
      points: body.points,
      sampleRate: body.sampleRate || 48000,
    };
    const savedId = await lib.saveMeasurement(measurement);
    return reply.status(201).send({ id: savedId, name: measurement.name, points: body.points.length });
  });

  // Capture-capable ALSA inputs (for the measure card)
  app.get('/api/measurements/inputs', async () => listInputs());

  // Check levels (SPL test): play pink noise and report the mic input level
  app.post('/api/measurements/level-check', {
    schema: {
      body: {
        type: 'object',
        required: ['device'],
        properties: {
          device: { type: 'string' },
          micSerial: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  }, async (request) => {
    const body = request.body as { device: string; micSerial?: string };

    const inputs = await listInputs();
    if (!inputs.some((i) => i.device === body.device)) {
      throw new AppError(ErrorCode.ERR_BAD_REQUEST, `unknown capture device: ${body.device}`, 400);
    }

    let sensFactorDb: number | undefined;
    if (body.micSerial) {
      try {
        const mic = await lib.getMic(body.micSerial);
        sensFactorDb = parseMicCal(mic.text).sensFactorDb;
      } catch {
        // calibration missing → skip the SPL estimate
      }
    }

    return levelCheck({ device: body.device, ...(sensFactorDb !== undefined ? { sensFactorDb } : {}) });
  });

  // Live level meter (SPL bars): start / poll / stop
  app.post('/api/measurements/meter', {
    schema: {
      body: {
        type: 'object',
        required: ['device'],
        properties: {
          device: { type: 'string' },
          durationSec: { type: 'integer', minimum: 1, maximum: 60 },
          playNoise: { type: 'boolean' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const body = request.body as { device: string; durationSec?: number; playNoise?: boolean };
    const inputs = await listInputs();
    if (!inputs.some((i) => i.device === body.device)) {
      throw new AppError(ErrorCode.ERR_BAD_REQUEST, `unknown capture device: ${body.device}`, 400);
    }
    const snap = await startLevelMeter({
      device: body.device,
      durationSec: body.durationSec ?? 15,
      playNoise: body.playNoise !== false,
    });
    return reply.status(201).send(snap);
  });

  app.get('/api/measurements/meter/:id', async (request) => {
    const { id } = request.params as { id: string };
    const snap = getMeter(id);
    if (!snap) throw new AppError(ErrorCode.ERR_NOT_FOUND, `meter session not found: ${id}`, 404);
    return snap;
  });

  app.delete('/api/measurements/meter/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    stopMeter(id);
    return reply.status(204).send();
  });

  // Start a real measurement: play the sweep + record the mic, asynchronously
  app.post('/api/measurements/capture', {
    schema: {
      body: {
        type: 'object',
        required: ['device', 'name'],
        properties: {
          device: { type: 'string' },
          name: { type: 'string', minLength: 1 },
          averages: { type: 'integer', minimum: 1, maximum: 5 },
          delaySec: { type: 'integer', minimum: 0, maximum: 60 },
          micSerial: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const body = request.body as { device: string; name: string; averages?: number; delaySec?: number; micSerial?: string };

    // Never pass an arbitrary string to arecord: the device must be one of the
    // currently present inputs.
    const inputs = await listInputs();
    if (!inputs.some((i) => i.device === body.device)) {
      throw new AppError(ErrorCode.ERR_BAD_REQUEST, `unknown capture device: ${body.device}`, 400);
    }

    const id = `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const job: CaptureJob = { id, state: 'running', name: body.name.trim(), startedAt: new Date().toISOString() };
    jobs.set(id, job);

    // Run in the background; the UI polls /capture/:id
    (async () => {
      try {
        const opts: CaptureOptions = {
          device: body.device,
          averages: body.averages ?? 1,
          delaySec: body.delaySec ?? 5,
        };
        const result = await capture(opts);

        let points = result.points;
        let calibrationFile: string | undefined;
        if (body.micSerial) {
          const mic = await lib.getMic(body.micSerial);
          const cal = parseMicCal(mic.text);
          const corrected = applyMicCalibration(
            { freq: points.map((p) => p.freq), db: points.map((p) => p.db) },
            { points: cal.points }
          );
          points = corrected.freq.map((f, i) => ({ freq: f, db: Math.round(corrected.db[i] * 100) / 100 }));
          calibrationFile = `mic ${mic.serial}`;
        }

        const now = new Date();
        const measurement: MeasurementV1 = {
          schemaVersion: 1,
          id: `room-${now.toISOString().replace(/[:.]/g, '-')}`,
          name: job.name,
          createdAt: now.toISOString(),
          channel: 'mono',
          sweep: result.sweep,
          mic: { device: body.device, ...(calibrationFile ? { calibrationFile } : {}) },
          levels: result.levels,
          points,
          sampleRate: result.sampleRate,
        };
        const savedId = await lib.saveMeasurement(measurement);
        job.state = 'done';
        job.measurementId = savedId;
        job.points = points.length;
      } catch (err) {
        job.state = 'error';
        job.error = err instanceof Error ? err.message : String(err);
      }
    })();

    return reply.status(202).send({ jobId: id, state: job.state });
  });

  app.get('/api/measurements/capture/:jobId', async (request) => {
    const { jobId } = request.params as { jobId: string };
    const job = jobs.get(jobId);
    if (!job) throw new AppError(ErrorCode.ERR_NOT_FOUND, `capture job not found: ${jobId}`, 404);
    return job;
  });

  // Multi-point averaging (MMM): power-average several measurements into one
  app.post('/api/measurements/average', {
    schema: {
      body: {
        type: 'object',
        required: ['ids', 'name'],
        properties: {
          ids: { type: 'array', items: { type: 'string' }, minItems: 2 },
          name: { type: 'string', minLength: 1 },
          id: { type: 'string' },
        },
        additionalProperties: false,
      },
    },
  }, async (request, reply) => {
    const { ids, name, id } = request.body as { ids: string[]; name: string; id?: string };

    const curves = [];
    for (const mid of ids) {
      const m = mid === DEMO_ID ? buildDemoMeasurement() : await lib.getMeasurement(mid);
      curves.push({ freq: m.points.map((p) => p.freq), db: m.points.map((p) => p.db) });
    }

    let points: MeasurementPoint[];
    try {
      points = averageMmM(curves);
    } catch (err) {
      if (err instanceof AverageError) {
        throw new AppError(ErrorCode.ERR_BAD_REQUEST, err.message, 400);
      }
      throw err;
    }

    const now = new Date();
    const measurement: MeasurementV1 = {
      schemaVersion: 1,
      id: id || `mmm-${now.toISOString().replace(/[:.]/g, '-')}`,
      name: name.trim(),
      createdAt: now.toISOString(),
      channel: 'mono',
      sweep: { fStart: 20, fEnd: 20000, durationSec: 5.5, sampleRate: 48000 },
      mic: { device: 'mmm', calibrationFile: 'multi-point average' },
      levels: { peakDb: 0, noiseFloorDb: -100 },
      points,
      sampleRate: 48000,
    };
    const savedId = await lib.saveMeasurement(measurement);
    return reply.status(201).send({ id: savedId, name: measurement.name, points: points.length });
  });

  app.get('/api/measurements/:id', async (request) => {
    const { id } = request.params as { id: string };
    if (id === DEMO_ID) return buildDemoMeasurement();
    return lib.getMeasurement(id);
  });

  app.delete('/api/measurements/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    await lib.deleteMeasurement(id);
    return reply.status(204).send();
  });

  // ---- microphone calibration files ------------------------------------

  app.get('/api/mics', async () => lib.listMics());

  // Upload a microphone calibration file as plain text or JSON { text, serial? }
  app.post('/api/mics', async (request, reply) => {
    const body = request.body as any;
    let text: string | undefined;
    let serial: string | undefined;

    if (typeof body === 'string') {
      text = body;
    } else if (body && typeof body.text === 'string') {
      text = body.text;
      if (typeof body.serial === 'string') serial = body.serial;
    }
    if (!text) {
      return reply.status(400).send({ error: 'calibration file text is required' });
    }

    const summary = await lib.saveMicCal(text, serial);
    return reply.status(201).send(summary);
  });

  app.delete('/api/mics/:serial', async (request, reply) => {
    const { serial } = request.params as { serial: string };
    await lib.deleteMic(serial);
    return reply.status(204).send();
  });
}

function interpMeasured(curve: { freq: number[]; db: number[] }, f: number): number {
  const { freq, db } = curve;
  if (f <= freq[0]) return db[0];
  if (f >= freq[freq.length - 1]) return db[db.length - 1];
  const x = Math.log2(f);
  for (let i = 1; i < freq.length; i++) {
    if (f <= freq[i]) {
      const x0 = Math.log2(freq[i - 1]);
      const x1 = Math.log2(freq[i]);
      const t = (x - x0) / (x1 - x0);
      return db[i - 1] + t * (db[i] - db[i - 1]);
    }
  }
  return db[db.length - 1];
}
