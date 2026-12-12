import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { scan, verify } from '../case/workflow.mjs';
import { history, lastCheckpoint } from '../case/checkpoints.mjs';
import {
  SOURCE_NAME, UTC_FLOOR, UTC_LIMIT, commitStationCheckpoint, lastStationCheckpoint,
  sourceCasePath
} from './station-checkpoints.mjs';

function requireStation(entry) {
  if (!entry) {
    throw new Error('station has no committed checkpoint; ingest a source first');
  }
  return entry;
}

function loadBody(entry) {
  return {
    sources: structuredClone(entry.body.sources),
    handovers: structuredClone(entry.body.handovers)
  };
}

function findSource(sources, sourceId) {
  const index = sources.findIndex(source => source.id === sourceId);
  if (index < 0) {
    throw new Error('station has no source ' + sourceId);
  }
  return index;
}

export function ingestSource({ stationPath, sourceId, capturePath, calibrationPath, limit }) {
  if (!SOURCE_NAME.test(sourceId)) {
    throw new Error('source id must use lowercase letters, digits, underscore or dash');
  }
  mkdirSync(join(stationPath, 'sources'), { recursive: true, mode: 0o700 });
  const casePath = sourceCasePath(stationPath, sourceId);
  const previous = lastStationCheckpoint(stationPath);
  const sources = previous ? structuredClone(previous.body.sources) : [];
  const existing = sources.find(source => source.id === sourceId);
  const scanSummary = scan({ capturePath, calibrationPath, casePath, limit });
  const entry = lastCheckpoint(casePath);
  const source = {
    id: sourceId,
    device: entry.body.state.device,
    caseGeneration: entry.body.generation,
    caseCheckpoint: entry.hash,
    capture: entry.body.identity.capture,
    calibrationSha256: entry.body.identity.calibrationSha256
  };
  if (existing) {
    if (existing.capture.sha256 !== source.capture.sha256 ||
      existing.capture.length !== source.capture.length ||
      existing.calibrationSha256 !== source.calibrationSha256 ||
      (existing.device !== null && source.device !== null && existing.device !== source.device)) {
      throw new Error('station source inputs are immutable; register a new source id');
    }
    Object.assign(existing, source);
  } else {
    sources.push(source);
  }
  const body = previous
    ? loadBody(previous)
    : { sources: [], handovers: [] };
  body.sources = sources;
  const committed = commitStationCheckpoint(stationPath, previous, body);
  return {
    generation: committed.body.generation,
    checkpoint: committed.hash,
    source: { ...source, scan: scanSummary }
  };
}

export function verifyStation({ stationPath, sourceId, capturePath, calibrationPath }) {
  const previous = requireStation(lastStationCheckpoint(stationPath));
  const sources = structuredClone(previous.body.sources);
  const checks = [];
  const selected = sourceId === undefined ? sources : sources.filter(source => source.id === sourceId);
  if (sourceId !== undefined && selected.length === 0) {
    throw new Error('station has no source ' + sourceId);
  }
  for (const source of selected) {
    const casePath = sourceCasePath(stationPath, source.id);
    if (capturePath === undefined || calibrationPath === undefined) {
      // Without the raw inputs the committed case chain still proves continuity,
      // envelopes and indexes; numeric witness verification needs the capture.
      let last = null;
      for (const entry of history(casePath)) {
        last = entry;
      }
      checks.push({ source: source.id, caseGeneration: last.body.generation, replay: true });
    } else {
      const result = verify({ capturePath, calibrationPath, casePath });
      checks.push({ source: source.id, ...result });
    }
  }
  // Re-reading the station chain fails closed on any tampered envelope.
  lastStationCheckpoint(stationPath, previous.body.generation);
  return { verified: true, checkpoint: previous.hash, generation: previous.body.generation, checks };
}

function parseUtc(value, option) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error('--' + option + ' must be decimal UTC microseconds');
  }
  const big = BigInt(value);
  if (big < UTC_FLOOR || big > UTC_LIMIT) {
    throw new Error('--' + option + ' is outside the accepted UTC range');
  }
  return value;
}

export function registerHandover({ stationPath, sourceId, startUtc, endUtc, confirmed }) {
  const previous = requireStation(lastStationCheckpoint(stationPath));
  const body = loadBody(previous);
  const index = findSource(body.sources, sourceId);
  const source = body.sources[index];
  if (source.device === null) {
    throw new Error('source ' + sourceId + ' has no observed BOOT identity; cannot register a handover');
  }
  const start = parseUtc(startUtc, 'start');
  const end = endUtc === null || endUtc === undefined ? null : parseUtc(endUtc, 'end');
  if (end !== null && BigInt(end) <= BigInt(start)) {
    throw new Error('handover end must be later than its start');
  }
  const handover = {
    id: body.handovers.length + 1,
    source: source.id,
    device: source.device,
    startUtc: start,
    endUtc: end,
    status: confirmed ? 'confirmed' : 'pending',
    registeredGeneration: previous.body.generation + 1
  };
  body.handovers.push(handover);
  const committed = commitStationCheckpoint(stationPath, previous, body);
  return { generation: committed.body.generation, checkpoint: committed.hash, handover };
}

export function confirmHandover({ stationPath, handoverId }) {
  if (!Number.isSafeInteger(handoverId) || handoverId < 1) {
    throw new Error('handover id must be a positive integer');
  }
  const previous = requireStation(lastStationCheckpoint(stationPath));
  const body = loadBody(previous);
  const handover = body.handovers.find(item => item.id === handoverId);
  if (!handover) {
    throw new Error('station has no handover ' + handoverId);
  }
  if (handover.status === 'confirmed') {
    throw new Error('handover ' + handoverId + ' is already confirmed');
  }
  handover.status = 'confirmed';
  const committed = commitStationCheckpoint(stationPath, previous, body);
  return {
    generation: committed.body.generation,
    checkpoint: committed.hash,
    handover: structuredClone(handover)
  };
}
