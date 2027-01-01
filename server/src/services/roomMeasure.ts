/**
 * Room measurement capture: play the log sweep into panmix (PulseAudio, the
 * sink Soloist uses) and record the microphone with arecord.
 *
 * The sweep goes through the same chain as normal listening — panmix →
 * pancapture → camillaDSP (loaded EQ) → DAC → room — so a measurement reflects
 * what the room actually does with the current EQ applied.
 */

import { spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';
import { getConfigDir } from '../configPaths.js';
import { generateLogSweep, generatePinkNoise, encodeWav48k24Mono, decodeS24_3LE } from '../dsp/sweep.js';
import { deconvolve } from '../dsp/deconvolve.js';
import { irToMagnitude } from '../dsp/magnitude.js';
import { averageMmM } from '../dsp/averageMmm.js';
import type { MeasurementPoint } from '../dsp/measurementSchema.js';
import { AppError, ErrorCode } from '../types/errors.js';

export interface MicInput {
  /** ALSA device string, e.g. hw:CARD=Umik1,DEV=0 */
  device: string;
  card: string;
  name: string;
  /** True when it looks like a measurement microphone */
  likelyMic: boolean;
}

export interface CaptureOptions {
  device: string;
  /** Seconds to wait before anything starts, so you can walk back to the seat. */
  delaySec?: number;
  leadInSec?: number;
  tailSec?: number;
  averages?: number;
  sampleRate?: number;
}

export interface CaptureResult {
  points: MeasurementPoint[];
  levels: { peakDb: number; noiseFloorDb: number };
  sampleRate: number;
  sweep: { fStart: number; fEnd: number; durationSec: number; sampleRate: number };
}

export interface LevelCheckResult {
  /** Highest sample in dBFS while the noise played */
  peakDb: number;
  /** RMS of the noise window in dBFS */
  rmsDb: number;
  /** RMS of the quiet lead-in in dBFS */
  noiseFloorDb: number;
  /** Signal-to-noise margin in dB (rms − noiseFloor) */
  snrDb: number;
  /** Estimated SPL at the mic, when the calibration has a Sens Factor */
  splEstimateDb?: number;
  verdict: 'ok' | 'quiet' | 'clipping';
  advice: string;
}

const ARECORD = () => process.env.ARECORD_BIN || 'arecord';
const PAPLAY = () => process.env.PAPLAY_BIN || 'paplay';

/** Parse `arecord -l` output into capture devices. */
export function parseArecordList(text: string): MicInput[] {
  const out: MicInput[] = [];
  const cardRe = /^card\s+(\d+):\s+([^\[]+)\[([^\]]+)\],\s+device\s+(\d+):\s+(.*)$/;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(cardRe);
    if (!m) continue;
    const cardId = m[3].trim().split(/\s+/)[0].replace(/,/g, '');
    const cardNum = m[1];
    const device = m[4];
    const name = `${m[2].trim()} ${m[3].trim()}`.trim();
    // The gadget and loopback are not microphones
    if (/UAC2Gadget|Loopback/i.test(name)) continue;
    out.push({
      device: `hw:CARD=${cardId},DEV=${device}`,
      card: cardNum,
      name,
      likelyMic: /umik|minidsp|mic|measure/i.test(name),
    });
  }
  return out;
}

function run(bin: string, args: string[], timeoutMs: number, env?: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env: { ...process.env, ...(env || {}) } });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new AppError(ErrorCode.ERR_SHELL_TIMEOUT, `command timed out: ${bin} ${args.join(' ')}`, 408));
    }, timeoutMs);
    child.stdout?.on('data', (d) => (stdout += String(d)));
    child.stderr?.on('data', (d) => (stderr += String(d)));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** List capture-capable ALSA devices, with microphone-ish ones flagged. */
export async function listInputs(): Promise<MicInput[]> {
  let res;
  try {
    res = await run(ARECORD(), ['-l'], 5000);
  } catch {
    return [];
  }
  const devices = parseArecordList(res.stdout);
  // Put likely microphones first so the default choice is the measurement mic
  return devices.sort((a, b) => Number(b.likelyMic) - Number(a.likelyMic));
}

function rmsDb(samples: Float32Array): number {
  if (samples.length === 0) return -120;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return 10 * Math.log10(Math.max(sum / samples.length, 1e-24));
}

function peakDb(samples: Float32Array): number {
  let p = 0;
  for (let i = 0; i < samples.length; i++) p = Math.max(p, Math.abs(samples[i]));
  return 20 * Math.log10(Math.max(p, 1e-12));
}

/**
 * Record one full measurement: arecord the microphone while paplay-ing the
 * sweep into the panmix sink, then deconvolve and convert to a magnitude curve.
 */
export async function captureOnce(opts: CaptureOptions): Promise<CaptureResult> {
  const sampleRate = opts.sampleRate ?? 48000;
  const leadInSec = opts.leadInSec ?? 1.0;
  const tailSec = opts.tailSec ?? 2.5;

  const sweep = generateLogSweep({ sampleRate, durationSec: 5.5 });
  const sweepSec = sweep.durationSec;
  const totalSec = leadInSec + sweepSec + tailSec;
  const totalSamples = Math.round(totalSec * sampleRate);

  // Temp files must live under the data dir (systemd ProtectSystem=strict)
  const tmpDir = join(getConfigDir(), 'tmp');
  await fs.mkdir(tmpDir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const wavPath = join(tmpDir, `sweep-${stamp}.wav`);
  const rawPath = join(tmpDir, `rec-${stamp}.raw`);

  try {
    await fs.writeFile(wavPath, encodeWav48k24Mono(sweep.samples, sampleRate));

    const rec = spawn(ARECORD(), [
      '-D', opts.device,
      '-c1', `-r${sampleRate}`, '-f', 'S24_3LE',
      '-t', 'raw',
      '-d', String(Math.ceil(totalSec)), // arecord wants an integer
      rawPath,
    ], { env: process.env });

    let recErr = '';
    rec.stderr?.on('data', (d) => (recErr += String(d)));

    const recExit = new Promise<number | null>((resolve) => rec.on('close', (code) => resolve(code)));
    const recError = new Promise<never>((_resolve, reject) => {
      rec.on('error', (err) => reject(err));
    });

    // Let the microphone start capturing before the sweep
    await new Promise((r) => setTimeout(r, leadInSec * 1000));

    const play = await run(PAPLAY(), [wavPath], Math.round((sweepSec + 5) * 1000), {
      PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native',
    });
    if (play.code !== 0) {
      rec.kill('SIGTERM');
      throw new AppError(ErrorCode.ERR_INTERNAL_SERVER, `sweep playback failed (paplay exit ${play.code}): ${play.stderr.trim().slice(0, 300)}`, 500);
    }

    // Wait for the recording window to finish (arecord stops after totalSec)
    const recCode = await Promise.race([recExit, recError]);
    if (recCode !== 0) {
      throw new AppError(ErrorCode.ERR_INTERNAL_SERVER, `microphone capture failed (arecord exit ${recCode}): ${recErr.trim().slice(0, 300)}`, 500);
    }

    const raw = await fs.readFile(rawPath);
    // arecord stopped at the whole second — trim to the intended window
    const recorded = decodeS24_3LE(raw).slice(0, totalSamples);
    if (recorded.length < totalSamples * 0.8) {
      throw new AppError(ErrorCode.ERR_INTERNAL_SERVER, `capture too short (${recorded.length} samples, expected ~${totalSamples})`, 500);
    }

    const leadN = Math.round(leadInSec * sampleRate);
    const levels = {
      peakDb: Math.round(peakDb(recorded) * 10) / 10,
      noiseFloorDb: Math.round(rmsDb(recorded.subarray(0, Math.max(1, leadN - 1000))) * 10) / 10,
    };

    // Silence means the mic is muted / not routed / wrong device — a
    // deconvolution of nothing is a flat line, which would look like a perfect
    // room. Refuse instead.
    if (levels.peakDb < -60) {
      throw new AppError(ErrorCode.ERR_BAD_REQUEST, `no signal captured (peak ${levels.peakDb} dBFS) — check the microphone, its gain and the input device`, 422);
    }

    const { ir, peakIndex } = deconvolve(recorded, sweep.samples);
    const curve = irToMagnitude(ir, peakIndex, sampleRate);

    const points: MeasurementPoint[] = curve.freq.map((f, i) => ({
      freq: Math.round(f * 100) / 100,
      db: Math.round(curve.db[i] * 100) / 100,
    }));

    return {
      points,
      levels,
      sampleRate,
      sweep: { fStart: sweep.fStart, fEnd: sweep.fEnd, durationSec: sweepSec, sampleRate },
    };
  } finally {
    await fs.unlink(wavPath).catch(() => {});
    await fs.unlink(rawPath).catch(() => {});
  }
}

/**
 * "Check levels" / SPL test: play broadband (pink) noise into panmix while
 * recording the mic, and report the input level. This is the REW Check Levels
 * step — a quick sanity check that the mic is alive, not clipping, and at a
 * sensible level before a real sweep is run.
 */
export async function levelCheck(opts: {
  device: string;
  sampleRate?: number;
  noiseSec?: number;
  sensFactorDb?: number;
}): Promise<LevelCheckResult> {
  const sampleRate = opts.sampleRate ?? 48000;
  const leadInSec = 1.0;
  const noiseSec = opts.noiseSec ?? 2.0;
  const totalSec = leadInSec + noiseSec + 1.0;
  const totalSamples = Math.round(totalSec * sampleRate);

  const noise = generatePinkNoise({ durationSec: noiseSec, sampleRate, peakAmplitude: 0.5 });
  const tmpDir = join(getConfigDir(), 'tmp');
  await fs.mkdir(tmpDir, { recursive: true });
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const wavPath = join(tmpDir, `levels-${stamp}.wav`);
  const rawPath = join(tmpDir, `levels-${stamp}.raw`);

  try {
    await fs.writeFile(wavPath, encodeWav48k24Mono(noise, sampleRate));

    const rec = spawn(ARECORD(), [
      '-D', opts.device, '-c1', `-r${sampleRate}`, '-f', 'S24_3LE',
      '-t', 'raw', '-d', String(Math.ceil(totalSec)), rawPath,
    ], { env: process.env });
    let recErr = '';
    rec.stderr?.on('data', (d) => (recErr += String(d)));
    const recExit = new Promise<number | null>((resolve) => rec.on('close', (code) => resolve(code)));
    const recError = new Promise<never>((_resolve, reject) => rec.on('error', (err) => reject(err)));

    await new Promise((r) => setTimeout(r, leadInSec * 1000));

    const play = await run(PAPLAY(), [wavPath], Math.round((noiseSec + 5) * 1000), {
      PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native',
    });
    if (play.code !== 0) {
      rec.kill('SIGTERM');
      throw new AppError(ErrorCode.ERR_INTERNAL_SERVER,
        `noise playback failed (paplay exit ${play.code}): ${play.stderr.trim().slice(0, 300)}`, 500);
    }

    const recCode = await Promise.race([recExit, recError]);
    if (recCode !== 0) {
      throw new AppError(ErrorCode.ERR_INTERNAL_SERVER,
        `microphone capture failed (arecord exit ${recCode}): ${recErr.trim().slice(0, 300)}`, 500);
    }

    const raw = await fs.readFile(rawPath);
    const recorded = decodeS24_3LE(raw).slice(0, totalSamples);

    const leadEnd = Math.round((leadInSec - 0.15) * sampleRate);
    const nStart = Math.round((leadInSec + 0.1) * sampleRate);
    const nEnd = Math.min(recorded.length, Math.round((leadInSec + noiseSec - 0.1) * sampleRate));

    const noiseFloorDb = rmsDb(recorded.subarray(0, Math.max(1, leadEnd)));
    const noiseWindow = recorded.subarray(nStart, Math.max(nStart + 1, nEnd));
    const peak = peakDb(noiseWindow);
    const rms = rmsDb(noiseWindow);
    const snr = rms - noiseFloorDb;

    // UMIK-1 convention: SPL ≈ 94 + (dBFS rms − Sens Factor)
    const splEstimateDb = opts.sensFactorDb !== undefined
      ? Math.round((94 + rms - opts.sensFactorDb) * 10) / 10
      : undefined;

    let verdict: LevelCheckResult['verdict'];
    let advice: string;
    if (peak > -0.3) {
      verdict = 'clipping';
      advice = 'Input is clipping — turn the microphone gain down (UMIK-1 has a gain switch / use the dial).';
    } else if (rms < -45 || snr < 10) {
      verdict = 'quiet';
      advice = 'Signal is too quiet / close to the noise floor — turn the mic gain up or play louder.';
    } else {
      verdict = 'ok';
      const headroom = Math.round((-4 - peak) * 10) / 10;
      advice = `Level is good (${headroom.toFixed(1)} dB headroom below −4 dBFS).`;
    }

    return {
      peakDb: Math.round(peak * 10) / 10,
      rmsDb: Math.round(rms * 10) / 10,
      noiseFloorDb: Math.round(noiseFloorDb * 10) / 10,
      snrDb: Math.round(snr * 10) / 10,
      ...(splEstimateDb !== undefined ? { splEstimateDb } : {}),
      verdict,
      advice,
    };
  } finally {
    await fs.unlink(wavPath).catch(() => {});
    await fs.unlink(rawPath).catch(() => {});
  }
}

/** Capture and average `averages` runs (power-averaged, like MMM). */
export async function capture(opts: CaptureOptions): Promise<CaptureResult> {
  const averages = Math.max(1, Math.min(5, Math.round(opts.averages ?? 1)));

  // Get-out-of-the-way delay: applies once, before the first sweep.
  const delaySec = Math.max(0, Math.min(60, opts.delaySec ?? 0));
  if (delaySec > 0) {
    await new Promise((r) => setTimeout(r, delaySec * 1000));
  }

  if (averages === 1) return captureOnce(opts);

  const curves = [];
  let last: CaptureResult | undefined;
  for (let i = 0; i < averages; i++) {
    const r = await captureOnce(opts);
    last = r;
    curves.push({ freq: r.points.map((p) => p.freq), db: r.points.map((p) => p.db) });
  }
  const points = averageMmM(curves);
  return {
    points,
    levels: last!.levels,
    sampleRate: last!.sampleRate,
    sweep: last!.sweep,
  };
}


// ---------------------------------------------------------------------------
// Live level meter (SPL bars): arecord streamed to stdout, RMS per 50 ms
// ---------------------------------------------------------------------------

export interface MeterSnapshot {
  id: string;
  device: string;
  state: 'running' | 'done' | 'error';
  error?: string;
  /** RMS dBFS per 50 ms block, oldest first (capped to the last 120) */
  levelsDb: number[];
  peakDb: number;
  rmsDb: number;
  /** RMS of the pink noise played, when playNoise was on */
  outRmsDb?: number;
  startedAt: string;
  durationSec: number;
}

const meterSessions = new Map<string, MeterSnapshot>();
const meterChildren = new Map<string, { rec: ReturnType<typeof spawn>; play?: ReturnType<typeof spawn> }>();

/** Start a live meter session; the client polls getMeter(). */
export async function startLevelMeter(opts: {
  device: string;
  durationSec?: number;
  playNoise?: boolean;
  sampleRate?: number;
}): Promise<MeterSnapshot> {
  const sampleRate = opts.sampleRate ?? 48000;
  const durationSec = Math.max(1, Math.min(60, Math.round(opts.durationSec ?? 15)));
  const playNoise = opts.playNoise !== false;

  const id = randomUUID();
  const snap: MeterSnapshot = {
    id,
    device: opts.device,
    state: 'running',
    levelsDb: [],
    peakDb: -120,
    rmsDb: -120,
    startedAt: new Date().toISOString(),
    durationSec,
  };
  meterSessions.set(id, snap);

  // Drop sessions older than a couple of minutes so the map cannot grow forever
  if (meterSessions.size > 8) {
    const oldest = [...meterSessions.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))[0];
    meterSessions.delete(oldest.id);
  }

  const rec = spawn(ARECORD(), [
    '-D', opts.device, '-c1', `-r${sampleRate}`, '-f', 'S24_3LE',
    '-t', 'raw', '-d', String(durationSec), '-',
  ], { env: process.env });
  meterChildren.set(id, { rec });

  let recErr = '';
  rec.stderr?.on('data', (d) => (recErr += String(d)));

  // Incremental 24-bit decode: keep a byte remainder between chunks
  let remainder = Buffer.alloc(0);
  const blockSamples = Math.round(sampleRate * 0.05); // 50 ms
  let block: number[] = [];
  let sumSq = 0;
  let totalN = 0;

  const pushBlock = () => {
    if (block.length === 0) return;
    let s = 0;
    for (const v of block) s += v * v;
    const rms = 10 * Math.log10(Math.max(s / block.length, 1e-24));
    snap.levelsDb.push(Math.round(rms * 10) / 10);
    if (snap.levelsDb.length > 120) snap.levelsDb.shift();
    block = [];
  };

  rec.stdout?.on('data', (chunk: Buffer) => {
    const buf = Buffer.concat([remainder, chunk]);
    const usable = buf.length - (buf.length % 3);
    remainder = buf.subarray(usable);
    for (let i = 0; i < usable; i += 3) {
      let v = buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16);
      if (v & 0x800000) v |= ~0xffffff;
      const f = v / 8388608;
      block.push(f);
      sumSq += f * f;
      totalN++;
      const pk = 20 * Math.log10(Math.max(Math.abs(f), 1e-12));
      if (pk > snap.peakDb) snap.peakDb = Math.round(pk * 10) / 10;
      if (block.length >= blockSamples) pushBlock();
    }
    if (totalN > 0) {
      snap.rmsDb = Math.round(10 * Math.log10(Math.max(sumSq / totalN, 1e-24)) * 10) / 10;
    }
  });

  rec.on('error', (err: Error) => {
    snap.state = 'error';
    snap.error = String(err.message || err);
  });
  rec.on('close', (code: number | null) => {
    pushBlock();
    if (snap.state !== 'error') {
      snap.state = code === 0 || code === null ? 'done' : 'error';
      if (snap.state === 'error') snap.error = recErr.trim().slice(0, 300) || `arecord exit ${code}`;
    }
    const kids = meterChildren.get(id);
    try { kids?.play?.kill('SIGTERM'); } catch { /* ignore */ }
    meterChildren.delete(id);
  });

  if (playNoise) {
    const noise = generatePinkNoise({ durationSec, sampleRate, peakAmplitude: 0.5 });
    const tmpDir = join(getConfigDir(), 'tmp');
    await fs.mkdir(tmpDir, { recursive: true });
    const wavPath = join(tmpDir, `meter-${id}.wav`);
    await fs.writeFile(wavPath, encodeWav48k24Mono(noise, sampleRate));
    snap.outRmsDb = Math.round(rmsDb(noise) * 10) / 10;

    // Give the mic a moment to start before the noise
    await new Promise((r) => setTimeout(r, 300));
    const play = spawn(PAPLAY(), [wavPath], {
      env: { ...process.env, PULSE_SERVER: process.env.PULSE_SERVER || 'unix:/run/pulse/native' },
    });
    const kids = meterChildren.get(id);
    if (kids) kids.play = play;
    play.on('close', () => { fs.unlink(wavPath).catch(() => {}); });
    play.on('error', () => { fs.unlink(wavPath).catch(() => {}); });
  }

  return snap;
}

export function getMeter(id: string): MeterSnapshot | undefined {
  return meterSessions.get(id);
}

export function stopMeter(id: string): void {
  const kids = meterChildren.get(id);
  try { kids?.rec.kill('SIGTERM'); } catch { /* ignore */ }
  try { kids?.play?.kill('SIGTERM'); } catch { /* ignore */ }
  const snap = meterSessions.get(id);
  if (snap && snap.state === 'running') snap.state = 'done';
}
