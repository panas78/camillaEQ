/**
 * API client module - single boundary for all server HTTP calls
 * Encapsulates fetch logic and error handling
 */

import type { CamillaDSPConfig } from './camillaDSP';

/**
 * API error with status code and message
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * Preset config structure (library format)
 * 
 * Legacy format:
 * - configName, accessKey, filterArray
 * 
 * Extended format:
 * - configName, accessKey, filterArray (can be empty [])
 * - filters, mixers, processors, pipeline (optional)
 * - title, description (optional)
 */
export interface PresetConfig {
  configName: string;
  accessKey?: string;
  filterArray: Array<Record<string, any>>;
  
  // Extended format fields
  title?: string;
  description?: string;
  filters?: Record<string, any>;
  mixers?: Record<string, any>;
  processors?: Record<string, any>;
  pipeline?: any[];
}

/**
 * Config metadata from server
 */
export interface ConfigMetadata {
  id: string;
  configName: string;
  file: string;
  mtimeMs: number;
  size: number;
  
  // Extended metadata (MVP-28: AutoEQ support)
  presetType?: 'pipeline' | 'eq';
  source?: 'autoeq' | 'user';
  readOnly?: boolean;
  category?: string;
  manufacturer?: string;
  model?: string;
  variant?: string;
}

/**
 * Server version response
 */
export interface VersionInfo {
  version: string;
}

/**
 * Server settings response
 */
export interface SettingsInfo {
  camillaControlWsUrl: string | null;
  camillaSpectrumWsUrl: string | null;
}

/**
 * Fetch latest CamillaDSP state from server
 */
export async function getLatestState(): Promise<CamillaDSPConfig> {
  const response = await fetch('/api/state/latest');
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to fetch latest state: ${response.status} ${response.statusText}`
    );
  }
  
  return await response.json();
}

/**
 * Save latest CamillaDSP state to server (write-through)
 */
export async function putLatestState(config: CamillaDSPConfig): Promise<void> {
  const response = await fetch('/api/state/latest', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to save latest state: ${response.status} ${response.statusText}`
    );
  }
}

/**
 * Get server version info
 */
export async function getVersion(): Promise<VersionInfo> {
  const response = await fetch('/api/version');
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to fetch version: ${response.status} ${response.statusText}`
    );
  }
  
  return await response.json();
}

/**
 * Get server settings (CamillaDSP connection defaults)
 */
export async function getSettings(): Promise<SettingsInfo> {
  const response = await fetch('/api/settings');
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to fetch settings: ${response.status} ${response.statusText}`
    );
  }
  
  return await response.json();
}

/**
 * List all saved preset configs with metadata
 */
export async function listConfigs(): Promise<ConfigMetadata[]> {
  const response = await fetch('/api/configs');
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to list configs: ${response.status} ${response.statusText}`
    );
  }
  
  return await response.json();
}

/**
 * Get a specific preset config by ID
 */
export async function getConfig(id: string): Promise<PresetConfig> {
  const response = await fetch(`/api/configs/${id}`);
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to fetch config '${id}': ${response.status} ${response.statusText}`
    );
  }
  
  return await response.json();
}

/**
 * Save a preset config by ID
 */
export async function putConfig(id: string, config: PresetConfig): Promise<void> {
  const response = await fetch(`/api/configs/${id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(config),
  });
  
  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to save config '${id}': ${response.status} ${response.statusText}`
    );
  }
}

/**
 * Rename a preset config, keeping its id and file.
 */
export async function renameConfig(id: string, configName: string): Promise<void> {
  const response = await fetch(`/api/configs/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configName }),
  });

  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to rename config '${id}': ${response.status} ${response.statusText}`
    );
  }
}

/**
 * Delete a preset config.
 */
export async function deleteConfig(id: string): Promise<void> {
  const response = await fetch(`/api/configs/${id}`, { method: 'DELETE' });

  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to delete config '${id}': ${response.status} ${response.statusText}`
    );
  }
}

/** A bundle of presets for export/import. */
export interface PresetBundle {
  format: 'camillaeq-presets';
  version: number;
  exportedAt: string;
  configs: Array<Record<string, any>>;
}

export interface ImportResult {
  created: number;
  skipped: number;
  renamed: Array<{ from: string; to: string }>;
}

/** Fetch every user preset as one bundle. */
export async function exportConfigs(): Promise<PresetBundle> {
  const response = await fetch('/api/configs/export');

  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to export presets: ${response.status} ${response.statusText}`
    );
  }

  return await response.json();
}

/** Import a bundle; existing presets are never overwritten. */
export async function importConfigs(configs: Array<Record<string, any>>): Promise<ImportResult> {
  const response = await fetch('/api/configs/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ configs }),
  });

  if (!response.ok) {
    throw new ApiError(
      response.status,
      `Failed to import presets: ${response.status} ${response.statusText}`
    );
  }

  return await response.json();
}

/** One AutoEQ catalogue entry. */
export interface AutoEqEntry {
  label: string;
  path: string;
  source: string;
  rig: string;
}

/**
 * Search the AutoEQ catalogue on the server.
 *
 * The server caches the index; only the devices the user picks are downloaded.
 */
export async function searchAutoEq(
  query: string,
  limit = 50
): Promise<{ total: number; results: AutoEqEntry[] }> {
  const params = new URLSearchParams({ q: query, limit: String(limit) });
  const response = await fetch(`/api/autoeq/search?${params}`);
  if (!response.ok) {
    throw new ApiError(response.status, `AutoEQ search failed (${response.status})`);
  }
  return await response.json();
}

/** Add one AutoEQ device as a preset. */
export async function addAutoEqPreset(entry: AutoEqEntry): Promise<{
  id: string;
  configName: string;
  filters: number;
}> {
  const response = await fetch('/api/autoeq/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entry),
  });
  if (!response.ok) {
    let message = `Failed to add preset (${response.status})`;
    try {
      const body = await response.json();
      if (body?.error?.message) message = body.error.message;
      else if (body?.message) message = body.message;
    } catch {
      // keep the generic message
    }
    throw new ApiError(response.status, message);
  }
  return await response.json();
}

// ---------------------------------------------------------------------------
// Room correction: measurements, fit, microphone calibration files
// ---------------------------------------------------------------------------

export interface MeasurementPoint {
  freq: number;
  db: number;
}

export interface MeasurementCurve {
  schemaVersion: number;
  id: string;
  name: string;
  createdAt?: string;
  channel?: string;
  points: MeasurementPoint[];
}

export interface MeasurementMeta {
  id: string;
  name: string;
  createdAt: string;
  channel: string;
  points: number;
}

export interface RoomBand {
  type: 'Peaking' | 'LowShelf' | 'HighShelf';
  freqHz: number;
  gainDb: number;
  q: number;
}

export interface FitPreviewPoint {
  freq: number;
  measuredDb: number;
  targetDb: number;
  predictedDb: number;
}

export interface FitResponse {
  bands: RoomBand[];
  rmsResidualDb: number;
  maxResidualDb: number;
  preview: FitPreviewPoint[];
}

export interface MicCalSummary {
  serial: string;
  sensFactorDb?: number;
  points: number;
  uploadedAt: string;
}

function errorMessage(body: any, fallback: string): string {
  if (body?.error?.message) return body.error.message;
  if (typeof body?.error === 'string') return body.error;
  if (typeof body?.message === 'string') return body.message;
  return fallback;
}

export async function listMeasurements(): Promise<MeasurementMeta[]> {
  const response = await fetch('/api/measurements');
  if (!response.ok) throw new ApiError(response.status, `Failed to list measurements (${response.status})`);
  return await response.json();
}

export async function getMeasurement(id: string): Promise<MeasurementCurve> {
  const response = await fetch(`/api/measurements/${encodeURIComponent(id)}`);
  if (!response.ok) throw new ApiError(response.status, `Failed to load measurement (${response.status})`);
  return await response.json();
}

export async function getDemoMeasurement(): Promise<MeasurementCurve> {
  const response = await fetch('/api/measurements/demo');
  if (!response.ok) throw new ApiError(response.status, `Failed to load demo measurement (${response.status})`);
  return await response.json();
}

export async function deleteMeasurement(id: string): Promise<void> {
  const response = await fetch(`/api/measurements/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok) throw new ApiError(response.status, `Failed to delete measurement (${response.status})`);
}

export async function fitRoom(params: {
  measurementId?: string;
  points?: MeasurementPoint[];
  target?: Record<string, unknown>;
  constraints?: Record<string, unknown>;
  existingBands?: RoomBand[];
}): Promise<FitResponse> {
  const response = await fetch('/api/measurements/fit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.error) {
    throw new ApiError(response.status, errorMessage(body, `Fit failed (${response.status})`));
  }
  return body as FitResponse;
}

export async function listMics(): Promise<MicCalSummary[]> {
  const response = await fetch('/api/mics');
  if (!response.ok) throw new ApiError(response.status, `Failed to list calibration files (${response.status})`);
  return await response.json();
}

export async function uploadMicCal(text: string, serial?: string): Promise<MicCalSummary> {
  const response = await fetch('/api/mics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, ...(serial ? { serial } : {}) }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, `Upload failed (${response.status})`));
  }
  return body as MicCalSummary;
}

export async function deleteMic(serial: string): Promise<void> {
  const response = await fetch(`/api/mics/${encodeURIComponent(serial)}`, { method: 'DELETE' });
  if (!response.ok) throw new ApiError(response.status, `Failed to delete calibration (${response.status})`);
}

// ---------------------------------------------------------------------------
// Saved room targets (custom curves)
// ---------------------------------------------------------------------------

export interface SavedRoomTarget {
  id: string;
  name: string;
  options: Record<string, unknown>;
  createdAt: string;
}

export async function listRoomTargets(): Promise<SavedRoomTarget[]> {
  const response = await fetch('/api/room-targets');
  if (!response.ok) throw new ApiError(response.status, `Failed to list targets (${response.status})`);
  return await response.json();
}

export async function saveRoomTarget(input: {
  id?: string;
  name: string;
  options?: Record<string, unknown>;
  text?: string;
}): Promise<SavedRoomTarget> {
  const response = await fetch('/api/room-targets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, `Save failed (${response.status})`));
  }
  return body as SavedRoomTarget;
}

export async function deleteRoomTarget(id: string): Promise<void> {
  const response = await fetch(`/api/room-targets/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!response.ok) throw new ApiError(response.status, `Delete failed (${response.status})`);
}

export async function averageMeasurements(ids: string[], name: string): Promise<{ id: string; name: string; points: number }> {
  const response = await fetch('/api/measurements/average', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids, name }),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, `Average failed (${response.status})`));
  }
  return body as { id: string; name: string; points: number };
}

export interface MicInput {
  device: string;
  card: string;
  name: string;
  likelyMic: boolean;
}

export interface CaptureJob {
  id: string;
  state: 'running' | 'done' | 'error';
  name: string;
  startedAt: string;
  measurementId?: string;
  points?: number;
  error?: string;
}

export async function listInputs(): Promise<MicInput[]> {
  const response = await fetch('/api/measurements/inputs');
  if (!response.ok) throw new ApiError(response.status, `Failed to list inputs (${response.status})`);
  return await response.json();
}

export async function startCapture(input: {
  device: string;
  name: string;
  averages?: number;
  delaySec?: number;
  micSerial?: string;
}): Promise<{ jobId: string; state: string }> {
  const response = await fetch('/api/measurements/capture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, `Capture failed (${response.status})`));
  }
  return body as { jobId: string; state: string };
}

export async function getCaptureJob(jobId: string): Promise<CaptureJob> {
  const response = await fetch(`/api/measurements/capture/${encodeURIComponent(jobId)}`);
  if (!response.ok) throw new ApiError(response.status, `Capture status failed (${response.status})`);
  return await response.json();
}

export interface LevelCheckResult {
  peakDb: number;
  rmsDb: number;
  noiseFloorDb: number;
  snrDb: number;
  splEstimateDb?: number;
  verdict: 'ok' | 'quiet' | 'clipping';
  advice: string;
}

export async function levelCheck(input: { device: string; micSerial?: string }): Promise<LevelCheckResult> {
  const response = await fetch('/api/measurements/level-check', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, `Level check failed (${response.status})`));
  }
  return body as LevelCheckResult;
}

export interface MeterSnapshot {
  id: string;
  device: string;
  state: 'running' | 'done' | 'error';
  error?: string;
  levelsDb: number[];
  peakDb: number;
  rmsDb: number;
  outRmsDb?: number;
  startedAt: string;
  durationSec: number;
}

export async function startMeter(input: { device: string; durationSec?: number; playNoise?: boolean }): Promise<MeterSnapshot> {
  const response = await fetch('/api/measurements/meter', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    throw new ApiError(response.status, errorMessage(body, `Meter failed (${response.status})`));
  }
  return body as MeterSnapshot;
}

export async function getMeter(id: string): Promise<MeterSnapshot> {
  const response = await fetch(`/api/measurements/meter/${encodeURIComponent(id)}`);
  if (!response.ok) throw new ApiError(response.status, `Meter status failed (${response.status})`);
  return await response.json();
}

export async function stopMeter(id: string): Promise<void> {
  await fetch(`/api/measurements/meter/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
