import { describe, it, expect } from '@jest/globals';
import { fft, nextPowerOfTwo, isPowerOfTwo } from '../fft.js';
import {
  generateLogSweep,
  sweepFrequencyAt,
  encodeWav48k24Mono,
  decodeS24_3LE,
} from '../sweep.js';
import { deconvolve } from '../deconvolve.js';
import { irToMagnitude, applyMicCalibration, interpolateLog } from '../magnitude.js';
import { parseUmikCal, CalFileError } from '../calFile.js';
import { logGrid } from '../measurementSchema.js';

/** Naive O(n²) DFT for reference */
function dft(re: number[], im: number[]) {
  const n = re.length;
  const outRe: number[] = new Array(n).fill(0);
  const outIm: number[] = new Array(n).fill(0);
  for (let k = 0; k < n; k++) {
    for (let t = 0; t < n; t++) {
      const ang = (-2 * Math.PI * k * t) / n;
      outRe[k] += re[t] * Math.cos(ang) - im[t] * Math.sin(ang);
      outIm[k] += re[t] * Math.sin(ang) + im[t] * Math.cos(ang);
    }
  }
  return { re: outRe, im: outIm };
}

/** Naive FIR convolution, returns Float32Array length a+b-1 */
function convolve(a: Float32Array | number[], b: Float32Array | number[]): Float32Array {
  const out = new Float32Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) {
    const ai = a[i];
    for (let j = 0; j < b.length; j++) out[i + j] += ai * b[j];
  }
  return out;
}

/** Biquad peaking impulse response via direct form I */
function peakingIr(freq: number, gainDb: number, q: number, sr: number, length: number): Float32Array {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sr;
  const alpha = Math.sin(w0) / (2 * q);
  const c = Math.cos(w0);
  const b0 = 1 + alpha * A, b1 = -2 * c, b2 = 1 - alpha * A;
  const a0 = 1 + alpha / A, a1 = -2 * c, a2 = 1 - alpha / A;
  const x = new Float32Array(length);
  const y = new Float32Array(length);
  x[0] = 1;
  for (let n = 0; n < length; n++) {
    const xn = x[n];
    const xn1 = n > 0 ? x[n - 1] : 0;
    const xn2 = n > 1 ? x[n - 2] : 0;
    const yn1 = n > 0 ? y[n - 1] : 0;
    const yn2 = n > 1 ? y[n - 2] : 0;
    y[n] = (b0 * xn + b1 * xn1 + b2 * xn2 - a1 * yn1 - a2 * yn2) / a0;
  }
  return y;
}

describe('fft', () => {
  it('isPowerOfTwo / nextPowerOfTwo', () => {
    expect(isPowerOfTwo(1)).toBe(true);
    expect(isPowerOfTwo(8)).toBe(true);
    expect(isPowerOfTwo(6)).toBe(false);
    expect(nextPowerOfTwo(5)).toBe(8);
    expect(nextPowerOfTwo(8)).toBe(8);
  });

  it('matches the naive DFT (forward)', () => {
    const n = 16;
    const reIn = Array.from({ length: n }, (_, i) => Math.sin(i * 0.7) + 0.3 * Math.cos(i * 2.1));
    const imIn = Array.from({ length: n }, (_, i) => 0.2 * Math.sin(i * 1.3));

    const re = Float64Array.from(reIn);
    const im = Float64Array.from(imIn);
    fft(re, im, false);

    const ref = dft(reIn, imIn);
    for (let k = 0; k < n; k++) {
      expect(re[k]).toBeCloseTo(ref.re[k], 8);
      expect(im[k]).toBeCloseTo(ref.im[k], 8);
    }
  });

  it('round-trips through inverse', () => {
    const n = 64;
    const re0 = Float64Array.from({ length: n }, () => Math.random() - 0.5);
    const im0 = Float64Array.from({ length: n }, () => Math.random() - 0.5);
    const re = Float64Array.from(re0);
    const im = Float64Array.from(im0);
    fft(re, im, false);
    fft(re, im, true);
    for (let i = 0; i < n; i++) {
      expect(re[i]).toBeCloseTo(re0[i], 10);
      expect(im[i]).toBeCloseTo(im0[i], 10);
    }
  });

  it('rejects non-power-of-two lengths', () => {
    expect(() => fft(new Float64Array(6), new Float64Array(6))).toThrow(/power of two/);
  });
});

describe('sweep', () => {
  it('has the expected length, amplitude bounds and faded ends', () => {
    const s = generateLogSweep({ durationSec: 1, sampleRate: 48000 });
    expect(s.samples.length).toBe(48000);
    expect(Math.max(...s.samples)).toBeLessThanOrEqual(0.5 + 1e-6);
    expect(Math.max(...s.samples)).toBeGreaterThan(0.45);
    // fades: the very first and last sample are ~0
    expect(Math.abs(s.samples[0])).toBeLessThan(1e-4);
    expect(Math.abs(s.samples[s.samples.length - 1])).toBeLessThan(1e-4);
  });

  it('reaches the requested end frequency', () => {
    const s = generateLogSweep({ fStart: 20, fEnd: 20000, durationSec: 1, sampleRate: 48000, fadeSec: 0 });
    expect(sweepFrequencyAt(0, s)).toBeCloseTo(20, 6);
    expect(sweepFrequencyAt(1, s)).toBeCloseTo(20000, 0);

    // Zero-crossing estimate near the end of the sweep
    const tail = s.samples.subarray(48000 - 960, 48000); // last 20 ms
    let crossings = 0;
    for (let i = 1; i < tail.length; i++) {
      if (tail[i - 1] < 0 && tail[i] >= 0) crossings++;
    }
    const estHz = crossings / 0.02;
    expect(estHz).toBeGreaterThan(17000);
    expect(estHz).toBeLessThan(22000);
  });

  it('encodes and decodes 24-bit PCM round-trip', () => {
    const samples = Float32Array.from([0, 0.5, -0.5, 0.999, -0.999, 1e-4]);
    const wav = encodeWav48k24Mono(samples, 48000);
    expect(wav.readUInt32LE(0)).toBe(wav.readUInt32LE(0)); // Buffer sanity
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt16LE(20)).toBe(1);       // PCM
    expect(wav.readUInt16LE(22)).toBe(1);       // mono
    expect(wav.readUInt32LE(24)).toBe(48000);   // rate
    expect(wav.readUInt16LE(34)).toBe(24);      // bits
    expect(wav.readUInt32LE(40)).toBe(samples.length * 3);

    const decoded = decodeS24_3LE(wav.subarray(44));
    for (let i = 0; i < samples.length; i++) {
      expect(decoded[i]).toBeCloseTo(samples[i], 5);
    }
  });
});

describe('deconvolve + magnitude', () => {
  const SR = 48000;
  const sweep = generateLogSweep({ durationSec: 0.25, sampleRate: SR, fadeSec: 0.005 });

  it('recovers a flat response (delta IR) as 0 dB on the whole grid', () => {
    const irTrue = new Float32Array(64);
    irTrue[0] = 1;
    const recorded = convolve(sweep.samples, irTrue);

    const { ir, peakIndex } = deconvolve(recorded, sweep.samples);
    const curve = irToMagnitude(ir, peakIndex, SR, { windowSamples: 4096 });

    for (let i = 0; i < curve.freq.length; i++) {
      if (curve.freq[i] < 50 || curve.freq[i] > 15000) continue;
      expect(Math.abs(curve.db[i])).toBeLessThan(0.3);
    }
  });

  it('recovers a +6 dB peaking filter within 0.5 dB', () => {
    const irTrue = peakingIr(1000, 6, 2, SR, 512);
    const recorded = convolve(sweep.samples, irTrue);

    const { ir, peakIndex } = deconvolve(recorded, sweep.samples);
    const curve = irToMagnitude(ir, peakIndex, SR, { windowSamples: 4096, refFreq: 100 });

    const at = (f: number) => interpolateLog(curve.freq, curve.db, f);
    expect(at(1000)).toBeGreaterThan(5.4);
    expect(at(1000)).toBeLessThan(6.6);
    // far from the peak the response should be near 0 dB
    expect(Math.abs(at(100))).toBeLessThan(0.6);
  });

  it('tolerates −60 dB noise', () => {
    const irTrue = peakingIr(1000, 6, 2, SR, 512);
    const recorded = convolve(sweep.samples, irTrue);

    // deterministic pseudo-noise at −60 dBFS
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed / 0x7fffffff) * 2 - 1;
    };
    for (let i = 0; i < recorded.length; i++) {
      recorded[i] += rnd() * 0.001;
    }

    const { ir, peakIndex } = deconvolve(recorded, sweep.samples);
    const curve = irToMagnitude(ir, peakIndex, SR, { windowSamples: 4096, refFreq: 100 });
    const at = (f: number) => interpolateLog(curve.freq, curve.db, f);

    expect(at(1000)).toBeGreaterThan(5.0);
    expect(at(1000)).toBeLessThan(7.0);
  });

  it('rejects a recording shorter than the sweep', () => {
    expect(() => deconvolve(new Float32Array(10), sweep.samples)).toThrow(/shorter/);
  });
});

describe('logGrid', () => {
  it('covers 20 Hz – 20 kHz at 1/48 octave', () => {
    const g = logGrid();
    expect(g[0]).toBeCloseTo(20, 6);
    expect(g[g.length - 1]).toBeGreaterThan(19000);
    expect(g[g.length - 1]).toBeLessThan(20500);
    expect(g.length).toBe(479); // 48 * log2(1000) ≈ 478.4 → 479 points
    for (let i = 1; i < g.length; i++) {
      expect(g[i] / g[i - 1]).toBeCloseTo(Math.pow(2, 1 / 48), 6);
    }
  });
});

describe('calFile', () => {
  const sample = `"Sens Factor =-2.010dB, SERNO: 7012345"
10.054\t-1.234
20.0\t-0.500
1000.0\t0.000
20000.0\t1.500
`;

  it('parses the header and the freq/dB pairs', () => {
    const cal = parseUmikCal(sample);
    expect(cal.serial).toBe('7012345');
    expect(cal.sensFactorDb).toBeCloseTo(-2.01, 6);
    expect(cal.points).toEqual([
      { freq: 10.054, db: -1.234 },
      { freq: 20.0, db: -0.5 },
      { freq: 1000.0, db: 0.0 },
      { freq: 20000.0, db: 1.5 },
    ]);
  });

  it('accepts quoted semicolon-separated rows and sorts ascending', () => {
    const text = `"Sens Factor =-1.0dB, SERNO: 42"
"1000; 0.01"
"100; -0.2"
"10000; 0.5"
"20; -1.0"`;
    const cal = parseUmikCal(text);
    expect(cal.serial).toBe('42');
    expect(cal.points.map((p) => p.freq)).toEqual([20, 100, 1000, 10000]);
  });

  it('rejects non-calibration text', () => {
    expect(() => parseUmikCal('')).toThrow(CalFileError);
    expect(() => parseUmikCal('hello\nworld')).toThrow(/not a calibration file/);
    expect(() => parseUmikCal('100 0\n200 0\n300 0')).toThrow(/not a calibration file/);
  });
});

describe('applyMicCalibration', () => {
  it('subtracts the calibration (log-f interpolated)', () => {
    const curve = { freq: [100, 1000, 10000], db: [0, 0, 0] };
    const cal = {
      points: [
        { freq: 100, db: 1.0 },
        { freq: 1000, db: -0.5 },
        { freq: 10000, db: 2.0 },
      ],
    };
    const out = applyMicCalibration(curve, cal);
    expect(out.db[0]).toBeCloseTo(-1.0, 6);
    expect(out.db[1]).toBeCloseTo(0.5, 6);
    expect(out.db[2]).toBeCloseTo(-2.0, 6);
  });

  it('is a no-op for an empty calibration', () => {
    const curve = { freq: [100, 1000], db: [1, 2] };
    expect(applyMicCalibration(curve, { points: [] })).toEqual(curve);
  });
});

describe('generic microphone calibration files', () => {
  it('accepts comma-separated CSV with a header row', () => {
    const text = `Frequency, dB
20, -1.5
100, -0.4
1000, 0.0
10000, 1.2
20000, 2.0
`;
    const cal = parseUmikCal(text);
    expect(cal.points.length).toBe(5);
    expect(cal.points[0]).toEqual({ freq: 20, db: -1.5 });
    expect(cal.points[2]).toEqual({ freq: 1000, db: 0 });
  });

  it('accepts a # comment header and space-separated columns', () => {
    const text = `# My mic calibration
# Serial: EMM6-4411
10 -2.0
100 -0.5
1000 0.0
10000 0.8
`;
    const cal = parseUmikCal(text);
    expect(cal.points.length).toBe(4);
    expect(cal.serial).toBe('EMM6-4411');
  });

  it('reads a serial from S/N or Serial lines', () => {
    expect(parseUmikCal('S/N: AB-12345\n20 -1\n100 0\n1000 0\n10000 1').serial).toBe('AB-12345');
    expect(parseUmikCal('Serial: 99887\n20 -1\n100 0\n1000 0\n10000 1').serial).toBe('99887');
  });

  it('ignores extra columns (e.g. second angle)', () => {
    const text = `20\t-1.0\t-0.9
100\t-0.2\t-0.1
1000\t0.0\t0.0
10000\t0.5\t0.4
`;
    const cal = parseUmikCal(text);
    expect(cal.points.length).toBe(4);
    expect(cal.points[0].db).toBe(-1.0);
  });

  it('leaves serial as unknown when the file has none', () => {
    const cal = parseUmikCal('20 -1\n100 0\n1000 0\n10000 1');
    expect(cal.serial).toBe('unknown');
  });
});
