import { lastCheckpoint } from '../case/checkpoints.mjs';
import { explain, report } from '../case/views.mjs';
import { witnessCycle } from '../case/witness.mjs';
import { lastStationCheckpoint, sourceCasePath } from './station-checkpoints.mjs';

function requireStation(entry) {
  if (!entry) {
    throw new Error('station has no committed checkpoint; ingest a source first');
  }
  return entry;
}

function selectSources(entry, sourceId) {
  const sources = entry.body.sources;
  if (sourceId === undefined) {
    return sources;
  }
  const matches = sources.filter(source => source.id === sourceId);
  if (matches.length === 0) {
    throw new Error('station has no source ' + sourceId);
  }
  return matches;
}

export function stationReport(stationPath, generation) {
  const entry = requireStation(lastStationCheckpoint(stationPath, generation));
  return {
    schema: 1,
    checkpoint: entry.hash,
    generation: entry.body.generation,
    sources: entry.body.sources.map(source => {
      const caseEntry = lastCheckpoint(sourceCasePath(stationPath, source.id));
      const deviceReport = report(caseEntry);
      return {
        id: source.id,
        device: source.device,
        caseGeneration: source.caseGeneration,
        caseCheckpoint: source.caseCheckpoint,
        capture: source.capture,
        calibrationSha256: source.calibrationSha256,
        complete: deviceReport.complete,
        bytesExamined: deviceReport.bytesExamined,
        bootCount: deviceReport.boots.length,
        cycleCounts: deviceReport.boots.map(boot => ({ boot: boot.boot, cycles: boot.cycles }))
      };
    }),
    handovers: structuredClone(entry.body.handovers)
  };
}

// The old single-device work orders only know the decimal boot:cycle key. During
// parallel trial both machines reuse the same numbers, so the lookup returns
// every owning device together with its original capture and byte offsets.
export function stationExplain(stationPath, key, options = {}) {
  const entry = requireStation(lastStationCheckpoint(stationPath, options.generation));
  if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(key)) {
    throw new Error('--cycle must use the decimal boot:cycle key');
  }
  const sources = selectSources(entry, options.sourceId);
  const matches = [];
  for (const source of sources) {
    const caseEntry = lastCheckpoint(sourceCasePath(stationPath, source.id));
    let view;
    try {
      view = explain(caseEntry, key);
    } catch (err) {
      if (!/no cycle with that key/.test(err.message)) {
        throw err;
      }
      continue;
    }
    matches.push({
      source: source.id,
      device: source.device,
      caseGeneration: source.caseGeneration,
      caseCheckpoint: source.caseCheckpoint,
      captureSha256: source.capture.sha256,
      captureLength: source.capture.length,
      calibrationSha256: source.calibrationSha256,
      stationKey: source.id + '/' + key,
      explain: view
    });
  }
  if (matches.length === 0) {
    throw new Error('no source in the station holds cycle ' + key);
  }
  return {
    schema: 1,
    checkpoint: entry.hash,
    generation: entry.body.generation,
    key,
    ambiguous: matches.length > 1,
    matches
  };
}

export function stationWitness(stationPath, key, capturePath, options = {}) {
  const entry = requireStation(lastStationCheckpoint(stationPath, options.generation));
  const sources = selectSources(entry, options.sourceId);
  if (sources.length > 1) {
    throw new Error('cycle key is shared during parallel trial; pass --source to pick the device');
  }
  const [source] = sources;
  const caseEntry = lastCheckpoint(sourceCasePath(stationPath, source.id));
  const witness = witnessCycle(caseEntry, capturePath, key);
  return {
    schema: 1,
    stationCheckpoint: entry.hash,
    stationGeneration: entry.body.generation,
    source: source.id,
    device: source.device,
    stationKey: source.id + '/' + key,
    witness
  };
}
