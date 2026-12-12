import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { writeBench } from '../samples/bench.mjs';
import { writeHandoverBench, HANDOVER_EPOCH } from '../samples/handover-bench.mjs';

const cli = resolve('bin/station-trace.mjs');
const folder = mkdtempSync(join(tmpdir(), 'station-acceptance-'));

function command(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

function args(casePath, inputs) {
  return ['--case', casePath, '--capture', inputs.capturePath, '--calibration', inputs.calibrationPath];
}

const us = offset => String(HANDOVER_EPOCH + BigInt(offset));

try {
  const inputs = writeBench(folder);
  const resumed = join(folder, 'resumed.case');
  const complete = join(folder, 'whole.case');
  const partialScan = command('scan', ...args(resumed, inputs), '--limit', '4');
  assert.equal(partialScan.complete, false);
  assert.equal(command('verify', ...args(resumed, inputs)).checkpoint, partialScan.checkpoint);
  const openReport = command('report', '--case', resumed);
  assert.equal(openReport.openWindow.key, '7:31');
  assert.equal(openReport.openWindow.passesObserved, 1);
  console.log('Partial report: ' + JSON.stringify(openReport));
  const partialWitness = command('witness', '--case', resumed, '--capture', inputs.capturePath, '--cycle', '7:31');
  assert.deepEqual(partialWitness.points.map(point => point.role), ['begin', 'dark']);

  const finalScan = command('scan', ...args(resumed, inputs));
  assert.equal(finalScan.complete, true);
  command('scan', ...args(complete, inputs));
  const finalReport = command('report', '--case', resumed);
  assert.deepEqual(finalReport, command('report', '--case', complete));
  assert.deepEqual(command('report', '--case', resumed, '--generation', '1'), openReport);
  assert.equal(command('verify', ...args(resumed, inputs)).checkpoint, finalScan.checkpoint);
  assert.deepEqual(finalReport.cycles.map(cycle => [cycle.key, cycle.status, cycle.reason]), [
    ['7:31', 'usable', 'sealed'],
    ['7:32', 'interrupted', 'discarded-bytes'],
    ['8:31', 'rejected', 'sealed']
  ]);
  assert.deepEqual(finalReport.cycles[0].value, { dissolvedProxy: 20, scatteringProxy: 5 });
  assert.equal(finalReport.cycles[0].durationTicks, 4);
  assert.deepEqual(finalReport.cycles[2].flags, ['saturated']);
  assert.equal(finalReport.telemetry.outcomes.retry, 1);
  assert.equal(finalReport.telemetry.discardedBytes, 36);
  assert.equal(finalReport.telemetry.unseenPackets, 1);

  const audit = command('audit', '--case', resumed);
  const damage = audit.events.find(event => event.type === 'discarded-bytes');
  assert.deepEqual(damage.candidates, { checksum: 1 });
  console.log('Discarded span: ' + JSON.stringify(damage));

  const forensic = command('witness', '--case', resumed, '--capture', inputs.capturePath, '--cycle', '7:31');
  assert.equal(forensic.points[2].source.packet.tick, 0);
  assert.equal(forensic.points[2].evidence.time.wraps, 1);
  assert.equal(forensic.anchorSources[0].packet.name, 'SYNC');
  console.log('Wrapped ADC: ' + JSON.stringify(forensic.points[2]));
  const rejected = command('explain', '--case', resumed, '--cycle', '8:31');
  assert.equal(rejected.evidence.estimate.value, null);
  console.log('Rejected evidence: ' + JSON.stringify(rejected.summary));

  const delta = command('compare', '--case', resumed, '--from', '1', '--to', '2');
  assert.equal(delta.coverage.fromOffset, openReport.bytesExamined);
  assert.equal(delta.coverage.toOffset, finalReport.bytesExamined);
  assert.equal(delta.resolvedCycles[0].previouslyOpen, true);
  assert.equal(delta.windowAfter, null);
  console.log('Generation delta: ' + JSON.stringify(delta));
  console.log('Final report: ' + JSON.stringify(finalReport));

  // --- Station takeover: two recorders sharing boot and sampling numbers ---
  const handover = writeHandoverBench(join(folder, 'handover'));
  const station = join(folder, 'takeover.station');
  const oldIngest = command('station-ingest', '--station', station, '--source', 'old',
    '--capture', handover.oldCapturePath, '--calibration', handover.oldCalibrationPath);
  const newIngest = command('station-ingest', '--station', station, '--source', 'new',
    '--capture', handover.newCapturePath, '--calibration', handover.newCalibrationPath);
  assert.equal(oldIngest.source.device, 730);
  assert.equal(newIngest.source.device, 940);
  assert.notEqual(oldIngest.source.capture.sha256, newIngest.source.capture.sha256);
  const stationSummary = command('station-report', '--station', station);
  assert.deepEqual(stationSummary.sources.map(source => source.cycleCounts[0].boot), [21, 21]);
  console.log('Station sources: ' + JSON.stringify(stationSummary.sources.map(s => [s.id, s.device])));

  // The old work-order key is ambiguous while both machines run in parallel.
  const ambiguous = command('station-explain', '--station', station, '--cycle', '21:5');
  assert.equal(ambiguous.ambiguous, true);
  assert.deepEqual(ambiguous.matches.map(match => match.source).sort(), ['new', 'old']);
  assert.notEqual(ambiguous.matches[0].captureSha256, ambiguous.matches[1].captureSha256);
  const oldKey = command('station-explain', '--station', station, '--cycle', '21:5', '--source', 'old');
  assert.equal(oldKey.matches[0].stationKey, 'old/21:5');
  const oldBytes = command('station-witness', '--station', station, '--source', 'old',
    '--capture', handover.oldCapturePath, '--cycle', '21:5');
  assert.equal(oldBytes.witness.points.map(point => point.role).join(','),
    'begin,dark,light-1,light-2,closure');

  // Old confirmed responsibility, and a new period registered while acceptance
  // is paused in the middle of the parallel trial (still pending).
  command('handover-register', '--station', station, '--source', 'old',
    '--start', us(0), '--end', us(450000), '--confirmed');
  command('handover-register', '--station', station, '--source', 'new', '--start', us(315000));
  const paused = command('coverage', '--station', station);
  assert.ok(paused.handovers.some(entry => entry.status === 'pending'));
  assert.ok(!paused.windows.official.some(window => window.source === 'new'));
  assert.ok(paused.windows.trial.some(window =>
    window.source === 'new' && window.reason === 'handover-unconfirmed'));
  console.log('Paused coverage official: ' +
    JSON.stringify(paused.windows.official.map(window => window.source + ':' + window.key)));

  // Resume: confirm the new takeover period, then re-run the coverage table.
  command('handover-confirm', '--station', station, '--handover', '2');
  const live = command('coverage', '--station', station);
  assert.deepEqual(live.windows.official.map(window => window.source + ':' + window.key),
    ['old:21:1', 'old:21:2', 'old:21:4', 'new:21:6']);
  // Cycle 5 straddles neither boundary but is claimed by both devices at once.
  assert.deepEqual(live.conflicts[0].sources.map(source => source.source + ':' + source.key),
    ['old:21:5', 'new:21:5']);
  assert.deepEqual(live.windows.excluded
    .filter(window => window.reason === 'conflicting-official-claim')
    .map(window => window.source + ':' + window.key).sort(),
  ['new:21:5', 'old:21:5']);
  // The rejected old cycle 3 stays excluded and breaks the coverage timeline.
  assert.ok(live.windows.excluded.some(window =>
    window.source === 'old' && window.key === '21:3' &&
    window.reason === 'reading-rejected:saturated'));
  assert.ok(live.gaps.length >= 1);
  for (let index = 1; index < live.segments.length; index++) {
    assert.equal(live.segments[index - 1].endUtc, live.segments[index].startUtc);
  }
  // A boundary cut inside a window keeps the window traceable but not official.
  assert.ok(live.windows.trial.every(window => window.captureSha256));
  console.log('Live conflicts: ' + JSON.stringify(live.conflicts));
  console.log('Coverage gaps: ' + JSON.stringify(live.gaps.map(gap => gap.reason)));

  // The original single-device cases and the station chain still replay.
  const verified = command('station-verify', '--station', station);
  assert.equal(verified.verified, true);
  assert.equal(verified.checks.length, 2);
  const replayed = command('station-verify', '--station', station, '--source', 'new',
    '--capture', handover.newCapturePath, '--calibration', handover.newCalibrationPath);
  assert.equal(replayed.checks[0].verified, true);
} finally {
  rmSync(folder, { recursive: true, force: true });
}
