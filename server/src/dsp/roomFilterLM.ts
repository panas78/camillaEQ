/**
 * Levenberg–Marquardt refinement of fitted parametric bands.
 *
 * Minimises the weighted squared residual between `need` (what the target asks
 * for) and the summed biquad response of all bands, optimising every band's
 * (log-frequency, gain, Q) at once — unlike the coordinate descent, it also
 * moves bands together, which produces tighter fits with many bands.
 *
 * The Jacobian is computed by finite differences on the band responses; the
 * linear sub-problem is solved with Gaussian elimination. Small sizes
 * (≤ 10 bands → ≤ 30 parameters, ~280 grid points) make this cheap.
 */

import { bandResponseDb, type RoomBand } from './response.js';

export interface LMOptions {
  grid: number[];
  need: number[];
  weights: number[];
  fMin: number;
  fMax: number;
  maxBoostDb: number;
  maxCutDb: number;
  qMin: number;
  qMax: number;
  sampleRate: number;
  /** Grid points where a positive gain is forbidden (narrow nulls) */
  noBoost: boolean[];
  maxIterations?: number;
}

type ParamVec = number[]; // per band: log2(freq), gain, q

function toBands(p: ParamVec): RoomBand[] {
  const out: RoomBand[] = [];
  for (let b = 0; b < p.length; b += 3) {
    out.push({ type: 'Peaking', freqHz: Math.pow(2, p[b]), gainDb: p[b + 1], q: p[b + 2] });
  }
  return out;
}

function fromBands(bands: RoomBand[]): ParamVec {
  const p: ParamVec = [];
  for (const b of bands) {
    p.push(Math.log2(b.freqHz), b.gainDb, b.q);
  }
  return p;
}

function nearestIndex(grid: number[], f: number): number {
  let best = 0;
  let bestD = Infinity;
  for (let i = 0; i < grid.length; i++) {
    const d = Math.abs(Math.log(grid[i] / f));
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** Solve A·x = b in place (Gaussian elimination, partial pivoting). */
function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    }
    if (Math.abs(M[piv][col]) < 1e-14) return null;
    if (piv !== col) {
      const tmp = M[col];
      M[col] = M[piv];
      M[piv] = tmp;
    }
    const d = M[col][col];
    for (let c = col; c <= n; c++) M[col][c] /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      if (factor === 0) continue;
      for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
    }
  }
  return M.map((row) => row[n]);
}

export function refineBandsLM(bands: RoomBand[], o: LMOptions): RoomBand[] {
  if (bands.length === 0) return [];

  const n = bands.length;
  const m = n * 3;
  const types = bands.map((b) => b.type);
  const grid = o.grid;
  const need = o.need;
  const w = o.weights;
  const N = grid.length;
  const maxIter = o.maxIterations ?? 40;

  const clampParams = (p: ParamVec): ParamVec => {
    const out = [...p];
    for (let b = 0; b < n; b++) {
      const freq = Math.pow(2, out[b * 3]);
      const idx = nearestIndex(grid, freq);
      const boostCap = o.noBoost[idx] ? 0 : o.maxBoostDb;
      out[b * 3] = Math.min(Math.log2(o.fMax), Math.max(Math.log2(o.fMin), out[b * 3]));
      out[b * 3 + 1] = Math.min(boostCap, Math.max(-o.maxCutDb, out[b * 3 + 1]));
      out[b * 3 + 2] = Math.min(o.qMax, Math.max(o.qMin, out[b * 3 + 2]));
    }
    return out;
  };

  const modelOf = (p: ParamVec): number[] => {
    const model = new Array<number>(N).fill(0);
    for (let b = 0; b < n; b++) {
      const band: RoomBand = {
        type: types[b],
        freqHz: Math.pow(2, p[b * 3]),
        gainDb: p[b * 3 + 1],
        q: p[b * 3 + 2],
      };
      for (let i = 0; i < N; i++) model[i] += bandResponseDb(grid[i], band, o.sampleRate);
    }
    return model;
  };

  const residualOf = (p: ParamVec): number[] => {
    const model = modelOf(p);
    const r = new Array<number>(N);
    for (let i = 0; i < N; i++) r[i] = need[i] - model[i];
    return r;
  };

  const costOf = (r: number[]): number => {
    let s = 0;
    for (let i = 0; i < N; i++) s += w[i] * r[i] * r[i];
    return s;
  };

  let p = clampParams(fromBands(bands));
  let r = residualOf(p);
  let cost = costOf(r);
  let lambda = 1e-3;

  const h = [1e-3, 1e-2, 1e-2]; // finite-difference steps: log2f, gain, q

  for (let iter = 0; iter < maxIter; iter++) {
    // Jacobian J[i][k] = ∂model_i/∂p_k (finite differences, band-local)
    const model = modelOf(p);
    const J: number[][] = Array.from({ length: m }, () => new Array<number>(N).fill(0));
    for (let b = 0; b < n; b++) {
      const base: RoomBand = {
        type: types[b],
        freqHz: Math.pow(2, p[b * 3]),
        gainDb: p[b * 3 + 1],
        q: p[b * 3 + 2],
      };
      for (let k = 0; k < 3; k++) {
        const q = [...p];
        q[b * 3 + k] += h[k];
        const band: RoomBand = {
          type: types[b],
          freqHz: Math.pow(2, q[b * 3]),
          gainDb: q[b * 3 + 1],
          q: q[b * 3 + 2],
        };
        const col = J[b * 3 + k];
        for (let i = 0; i < N; i++) {
          col[i] = (bandResponseDb(grid[i], band, o.sampleRate) - bandResponseDb(grid[i], base, o.sampleRate)) / h[k];
        }
      }
    }
    void model;

    // Normal equations: A = J^T W J, g = J^T W r
    const A: number[][] = Array.from({ length: m }, () => new Array<number>(m).fill(0));
    const g = new Array<number>(m).fill(0);
    for (let a = 0; a < m; a++) {
      for (let c = 0; c <= a; c++) {
        let s = 0;
        const ja = J[a];
        const jc = J[c];
        for (let i = 0; i < N; i++) s += w[i] * ja[i] * jc[i];
        A[a][c] = s;
        A[c][a] = s;
      }
      let sg = 0;
      const ja = J[a];
      for (let i = 0; i < N; i++) sg += w[i] * ja[i] * r[i];
      g[a] = sg;
    }

    // Damped system: (A + λ·diag(A) + tiny) δ = g
    let accepted = false;
    for (let attempt = 0; attempt < 8 && !accepted; attempt++) {
      const Ad = A.map((row, i) => {
        const out = [...row];
        out[i] += lambda * (A[i][i] > 1e-12 ? A[i][i] : 1);
        return out;
      });
      const delta = solveLinear(Ad, g);
      if (!delta) {
        lambda *= 10;
        continue;
      }
      const pTrial = clampParams(p.map((v, i) => v + delta[i]));
      const rTrial = residualOf(pTrial);
      const costTrial = costOf(rTrial);
      if (costTrial < cost - 1e-12) {
        const improvement = cost - costTrial;
        p = pTrial;
        r = rTrial;
        const prev = cost;
        cost = costTrial;
        lambda = Math.max(lambda / 3, 1e-9);
        accepted = true;
        if (improvement < 1e-9 * Math.max(1, prev)) {
          // Converged
          return toBands(p).map((b, i) => ({ ...b, type: types[i] }));
        }
      } else {
        lambda *= 5;
        if (lambda > 1e10) break;
      }
    }
    if (!accepted) break;
  }

  return toBands(p).map((b, i) => ({ ...b, type: types[i] }));
}
