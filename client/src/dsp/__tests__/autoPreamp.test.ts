import { describe, it, expect } from 'vitest';
import { computeAutoPreampGain, peakResponseDb } from '../autoPreamp';
import type { EqBand } from '../filterResponse';

function band(over: Partial<EqBand> = {}): EqBand {
  return { enabled: true, type: 'Peaking', freq: 1000, gain: 0, q: 1.0, ...over };
}

describe('autoPreamp', () => {
  it('returns 0 when there are no bands', () => {
    expect(computeAutoPreampGain([])).toBe(0);
  });

  it('returns 0 for flat bands', () => {
    expect(computeAutoPreampGain([band(), band({ freq: 4000 })])).toBe(0);
  });

  it('returns 0 when every band only cuts', () => {
    const bands = [band({ gain: -6 }), band({ freq: 4000, gain: -4 })];
    expect(peakResponseDb(bands)).toBeLessThanOrEqual(0);
    expect(computeAutoPreampGain(bands)).toBe(0);
  });

  it('negates the peak boost of a single peaking band', () => {
    const gain = computeAutoPreampGain([band({ gain: 6 })]);
    // Peak search on the log grid can land just under the exact centre frequency,
    // and the result is rounded up to 0.1 dB, so allow a small window.
    expect(gain).toBeLessThanOrEqual(-6);
    expect(gain).toBeGreaterThan(-6.2);
  });

  it('accounts for overlapping bands in the sum', () => {
    const single = computeAutoPreampGain([band({ gain: 6, q: 0.7 })]);
    const stacked = computeAutoPreampGain([band({ gain: 6, q: 0.7 }), band({ gain: 6, q: 0.7, freq: 1050 })]);
    expect(stacked).toBeLessThan(single);
  });

  it('ignores disabled bands', () => {
    const bands = [band({ gain: 6, enabled: false })];
    expect(computeAutoPreampGain(bands)).toBe(0);
  });

  it('ignores non-gain filter types', () => {
    const bands: EqBand[] = [
      { enabled: true, type: 'HighPass', freq: 40, gain: 0, q: 0.7 },
      { enabled: true, type: 'LowShelf', freq: 120, gain: 3, q: 0.7 },
    ];
    const gain = computeAutoPreampGain(bands);
    // The shelf is still climbing towards +3 dB at the 20 Hz sweep start, so the
    // measured peak sits a little under the nominal shelf gain.
    expect(gain).toBeLessThanOrEqual(-2);
    expect(gain).toBeGreaterThan(-3.2);
  });

  it('clamps to the -24 dB preamp limit', () => {
    const bands = Array.from({ length: 4 }, (_, i) =>
      band({ freq: 500 * (i + 1), gain: 24, q: 0.5 })
    );
    expect(computeAutoPreampGain(bands)).toBe(-24);
  });
});
