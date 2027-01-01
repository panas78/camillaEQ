/**
 * Biquad magnitude response for the EQ band types the fit engine produces.
 *
 * Same RBJ Audio EQ Cookbook formulas as the client's
 * `client/src/dsp/filterResponse.ts` so a fitted band behaves identically on
 * the EQ page and in the fit preview. The Pi chain is fixed at 48 kHz.
 */

export type RoomBandType = 'Peaking' | 'LowShelf' | 'HighShelf';

export interface RoomBand {
  type: RoomBandType;
  freqHz: number;
  gainDb: number;
  q: number;
}

const DEFAULT_SAMPLE_RATE = 48000;

function biquadMagnitudeDb(
  freqHz: number,
  b0: number, b1: number, b2: number,
  a0: number, a1: number, a2: number,
  sampleRate: number
): number {
  const w = (2 * Math.PI * freqHz) / sampleRate;
  const cosW = Math.cos(w);
  const sinW = Math.sin(w);
  const cos2W = Math.cos(2 * w);
  const sin2W = Math.sin(2 * w);

  const numRe = b0 + b1 * cosW + b2 * cos2W;
  const numIm = -b1 * sinW - b2 * sin2W;
  const denRe = a0 + a1 * cosW + a2 * cos2W;
  const denIm = -a1 * sinW - a2 * sin2W;

  const mag = Math.hypot(numRe, numIm) / Math.max(1e-20, Math.hypot(denRe, denIm));
  return 20 * Math.log10(Math.max(mag, 1e-12));
}

export function bandResponseDb(
  freqHz: number,
  band: RoomBand,
  sampleRate = DEFAULT_SAMPLE_RATE
): number {
  if (band.gainDb === 0) return 0;

  const f0 = Math.min(band.freqHz, sampleRate * 0.499);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const alpha = Math.sin(w0) / (2 * Math.max(0.05, band.q));
  const A = Math.pow(10, band.gainDb / 40);
  const cosW0 = Math.cos(w0);

  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;

  switch (band.type) {
    case 'LowShelf': {
      const sqrtA = Math.sqrt(A);
      b0 = A * ((A + 1) - (A - 1) * cosW0 + 2 * sqrtA * alpha);
      b1 = 2 * A * ((A - 1) - (A + 1) * cosW0);
      b2 = A * ((A + 1) - (A - 1) * cosW0 - 2 * sqrtA * alpha);
      a0 = (A + 1) + (A - 1) * cosW0 + 2 * sqrtA * alpha;
      a1 = -2 * ((A - 1) + (A + 1) * cosW0);
      a2 = (A + 1) + (A - 1) * cosW0 - 2 * sqrtA * alpha;
      break;
    }
    case 'HighShelf': {
      const sqrtA = Math.sqrt(A);
      b0 = A * ((A + 1) + (A - 1) * cosW0 + 2 * sqrtA * alpha);
      b1 = -2 * A * ((A - 1) + (A + 1) * cosW0);
      b2 = A * ((A + 1) + (A - 1) * cosW0 - 2 * sqrtA * alpha);
      a0 = (A + 1) - (A - 1) * cosW0 + 2 * sqrtA * alpha;
      a1 = 2 * ((A - 1) - (A + 1) * cosW0);
      a2 = (A + 1) - (A - 1) * cosW0 - 2 * sqrtA * alpha;
      break;
    }
    case 'Peaking':
    default: {
      b0 = 1 + alpha * A;
      b1 = -2 * cosW0;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a1 = -2 * cosW0;
      a2 = 1 - alpha / A;
      break;
    }
  }

  return biquadMagnitudeDb(freqHz, b0, b1, b2, a0, a1, a2, sampleRate);
}

/** Summed response of several bands at one frequency (dB add). */
export function sumResponseDb(freqHz: number, bands: RoomBand[], sampleRate = DEFAULT_SAMPLE_RATE): number {
  let sum = 0;
  for (const b of bands) sum += bandResponseDb(freqHz, b, sampleRate);
  return sum;
}
