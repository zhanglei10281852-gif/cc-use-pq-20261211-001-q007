#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { scan, verify } from '../case/workflow.mjs';
import { lastCheckpoint } from '../case/checkpoints.mjs';
import { audit, explain, report } from '../case/views.mjs';
import { witnessCycle } from '../case/witness.mjs';
import { compare } from '../case/compare.mjs';
import {
  confirmHandover, ingestSource, registerHandover, verifyStation
} from '../station/station-workflow.mjs';
import { stationCoverage } from '../station/coverage.mjs';
import { stationExplain, stationReport, stationWitness } from '../station/station-views.mjs';

const help = [
  'station-trace scan --capture <file> --calibration <file> --case <directory> [--limit <events>]',
  'station-trace verify --capture <file> --calibration <file> --case <directory>',
  'station-trace report --case <directory> [--generation <number>]',
  'station-trace explain --case <directory> --cycle <boot>:<cycle> [--generation <number>]',
  'station-trace witness --case <directory> --capture <file> --cycle <boot>:<cycle> [--generation <number>]',
  'station-trace compare --case <directory> --from <generation> --to <generation>',
  'station-trace audit --case <directory> [--offset <bytes>] [--limit <events>] [--generation <number>]',
  '',
  'Station takeover (parallel trial of two recorders):',
  'station-trace station-ingest --station <directory> --source <id> --capture <file> --calibration <file> [--limit <events>]',
  'station-trace station-verify --station <directory> [--source <id>] [--capture <file> --calibration <file>]',
  'station-trace station-report --station <directory> [--generation <number>]',
  'station-trace handover-register --station <directory> --source <id> --start <utc-us> [--end <utc-us>] [--confirmed]',
  'station-trace handover-confirm --station <directory> --handover <id>',
  'station-trace coverage --station <directory> [--generation <number>]',
  'station-trace station-explain --station <directory> --cycle <boot>:<cycle> [--source <id>] [--generation <number>]',
  'station-trace station-witness --station <directory> --source <id> --capture <file> --cycle <boot>:<cycle> [--generation <number>]'
].join('\n');

const actions = {
  scan: { required: ['case', 'capture', 'calibration'], optional: ['limit'] },
  verify: { required: ['case', 'capture', 'calibration'], optional: [] },
  report: { required: ['case'], optional: ['generation'] },
  explain: { required: ['case', 'cycle'], optional: ['generation'] },
  witness: { required: ['case', 'cycle', 'capture'], optional: ['generation'] },
  compare: { required: ['case', 'from', 'to'], optional: [] },
  audit: { required: ['case'], optional: ['offset', 'limit', 'generation'] },
  'station-ingest': {
    required: ['station', 'source', 'capture', 'calibration'], optional: ['limit']
  },
  'station-verify': { required: ['station'], optional: ['source', 'capture', 'calibration'] },
  'station-report': { required: ['station'], optional: ['generation'] },
  'handover-register': {
    required: ['station', 'source', 'start'], optional: ['end', 'confirmed', 'generation']
  },
  'handover-confirm': { required: ['station', 'handover'], optional: [] },
  coverage: { required: ['station'], optional: ['generation'] },
  'station-explain': { required: ['station', 'cycle'], optional: ['source', 'generation'] },
  'station-witness': {
    required: ['station', 'source', 'capture', 'cycle'], optional: ['generation']
  }
};

function unsigned(value, option) {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error('--' + option + ' must be an unsigned safe integer');
  }
  return Number(value);
}

function runStation(command, values) {
  const station = values.station;
  const generation = values.generation === undefined ? undefined : unsigned(values.generation, 'generation');
  switch (command) {
    case 'station-ingest':
      return ingestSource({
        stationPath: station,
        sourceId: values.source,
        capturePath: values.capture,
        calibrationPath: values.calibration,
        limit: values.limit === undefined ? undefined : unsigned(values.limit, 'limit')
      });
    case 'station-verify':
      return verifyStation({
        stationPath: station,
        sourceId: values.source,
        capturePath: values.capture,
        calibrationPath: values.calibration
      });
    case 'station-report':
      return stationReport(station, generation);
    case 'handover-register':
      return registerHandover({
        stationPath: station,
        sourceId: values.source,
        startUtc: values.start,
        endUtc: values.end ?? null,
        confirmed: values.confirmed === true
      });
    case 'handover-confirm':
      return confirmHandover({ stationPath: station, handoverId: unsigned(values.handover, 'handover') });
    case 'coverage':
      return stationCoverage(station, generation);
    case 'station-explain':
      return stationExplain(station, values.cycle, { sourceId: values.source, generation });
    case 'station-witness':
      return stationWitness(station, values.cycle, values.capture,
        { sourceId: values.source, generation });
    default:
      throw new Error('unhandled station command ' + command);
  }
}

function run(argv) {
  const [command, ...args] = argv;
  if (argv.length === 0 || (argv.length === 1 && command === '--help')) {
    process.stdout.write(help + '\n');
    return;
  }
  if (!Object.hasOwn(actions, command)) {
    throw new Error('unknown command ' + command + '. Use --help.');
  }
  const { required, optional } = actions[command];
  const optionNames = [...required, ...optional];
  const options = Object.fromEntries(optionNames.map(name => [
    name,
    // Boolean flags must be declared so parseArgs accepts their bare presence.
    name === 'confirmed' ? { type: 'boolean' } : { type: 'string' }
  ]));
  const { values, tokens } = parseArgs({ args, options, tokens: true });
  if (tokens.length !== Object.keys(values).length) {
    throw new Error('options may only be supplied once');
  }
  for (const field of required) {
    if (values[field] === undefined || values[field] === '') {
      throw new Error('missing --' + field);
    }
  }
  let output;
  if (command.startsWith('station-') || command === 'coverage' || command.startsWith('handover-')) {
    output = runStation(command, values);
  } else if (command === 'scan' || command === 'verify') {
    const action = command === 'scan' ? scan : verify;
    output = action({
      casePath: values.case,
      capturePath: values.capture,
      calibrationPath: values.calibration,
      limit: values.limit === undefined ? undefined : unsigned(values.limit, 'limit')
    });
  } else if (command === 'compare') {
    output = compare(values.case, unsigned(values.from, 'from'), unsigned(values.to, 'to'));
  } else {
    const generation = values.generation === undefined ? undefined : unsigned(values.generation, 'generation');
    const entry = lastCheckpoint(values.case, generation);
    if (command === 'report') {
      output = report(entry);
    } else if (command === 'explain' || command === 'witness') {
      if (!/^[1-9]\d{0,9}:[1-9]\d{0,9}$/.test(values.cycle)) {
        throw new Error('--cycle must use the decimal boot:cycle key');
      }
      output = command === 'witness'
        ? witnessCycle(entry, values.capture, values.cycle)
        : explain(entry, values.cycle);
    } else {
      const offset = values.offset === undefined ? 0 : unsigned(values.offset, 'offset');
      output = audit(entry, offset, values.limit === undefined ? 100 : unsigned(values.limit, 'limit'));
    }
  }
  process.stdout.write(JSON.stringify(output) + '\n');
}

try {
  run(process.argv.slice(2));
} catch (err) {
  process.stderr.write('station-trace: ' + err.message + '\n');
  process.exitCode = 1;
}
