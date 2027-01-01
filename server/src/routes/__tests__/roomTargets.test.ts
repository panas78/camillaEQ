import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import Fastify, { FastifyInstance } from 'fastify';
import { mkdtemp, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerRoomTargetsRoutes } from '../roomTargets.js';
import { registerMeasurementsRoutes } from '../measurements.js';
import { parseTargetText, targetOptionsFromPoints, TargetFileError } from '../../dsp/targetFile.js';
import { TARGET_PRESETS, TARGET_PRESET_LABELS, targetDb } from '../../dsp/targetCurve.js';

const REW_TEXT = `* REW house curve
* freq  dB
20.00	+4.00
100.00	+2.50
1000.00	0.00
10000.00	-1.50
`;

describe('target file parser', () => {
  it('parses REW text and normalises to 1 kHz', () => {
    const { points } = parseTargetText(REW_TEXT);
    expect(points.map((p) => p.freq)).toEqual([20, 100, 1000, 10000]);

    const opts = targetOptionsFromPoints(points);
    expect(opts.customPoints).toBeDefined();
    const at1k = opts.customPoints!.find((p) => p.freq === 1000)!.db;
    expect(at1k).toBeCloseTo(0, 6);
    expect(targetDb(20, opts)).toBeCloseTo(4, 6);
  });

  it('throws on files with too few points', () => {
    expect(() => parseTargetText('100 0\n200 1')).toThrow(TargetFileError);
    expect(() => parseTargetText('')).toThrow(TargetFileError);
  });
});

describe('built-in target presets', () => {
  it('every preset has a label and is 0 dB-ish at 1 kHz', () => {
    for (const id of Object.keys(TARGET_PRESETS)) {
      expect(TARGET_PRESET_LABELS[id as keyof typeof TARGET_PRESET_LABELS]).toBeTruthy();
      expect(Math.abs(targetDb(1000, TARGET_PRESETS[id as keyof typeof TARGET_PRESETS]))).toBeLessThan(1.5);
    }
  });

  it('bk and xcurve tilt down towards the top end', () => {
    for (const id of ['bk', 'xcurve'] as const) {
      expect(targetDb(10000, TARGET_PRESETS[id])).toBeLessThan(0);
      expect(targetDb(40, TARGET_PRESETS[id])).toBeGreaterThan(0);
    }
  });
});

describe('room target routes', () => {
  let app: FastifyInstance;
  let dataDir: string;
  const originalConfigDir = process.env.CONFIG_DIR;

  beforeAll(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'ceq-targets-'));
    process.env.CONFIG_DIR = dataDir;
    app = Fastify({ logger: false });
    registerRoomTargetsRoutes(app);
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    if (originalConfigDir === undefined) delete process.env.CONFIG_DIR;
    else process.env.CONFIG_DIR = originalConfigDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  it('saves, lists and deletes a custom target', async () => {
    const save = await app.inject({
      method: 'POST',
      url: '/api/room-targets',
      payload: { name: 'My Curves', options: { tiltDbPerOct: 1, bassShelfDb: 5, bassShelfFreq: 80 } },
    });
    expect(save.statusCode).toBe(201);
    const saved = JSON.parse(save.body);
    expect(saved.id).toBe('my-curves');
    expect(saved.name).toBe('My Curves');

    const list = await app.inject({ method: 'GET', url: '/api/room-targets' });
    expect(JSON.parse(list.body).some((t: any) => t.id === 'my-curves')).toBe(true);

    const del = await app.inject({ method: 'DELETE', url: '/api/room-targets/my-curves' });
    expect(del.statusCode).toBe(204);
  });

  it('never overwrites: a duplicate name gets a suffixed id', async () => {
    await app.inject({ method: 'POST', url: '/api/room-targets', payload: { name: 'Dup', options: {} } });
    const second = await app.inject({ method: 'POST', url: '/api/room-targets', payload: { name: 'Dup', options: {} } });
    expect(second.statusCode).toBe(201);
    expect(JSON.parse(second.body).id).toBe('dup-2');
    await app.inject({ method: 'DELETE', url: '/api/room-targets/dup' });
    await app.inject({ method: 'DELETE', url: '/api/room-targets/dup-2' });
  });

  it('imports a REW .txt target', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/room-targets',
      payload: { name: 'Rew import', text: REW_TEXT },
    });
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body.options.customPoints.length).toBe(4);
    expect(body.options.customPoints.find((p: any) => p.freq === 1000).db).toBeCloseTo(0, 6);
    await app.inject({ method: 'DELETE', url: '/api/room-targets/re-w-import' });
  });

  it('rejects an import that is not a target file', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/room-targets',
      payload: { name: 'bad', text: 'hello world' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('exports a target as REW text', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/room-targets/export',
      payload: { options: { tiltDbPerOct: 1, bassShelfDb: 4, bassShelfFreq: 100 } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('\t');
    const parsed = parseTargetText(res.body);
    expect(parsed.points.length).toBeGreaterThan(100);
    // 1 kHz is in the exported grid and close to 0 dB
    const near1k = parsed.points.reduce((b, p) => (Math.abs(p.freq - 1000) < Math.abs(b.freq - 1000) ? p : b));
    expect(Math.abs(near1k.db)).toBeLessThan(0.5);
  });

  it('fit accepts the new built-in presets and saved-target options', async () => {
    for (const preset of ['bk', 'xcurve']) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/measurements/fit',
        payload: { measurementId: 'demo-room', target: { preset } },
      });
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(Array.isArray(body.bands)).toBe(true);
    }
    const res = await app.inject({
      method: 'POST',
      url: '/api/measurements/fit',
      payload: {
        measurementId: 'demo-room',
        target: { customPoints: [{ freq: 20, db: 4 }, { freq: 1000, db: 0 }, { freq: 20000, db: -3 }] },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).bands.length).toBeGreaterThan(0);
  });
});
