<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { getDspInstance, updateConfig } from '../state/dspStore';
  import { pipelineConfigToCamillaDSP, type PipelineConfig } from '../lib/pipelineConfigMapping';
  import { initializeFromConfig } from '../state/eqStore';
  import { clearDisabledFilters } from '../lib/disabledFiltersOverlay';
  import { setLoadedPreset } from '../state/presetStore';
  import { router } from '../lib/router';
  import { computeAutoPreampGain } from '../dsp/autoPreamp';
  import {
    listMeasurements, getMeasurement, getDemoMeasurement, deleteMeasurement, fitRoom, averageMeasurements,
    listInputs, startCapture, getCaptureJob, levelCheck, startMeter, getMeter, stopMeter,
    type MicInput, type LevelCheckResult, type MeterSnapshot,
    listMics, uploadMicCal, deleteMic, putConfig, getConfig,
    type MeasurementMeta, type MeasurementCurve, type MicCalSummary,
    type RoomBand, type FitResponse, type FitPreviewPoint,
  } from '../lib/api';
  import {
    TARGET_PRESETS, TARGET_PRESET_LABELS, targetDb, targetPoints, parseTargetText, serializeTargetText,
    type TargetOptions, type TargetPresetId,
  } from '../dsp/roomTarget';
  import {
    listRoomTargets, saveRoomTarget, deleteRoomTarget, type SavedRoomTarget,
  } from '../lib/api';

  // ----- state -----
  let measurements: MeasurementMeta[] = [];
  let mics: MicCalSummary[] = [];
  let selectedId: string | null = null;
  let curve: MeasurementCurve | null = null;
  let fit: FitResponse | null = null;
  let targetPreset: TargetPresetId | string = 'flat';
  let fitMode: 'balanced' | 'notchOnly' | 'gentle' = 'balanced';
  let customTarget: TargetOptions = { tiltDbPerOct: 0.8, bassShelfDb: 3, bassShelfFreq: 100, trebleShelfDb: -1.5, trebleShelfFreq: 8000 };
  let savedTargets: SavedRoomTarget[] = [];
  let targetName = '';
  let targetNotice: string | null = null;
  let targetError: string | null = null;
  let targetFileInput: HTMLInputElement;
  let loading = false;
  let fitting = false;
  let applying = false;
  let error: string | null = null;
  let notice: string | null = null;
  let calError: string | null = null;
  let calNotice: string | null = null;
  let calInput: HTMLInputElement;
  let calLabel = '';
  let checkedIds: string[] = [];
  let mmmName = '';
  let averaging = false;
  let inputs: MicInput[] = [];
  let captureDevice = '';
  let captureName = '';
  let captureAverages = 1;
  let captureDelay = 5;
  let captureMicSerial = '';
  let capturing = false;
  let captureStep = '';
  let checkingLevels = false;
  let levelResult: LevelCheckResult | null = null;
  let levelError: string | null = null;
  let meter: MeterSnapshot | null = null;
  let meterRunning = false;
  let meterTimer: ReturnType<typeof setInterval> | null = null;
  let meterLevel = -120;
  let meterPeakHold = -120;
  let meterOut = -120;
  let meterError: string | null = null;

  const METER_FLOOR = -60;
  const METER_TOP = 0;

  // dBFS → % of the bar height (clamped to 0..100)
  function meterPct(db: number): number {
    const clamped = Math.max(METER_FLOOR, Math.min(METER_TOP, db));
    return ((clamped - METER_FLOOR) / (METER_TOP - METER_FLOOR)) * 100;
  }

  async function toggleMeter() {
    if (meterRunning) {
      await stopMeterSession();
      return;
    }
    meterError = null;
    if (!captureDevice) {
      meterError = 'No capture device selected — plug in the measurement microphone and refresh.';
      return;
    }
    try {
      const snap = await startMeter({ device: captureDevice, durationSec: 15, playNoise: true });
      meter = snap;
      meterRunning = true;
      meterLevel = -120;
      meterPeakHold = -120;
      meterOut = snap.outRmsDb !== undefined ? snap.outRmsDb : -120;
      meterTimer = setInterval(pollMeter, 150);
    } catch (err) {
      meterError = err instanceof Error ? err.message : 'Meter failed';
    }
  }

  async function pollMeter() {
    if (!meter) return;
    try {
      const snap = await getMeter(meter.id);
      meter = snap;
      const lv = snap.levelsDb;
      if (lv.length > 0) {
        const latest = lv[lv.length - 1];
        // Smooth downward movement a little so the bar does not flicker
        meterLevel = latest;
        meterPeakHold = Math.max(meterPeakHold - 0.6, snap.peakDb);
        if (snap.outRmsDb !== undefined) meterOut = snap.outRmsDb;
      }
      if (snap.state !== 'running') {
        await stopMeterSession();
      }
    } catch (err) {
      meterError = err instanceof Error ? err.message : 'Meter poll failed';
      await stopMeterSession();
    }
  }

  async function stopMeterSession() {
    if (meterTimer) { clearInterval(meterTimer); meterTimer = null; }
    meterRunning = false;
    if (meter) {
      try { await stopMeter(meter.id); } catch { /* session may already be done */ }
    }
  }

  const F_MIN = 20;
  const F_MAX = 20000;
  const DB_MIN = -24;
  const DB_MAX = 24;
  const W = 820;
  const H = 300;

  onMount(() => {
    refreshLists();
    loadInputs();
    loadDemo();
  });

  onDestroy(() => {
    if (meterTimer) clearInterval(meterTimer);
  });

  async function loadInputs() {
    try {
      inputs = await listInputs();
      if (inputs.length > 0 && !inputs.some((i) => i.device === captureDevice)) {
        captureDevice = inputs[0].device;
      }
    } catch {
      inputs = [];
    }
  }

  async function runLevelCheck() {
    levelError = null;
    levelResult = null;
    if (!captureDevice) {
      levelError = 'No capture device selected — plug in the measurement microphone and refresh.';
      return;
    }
    checkingLevels = true;
    try {
      levelResult = await levelCheck({
        device: captureDevice,
        ...(captureMicSerial ? { micSerial: captureMicSerial } : {}),
      });
    } catch (err) {
      levelError = err instanceof Error ? err.message : 'Level check failed';
    } finally {
      checkingLevels = false;
    }
  }

  async function runCapture() {
    error = null;
    notice = null;
    if (!captureDevice) {
      error = 'No capture device selected — plug in the measurement microphone and refresh.';
      return;
    }
    capturing = true;
    captureStep = 'playing sweep…';
    try {
      const name = captureName.trim() || `Room measurement ${new Date().toLocaleString()}`;
      const { jobId } = await startCapture({
        device: captureDevice,
        name,
        averages: Number(captureAverages) || 1,
        delaySec: Number(captureDelay) || 0,
        ...(captureMicSerial ? { micSerial: captureMicSerial } : {}),
      });
      // Poll the job
      const started = Date.now();
      for (;;) {
        await new Promise((r) => setTimeout(r, 700));
        const job = await getCaptureJob(jobId);
        if (job.state === 'done') {
          captureStep = '';
          notice = `Measured "${job.name}" (${job.points} points).`;
          captureName = '';
          measurements = await listMeasurements();
          if (job.measurementId) await selectMeasurement(job.measurementId);
          break;
        }
        if (job.state === 'error') {
          throw new Error(job.error || 'Capture failed');
        }
        if (Date.now() - started > 120000) {
          throw new Error('Capture timed out');
        }
        captureStep = `measuring… ${((Date.now() - started) / 1000).toFixed(0)} s`;
      }
    } catch (err) {
      error = err instanceof Error ? err.message : 'Capture failed';
    } finally {
      capturing = false;
      captureStep = '';
    }
  }

  async function refreshLists() {
    try {
      measurements = await listMeasurements();
      mics = await listMics();
      savedTargets = await listRoomTargets();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to load data';
    }
  }

  async function loadDemo() {
    error = null;
    notice = null;
    fit = null;
    loading = true;
    try {
      curve = await getDemoMeasurement();
      selectedId = curve.id;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to load demo';
    } finally {
      loading = false;
    }
  }

  async function selectMeasurement(id: string) {
    error = null;
    notice = null;
    fit = null;
    loading = true;
    try {
      curve = await getMeasurement(id);
      selectedId = id;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to load measurement';
    } finally {
      loading = false;
    }
  }

  function toggleChecked(id: string) {
    checkedIds = checkedIds.includes(id) ? checkedIds.filter((x) => x !== id) : [...checkedIds, id];
  }

  async function averageChecked() {
    error = null;
    notice = null;
    if (checkedIds.length < 2) {
      error = 'Select at least two measurements to average.';
      return;
    }
    averaging = true;
    try {
      const name = mmmName.trim() || `MMM average (${checkedIds.length} points)`;
      const res = await averageMeasurements(checkedIds, name);
      measurements = await listMeasurements();
      checkedIds = [];
      mmmName = '';
      notice = `Averaged ${res.points} points → "${res.name}".`;
      await selectMeasurement(res.id);
    } catch (err) {
      error = err instanceof Error ? err.message : 'Average failed';
    } finally {
      averaging = false;
    }
  }

  async function removeMeasurement(id: string, name: string) {
    try {
      await deleteMeasurement(id);
      if (selectedId === id) {
        selectedId = null;
        curve = null;
        fit = null;
      }
      measurements = await listMeasurements();
      notice = `Deleted "${name}".`;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Delete failed';
    }
  }

  async function onCalFileChosen(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    calError = null;
    calNotice = null;
    if (!file) return;
    try {
      const text = await file.text();
      // Label wins; otherwise fall back to the file name when the file has no
      // serial of its own, so two generic mics do not overwrite "unknown".
      const hasSerial = /(SERNO|serial|S\s*\/\s*N|\bSN\b)\s*[:=#]/i.test(text);
      const label = calLabel.trim() || (hasSerial ? '' : file.name.replace(/\.[^.]+$/, ''));
      const summary = await uploadMicCal(text, label || undefined);
      calNotice = `Calibration stored: mic ${summary.serial}, ${summary.points} points` +
        (summary.sensFactorDb !== undefined ? ` (Sens Factor ${summary.sensFactorDb} dB)` : '') + '.';
      calLabel = '';
      mics = await listMics();
    } catch (err) {
      calError = err instanceof Error ? err.message : 'Upload failed';
    } finally {
      if (calInput) calInput.value = '';
    }
  }

  async function removeMic(serial: string) {
    try {
      await deleteMic(serial);
      mics = await listMics();
    } catch (err) {
      calError = err instanceof Error ? err.message : 'Delete failed';
    }
  }

  async function runFit() {
    if (!curve) return;
    error = null;
    notice = null;
    fitting = true;
    try {
      fit = await fitRoom({
        measurementId: curve.id,
        target: currentTargetPayload(),
        constraints: { mode: fitMode },
      });
      notice = `Fitted ${fit.bands.length} band${fit.bands.length === 1 ? '' : 's'} ` +
        `(residual RMS ${fit.rmsResidualDb.toFixed(2)} dB, max ${fit.maxResidualDb.toFixed(2)} dB).`;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Fit failed';
    } finally {
      fitting = false;
    }
  }

  /** Apply the fitted bands to the live EQ (save as preset, load like PresetsPage does). */
  async function applyToEq() {
    if (!fit || fit.bands.length === 0) return;
    error = null;
    notice = null;
    applying = true;
    try {
      const eqBands = fit.bands.map((b) => ({
        enabled: true,
        type: b.type,
        freq: b.freqHz,
        gain: b.gainDb,
        q: b.q,
      }));
      const preamp = computeAutoPreampGain(eqBands as any);

      const filterArray: Array<Record<string, any>> = fit.bands.map((b, i) => {
        const name = `Filter${String(i + 1).padStart(2, '0')}`;
        return {
          [name]: {
            type: b.type === 'LowShelf' ? 'Lowshelf' : b.type === 'HighShelf' ? 'Highshelf' : b.type,
            freq: b.freqHz,
            q: b.q,
            gain: b.gainDb,
          },
        };
      });
      if (preamp !== 0) filterArray.push({ Preamp: { gain: preamp } });
      filterArray.push({ Volume: { type: 'Volume', parameters: {} } });

      const presetName = `Room correction (${targetLabel()})`;
      const presetId = 'room-correction';
      await putConfig(presetId, { configName: presetName, filterArray } as PipelineConfig as any);

      const pipelineConfig = await getConfig(presetId) as PipelineConfig;
      const dsp = getDspInstance();
      if (!dsp || !dsp.connected) {
        throw new Error('Not connected to CamillaDSP');
      }
      const camillaConfig = pipelineConfigToCamillaDSP(pipelineConfig, dsp.config || undefined) as any;
      dsp.config = camillaConfig;
      const ok = await dsp.uploadConfig();
      if (!ok) throw new Error('Failed to upload config to CamillaDSP');
      const confirmed = dsp.config! as any;
      clearDisabledFilters();
      updateConfig(confirmed);
      initializeFromConfig(confirmed);
      setLoadedPreset(presetId, presetName);
      router.navigate('/eq');
    } catch (err) {
      error = err instanceof Error ? err.message : 'Apply failed';
    } finally {
      applying = false;
    }
  }

  // ----- target helpers -----
  function currentTargetOptions(): TargetOptions {
    if (targetPreset === 'custom') return customTarget;
    if (String(targetPreset).startsWith('saved:')) {
      const id = String(targetPreset).slice(6);
      const saved = savedTargets.find((t) => t.id === id);
      return (saved?.options as TargetOptions) || {};
    }
    return TARGET_PRESETS[targetPreset as TargetPresetId] || {};
  }

  function currentTargetPayload(): Record<string, unknown> {
    if (targetPreset === 'custom' || String(targetPreset).startsWith('saved:')) {
      return currentTargetOptions() as Record<string, unknown>;
    }
    return { preset: targetPreset };
  }

  function targetLabel(): string {
    if (targetPreset === 'custom') return 'custom';
    if (String(targetPreset).startsWith('saved:')) {
      const id = String(targetPreset).slice(6);
      return savedTargets.find((t) => t.id === id)?.name || 'saved';
    }
    return String(targetPreset);
  }

  async function onSaveTarget() {
    targetNotice = null;
    targetError = null;
    if (!targetName.trim()) {
      targetError = 'Give the target a name first.';
      return;
    }
    try {
      const saved = await saveRoomTarget({ name: targetName.trim(), options: currentTargetOptions() as Record<string, unknown> });
      savedTargets = await listRoomTargets();
      targetPreset = `saved:${saved.id}`;
      targetNotice = `Saved target "${saved.name}".`;
      targetName = '';
    } catch (err) {
      targetError = err instanceof Error ? err.message : 'Save failed';
    }
  }

  async function removeSavedTarget(id: string, name: string) {
    try {
      await deleteRoomTarget(id);
      if (targetPreset === `saved:${id}`) targetPreset = 'flat';
      savedTargets = await listRoomTargets();
      targetNotice = `Deleted "${name}".`;
    } catch (err) {
      targetError = err instanceof Error ? err.message : 'Delete failed';
    }
  }

  async function onTargetFileChosen(event: Event) {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    targetNotice = null;
    targetError = null;
    if (!file) return;
    try {
      const text = await file.text();
      // Validate client-side first for a clear error message
      parseTargetText(text);
      const name = file.name.replace(/\.[^.]+$/, '') || 'Imported target';
      const saved = await saveRoomTarget({ name, text });
      savedTargets = await listRoomTargets();
      targetPreset = `saved:${saved.id}`;
      targetNotice = `Imported "${saved.name}".`;
    } catch (err) {
      targetError = err instanceof Error ? err.message : 'Import failed';
    } finally {
      if (targetFileInput) targetFileInput.value = '';
    }
  }

  function exportTarget() {
    const text = serializeTargetText(currentTargetOptions());
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `camillaeq-target-${targetLabel().toLowerCase().replace(/[^a-z0-9]+/g, '-')}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 500);
  }

  // ----- chart geometry -----
  const x = (f: number) => {
    const t = (Math.log10(f) - Math.log10(F_MIN)) / (Math.log10(F_MAX) - Math.log10(F_MIN));
    return 44 + Math.max(0, Math.min(1, t)) * (W - 56);
  };
  const y = (db: number) => {
    const clamped = Math.max(DB_MIN, Math.min(DB_MAX, db));
    return 12 + ((DB_MAX - clamped) / (DB_MAX - DB_MIN)) * (H - 32);
  };

  function curvePath(points: { freq: number; db: number }[]): string {
    if (!points.length) return '';
    return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(p.freq).toFixed(1)},${y(p.db).toFixed(1)}`).join(' ');
  }

  function previewPath(preview: FitPreviewPoint[], key: 'measuredDb' | 'targetDb' | 'predictedDb'): string {
    return curvePath(preview.map((p) => ({ freq: p.freq, db: p[key] })));
  }

  $: measuredPoints = curve ? curve.points.map((p) => ({ freq: p.freq, db: p.db })) : [];
  // Svelte only re-runs a reactive statement when a variable it names changes,
  // not when a function it calls reads those variables — list them explicitly.
  $: targetOptions = (targetPreset, savedTargets, customTarget, currentTargetOptions());
  $: targetPath = curvePath(targetPoints(targetOptions));
  $: gridFreqs = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000];
  $: gridDbs = [-24, -18, -12, -6, 0, 6, 12, 18, 24];

  function bandTypeLabel(t: RoomBand['type']) {
    return t === 'LowShelf' ? 'LOW SHELF' : t === 'HighShelf' ? 'HIGH SHELF' : 'PEAKING';
  }
</script>

<div class="room-page">
  <header class="head">
    <h1>Room Correction</h1>
    <p class="sub">
      Compare a room measurement against a target curve and generate parametric EQ bands.
      Bands are fitted here and applied to the Parametric EQ page.
    </p>
  </header>

  {#if error}
    <div class="banner err">{error}</div>
  {/if}
  {#if notice}
    <div class="banner ok">{notice}</div>
  {/if}

  <div class="layout">
    <!-- LEFT: measurement + mic -->
    <aside class="side">
      <section class="card">
        <h2>Measure</h2>
        {#if inputs.length === 0}
          <p class="hint">No capture device found. Plug in the measurement microphone (the Pi sees it as a USB
            audio card) and refresh.</p>
        {:else}
          <label class="field">
            <span>Input device</span>
            <select bind:value={captureDevice}>
              {#each inputs as i (i.device)}
                <option value={i.device}>{i.name} ({i.device})</option>
              {/each}
            </select>
          </label>
        {/if}
        <div class="row">
          <button class="btn" on:click={loadInputs}>Refresh devices</button>
          <span class="hint">{inputs.length ? `${inputs.length} input${inputs.length === 1 ? '' : 's'}` : ''}</span>
        </div>

        <div class="row capture-row">
          <input class="text" placeholder="Measurement name (optional)" bind:value={captureName} />
        </div>
        <div class="row capture-row">
          <label class="num inline"><span>Start delay</span>
            <select bind:value={captureDelay}>
              <option value={5}>5 s</option>
              <option value={10}>10 s</option>
              <option value={20}>20 s</option>
            </select>
          </label>
          <label class="num inline"><span>Repeats</span>
            <input type="number" min="1" max="5" step="1" bind:value={captureAverages} />
          </label>
          <label class="num inline grow"><span>Mic calibration</span>
            <select bind:value={captureMicSerial}>
              <option value="">None</option>
              {#each mics as mic (mic.serial)}
                <option value={mic.serial}>{mic.serial}</option>
              {/each}
            </select>
          </label>
        </div>
        <div class="row">
          <button class="btn" on:click={runLevelCheck} disabled={capturing || checkingLevels || inputs.length === 0}
                  title="Play broadband noise and check the input level before measuring">
            {checkingLevels ? 'Checking…' : 'Check levels (SPL test)'}
          </button>
          <button class="btn primary" on:click={runCapture} disabled={capturing || inputs.length === 0}>
            {capturing ? (captureStep || 'Measuring…') : 'Play sweep & measure'}
          </button>
        </div>

        <div class="row">
          <button class="btn" on:click={toggleMeter} disabled={capturing || inputs.length === 0}
                  title="Live input level bars while pink noise plays">
            {meterRunning ? 'Stop meter' : 'Start meter'}
          </button>
          <span class="hint meter-state">{meterRunning ? 'metering…' : 'idle'}</span>
        </div>
        {#if meterError}<div class="banner err small">{meterError}</div>{/if}

        <div class="vu-wrap" class:idle={!meterRunning}>
          <div class="vu">
            <div class="vu-label">OUT</div>
            <div class="vu-bar-area">
              <div class="vu-bar out" style="height: {meterPct(meterOut)}%"></div>
            </div>
            <div class="vu-value">{meterOut <= METER_FLOOR ? '−∞' : meterOut.toFixed(1)}</div>
            <div class="vu-unit">dBFS</div>
          </div>
          <div class="vu">
            <div class="vu-label">IN</div>
            <div class="vu-bar-area">
              <div class="vu-bar in" class:hot={meterLevel > -3} style="height: {meterPct(meterLevel)}%"></div>
              <div class="vu-peak" style="bottom: {meterPct(meterPeakHold)}%"></div>
            </div>
            <div class="vu-value" class:hot={meterLevel > -3}>
              {meterLevel <= METER_FLOOR ? '−∞' : meterLevel.toFixed(1)}
            </div>
            <div class="vu-unit">dBFS</div>
          </div>
          <div class="vu-scale">
            <span>0</span><span>−10</span><span>−20</span><span>−30</span><span>−40</span><span>−50</span><span>−60</span>
          </div>
        </div>

        {#if levelError}<div class="banner err small">{levelError}</div>{/if}
        {#if levelResult}
          <div class="banner level {levelResult.verdict}">
            <strong>
              {levelResult.verdict === 'ok' ? 'Level OK' : levelResult.verdict === 'clipping' ? 'Clipping' : 'Too quiet'}
            </strong>
            — peak {levelResult.peakDb} dBFS · RMS {levelResult.rmsDb} dBFS · noise {levelResult.noiseFloorDb} dBFS
            · SNR {levelResult.snrDb} dB{#if levelResult.splEstimateDb !== undefined} · ≈ {levelResult.splEstimateDb} dB SPL{/if}
            <div class="advice">{levelResult.advice}</div>
          </div>
        {/if}
        <p class="hint">Waits {captureDelay} s (time to get back to the seat), then plays a 5.5 s sweep through the
          Pi's audio chain (so the loaded EQ is included) and records the microphone.
          {captureAverages > 1 ? `Repeats are power-averaged (${captureAverages}×).` : ''}</p>
      </section>

      <section class="card">
        <h2>Measurement</h2>
        <div class="row">
          <button class="btn" on:click={loadDemo}>Demo room</button>
          <span class="hint">synthetic curve — no microphone needed</span>
        </div>

        {#if measurements.length > 0}
          <h3>Saved</h3>
          <ul class="list">
            {#each measurements as m (m.id)}
              <li class:active={selectedId === m.id}>
                <input type="checkbox" class="check" checked={checkedIds.includes(m.id)}
                       on:change={() => toggleChecked(m.id)}
                       title="Select for multi-point averaging" aria-label={`Select ${m.name} for averaging`} />
                <button class="link" on:click={() => selectMeasurement(m.id)} title={m.name}>
                  <span class="name">{m.name}</span>
                  <span class="meta">{m.channel} · {m.points} pts</span>
                </button>
                <button class="icon danger" on:click={() => removeMeasurement(m.id, m.name)}
                        title="Delete measurement" aria-label="Delete measurement">✕</button>
              </li>
            {/each}
          </ul>
          {#if measurements.length >= 2}
            <div class="row mmm-row">
              <input class="text" placeholder="Averaged name (optional)" bind:value={mmmName} />
              <button class="btn" on:click={averageChecked} disabled={checkedIds.length < 2 || averaging}
                      title="Power-average the checked measurements (moving microphone method)">
                {averaging ? 'Averaging…' : `Average (MMM)${checkedIds.length ? ` · ${checkedIds.length}` : ''}`}
              </button>
            </div>
            <p class="hint">Multi-point (moving mic) averaging: check 2+ measurements and average them —
              magnitudes are power-averaged, so dips read like a listener moving around the seat.</p>
          {/if}
        {:else}
          <p class="hint">No saved measurements yet (capture comes with the microphone).</p>
        {/if}
      </section>

      <section class="card">
        <h2>Microphone calibration</h2>
        <p class="hint">Upload a calibration file for any measurement microphone — two columns of
          frequency (Hz) and dB, from miniDSP, Dayton, Behringer, REW or a mic's own download.</p>
        <div class="row">
          <input class="text" placeholder="Mic name / serial (optional)" bind:value={calLabel} />
        </div>
        <input
          bind:this={calInput}
          class="file"
          type="file"
          accept=".txt,.csv,.cal,text/plain"
          on:change={onCalFileChosen}
        />
        {#if calError}<div class="banner err small">{calError}</div>{/if}
        {#if calNotice}<div class="banner ok small">{calNotice}</div>{/if}

        {#if mics.length > 0}
          <ul class="list">
            {#each mics as mic (mic.serial)}
              <li>
                <span class="name">mic {mic.serial}</span>
                <span class="meta">{mic.points} pts{mic.sensFactorDb !== undefined ? ` · ${mic.sensFactorDb} dB` : ''}</span>
                <button class="icon danger" on:click={() => removeMic(mic.serial)}
                        title="Delete calibration" aria-label="Delete calibration">✕</button>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="card">
        <h2>Target &amp; fit</h2>
        <label class="field">
          <span>Target curve</span>
          <select bind:value={targetPreset}>
            {#each Object.entries(TARGET_PRESET_LABELS) as [id, label] (id)}
              <option value={id}>{label}</option>
            {/each}
            {#if savedTargets.length > 0}
              <optgroup label="Saved">
                {#each savedTargets as t (t.id)}
                  <option value={`saved:${t.id}`}>{t.name}</option>
                {/each}
              </optgroup>
            {/if}
          </select>
        </label>

        {#if targetPreset === 'custom'}
          <div class="custom-target">
            <label class="num"><span>Tilt dB/oct</span>
              <input type="number" step="0.1" min="-3" max="3" bind:value={customTarget.tiltDbPerOct} />
            </label>
            <label class="num"><span>Bass shelf dB</span>
              <input type="number" step="0.5" min="-12" max="12" bind:value={customTarget.bassShelfDb} />
            </label>
            <label class="num"><span>Shelf freq Hz</span>
              <input type="number" step="10" min="20" max="1000" bind:value={customTarget.bassShelfFreq} />
            </label>
            <label class="num"><span>Treble shelf dB</span>
              <input type="number" step="0.5" min="-12" max="12" bind:value={customTarget.trebleShelfDb} />
            </label>
            <label class="num"><span>Shelf freq Hz</span>
              <input type="number" step="500" min="1000" max="20000" bind:value={customTarget.trebleShelfFreq} />
            </label>
          </div>
        {/if}

        <div class="row target-actions">
          <input class="text" placeholder="Target name" bind:value={targetName} />
          <button class="btn" on:click={onSaveTarget}>Save target</button>
        </div>
        <div class="row target-actions">
          <input bind:this={targetFileInput} class="file" type="file" accept=".txt,text/plain" on:change={onTargetFileChosen} />
          <button class="btn" on:click={exportTarget}>Export .txt</button>
        </div>
        {#if targetError}<div class="banner err small">{targetError}</div>{/if}
        {#if targetNotice}<div class="banner ok small">{targetNotice}</div>{/if}

        {#if savedTargets.length > 0}
          <ul class="list">
            {#each savedTargets as t (t.id)}
              <li class:active={targetPreset === `saved:${t.id}`}>
                <button class="link" on:click={() => (targetPreset = `saved:${t.id}`)} title={t.name}>
                  <span class="name">{t.name}</span>
                </button>
                <button class="icon danger" on:click={() => removeSavedTarget(t.id, t.name)}
                        title="Delete target" aria-label="Delete target">✕</button>
              </li>
            {/each}
          </ul>
        {/if}
        <label class="field">
          <span>Correction mode</span>
          <select bind:value={fitMode}>
            <option value="balanced">Balanced — cut peaks, modest boosts</option>
            <option value="notchOnly">Notch only — cuts, never boost</option>
            <option value="gentle">Gentle — fewer, smaller bands</option>
          </select>
        </label>
        <div class="row">
          <button class="btn primary" on:click={runFit} disabled={!curve || fitting}>
            {fitting ? 'Fitting…' : 'Fit correction'}
          </button>
        </div>
        <p class="hint">
          {#if fitMode === 'notchOnly'}
            Cuts only · up to 10 bands · cut ≤ −12 dB · narrow nulls left alone.
          {:else if fitMode === 'gentle'}
            Up to 6 bands · boost ≤ +3 dB · cut ≤ −8 dB · tolerance 1 dB.
          {:else}
            Range 20–300 Hz · up to 10 bands · boost ≤ +6 dB · cut ≤ −12 dB · narrow nulls left alone.
          {/if}
        </p>

        {#if fit}
          <h3>Result</h3>
          {#if fit.bands.length === 0}
            <p class="hint">No bands needed — the curve already matches the target.</p>
          {:else}
            <table class="bands">
              <thead><tr><th>Type</th><th>Freq</th><th>Gain</th><th>Q</th></tr></thead>
              <tbody>
                {#each fit.bands as b}
                  <tr>
                    <td>{bandTypeLabel(b.type)}</td>
                    <td>{b.freqHz} Hz</td>
                    <td class:neg={b.gainDb < 0} class:pos={b.gainDb > 0}>{b.gainDb > 0 ? '+' : ''}{b.gainDb} dB</td>
                    <td>{b.q}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
            <div class="row">
              <button class="btn primary" on:click={applyToEq} disabled={applying}>
                {applying ? 'Applying…' : 'Apply to EQ'}
              </button>
            </div>
            <p class="hint">Saves this as the <strong>room-correction</strong> preset and loads it on the Parametric EQ page
              (preamp is calculated automatically).</p>
          {/if}
        {/if}
      </section>
    </aside>

    <!-- RIGHT: chart -->
    <section class="card chart-card">
      <h2>{curve ? curve.name : 'No measurement'}</h2>
      <svg viewBox="0 0 {W} {H}" class="chart" role="img" aria-label="Frequency response chart">
        <!-- grid -->
        {#each gridFreqs as f}
          <line x1={x(f)} y1="12" x2={x(f)} y2={H - 20} class="vline" class:major={f === 100 || f === 1000 || f === 10000} />
          <text x={x(f)} y={H - 6} class="axis" text-anchor="middle">
            {f >= 1000 ? `${f / 1000}k` : f}
          </text>
        {/each}
        {#each gridDbs as db}
          <line x1="44" y1={y(db)} x2={W - 12} y2={y(db)} class="hline" class:zero={db === 0} />
          {#if db % 12 === 0}
            <text x="38" y={y(db) + 3} class="axis" text-anchor="end">{db > 0 ? `+${db}` : db}</text>
          {/if}
        {/each}

        {#if curve}
          <path d={targetPath} class="line target" />
          <path d={curvePath(measuredPoints)} class="line measured" />
        {/if}
        {#if fit}
          <path d={previewPath(fit.preview, 'predictedDb')} class="line predicted" />
        {/if}
      </svg>
      <div class="legend">
        {#if curve}
          <span class="key"><i class="sw measured"></i>Measured</span>
        {/if}
        {#if curve}
          <span class="key"><i class="sw target"></i>Target</span>
        {/if}
        {#if fit}
          <span class="key"><i class="sw predicted"></i>Predicted after fit</span>
        {/if}
      </div>
    </section>
  </div>
</div>

<style>
  .room-page {
    padding: 20px 24px 40px;
    max-width: 1280px;
    color: var(--ui-text);
    font-size: 13px;
  }
  .head h1 {
    margin: 0 0 4px;
    font-size: 1.35rem;
    font-weight: 600;
  }
  .head .sub {
    margin: 0 0 16px;
    color: var(--ui-text-muted);
    max-width: 70ch;
  }
  .layout {
    display: grid;
    grid-template-columns: minmax(320px, 380px) minmax(0, 1fr);
    gap: 16px;
    align-items: start;
  }
  @media (max-width: 900px) {
    .layout { grid-template-columns: 1fr; }
  }
  .side {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .card {
    background: var(--ui-panel);
    border: 1px solid var(--ui-border);
    border-radius: 8px;
    padding: 12px 14px;
  }
  .card h2 {
    margin: 0 0 8px;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--ui-text-muted);
  }
  .card h3 {
    margin: 12px 0 6px;
    font-size: 0.68rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--ui-text-dim);
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .hint {
    color: var(--ui-text-dim);
    font-size: 11px;
    line-height: 1.45;
    margin: 6px 0 0;
  }
  .btn {
    background: var(--ui-panel-2);
    border: 1px solid var(--ui-border);
    color: var(--ui-text);
    border-radius: 6px;
    padding: 6px 12px;
    cursor: pointer;
    font: inherit;
  }
  .btn:hover:not(:disabled) { border-color: var(--ui-text-dim); }
  .btn.primary {
    background: var(--teal);
    border-color: transparent;
    color: #06201c;
    font-weight: 600;
  }
  .btn:disabled { opacity: 0.5; cursor: default; }
  .custom-target {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 6px 8px;
    margin-bottom: 8px;
  }
  .num {
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 10px;
    color: var(--ui-text-muted);
  }
  .num input, .text {
    background: var(--ui-bg);
    color: var(--ui-text);
    border: 1px solid var(--ui-border);
    border-radius: 5px;
    padding: 4px 6px;
    font: inherit;
    font-size: 12px;
    width: 100%;
    box-sizing: border-box;
  }
  .target-actions { margin-top: 6px; }
  .mmm-row { margin-top: 8px; }
  .capture-row { margin-top: 6px; }
  .num.inline { flex-direction: row; align-items: center; gap: 6px; }
  .num.inline input, .num.inline select { width: auto; }
  .num.grow { flex: 1; }
  .num.grow select { flex: 1; }
  .mmm-row .text { flex: 1; min-width: 90px; }
  .check { accent-color: var(--teal); flex: none; cursor: pointer; }
  .target-actions .text { flex: 1; min-width: 100px; }
  .file {
    margin: 6px 0 0;
    font-size: 11px;
    color: var(--ui-text-muted);
    max-width: 100%;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 10px;
  }
  .field span { font-size: 11px; color: var(--ui-text-muted); }
  .field select {
    background: var(--ui-bg);
    color: var(--ui-text);
    border: 1px solid var(--ui-border);
    border-radius: 6px;
    padding: 6px;
    font: inherit;
  }
  .list {
    list-style: none;
    margin: 8px 0 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .list li {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 6px;
    background: rgba(255, 255, 255, 0.03);
  }
  .list li.active { background: rgba(0, 212, 184, 0.12); }
  .list .link {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    background: none;
    border: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
    padding: 0;
    text-align: left;
    min-width: 0;
  }
  .list .name { font-size: 12px; }
  .list .meta { font-size: 10px; color: var(--ui-text-dim); }
  .icon {
    background: none;
    border: none;
    color: var(--ui-text-dim);
    cursor: pointer;
    padding: 2px 4px;
    font-size: 12px;
    flex: none;
  }
  .icon.danger:hover { color: #ff7b72; }
  .banner {
    border-radius: 6px;
    padding: 7px 10px;
    margin-bottom: 10px;
    font-size: 12px;
  }
  .banner.small { margin: 6px 0 0; font-size: 11px; }
  .banner.err { background: rgba(255, 90, 80, 0.14); color: #ffb4ae; }
  .banner.ok { background: rgba(0, 212, 184, 0.12); color: #b8f5ec; }
  .banner.level { margin-top: 8px; line-height: 1.5; }
  .banner.level.ok { background: rgba(0, 212, 184, 0.12); color: #b8f5ec; }
  .banner.level.quiet { background: rgba(240, 168, 0, 0.14); color: #ffd88a; }
  .banner.level.clipping { background: rgba(255, 90, 80, 0.16); color: #ffb4ae; }
  .banner.level .advice { color: var(--ui-text-muted); font-size: 11px; margin-top: 2px; }

  .meter-state { margin: 0; }
  .vu-wrap.idle { opacity: 0.45; }
  .vu-wrap {
    display: flex;
    gap: 10px;
    align-items: stretch;
    margin-top: 8px;
    padding: 8px;
    background: var(--ui-bg);
    border: 1px solid var(--ui-border);
    border-radius: 6px;
  }
  .vu {
    display: flex;
    flex-direction: column;
    align-items: center;
    flex: 1;
    min-width: 46px;
  }
  .vu-label {
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 0.08em;
    color: var(--ui-text-muted);
    margin-bottom: 4px;
  }
  .vu-bar-area {
    position: relative;
    width: 18px;
    height: 150px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid var(--ui-border);
    border-radius: 3px;
    overflow: hidden;
  }
  .vu-bar {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    transition: height 90ms linear;
    background: linear-gradient(to top, #3ddc97 0%, #3ddc97 70%, #f0c000 85%, #ff5c50 100%);
  }
  .vu-bar.out { background: #8ea3b8; }
  .vu-bar.in.hot { background: #ff5c50; }
  .vu-peak {
    position: absolute;
    left: 0;
    right: 0;
    height: 2px;
    background: #ff5c50;
    transition: bottom 90ms linear;
  }
  .vu-value {
    margin-top: 4px;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--ui-text);
  }
  .vu-value.hot { color: #ff8a80; font-weight: 700; }
  .vu-unit { font-size: 9px; color: var(--ui-text-dim); }
  .vu-scale {
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    font-size: 8px;
    color: var(--ui-text-dim);
    padding-top: 18px;
    padding-bottom: 16px;
  }
  .bands {
    width: 100%;
    border-collapse: collapse;
    font-size: 11px;
    margin-top: 4px;
  }
  .bands th {
    text-align: left;
    font-weight: 600;
    color: var(--ui-text-dim);
    padding: 3px 4px;
    border-bottom: 1px solid var(--ui-border);
  }
  .bands td { padding: 3px 4px; border-bottom: 1px solid rgba(255, 255, 255, 0.04); }
  .bands td.neg { color: #8ecbff; }
  .bands td.pos { color: var(--lime); }
  .chart-card { min-height: 320px; }
  .chart {
    width: 100%;
    height: auto;
    display: block;
    background: var(--ui-bg);
    border-radius: 6px;
  }
  .vline { stroke: var(--grid-line); }
  .vline.major { stroke: var(--grid-line-major); }
  .hline { stroke: var(--grid-line); }
  .hline.zero { stroke: var(--zero-line); }
  .axis {
    fill: var(--ui-text-dim);
    font-size: 9px;
  }
  .line { fill: none; stroke-width: 1.8; stroke-linejoin: round; stroke-linecap: round; }
  .line.measured { stroke: #9aa7b8; }
  .line.target { stroke: var(--amber); stroke-dasharray: 5 4; }
  .line.predicted { stroke: var(--teal); }
  .legend {
    display: flex;
    gap: 14px;
    margin-top: 8px;
    font-size: 11px;
    color: var(--ui-text-muted);
  }
  .key { display: inline-flex; align-items: center; gap: 5px; }
  .sw { display: inline-block; width: 14px; height: 3px; border-radius: 2px; }
  .sw.measured { background: #9aa7b8; }
  .sw.target { background: var(--amber); }
  .sw.predicted { background: var(--teal); }
</style>
