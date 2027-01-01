import { describe, it, expect, beforeAll, afterAll } from '@jest/globals';
import Fastify, { FastifyInstance } from 'fastify';
import { mkdtemp, rm, writeFile, chmod } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { registerMeasurementsRoutes } from '../measurements.js';
import { parseArecordList } from '../../services/roomMeasure.js';
import { generateLogSweep, generatePinkNoise } from '../../dsp/sweep.js';
import { deconvolve } from '../../dsp/deconvolve.js';
import { logGrid } from '../../dsp/measurementSchema.js';

const LEVEL_LIST = `**** List of CAPTURE Hardware Devices ****
card 2: Umik1 [Umik-1  Gain: 18dB], device 0: USB Audio [USB Audio]
`;

const CAL_TEXT = `"Sens Factor =-2.010dB, SERNO: 7012345"
10.054\t-1.234
20.0\t-0.500
1000.0\t0.000
20000.0\t1.500
`;

const ARECORD_LIST = `**** List of CAPTURE Hardware Devices ****
card 0: UAC2Gadget [UAC2_Gadget], device 0: UAC2 Gadget [UAC2_Gadget]
  Subdevices: 1/1
  Subdevice #0: subdevice #0
card 1: Loopback [Loopback], device 0: Loopback PCM [Loopback PCM]
  Subdevices: 8/8
card 2: Umik1 [Umik-1  Gain: 18dB], device 0: USB Audio [USB Audio]
  Subdevices: 1/1
`;

/** Encode Float32 samples as raw S24_3LE bytes (what arecord writes). */
function encodeS24(f: Float32Array): Buffer {
  const buf = Buffer.alloc(f.length * 3);
  for (let i = 0; i < f.length; i++) {
    let v = Math.round(Math.max(-1, Math.min(1, f[i])) * 8388607);
    if (v < 0) v += 0x1000000;
    buf.writeUInt8(v & 0xff, i * 3);
    buf.writeUInt8((v >> 8) & 0xff, i * 3 + 1);
    buf.writeUInt8((v >> 16) & 0xff, i * 3 + 2);
  }
  return buf;
}

describe('capture input parsing', () => {
  it('lists capture cards and skips gadget + loopback', () => {
    const inputs = parseArecordList(ARECORD_LIST);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].device).toBe('hw:CARD=Umik-1,DEV=0');
    expect(inputs[0].likelyMic).toBe(true);
    expect(inputs[0].name).toContain('Umik');
  });
});

describe('capture job routes (fake arecord/paplay)', () => {
  let app: FastifyInstance;
  let dir: string;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ceq-capture-'));
    const fixturePath = join(dir, 'fixture.raw');

    // Fixture: lead-in (1.0 s) + sweep (5.5 s) + tail (2.5 s), flat room.
    const sr = 48000;
    const sweep = generateLogSweep({ sampleRate: sr, durationSec: 5.5 });
    const rec = new Float32Array(Math.round((1.0 + 5.5 + 2.5) * sr));
    const offset = Math.round(1.0 * sr);
    for (let i = 0; i < sweep.samples.length; i++) rec[offset + i] = sweep.samples[i];
    await writeFile(fixturePath, encodeS24(rec));

    // Fake arecord: `-l` prints the list; otherwise copies the fixture to the
    // output path (the last argument).
    const fakeArecord = join(dir, 'arecord');
    await writeFile(fakeArecord, `#!/bin/sh
if [ "$1" = "-l" ]; then
  cat <<'EOF'
${ARECORD_LIST}EOF
  exit 0
fi
for last; do :; done
cp "${fixturePath}" "$last"
exit 0
`);
    await chmod(fakeArecord, 0o755);

    const fakePaplay = join(dir, 'paplay');
    await writeFile(fakePaplay, `#!/bin/sh
[ -f "$1" ] || exit 1
exit 0
`);
    await chmod(fakePaplay, 0o755);

    process.env.CONFIG_DIR = dir;
    process.env.ARECORD_BIN = fakeArecord;
    process.env.PAPLAY_BIN = fakePaplay;

    app = Fastify({ logger: false });
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
    await rm(dir, { recursive: true, force: true });
  });

  it('lists inputs from the (fake) arecord -l', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/measurements/inputs' });
    expect(res.statusCode).toBe(200);
    const inputs = JSON.parse(res.body);
    expect(inputs).toHaveLength(1);
    expect(inputs[0].device).toBe('hw:CARD=Umik-1,DEV=0');
  });

  it('waits for the start delay before the sweep', async () => {
    const t0 = Date.now();
    const start = await app.inject({
      method: 'POST', url: '/api/measurements/capture',
      payload: { device: 'hw:CARD=Umik-1,DEV=0', name: 'Delayed', delaySec: 1 },
    });
    const { jobId } = JSON.parse(start.body);
    let job: any;
    for (let i = 0; i < 80; i++) {
      job = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/capture/${jobId}` })).body);
      if (job.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(job.state).toBe('done');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  }, 30000);

  it('rejects an unknown device', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/measurements/capture',
      payload: { device: 'hw:CARD=Evil,DEV=0', name: 'x' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('captures the sweep and stores a flat (0 dB) measurement', async () => {
    const start = await app.inject({
      method: 'POST', url: '/api/measurements/capture',
      payload: { device: 'hw:CARD=Umik-1,DEV=0', name: 'Test capture', delaySec: 0 },
    });
    expect(start.statusCode).toBe(202);
    const { jobId } = JSON.parse(start.body);

    // Poll until the background job finishes
    let job: any;
    for (let i = 0; i < 60; i++) {
      const st = await app.inject({ method: 'GET', url: `/api/measurements/capture/${jobId}` });
      job = JSON.parse(st.body);
      if (job.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(job.state).toBe('done');
    expect(job.points).toBeGreaterThan(100);

    const m = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/${job.measurementId}` })).body);
    expect(m.name).toBe('Test capture');
    expect(m.points.length).toBeGreaterThan(100);
    // A flat room (delta IR) measures ~0 dB across the mid band
    const mid = m.points.filter((p: any) => p.freq > 100 && p.freq < 8000);
    const avg = mid.reduce((s: number, p: any) => s + p.db, 0) / mid.length;
    expect(Math.abs(avg)).toBeLessThan(1.5);
    // Levels were measured
    expect(typeof m.levels.peakDb).toBe('number');
    expect(m.levels.noiseFloorDb).toBeLessThan(-100);
  }, 30000);
});

describe('capture refuses silence', () => {
  let app: FastifyInstance;
  let dir: string;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ceq-silent-'));
    const silent = join(dir, 'silent.raw');
    await writeFile(silent, Buffer.alloc(48000 * 3 * 9)); // 9 s of zeros

    const fakeList = `**** List of CAPTURE Hardware Devices ****
card 2: Umik1 [Umik-1  Gain: 18dB], device 0: USB Audio [USB Audio]
`;
    const fakeArecord = join(dir, 'arecord');
    await writeFile(fakeArecord, `#!/bin/sh
if [ "$1" = "-l" ]; then
  printf '%s' "${fakeList.replace(/"/g, '\"')}"
  exit 0
fi
for last; do :; done
cp "${silent}" "$last"
exit 0
`);
    await chmod(fakeArecord, 0o755);
    const fakePaplay = join(dir, 'paplay');
    await writeFile(fakePaplay, '#!/bin/sh\nexit 0\n');
    await chmod(fakePaplay, 0o755);

    process.env.CONFIG_DIR = dir;
    process.env.ARECORD_BIN = fakeArecord;
    process.env.PAPLAY_BIN = fakePaplay;
    app = Fastify({ logger: false });
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
    await rm(dir, { recursive: true, force: true });
  });

  it('reports an error instead of a fake flat measurement', async () => {
    const start = await app.inject({
      method: 'POST', url: '/api/measurements/capture',
      payload: { device: 'hw:CARD=Umik-1,DEV=0', name: 'Silent', delaySec: 0 },
    });
    const { jobId } = JSON.parse(start.body);
    let job: any;
    for (let i = 0; i < 80; i++) {
      job = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/capture/${jobId}` })).body);
      if (job.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(job.state).toBe('error');
    expect(job.error).toMatch(/no signal/i);
  }, 30000);
});

describe('check levels (SPL test)', () => {
  let app: FastifyInstance;
  let dir: string;
  let levelListFile: string;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ceq-levels-'));
    const sr = 48000;
    // Fixture: 1 s silence, then 2 s of pink noise at peak 0.25 (−12 dBFS peak)
    const noise = generatePinkNoise({ durationSec: 2, sampleRate: sr, peakAmplitude: 0.25 });
    const rec = new Float32Array(Math.round(4 * sr));
    const offset = sr;
    for (let i = 0; i < noise.length; i++) rec[offset + i] = noise[i];
    const fixture = join(dir, 'level.raw');
    await writeFile(fixture, encodeS24(rec));

    levelListFile = join(dir, 'list.txt');
    await writeFile(levelListFile, LEVEL_LIST);

    const fakeArecord = join(dir, 'arecord');
    await writeFile(fakeArecord, `#!/bin/sh
if [ "$1" = "-l" ]; then
  cat "${levelListFile}"
  exit 0
fi
for last; do :; done
cp "${fixture}" "$last"
exit 0
`);
    await chmod(fakeArecord, 0o755);
    const fakePaplay = join(dir, 'paplay');
    await writeFile(fakePaplay, '#!/bin/sh\nexit 0\n');
    await chmod(fakePaplay, 0o755);

    process.env.CONFIG_DIR = dir;
    process.env.ARECORD_BIN = fakeArecord;
    process.env.PAPLAY_BIN = fakePaplay;
    app = Fastify({ logger: false });
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
    await rm(dir, { recursive: true, force: true });
  });

  it('reports peak/rms/noise floor and an ok verdict for a sensible level', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/measurements/level-check',
      payload: { device: 'hw:CARD=Umik-1,DEV=0' },
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.verdict).toBe('ok');
    expect(body.peakDb).toBeGreaterThan(-14);
    expect(body.peakDb).toBeLessThan(-9);
    expect(body.rmsDb).toBeLessThan(body.peakDb);
    expect(body.noiseFloorDb).toBeLessThan(-100);
    expect(body.snrDb).toBeGreaterThan(40);
  }, 30000);

  it('estimates SPL from the mic Sens Factor', async () => {
    const up = await app.inject({
      method: 'POST', url: '/api/mics',
      payload: { text: CAL_TEXT.replace('7012345', '7012345') },
    });
    expect(up.statusCode).toBe(201);
    const res = await app.inject({
      method: 'POST', url: '/api/measurements/level-check',
      payload: { device: 'hw:CARD=Umik-1,DEV=0', micSerial: '7012345' },
    });
    const body = JSON.parse(res.body);
    expect(typeof body.splEstimateDb).toBe('number');
    // SPL ≈ 94 + (rms − (−2.01))
    expect(body.splEstimateDb).toBeCloseTo(94 + body.rmsDb + 2.01, 0);
  }, 30000);

  it('rejects an unknown device', async () => {
    const res = await app.inject({
      method: 'POST', url: '/api/measurements/level-check',
      payload: { device: 'hw:CARD=Nope,DEV=0' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('flags a silent input as quiet', async () => {
    const silent = join(dir, 'silent.raw');
    await writeFile(silent, Buffer.alloc(48000 * 3 * 5));
    const fakeArecord = join(dir, 'arecord-silent');
    await writeFile(fakeArecord, `#!/bin/sh
if [ "$1" = "-l" ]; then
  cat "${levelListFile}"
  exit 0
fi
for last; do :; done
cp "${silent}" "$last"
exit 0
`);
    await chmod(fakeArecord, 0o755);
    process.env.ARECORD_BIN = fakeArecord;

    const res = await app.inject({
      method: 'POST', url: '/api/measurements/level-check',
      payload: { device: 'hw:CARD=Umik-1,DEV=0' },
    });
    const body = JSON.parse(res.body);
    expect(body.verdict).toBe('quiet');
  }, 30000);
});

describe('live level meter (SPL bars)', () => {
  let app: FastifyInstance;
  let dir: string;
  const originalEnv = { ...process.env };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ceq-meter-'));
    const sr = 48000;
    const noise = generatePinkNoise({ durationSec: 2, sampleRate: sr, peakAmplitude: 0.25 });
    const rec = new Float32Array(Math.round(2.5 * sr));
    for (let i = 0; i < noise.length; i++) rec[i] = noise[i];
    const fixture = join(dir, 'meter.raw');
    await writeFile(fixture, encodeS24(rec));

    const fakeArecord = join(dir, 'arecord');
    // `-l` prints the device list; otherwise stream the fixture to stdout ("-")
    await writeFile(fakeArecord, `#!/bin/sh
if [ "$1" = "-l" ]; then
  cat "${join(dir, 'list.txt')}"
  exit 0
fi
cat "${fixture}"
exit 0
`);
    await chmod(fakeArecord, 0o755);
    await writeFile(join(dir, 'list.txt'), LEVEL_LIST);
    const fakePaplay = join(dir, 'paplay');
    await writeFile(fakePaplay, '#!/bin/sh\nexit 0\n');
    await chmod(fakePaplay, 0o755);

    process.env.CONFIG_DIR = dir;
    process.env.ARECORD_BIN = fakeArecord;
    process.env.PAPLAY_BIN = fakePaplay;
    app = Fastify({ logger: false });
    registerMeasurementsRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    process.env = originalEnv;
    await rm(dir, { recursive: true, force: true });
  });

  it('streams RMS blocks, peak and RMS while running, then completes', async () => {
    const start = await app.inject({
      method: 'POST', url: '/api/measurements/meter',
      payload: { device: 'hw:CARD=Umik-1,DEV=0', durationSec: 2, playNoise: false },
    });
    expect(start.statusCode).toBe(201);
    const { id } = JSON.parse(start.body);

    let snap: any;
    for (let i = 0; i < 80; i++) {
      snap = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/meter/${id}` })).body);
      if (snap.state !== 'running') break;
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(snap.state).toBe('done');
    expect(snap.levelsDb.length).toBeGreaterThan(10);
    // 50 ms blocks of a −12 dBFS peak pink noise
    expect(snap.peakDb).toBeGreaterThan(-14);
    expect(snap.peakDb).toBeLessThan(-9);
    expect(snap.rmsDb).toBeLessThan(snap.peakDb);
    expect(snap.rmsDb).toBeGreaterThan(-30);
  }, 30000);

  it('reports the noise level we played when playNoise is on', async () => {
    const start = await app.inject({
      method: 'POST', url: '/api/measurements/meter',
      payload: { device: 'hw:CARD=Umik-1,DEV=0', durationSec: 1, playNoise: true },
    });
    const { id } = JSON.parse(start.body);
    const snap = JSON.parse((await app.inject({ method: 'GET', url: `/api/measurements/meter/${id}` })).body);
    expect(typeof snap.outRmsDb).toBe('number');
    expect(snap.outRmsDb).toBeLessThan(0);
    await app.inject({ method: 'DELETE', url: `/api/measurements/meter/${id}` });
  });

  it('rejects an unknown device and unknown session', async () => {
    const bad = await app.inject({
      method: 'POST', url: '/api/measurements/meter',
      payload: { device: 'hw:CARD=Nope,DEV=0' },
    });
    expect(bad.statusCode).toBe(400);
    const missing = await app.inject({ method: 'GET', url: '/api/measurements/meter/nope' });
    expect(missing.statusCode).toBe(404);
  });
});
