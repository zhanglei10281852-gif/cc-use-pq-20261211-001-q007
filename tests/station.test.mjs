import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { writeHandoverBench, HANDOVER_EPOCH } from '../samples/handover-bench.mjs';
import { adc, begin, boot, calibration as benchCalibration, end, EPOCH, frame, kind } from '../samples/bench.mjs';
import {
  confirmHandover, ingestSource, registerHandover, verifyStation
} from '../station/station-workflow.mjs';
import { stationCoverage } from '../station/coverage.mjs';
import { stationExplain, stationReport, stationWitness } from '../station/station-views.mjs';
import { lastStationCheckpoint, stationHistory } from '../station/station-checkpoints.mjs';
import { sha256 } from '../wire/frame.mjs';

const cliFile = resolve('bin/station-trace.mjs');
const us = value => String(HANDOVER_EPOCH + BigInt(value));

function workstation(t) {
  const folder = mkdtempSync(join(tmpdir(), 'station-takeover-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const inputs = writeHandoverBench(folder);
  return { folder, inputs, station: join(folder, 'takeover.station') };
}

function cli(...args) {
  return spawnSync(process.execPath, [cliFile, ...args], { encoding: 'utf8' });
}

function ingest(job) {
  ingestSource({
    stationPath: job.station, sourceId: 'old',
    capturePath: job.inputs.oldCapturePath, calibrationPath: job.inputs.oldCalibrationPath
  });
  ingestSource({
    stationPath: job.station, sourceId: 'new',
    capturePath: job.inputs.newCapturePath, calibrationPath: job.inputs.newCalibrationPath
  });
}

function registerScenario(job) {
  // Old confirmed responsibility, extended past the parallel cycle 5.
  registerHandover({
    stationPath: job.station, sourceId: 'old',
    startUtc: us(0), endUtc: us(450000), confirmed: true
  });
  // New responsibility starts between cycle 4 and cycle 5; pending at first.
  return registerHandover({
    stationPath: job.station, sourceId: 'new',
    startUtc: us(315000), endUtc: null, confirmed: false
  });
}

test('both devices keep independent cases, calibrations and the same boot:cycle keys', t => {
  const job = workstation(t);
  ingest(job);
  const report = stationReport(job.station);
  assert.deepEqual(report.sources.map(source => [source.id, source.device, source.bootCount]), [
    ['old', 730, 1],
    ['new', 940, 1]
  ]);
  assert.equal(report.sources[0].cycleCounts[0].boot, 21);
  assert.equal(report.sources[1].cycleCounts[0].boot, 21);
  assert.notEqual(report.sources[0].calibrationSha256, report.sources[1].calibrationSha256);
  assert.notEqual(report.sources[0].capture.sha256, report.sources[1].capture.sha256);
});

test('pending handover keeps every new-device window traceable but never official', t => {
  const job = workstation(t);
  ingest(job);
  registerScenario(job);
  const coverage = stationCoverage(job.station);
  assert.deepEqual(coverage.handovers.map(h => h.status), ['confirmed', 'pending']);
  assert.deepEqual(coverage.windows.official.map(w => w.source + ':' + w.key),
    ['old:21:1', 'old:21:2', 'old:21:4', 'old:21:5']);
  const pendingNew = coverage.windows.trial.filter(w => w.source === 'new')
    .map(w => w.key + ':' + w.reason);
  assert.ok(pendingNew.some(entry => entry.startsWith('21:5:handover-unconfirmed')));
  assert.ok(pendingNew.every(entry => entry.endsWith('handover-unconfirmed') ||
    entry.endsWith('no-registered-period')));
});

test('confirmation turns the registered takeover period into official new-device coverage', t => {
  const job = workstation(t);
  ingest(job);
  const pending = registerScenario(job);
  confirmHandover({ stationPath: job.station, handoverId: pending.handover.id });
  const coverage = stationCoverage(job.station);
  assert.deepEqual(coverage.windows.official.map(w => w.source + ':' + w.key),
    ['old:21:1', 'old:21:2', 'old:21:4', 'new:21:6']);
  const conflicted = coverage.windows.excluded
    .filter(w => w.reason === 'conflicting-official-claim')
    .map(w => w.source + ':' + w.key);
  assert.deepEqual(conflicted.sort(), ['new:21:5', 'old:21:5']);
  assert.equal(coverage.conflicts.length, 1);
  assert.deepEqual(coverage.conflicts[0].sources.map(s => s.source + ':' + s.key),
    ['old:21:5', 'new:21:5']);
  // Both original captures and byte offsets stay attached to the conflict.
  for (const source of coverage.conflicts[0].sources) {
    assert.match(source.captureSha256, /^[0-9a-f]{64}$/);
    assert.ok(Number.isSafeInteger(source.beginOffset));
  }
});

test('a window crossing a handover boundary is never counted as full coverage', t => {
  const job = workstation(t);
  ingest(job);
  registerHandover({
    stationPath: job.station, sourceId: 'old',
    startUtc: us(0), endUtc: us(412000), confirmed: true
  });
  const coverage = stationCoverage(job.station);
  const straddle = coverage.windows.trial.find(w => w.source === 'old' && w.key === '21:5');
  assert.equal(straddle.reason, 'boundary-straddle');
  // The conservative interval reaches past the nominal boundary on both sides.
  assert.ok(BigInt(straddle.interval.startUtc) < BigInt(us(412000)));
  assert.ok(BigInt(straddle.interval.endUtc) > BigInt(us(412000)));
  assert.ok(!coverage.windows.official.some(w => w.source === 'old' && w.key === '21:5'));
});

test('rejected readings leave an honest gap even inside a confirmed period', t => {
  const job = workstation(t);
  ingest(job);
  registerHandover({
    stationPath: job.station, sourceId: 'old',
    startUtc: us(0), endUtc: null, confirmed: true
  });
  const coverage = stationCoverage(job.station);
  const rejected = coverage.windows.excluded.find(w => w.source === 'old' && w.key === '21:3');
  assert.equal(rejected.reason, 'reading-rejected:saturated');
  const gap = coverage.gaps.find(g =>
    BigInt(g.startUtc) <= BigInt(us(210000)) && BigInt(g.endUtc) >= BigInt(us(213000)));
  assert.ok(gap, 'the rejected window must break the station coverage table');
});

test('the timeline is broken into official, trial and uncovered stretches', t => {
  const job = workstation(t);
  ingest(job);
  // Old responsibility covers only the early windows; the new unit is not yet
  // responsible anywhere, so its early parallel windows sit outside every
  // confirmed period and remain traceable trial observations.
  registerHandover({
    stationPath: job.station, sourceId: 'old',
    startUtc: us(0), endUtc: us(300000), confirmed: true
  });
  const pending = registerHandover({
    stationPath: job.station, sourceId: 'new',
    startUtc: us(500000), endUtc: null, confirmed: false
  });
  confirmHandover({ stationPath: job.station, handoverId: pending.handover.id });
  const coverage = stationCoverage(job.station);
  const statuses = new Set(coverage.segments.map(segment => segment.status));
  for (const status of ['official', 'gap', 'trial']) {
    assert.ok(statuses.has(status), 'expected a ' + status + ' stretch');
  }
  const trialStretch = coverage.segments.find(segment => segment.status === 'trial');
  assert.ok(trialStretch.evidenceKeys.length >= 1);
  for (let i = 1; i < coverage.segments.length; i++) {
    assert.equal(coverage.segments[i - 1].endUtc, coverage.segments[i].startUtc);
  }
  assert.ok(coverage.gaps.length >= 1);
});

test('an old work-order boot:cycle key resolves to every owning device and its bytes', t => {
  const job = workstation(t);
  ingest(job);
  registerScenario(job);
  const both = stationExplain(job.station, '21:5');
  assert.equal(both.ambiguous, true);
  assert.deepEqual(both.matches.map(m => m.source).sort(), ['new', 'old']);
  for (const match of both.matches) {
    assert.match(match.captureSha256, /^[0-9a-f]{64}$/);
    assert.equal(match.explain.summary.key, '21:5');
  }
  const onlyOld = stationExplain(job.station, '21:5', { sourceId: 'old' });
  assert.equal(onlyOld.ambiguous, false);
  assert.equal(onlyOld.matches[0].stationKey, 'old/21:5');
  const witness = stationWitness(job.station, '21:5', job.inputs.oldCapturePath,
    { sourceId: 'old' });
  assert.equal(witness.device, 730);
  assert.equal(witness.witness.points.length, 5);
  assert.throws(() => stationWitness(job.station, '21:5', job.inputs.oldCapturePath),
    /pass --source/);
});

test('registry entries are append-only and only pending entries may be confirmed', t => {
  const job = workstation(t);
  ingest(job);
  registerScenario(job);
  assert.throws(() => confirmHandover({
    stationPath: job.station, handoverId: 1
  }), /already confirmed/);
  confirmHandover({ stationPath: job.station, handoverId: 2 });
  const generations = [...stationHistory(job.station)];
  const earlier = generations.find(entry =>
    entry.body.handovers.some(handover => handover.id === 2 && handover.status === 'pending'));
  assert.ok(earlier, 'a prior generation must still show the pending handover');
  const latest = lastStationCheckpoint(job.station);
  assert.equal(latest.body.handovers[1].status, 'confirmed');
  // The confirmed entry kept every other field byte-for-byte stable.
  const pendingView = earlier.body.handovers.find(handover => handover.id === 2);
  const confirmedView = { ...latest.body.handovers[1] };
  delete pendingView.status;
  delete confirmedView.status;
  assert.deepEqual(pendingView, confirmedView);
});

test('overlapping periods of the same device are rejected at commit time', t => {
  const job = workstation(t);
  ingest(job);
  registerHandover({
    stationPath: job.station, sourceId: 'old',
    startUtc: us(0), endUtc: us(200000), confirmed: true
  });
  assert.throws(() => registerHandover({
    stationPath: job.station, sourceId: 'old',
    startUtc: us(100000), endUtc: us(300000), confirmed: true
  }), /overlap/);
});

test('station verify replays every source and a tampered station envelope fails closed', t => {
  const job = workstation(t);
  ingest(job);
  registerScenario(job);
  const result = verifyStation({ stationPath: job.station });
  assert.equal(result.verified, true);
  assert.equal(result.checks.length, 2);
  const full = verifyStation({
    stationPath: job.station, sourceId: 'old',
    capturePath: job.inputs.oldCapturePath, calibrationPath: job.inputs.oldCalibrationPath
  });
  assert.equal(full.checks[0].verified, true);

  const path = join(job.station, 'station-0003.json');
  const document = JSON.parse(readFileSync(path));
  document.body.handovers[0].device = 4242;
  document.hash = sha256(JSON.stringify(document.body));
  writeFileSync(path, JSON.stringify(document));
  assert.throws(() => stationCoverage(job.station), /invalid|chain disagrees/);
  assert.throws(() => verifyStation({ stationPath: job.station }), /invalid|chain disagrees/);
});

test('a source case cannot silently advance past its station checkpoint', t => {
  const job = workstation(t);
  ingest(job);
  registerScenario(job);
  // Re-ingesting the identical, already-complete capture does not advance it.
  const again = ingestSource({
    stationPath: job.station, sourceId: 'old',
    capturePath: job.inputs.oldCapturePath, calibrationPath: job.inputs.oldCalibrationPath
  });
  assert.equal(again.source.scan.complete, true);
  // Swapping a capture for same-length different bytes is blocked by identity.
  const original = readFileSync(job.inputs.oldCapturePath);
  const modified = Buffer.from(original);
  modified[10] ^= 1;
  writeFileSync(job.inputs.oldCapturePath, modified);
  assert.throws(() => ingestSource({
    stationPath: job.station, sourceId: 'old',
    capturePath: job.inputs.oldCapturePath, calibrationPath: job.inputs.oldCalibrationPath
  }), /immutable case inputs/);
});

test('a window still open at the committed cursor is excluded, never official', t => {
  const job = workstation(t);
  // BOOT, SYNC, BEGIN and the dark ADC leave cycle 1 open in the source case.
  ingestSource({
    stationPath: join(job.folder, 'partial.station'), sourceId: 'old',
    capturePath: job.inputs.oldCapturePath, calibrationPath: job.inputs.oldCalibrationPath,
    limit: 4
  });
  const coverage = stationCoverage(join(job.folder, 'partial.station'));
  assert.deepEqual(coverage.windows.official, []);
  assert.deepEqual(coverage.windows.trial, []);
  assert.equal(coverage.windows.excluded[0].reason, 'window-open');
  assert.equal(coverage.windows.excluded[0].status, 'open');
});

test('a usable window without a UTC anchor stays traceable trial, never official', t => {
  const job = workstation(t);
  const options = { boot: 5 };
  const frames = [
    frame(kind.boot, 1, 0, boot(), options),
    frame(kind.begin, 2, 10, begin(11), options),
    frame(kind.adc, 3, 11, adc(11, 0, [10, 10, 10]), options),
    frame(kind.adc, 4, 12, adc(11, 1, [30, 15, 35]), options),
    frame(kind.adc, 5, 13, adc(11, 2, [30, 15, 35]), options),
    frame(kind.seal, 6, 14, end(11), options)
  ];
  const capturePath = join(job.folder, 'unanchored.capture');
  const calibrationPath = join(job.folder, 'unanchored.json');
  writeFileSync(capturePath, Buffer.concat(frames));
  writeFileSync(calibrationPath, JSON.stringify(benchCalibration()));
  const station = join(job.folder, 'unanchored.station');
  ingestSource({ stationPath: station, sourceId: 'dev', capturePath, calibrationPath });
  registerHandover({
    stationPath: station, sourceId: 'dev',
    startUtc: String(EPOCH), endUtc: null, confirmed: true
  });
  const coverage = stationCoverage(station);
  assert.deepEqual(coverage.windows.official, []);
  assert.equal(coverage.windows.trial[0].reason, 'timing-unbounded');
  assert.equal(coverage.windows.trial[0].timing, 'unbounded');
});

test('CLI rejects unsafe station selectors and unknown sources', t => {
  const job = workstation(t);
  ingest(job);
  const invalid = [
    ['handover-register', '--station', job.station, '--source', 'old', '--start', '12.5'],
    ['handover-register', '--station', job.station, '--source', 'ghost', '--start', us(0)],
    ['coverage', '--station', job.station, '--generation', '99'],
    ['station-ingest', '--station', job.station, '--source', 'BAD ID',
      '--capture', job.inputs.oldCapturePath, '--calibration', job.inputs.oldCalibrationPath]
  ];
  for (const args of invalid) {
    const result = cli(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /^station-trace:/);
  }
});
