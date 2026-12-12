import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { adc, begin, boot, end, frame, kind, sync } from './bench.mjs';

// Both recorders power on with the same boot id and restart their sampling
// numbers together, which is exactly what makes an unqualified boot:cycle key
// ambiguous during parallel trial. They keep independent clocks and
// independent calibration lists, but observe the same UTC windows.
export const HANDOVER_BOOT = 21;
const BOARD = 2;
const FIRMWARE = 4;
const REVISION = 1;
const WINDOW_TICKS = 5;
const STEP_TICKS = 100;
const START_TICK = 10;
export const HANDOVER_EPOCH = 1_790_000_000_000_000n;

function deviceCalibration(device) {
  return {
    schema: 1,
    revisions: [{
      device,
      board: BOARD,
      firmwareMin: 3,
      firmwareMax: 7,
      revision: REVISION,
      maxResidual: 1.5,
      maxRepeatSpread: 4,
      maxDark: 30,
      channels: [
        { nm: 420, response: [1, 0], weight: 1, saturation: 4095 },
        { nm: 510, response: [0, 1], weight: 2, saturation: 4095 },
        { nm: 650, response: [1, 1], weight: 1, saturation: 4000 }
      ]
    }]
  };
}

// One window occupies five consecutive ticks and begins 100 ticks after the
// previous one. Sequence numbers advance globally across the capture, while
// the sampling cycle numbers restart at one for both recorders.
function windowAt(cycle, index, readings, options) {
  const firstTick = START_TICK + index * STEP_TICKS;
  const firstSeq = 2 + index * WINDOW_TICKS;
  return [
    frame(kind.begin, firstSeq, firstTick, begin(cycle, REVISION, 1000, 3, 2), options),
    frame(kind.adc, firstSeq + 1, firstTick + 1, adc(cycle, 0, [10, 10, 10]), options),
    frame(kind.adc, firstSeq + 2, firstTick + 2, adc(cycle, 1, readings), options),
    frame(kind.adc, firstSeq + 3, firstTick + 3, adc(cycle, 2, readings), options),
    frame(kind.seal, firstSeq + 4, firstTick + 4, end(cycle), options)
  ];
}

export function handoverTimeline(syncEpoch, count) {
  const windows = [];
  for (let index = 0; index < count; index++) {
    const startTick = START_TICK + index * STEP_TICKS;
    windows.push({
      index,
      startUtc: String(syncEpoch + BigInt(startTick) * 1000n),
      endUtc: String(syncEpoch + BigInt(startTick + 4) * 1000n)
    });
  }
  return windows;
}

function buildCapture({ device, syncEpoch, windows }) {
  const options = { boot: HANDOVER_BOOT };
  const frames = [
    frame(kind.boot, 0, 0, boot(device, BOARD, FIRMWARE), options),
    frame(kind.sync, 1, 1, sync(syncEpoch, 250), options)
  ];
  for (const [index, window] of windows.entries()) {
    // Both machines reuse the same sampling numbers from one.
    frames.push(...windowAt(index + 1, index, window.readings, options));
  }
  return Buffer.concat(frames);
}

// The bench mirrors a recorder swap with a parallel trial stretch. Both
// captures share boot 21 and cycles 1..N at the same UTC positions; each device
// owns a calibration list naming its own device number, so its clock,
// calibration and spectrum are judged independently.
export function writeHandoverBench(folder) {
  mkdirSync(folder, { recursive: true });
  const usable = [30, 15, 35];
  const oldWindows = [
    { readings: usable },                       // cycle 1 official for old
    { readings: usable },                       // cycle 2 official for old
    { readings: [3000, 4095, 4001] },           // cycle 3 rejected (saturated): gap
    { readings: usable },                       // cycle 4 official for old
    { readings: usable },                       // cycle 5 straddles old period end
    { readings: usable }                        // cycle 6 outside old responsibility
  ];
  const newWindows = [
    { readings: usable },                       // cycle 1 trial before new period
    { readings: usable },                       // cycle 2 trial before new period
    { readings: usable },                       // cycle 3 trial before new period
    { readings: usable },                       // cycle 4 first official for new unit
    { readings: usable },                       // cycle 5 dual claim while both overlap
    { readings: usable }                        // cycle 6 official for new
  ];
  const files = {
    oldCapturePath: join(folder, 'old-recorder.capture'),
    newCapturePath: join(folder, 'new-recorder.capture'),
    oldCalibrationPath: join(folder, 'old-calibration.json'),
    newCalibrationPath: join(folder, 'new-calibration.json')
  };
  writeFileSync(files.oldCapturePath, buildCapture({
    device: 730, syncEpoch: HANDOVER_EPOCH, windows: oldWindows
  }));
  writeFileSync(files.newCapturePath, buildCapture({
    device: 940, syncEpoch: HANDOVER_EPOCH, windows: newWindows
  }));
  writeFileSync(files.oldCalibrationPath, JSON.stringify(deviceCalibration(730)) + '\n');
  writeFileSync(files.newCalibrationPath, JSON.stringify(deviceCalibration(940)) + '\n');
  return {
    ...files,
    boot: HANDOVER_BOOT,
    epoch: String(HANDOVER_EPOCH),
    timeline: handoverTimeline(HANDOVER_EPOCH, oldWindows.length)
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3) {
    process.stderr.write('Provide one destination directory for the handover bench.\n');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(writeHandoverBench(process.argv[2])));
  }
}
