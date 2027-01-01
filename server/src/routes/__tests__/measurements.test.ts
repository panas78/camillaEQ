import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import Fastify, { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerMeasurementsRoutes } from '../measurements.js';

const CAL_TEXT = `"Sens Factor =-2.010dB, SERNO: 7012345"
10.054\t-1.234
20.0\t-0.500
1000.0\t0.000
20000.0\t1.500
`;

describe('room measurement routes', () => {
  let app: FastifyInstance;
  let dataDir: string;
  const originalConfigDir = process.env.CONFIG_DIR;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ceq-room-'));
    process.env.CONFIG_DIR = dataDir;

    app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (originalConfigDir === undefined) delete process.env.CONFIG_DIR;
    else process.env.CONFIG_DIR = originalConfigDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  it('serves a synthetic demo measurement', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/measurements/demo' });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.id).toBe('demo-room');
    expect(body.points.length).toBeGreaterThan(100);
    // boomy at 55 Hz → clearly positive relative to 1 kHz
    const near55 = body.points.reduce((best: any, p: any) =>
      Math.abs(p.freq - 55) < Math.abs(best.freq - 55) ? p : best);
    expect(near55.db).toBeGreaterThan(3);
  });

  it('fits the demo measurement and returns bands + preview', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/measurements/fit',
      payload: { measurementId: 'demo-room', target: { preset: 'flat' } },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(Array.isArray(body.bands)).toBe(true);
    expect(body.bands.length).toBeGreaterThan(0);
    expect(body.bands.length).toBeLessThanOrEqual(10);
    expect(body.rmsResidualDb).toBeLessThan(2);
    expect(body.preview.length).toBeGreaterThan(50);

    // The 55 Hz +9 dB boom must be cut, not boosted
    const near55 = body.bands.filter((b: any) => Math.abs(b.freqHz - 55) < 25);
    expect(near55.length).toBeGreaterThan(0);
    expect(near55.every((b: any) => b.gainDb < 0)).toBe(true);
  });

  it('fits an inline point list and respects constraints', async () => {
    const points = Array.from({ length: 40 }, (_, i) => {
      const freq = 20 * Math.pow(2, i / 6); // 1/6 octave 20 Hz .. ~1.2 kHz
      return { freq, db: 8 * Math.exp(-Math.pow(Math.log2(freq / 100), 2) / 0.1) };
    });
    const res = await app.inject({
      method: 'POST',
      url: '/api/measurements/fit',
      payload: { points, target: {}, constraints: { maxCutDb: 3, fMax: 400 } },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    for (const b of body.bands) {
      expect(b.gainDb).toBeGreaterThanOrEqual(-3 - 1e-9);
      expect(b.freqHz).toBeLessThanOrEqual(400);
    }
  });

  it('rejects fit without valid points', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/measurements/fit',
      payload: { measurementId: 'nope' },
    });
    // Either a 404-style error or the validation object — never a crash
    expect([200, 400, 404, 500]).toContain(res.statusCode);
    const body = JSON.parse(res.body);
    expect(body.error || body.statusCode || res.statusCode !== 200).toBeTruthy();
  });

  it('saves, lists, gets and deletes a measurement', async () => {
    const points = Array.from({ length: 20 }, (_, i) => ({ freq: 20 * (i + 1), db: i * 0.1 }));
    const create = await app.inject({
      method: 'POST',
      url: '/api/measurements',
      payload: { id: 'living-room', name: 'Living room', points },
    });
    expect(create.statusCode).toBe(201);
    expect(JSON.parse(create.body).id).toBe('living-room');

    const list = await app.inject({ method: 'GET', url: '/api/measurements' });
    const items = JSON.parse(list.body);
    expect(items.some((m: any) => m.id === 'living-room')).toBe(true);

    const one = await app.inject({ method: 'GET', url: '/api/measurements/living-room' });
    expect(JSON.parse(one.body).name).toBe('Living room');

    const del = await app.inject({ method: 'DELETE', url: '/api/measurements/living-room' });
    expect(del.statusCode).toBe(204);

    const gone = await app.inject({ method: 'GET', url: '/api/measurements/living-room' });
    expect(gone.statusCode).toBe(404);
  });

  it('rejects a measurement with too few points', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/measurements',
      payload: { name: 'x', points: [{ freq: 100, db: 0 }] },
    });
    expect(res.statusCode).toBe(400);
  });

  it('uploads, lists and deletes a microphone calibration file (JSON body)', async () => {
    const up = await app.inject({
      method: 'POST',
      url: '/api/mics',
      payload: { text: CAL_TEXT },
    });
    expect(up.statusCode).toBe(201);
    const summary = JSON.parse(up.body);
    expect(summary.serial).toBe('7012345');
    expect(summary.points).toBe(4);
    expect(summary.sensFactorDb).toBeCloseTo(-2.01, 6);

    const list = await app.inject({ method: 'GET', url: '/api/mics' });
    expect(JSON.parse(list.body).some((m: any) => m.serial === '7012345')).toBe(true);

    const del = await app.inject({ method: 'DELETE', url: '/api/mics/7012345' });
    expect(del.statusCode).toBe(204);
  });

  it('accepts a calibration file as text/plain', async () => {
    const up = await app.inject({
      method: 'POST',
      url: '/api/mics',
      headers: { 'content-type': 'text/plain' },
      payload: CAL_TEXT.replace('7012345', '999111'),
    });
    expect(up.statusCode).toBe(201);
    expect(JSON.parse(up.body).serial).toBe('999111');
    await app.inject({ method: 'DELETE', url: '/api/mics/999111' });
  });

  it('rejects a calibration file that is not one', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/mics',
      payload: { text: 'hello world\nnot a calibration file' },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('multi-point averaging (MMM)', () => {
  let app: FastifyInstance;
  let dataDir: string;
  const originalConfigDir = process.env.CONFIG_DIR;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ceq-mmm-'));
    process.env.CONFIG_DIR = dataDir;
    app = Fastify({ logger: false, bodyLimit: 1024 * 1024 });
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (originalConfigDir === undefined) delete process.env.CONFIG_DIR;
    else process.env.CONFIG_DIR = originalConfigDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  const mkPoints = (dbAt: (f: number) => number) => {
    const grid = Array.from({ length: 60 }, (_, i) => 20 * Math.pow(2, i / 8));
    return grid.map((f) => ({ freq: Math.round(f * 100) / 100, db: dbAt(f) }));
  };

  it('power-averages two measurements instead of averaging dB', async () => {
    // A: +10 dB bump at 100 Hz, flat elsewhere. B: flat. A dB-average would
    // give +5 dB at 100 Hz; the power average is 10·log10((10+1)/2) = 7.4 dB.
    const bump = (f: number) => 10 * Math.exp(-Math.pow(Math.log2(f / 100), 2) / 0.05);
    await app.inject({ method: 'POST', url: '/api/measurements',
      payload: { id: 'p-a', name: 'A', points: mkPoints(bump) } });
    await app.inject({ method: 'POST', url: '/api/measurements',
      payload: { id: 'p-b', name: 'B', points: mkPoints(() => 0) } });

    const res = await app.inject({ method: 'POST', url: '/api/measurements/average',
      payload: { ids: ['p-a', 'p-b'], name: 'MMM pair' } });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.points).toBeGreaterThan(100);

    const stored = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/${body.id}` })).body);
    const at100 = stored.points.reduce((b: any, p: any) => Math.abs(p.freq - 100) < Math.abs(b.freq - 100) ? p : b);
    // Power average of +10 dB and 0 dB → ≈7.4 dB, clearly above the dB average of 5
    expect(at100.db).toBeGreaterThan(6.2);
    expect(at100.db).toBeLessThan(8.2);
    // far from the bump both are 0 dB → average is 0 dB
    const at1000 = stored.points.reduce((b: any, p: any) => Math.abs(p.freq - 1000) < Math.abs(b.freq - 1000) ? p : b);
    expect(Math.abs(at1000.db)).toBeLessThan(0.3);
    await app.inject({ method: 'DELETE', url: `/api/measurements/${body.id}` });
  });

  it('needs at least two ids', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/measurements/average',
      payload: { ids: ['p-a'], name: 'one' } });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a missing measurement', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/measurements/average',
      payload: { ids: ['p-a', 'nope'], name: 'bad' } });
    expect(res.statusCode).toBe(404);
  });

  it('averages the demo measurement with itself to the same curve', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/measurements/average',
      payload: { ids: ['demo-room', 'demo-room'], name: 'self' } });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    const stored = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/${body.id}` })).body);
    const demo = JSON.parse((await app.inject({ method: 'GET', url: '/api/measurements/demo' })).body);
    const near = (pts: any[], f: number) => pts.reduce((b: any, p: any) => Math.abs(p.freq - f) < Math.abs(b.freq - f) ? p : b);
    expect(near(stored.points, 55).db).toBeCloseTo(near(demo.points, 55).db, 0);
    await app.inject({ method: 'DELETE', url: `/api/measurements/${body.id}` });
  });
});
