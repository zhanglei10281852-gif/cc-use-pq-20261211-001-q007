import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readSync, readdirSync, unlinkSync, writeFileSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { sha256 } from '../wire/frame.mjs';
import { lastCheckpoint } from '../case/checkpoints.mjs';

export const STATION_SCHEMA = 1;
const MAX_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const MAX_GENERATIONS = 256;
const MAX_SOURCES = 64;
const MAX_HANDOVERS = 256;
const NAME = /^station-(\d{4})\.json$/;
const HASH = /^[0-9a-f]{64}$/;
export const SOURCE_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
export const UTC_LIMIT = 4102444800000000n;
export const UTC_FLOOR = 946684800000000n;

function checkWorkspace(path, create) {
  if (create) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
  }
  if (!lstatSync(path).isDirectory()) {
    throw new Error('station path must be a real directory');
  }
}

function filename(generation) {
  return 'station-' + String(generation).padStart(4, '0') + '.json';
}

function encode(body) {
  const hash = sha256(JSON.stringify(body));
  return { hash, body };
}

function validUtc(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return false;
  }
  const big = BigInt(value);
  return big >= UTC_FLOOR && big <= UTC_LIMIT;
}

function validIdentity(value) {
  return HASH.test(value?.capture?.sha256 ?? '') &&
    Number.isSafeInteger(value?.capture?.length) &&
    value.capture.length >= 0 &&
    HASH.test(value?.calibrationSha256 ?? '');
}

function assertDisjointPeriods(handovers, generation) {
  const byDevice = new Map();
  for (const handover of handovers) {
    const list = byDevice.get(handover.device) ?? [];
    const start = BigInt(handover.startUtc);
    const end = handover.endUtc === null ? null : BigInt(handover.endUtc);
    for (const other of list) {
      const otherEnd = other.endUtc === null ? null : BigInt(other.endUtc);
      const overlap = otherEnd === null || end === null ||
        (start < otherEnd && BigInt(other.startUtc) < end);
      if (overlap) {
        throw new Error('handover periods of device ' + handover.device +
          ' overlap at generation ' + generation);
      }
    }
    list.push(handover);
    byDevice.set(handover.device, list);
  }
}

function assertHandovers(handovers, generation) {
  if (!Array.isArray(handovers) || handovers.length > MAX_HANDOVERS) {
    throw new Error('station handover registry is invalid at generation ' + generation);
  }
  const seen = new Set();
  for (const [index, handover] of handovers.entries()) {
    if (!handover || handover.id !== index + 1 || seen.has(handover.id) ||
      !Number.isSafeInteger(handover.device) || handover.device < 1 ||
      !validUtc(handover.startUtc) ||
      !(handover.endUtc === null || validUtc(handover.endUtc)) ||
      (handover.endUtc !== null && BigInt(handover.endUtc) <= BigInt(handover.startUtc)) ||
      !['confirmed', 'pending'].includes(handover.status) ||
      !Number.isSafeInteger(handover.registeredGeneration) ||
      handover.registeredGeneration > generation) {
      throw new Error('station handover entry is invalid at generation ' + generation);
    }
    seen.add(handover.id);
  }
  assertDisjointPeriods(handovers, generation);
}

function assertSources(stationPath, sources, generation) {
  if (!Array.isArray(sources) || sources.length === 0 || sources.length > MAX_SOURCES) {
    throw new Error('station source list is invalid at generation ' + generation);
  }
  const ids = new Set();
  for (const source of sources) {
    if (!source || !SOURCE_NAME.test(source.id) || ids.has(source.id) ||
      !validIdentity(source) ||
      !(source.device === null ||
        (Number.isSafeInteger(source.device) && source.device >= 1)) ||
      !Number.isSafeInteger(source.caseGeneration) || source.caseGeneration < 1) {
      throw new Error('station source entry is invalid at generation ' + generation);
    }
    ids.add(source.id);
    const entry = lastCheckpoint(join(stationPath, 'sources', source.id));
    if (!entry || entry.body.generation !== source.caseGeneration ||
      entry.hash !== source.caseCheckpoint ||
      entry.body.identity.capture.sha256 !== source.capture.sha256 ||
      entry.body.identity.calibrationSha256 !== source.calibrationSha256) {
      throw new Error('station source checkpoint disagrees with its case evidence at generation ' +
        generation);
    }
    const observedDevice = entry.body.state.device;
    if (observedDevice !== source.device) {
      throw new Error('station source device identity disagrees with its recorder at generation ' +
        generation);
    }
  }
}

function assertEnvelope(stationPath, entry, generation) {
  const body = entry?.body;
  if (!body || !HASH.test(entry.hash) || encode(body).hash !== entry.hash ||
    body.schema !== STATION_SCHEMA || body.generation !== generation ||
    !Array.isArray(body.sources) || !Array.isArray(body.handovers)) {
    throw new Error('station checkpoint envelope is invalid at generation ' + generation);
  }
  assertSources(stationPath, body.sources, generation);
  assertHandovers(body.handovers, generation);
}

function assertLink(current, previous) {
  const body = current.body;
  if (!previous) {
    if (body.parent !== null) {
      throw new Error('first station checkpoint unexpectedly has a parent');
    }
    return;
  }
  if (body.parent !== previous.hash) {
    throw new Error('station checkpoint chain disagrees at generation ' + body.generation);
  }
  const priorSources = new Map(previous.body.sources.map(source => [source.id, source]));
  for (const source of body.sources) {
    const earlier = priorSources.get(source.id);
    if (!earlier) {
      continue;
    }
    if (earlier.capture.sha256 !== source.capture.sha256 ||
      earlier.capture.length !== source.capture.length ||
      earlier.calibrationSha256 !== source.calibrationSha256 ||
      source.caseGeneration < earlier.caseGeneration ||
      (source.device !== null && earlier.device !== null && source.device !== earlier.device)) {
      throw new Error('station source identity changed at generation ' + body.generation);
    }
    priorSources.delete(source.id);
  }
  const priorHandovers = new Map(previous.body.handovers.map(item => [item.id, item]));
  for (const handover of body.handovers) {
    const earlier = priorHandovers.get(handover.id);
    if (!earlier) {
      continue;
    }
    const mutable = earlier.status === 'pending' && handover.status === 'confirmed';
    const stable = { ...handover, status: earlier.status };
    const before = { ...earlier };
    delete before.status;
    delete stable.status;
    if (JSON.stringify(before) !== JSON.stringify(stable) ||
      (earlier.status === 'confirmed' && handover.status !== 'confirmed') ||
      (!mutable && earlier.status !== handover.status)) {
      throw new Error('committed handover registry was rewritten at generation ' + body.generation);
    }
    priorHandovers.delete(handover.id);
  }
  if (priorHandovers.size !== 0) {
    throw new Error('a registered handover disappeared at generation ' + body.generation);
  }
}

function syncDirectory(path) {
  if (process.platform === 'win32') {
    return;
  }
  const fd = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function* stationHistory(path) {
  checkWorkspace(path, false);
  const names = readdirSync(path)
    .filter(name => NAME.test(name))
    .map(name => Number(NAME.exec(name)[1]))
    .sort((a, b) => a - b);
  if (names.length > MAX_GENERATIONS) {
    throw new Error('station exceeds its checkpoint generation limit');
  }
  let previous = null;
  for (const [index, generation] of names.entries()) {
    if (generation !== index + 1) {
      throw new Error('missing station checkpoint generation ' + (index + 1));
    }
    const bytes = readStationFile(join(path, filename(generation)), MAX_CHECKPOINT_BYTES);
    const current = JSON.parse(bytes.toString('utf8'));
    assertEnvelope(path, current, generation);
    assertLink(current, previous);
    yield current;
    previous = current;
  }
}

export function readStationFile(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.size > BigInt(limit)) {
      throw new Error('expected a regular file within the input limit at ' + path);
    }
    const bytes = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < bytes.length) {
      const length = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (length === 0) {
        throw new Error('file shrank while being read at ' + path);
      }
      offset += length;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function lastStationCheckpoint(path, generation) {
  if (!existsSync(path)) {
    return null;
  }
  let latest = null;
  let selected = null;
  for (const entry of stationHistory(path)) {
    latest = entry;
    if (entry.body.generation === generation) {
      selected = entry;
    }
  }
  if (generation !== undefined && !selected) {
    throw new Error('requested station checkpoint generation is unavailable');
  }
  return selected ?? latest;
}

export function commitStationCheckpoint(path, previous, body) {
  checkWorkspace(path, true);
  const generation = (previous?.body.generation ?? 0) + 1;
  if (generation > MAX_GENERATIONS) {
    throw new Error('station exceeds its checkpoint generation limit');
  }
  const entry = encode({ ...body, schema: STATION_SCHEMA, generation, parent: previous?.hash ?? null });
  assertEnvelope(path, entry, generation);
  assertLink(entry, previous);
  const bytes = Buffer.from(JSON.stringify(entry) + '\n');
  if (bytes.length > MAX_CHECKPOINT_BYTES) {
    throw new Error('station checkpoint exceeds its storage limit');
  }

  const destination = join(path, filename(generation));
  const temporary = join(path, '.pending-' + randomUUID());
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      linkSync(temporary, destination);
    } catch (err) {
      if (err.code !== 'EEXIST') {
        throw err;
      }
      const installed = readStationFile(destination, MAX_CHECKPOINT_BYTES);
      if (!installed.equals(bytes)) {
        throw new Error('another writer committed a different station generation; reopen the station');
      }
    }
    syncDirectory(path);
  } finally {
    unlinkSync(temporary);
  }
  return entry;
}

export function sourceCasePath(stationPath, sourceId) {
  if (!SOURCE_NAME.test(sourceId)) {
    throw new Error('source id must use lowercase letters, digits, underscore or dash');
  }
  return join(stationPath, 'sources', sourceId);
}
