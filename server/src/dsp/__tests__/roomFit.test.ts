import { describe, it, expect } from '@jest/globals';
import { bandResponseDb, sumResponseDb, type RoomBand } from '../response.js';
import { targetDb, TARGET_PRESETS } from '../targetCurve.js';
import { fitRoomCorrection, DEFAULT_FIT_CONSTRAINTS } from '../roomFilterFit.js';
import { logGrid } from '../measurementSchema.js';

const SR = 48000;

/** Build a measured curve = base level + the response of some "room" bands. */
function syntheticRoom(roomBands: RoomBand[], baseDb = 0) {
  const freq = logGrid(20, 20000, 48);
  const db = freq.map((f) => baseDb + sumResponseDb(f, roomBands, SR));
  return { freq, db };
}

/** Summed fitted band response on a frequency list. */
function applied(freq: number[], bands: RoomBand[], sr = SR): number[] {
  return freq.map((f) => sumResponseDb(f, bands, sr));
}

describe('band response', () => {
  it('peaking filter peaks at its gain and decays away from f0', () => {
    const b: RoomBand = { type: 'Peaking', freqHz: 1000, gainDb: 6, q: 2 };
    expect(bandResponseDb(1000, b, SR)).toBeCloseTo(6, 3);
    expect(Math.abs(bandResponseDb(100, b, SR))).toBeLessThan(0.5);
    expect(Math.abs(bandResponseDb(10000, b, SR))).toBeLessThan(1.0);
  });

  it('shelves approach their gain at the extremes', () => {
    const low: RoomBand = { type: 'LowShelf', freqHz: 150, gainDb: -4, q: 0.7 };
    expect(bandResponseDb(25, low, SR)).toBeCloseTo(-4, 1);
    expect(Math.abs(bandResponseDb(5000, low, SR))).toBeLessThan(0.3);

    const high: RoomBand = { type: 'HighShelf', freqHz: 4000, gainDb: 3, q: 0.7 };
    expect(bandResponseDb(18000, high, SR)).toBeCloseTo(3, 1);
    expect(Math.abs(bandResponseDb(200, high, SR))).toBeLessThan(0.3);
  });

  it('zero gain is exactly flat', () => {
    expect(bandResponseDb(500, { type: 'Peaking', freqHz: 500, gainDb: 0, q: 2 }, SR)).toBe(0);
  });
});

describe('target curve', () => {
  it('flat target is 0 dB everywhere', () => {
    for (const f of [20, 100, 1000, 10000]) expect(targetDb(f, TARGET_PRESETS.flat)).toBeCloseTo(0, 9);
  });

  it('is referenced to 1 kHz and a tilt falls with frequency', () => {
    const tilt = { tiltDbPerOct: 1.0 };
    expect(targetDb(1000, tilt)).toBeCloseTo(0, 9);
    expect(targetDb(2000, tilt)).toBeCloseTo(-1.0, 6);
    expect(targetDb(500, tilt)).toBeCloseTo(1.0, 6);
  });

  it('bass shelf lifts lows only and leaves 1 kHz alone', () => {
    const t = { bassShelfDb: 4, bassShelfFreq: 100 };
    expect(targetDb(20, t)).toBeGreaterThan(3.5);
    expect(targetDb(100, t)).toBeCloseTo(2.0, 6);
    expect(Math.abs(targetDb(1000, t))).toBeLessThan(0.1);
  });

  it('custom points override the parametric curve', () => {
    const t = {
      customPoints: [
        { freq: 20, db: 6 },
        { freq: 100, db: 2 },
        { freq: 1000, db: 0 },
        { freq: 10000, db: -2 },
      ],
    };
    expect(targetDb(20, t)).toBeCloseTo(6, 6);
    expect(targetDb(1000, t)).toBeCloseTo(0, 6);
    expect(targetDb(100, t)).toBeCloseTo(2, 6);
    expect(targetDb(10000, t)).toBeCloseTo(-2, 6);
  });

  it('harman preset is 0 dB at 1 kHz reference-ish', () => {
    // tilt shifts 1 kHz → 0 only if bass/treble shelves don't reach 1 kHz much
    expect(Math.abs(targetDb(1000, TARGET_PRESETS.harman))).toBeLessThan(0.5);
  });
});

describe('fitRoomCorrection', () => {
  it('recovers a synthetic room: 3 bumps fitted to within ~1 dB RMS', () => {
    const room: RoomBand[] = [
      { type: 'Peaking', freqHz: 60, gainDb: 8, q: 4 },
      { type: 'Peaking', freqHz: 130, gainDb: -6, q: 5 },
      { type: 'Peaking', freqHz: 220, gainDb: 5, q: 3 },
    ];
    const measured = syntheticRoom(room);

    const res = fitRoomCorrection({ measured, target: { tiltDbPerOct: 0 } });

    expect(res.bands.length).toBeGreaterThan(0);
    expect(res.bands.length).toBeLessThanOrEqual(DEFAULT_FIT_CONSTRAINTS.maxBands);

    // predicted = measured + fitted; compare against target inside the range
    const pred = measured.db.map((v, i) => v + sumResponseDb(measured.freq[i], res.bands, SR));
    let sq = 0;
    let n = 0;
    let worst = 0;
    for (let i = 0; i < measured.freq.length; i++) {
      const f = measured.freq[i];
      if (f < 20 || f > 300) continue;
      const e = pred[i] - targetDb(f, {});
      sq += e * e;
      worst = Math.max(worst, Math.abs(e));
      n++;
    }
    const rms = Math.sqrt(sq / n);
    expect(rms).toBeLessThan(1.0);
    expect(worst).toBeLessThan(2.5);
    expect(res.rmsResidualDb).toBeLessThan(1.0);
  });

  it('never boosts a narrow deep null', () => {
    const room: RoomBand[] = [{ type: 'Peaking', freqHz: 100, gainDb: -18, q: 25 }];
    const measured = syntheticRoom(room);

    const res = fitRoomCorrection({ measured, target: {} });

    // Any positive band must not sit on the null (100 Hz) and must respect the cap
    for (const b of res.bands) {
      expect(b.gainDb).toBeLessThanOrEqual(DEFAULT_FIT_CONSTRAINTS.maxBoostDb + 1e-9);
      if (b.gainDb > 0) {
        expect(Math.abs(Math.log2(b.freqHz / 100))).toBeGreaterThan(0.3);
      }
    }
  });

  it('honours maxBoostDb and maxCutDb', () => {
    const room: RoomBand[] = [
      { type: 'Peaking', freqHz: 80, gainDb: 20, q: 2 },   // needs a big cut
      { type: 'Peaking', freqHz: 180, gainDb: -25, q: 2 }, // would need a big boost
    ];
    const measured = syntheticRoom(room);

    const res = fitRoomCorrection({
      measured,
      target: {},
      constraints: { maxBoostDb: 4, maxCutDb: 9 },
    });

    for (const b of res.bands) {
      expect(b.gainDb).toBeLessThanOrEqual(4 + 1e-9);
      expect(b.gainDb).toBeGreaterThanOrEqual(-9 - 1e-9);
    }
  });

  it('respects the band budget', () => {
    const room: RoomBand[] = [
      { type: 'Peaking', freqHz: 40, gainDb: 6, q: 5 },
      { type: 'Peaking', freqHz: 70, gainDb: -5, q: 6 },
      { type: 'Peaking', freqHz: 110, gainDb: 7, q: 5 },
      { type: 'Peaking', freqHz: 160, gainDb: -6, q: 6 },
      { type: 'Peaking', freqHz: 240, gainDb: 5, q: 5 },
    ];
    const measured = syntheticRoom(room);

    const res = fitRoomCorrection({ measured, target: {}, constraints: { maxBands: 2 } });
    expect(res.bands.length).toBeLessThanOrEqual(2);
  });

  it('composes with bands already loaded (fits the delta)', () => {
    const room: RoomBand[] = [{ type: 'Peaking', freqHz: 100, gainDb: 10, q: 3 }];
    const measured = syntheticRoom(room);
    const existing: RoomBand[] = [{ type: 'Peaking', freqHz: 100, gainDb: -10, q: 3 }];

    const res = fitRoomCorrection({ measured, target: {}, existingBands: existing });

    // Already corrected by the existing bands → almost nothing left to add
    expect(res.rmsResidualDb).toBeLessThan(0.6);
    expect(res.bands.every((b) => Math.abs(b.gainDb) < 1.5)).toBe(true);
  });

  it('returns no bands when the room already matches the target', () => {
    const room: RoomBand[] = [{ type: 'Peaking', freqHz: 100, gainDb: 4, q: 3 }];
    const measured = syntheticRoom(room);

    // A target that has exactly the same shape → nothing to correct
    const target = (f: number) => sumResponseDb(f, room, SR);
    const res = fitRoomCorrection({ measured, target });

    expect(res.bands.length).toBe(0);
    expect(res.maxResidualDb).toBeLessThan(0.2);
  });

  it('places shelves for range-edge tilt and peaking bands inside', () => {
    // Broad low-frequency rise: measured is +6 dB below ~80 Hz, flat above
    const room: RoomBand[] = [{ type: 'LowShelf', freqHz: 70, gainDb: 6, q: 0.7 }];
    const measured = syntheticRoom(room);

    const res = fitRoomCorrection({ measured, target: {} });
    expect(res.bands.some((b) => b.type === 'LowShelf')).toBe(true);
    expect(res.rmsResidualDb).toBeLessThan(1.0);
  });

  it('is deterministic', () => {
    const room: RoomBand[] = [
      { type: 'Peaking', freqHz: 60, gainDb: 8, q: 4 },
      { type: 'Peaking', freqHz: 140, gainDb: -7, q: 4 },
    ];
    const measured = syntheticRoom(room);
    const a = fitRoomCorrection({ measured, target: {} });
    const b = fitRoomCorrection({ measured, target: {} });
    expect(a.bands).toEqual(b.bands);
  });
});

describe('refinement algorithms and modes', () => {
  const room: RoomBand[] = [
    { type: 'Peaking', freqHz: 45, gainDb: 9, q: 5 },
    { type: 'Peaking', freqHz: 72, gainDb: -6, q: 4 },
    { type: 'Peaking', freqHz: 110, gainDb: 8, q: 6 },
    { type: 'Peaking', freqHz: 160, gainDb: 4, q: 3 },
    { type: 'Peaking', freqHz: 240, gainDb: -5, q: 4 },
  ];

  it('Levenberg–Marquardt fits tighter than coordinate descent', () => {
    const measured = syntheticRoom(room);
    const lm = fitRoomCorrection({ measured, target: {}, constraints: { algorithm: 'lm' } });
    const cd = fitRoomCorrection({ measured, target: {}, constraints: { algorithm: 'coordinate' } });

    expect(lm.rmsResidualDb).toBeLessThan(cd.rmsResidualDb);
    expect(lm.rmsResidualDb).toBeLessThan(0.5);
    expect(lm.bands.length).toBeLessThanOrEqual(10);
  });

  it('notch-only mode never boosts and still cuts the peaks', () => {
    const measured = syntheticRoom(room);
    const res = fitRoomCorrection({ measured, target: {}, constraints: { mode: 'notchOnly' } });

    expect(res.bands.length).toBeGreaterThan(0);
    expect(res.bands.every((b) => b.gainDb <= 0)).toBe(true);

    // The two boomy modes (45 Hz +9, 110 Hz +8) must be cut
    const near45 = res.bands.filter((b) => Math.abs(b.freqHz - 45) < 15);
    const near110 = res.bands.filter((b) => Math.abs(b.freqHz - 110) < 20);
    expect(near45.length + near110.length).toBeGreaterThan(0);
    expect(near45.every((b) => b.gainDb < 0)).toBe(true);
  });

  it('gentle mode respects its smaller caps and band budget', () => {
    const measured = syntheticRoom(room);
    const res = fitRoomCorrection({ measured, target: {}, constraints: { mode: 'gentle' } });

    expect(res.bands.length).toBeLessThanOrEqual(6);
    for (const b of res.bands) {
      expect(b.gainDb).toBeLessThanOrEqual(3 + 1e-9);
      expect(b.gainDb).toBeGreaterThanOrEqual(-8 - 1e-9);
    }
  });

  it('explicit constraints override the mode preset', () => {
    const measured = syntheticRoom(room);
    const res = fitRoomCorrection({
      measured,
      target: {},
      constraints: { mode: 'notchOnly', maxBoostDb: 2 },
    });
    // Notch-only caps boosts at 0; an explicit maxBoostDb wins
    expect(res.bands.some((b) => b.gainDb > 0)).toBe(true);
    expect(res.bands.every((b) => b.gainDb <= 2 + 1e-9)).toBe(true);
  });
});
