/**
 * Logarithmic (exponential) sine sweep generation and 24-bit WAV encoding.
 *
 * The sweep is what the Pi plays into `panmix`; the UMIK-1 records the room's
 * answer. Farina's exponential sweep formula is used so the deconvolution
 * (see deconvolve.ts) yields an accurately band-limited impulse response.
 */

export interface LogSweepOptions {
  fStart?: number;      // Hz, default 20
  fEnd?: number;        // Hz, default 20000
  durationSec?: number; // default 5.5 (typical for small rooms)
  sampleRate?: number;  // default 48000 (the Pi chain is locked to 48 kHz)
  fadeSec?: number;     // fade in/out, default 0.01
  amplitude?: number;   // peak amplitude 0..1, default 0.5 (6 dB headroom)
}

export interface LogSweep {
  samples: Float32Array;
  sampleRate: number;
  fStart: number;
  fEnd: number;
  durationSec: number;
}

export function generateLogSweep(opts: LogSweepOptions = {}): LogSweep {
  const {
    fStart = 20,
    fEnd = 20000,
    durationSec = 5.5,
    sampleRate = 48000,
    fadeSec = 0.01,
    amplitude = 0.5,
  } = opts;

  if (!(fStart > 0) || !(fEnd > fStart)) {
    throw new Error(`sweep: invalid range ${fStart}..${fEnd} Hz`);
  }
  if (!(durationSec > 0)) throw new Error('sweep: durationSec must be > 0');

  const n = Math.round(durationSec * sampleRate);
  const samples = new Float32Array(n);

  // x(t) = A·sin( 2π·f1·L·(e^(t/L) − 1) ),  L = T / ln(f2/f1)
  const L = durationSec / Math.log(fEnd / fStart);
  const fadeN = Math.max(1, Math.round(fadeSec * sampleRate));
  const twoPi = 2 * Math.PI;

  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const phase = twoPi * fStart * L * (Math.exp(t / L) - 1);
    let v = amplitude * Math.sin(phase);

    // Half-cosine fades so the sweep neither clicks at the start nor is cut off
    if (i < fadeN) v *= 0.5 * (1 - Math.cos((Math.PI * i) / fadeN));
    const fromEnd = n - 1 - i;
    if (fromEnd < fadeN) v *= 0.5 * (1 - Math.cos((Math.PI * fromEnd) / fadeN));

    samples[i] = v;
  }

  return { samples, sampleRate, fStart, fEnd, durationSec };
}

/**
 * Instantaneous frequency of the sweep at time `t` seconds (for tests and for
 * time-alignment heuristics).
 */
export function sweepFrequencyAt(t: number, sweep: Pick<LogSweep, 'fStart' | 'fEnd' | 'durationSec'>): number {
  const { fStart, fEnd, durationSec } = sweep;
  const L = durationSec / Math.log(fEnd / fStart);
  return fStart * Math.exp(t / L);
}

/**
 * Encode mono float samples as a 24-bit PCM (S24_3LE) WAV file.
 * paplay accepts WAV on stdin/file and resamples to the sink rate automatically.
 */
export function encodeWav48k24Mono(samples: Float32Array, sampleRate = 48000): Buffer {
  const channels = 1;
  const bytesPerSample = 3;
  const dataSize = samples.length * channels * bytesPerSample;
  const buf = Buffer.alloc(44 + dataSize);

  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);               // PCM chunk size
  buf.writeUInt16LE(1, 20);                // format: PCM
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * bytesPerSample, 28); // byte rate
  buf.writeUInt16LE(channels * bytesPerSample, 32);              // block align
  buf.writeUInt16LE(bytesPerSample * 8, 34);                     // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);

  let off = 44;
  for (let i = 0; i < samples.length; i++) {
    let v = Math.max(-1, Math.min(1, samples[i]));
    v = Math.round(v * 8388607); // 2^23 − 1
    if (v < 0) v += 0x1000000;
    buf.writeUInt8(v & 0xff, off);
    buf.writeUInt8((v >> 8) & 0xff, off + 1);
    buf.writeUInt8((v >> 16) & 0xff, off + 2);
    off += 3;
  }
  return buf;
}

/**
 * Decode raw S24_3LE bytes (what `arecord -f S24_3LE -c1` writes) into floats.
 */
export function decodeS24_3LE(raw: Buffer | Uint8Array): Float32Array {
  const frames = Math.floor(raw.length / 3);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const b0 = raw[i * 3];
    const b1 = raw[i * 3 + 1];
    const b2 = raw[i * 3 + 2];
    let v = b0 | (b1 << 8) | (b2 << 16);
    if (v & 0x800000) v |= ~0xffffff; // sign extend
    out[i] = v / 8388608;             // 2^23
  }
  return out;
}
