import { lastCheckpoint } from '../case/checkpoints.mjs';
import { lastStationCheckpoint, sourceCasePath } from './station-checkpoints.mjs';

// Classification vocabulary used by the station coverage table. Every window
// stays queryable; the bucket only states how the confirmed handover registry
// treats its full exposure interval.
export const CLASSIFICATION = Object.freeze({
  OFFICIAL: 'official',
  TRIAL: 'trial',
  EXCLUDED: 'excluded'
});

// Conservative UTC interval: the exposure range widened by the instrument's own
// timing uncertainty at each end, so a window cannot be claimed inside a
// responsibility period unless the whole possible exposure really is inside it.
function exposureInterval(cycle) {
  const beginUtc = cycle.begin.time?.utc;
  const closureUtc = cycle.closure?.time?.utc;
  if (!cycle.closure || !beginUtc || !closureUtc) {
    return null;
  }
  if (beginUtc.anchorOffset !== closureUtc.anchorOffset) {
    return { reason: 'anchor-changed' };
  }
  const earliest = BigInt(beginUtc.utcUs) - BigInt(beginUtc.uncertaintyUs);
  const latest = BigInt(closureUtc.utcUs) + BigInt(closureUtc.uncertaintyUs);
  if (latest <= earliest) {
    return { reason: 'anchor-changed' };
  }
  return {
    startUtc: String(earliest),
    endUtc: String(latest),
    nominalStartUtc: beginUtc.utcUs,
    nominalEndUtc: closureUtc.utcUs
  };
}

function timingState(cycle) {
  if (!cycle.begin.time?.utc || !cycle.closure?.time?.utc) {
    return 'unbounded';
  }
  if (cycle.begin.time.utc.anchorOffset !== cycle.closure.time.utc.anchorOffset) {
    return 'anchor-changed';
  }
  return 'anchored';
}

function windowEvidence(cycle, source) {
  return {
    source: source.id,
    device: source.device,
    key: cycle.key,
    boot: cycle.boot,
    cycle: cycle.cycle,
    status: cycle.status ?? 'open',
    reason: cycle.closure?.reason ?? 'window-open',
    calibrationRevision: cycle.revision,
    beginOffset: cycle.begin.offset,
    endOffset: cycle.closure?.end ?? cycle.begin.end,
    captureSha256: source.capture.sha256,
    timing: timingState(cycle),
    value: cycle.estimate?.value ?? null,
    flags: cycle.estimate?.flags ?? []
  };
}

function periodContains(handover, interval) {
  const start = BigInt(handover.startUtc);
  const end = handover.endUtc === null ? null : BigInt(handover.endUtc);
  const windowStart = BigInt(interval.startUtc);
  const windowEnd = BigInt(interval.endUtc);
  return windowStart >= start && (end === null || windowEnd <= end);
}

function periodTouches(handover, interval) {
  const start = BigInt(handover.startUtc);
  const end = handover.endUtc === null ? null : BigInt(handover.endUtc);
  const windowStart = BigInt(interval.startUtc);
  const windowEnd = BigInt(interval.endUtc);
  return windowEnd > start && (end === null || windowStart < end);
}

function collectWindows(entry) {
  const windows = [];
  for (const source of entry.body.sources) {
    const caseEntry = lastCheckpoint(sourceCasePath(entry.path, source.id));
    if (caseEntry.hash !== source.caseCheckpoint) {
      throw new Error('source case advanced beyond the station checkpoint; ingest it again');
    }
    for (const cycle of caseEntry.body.state.cycles) {
      windows.push({ source, cycle, interval: exposureInterval(cycle) });
    }
    const active = caseEntry.body.state.active;
    if (active) {
      windows.push({ source, cycle: active, interval: null, open: true });
    }
  }
  return windows;
}

// A usable, anchored window whose whole exposure interval sits inside one of
// its own device's confirmed responsibility periods is an official candidate.
function officialCandidates(entry, windows) {
  const confirmed = entry.body.handovers.filter(handover => handover.status === 'confirmed');
  return windows.map(item => {
    const { source, cycle, interval, open } = item;
    if (open || !interval || interval.reason) {
      return { ...item, periods: [] };
    }
    if (cycle.status !== 'usable') {
      return { ...item, periods: [] };
    }
    const periods = confirmed
      .filter(handover => handover.device === source.device && periodContains(handover, interval));
    return { ...item, periods };
  });
}

function markConflicts(candidates) {
  // Two devices claiming official responsibility over overlapping exposure
  // ranges cannot both be honoured; both claims are parked with the original
  // evidence instead of silently merging them into coverage.
  const claimants = candidates.filter(item => item.periods.length > 0);
  const conflictKeys = new Set();
  const conflicts = [];
  for (let i = 0; i < claimants.length; i++) {
    for (let j = i + 1; j < claimants.length; j++) {
      const left = claimants[i];
      const right = claimants[j];
      if (left.source.id === right.source.id || left.source.device === right.source.device) {
        continue;
      }
      const overlap = BigInt(left.interval.startUtc) < BigInt(right.interval.endUtc) &&
        BigInt(right.interval.startUtc) < BigInt(left.interval.endUtc);
      if (!overlap) {
        continue;
      }
      conflictKeys.add(left.source.id + '|' + left.cycle.key);
      conflictKeys.add(right.source.id + '|' + right.cycle.key);
      const start = left.interval.startUtc > right.interval.startUtc
        ? left.interval.startUtc : right.interval.startUtc;
      const end = left.interval.endUtc < right.interval.endUtc
        ? left.interval.endUtc : right.interval.endUtc;
      conflicts.push({
        startUtc: start,
        endUtc: end,
        sources: [
          { source: left.source.id, device: left.source.device, key: left.cycle.key,
            beginOffset: left.cycle.begin.offset, captureSha256: left.source.capture.sha256 },
          { source: right.source.id, device: right.source.device, key: right.cycle.key,
            beginOffset: right.cycle.begin.offset, captureSha256: right.source.capture.sha256 }
        ]
      });
    }
  }
  return { conflictKeys, conflicts };
}

function trialReason(entry, item) {
  const { source, cycle, interval, open } = item;
  if (open || cycle.status !== 'usable') {
    return null;
  }
  if (!interval) {
    return 'timing-unbounded';
  }
  if (interval.reason === 'anchor-changed') {
    return 'anchor-changed';
  }
  const own = entry.body.handovers.filter(handover => handover.device === source.device);
  const confirmed = own.filter(handover => handover.status === 'confirmed');
  const pending = own.filter(handover => handover.status === 'pending');
  if (!own.some(handover => periodTouches(handover, interval))) {
    return 'no-registered-period';
  }
  if (pending.some(handover => periodTouches(handover, interval)) &&
    !confirmed.some(handover => periodContains(handover, interval))) {
    return 'handover-unconfirmed';
  }
  if (confirmed.some(handover => periodTouches(handover, interval)) &&
    !confirmed.some(handover => periodContains(handover, interval))) {
    return 'boundary-straddle';
  }
  return 'outside-responsibility';
}

function excludedReason(item, conflicted) {
  const { cycle, interval, open } = item;
  if (conflicted) {
    return 'conflicting-official-claim';
  }
  if (open) {
    return 'window-open';
  }
  if (cycle.status === 'rejected') {
    return 'reading-rejected:' + cycle.estimate?.flags.join('+');
  }
  if (cycle.status === 'cancelled') {
    return 'window-cancelled:' + cycle.closure.reason;
  }
  if (cycle.status === 'interrupted') {
    return 'window-interrupted:' + cycle.closure.reason;
  }
  if (!interval) {
    return 'timing-unbounded';
  }
  if (interval.reason === 'anchor-changed') {
    return 'anchor-changed';
  }
  return 'no-valid-coverage';
}

function classify(entry) {
  const windows = collectWindows(entry);
  const candidates = officialCandidates(entry, windows);
  const { conflictKeys, conflicts } = markConflicts(candidates);
  const official = [];
  const trial = [];
  const excluded = [];
  for (const item of candidates) {
    const token = item.source.id + '|' + item.cycle.key;
    const conflicted = conflictKeys.has(token);
    const evidence = {
      ...windowEvidence(item.cycle, item.source),
      interval: item.interval && !item.interval.reason
        ? { startUtc: item.interval.startUtc, endUtc: item.interval.endUtc,
            nominalStartUtc: item.interval.nominalStartUtc, nominalEndUtc: item.interval.nominalEndUtc }
        : null
    };
    if (item.periods.length > 0 && !conflicted) {
      official.push({
        ...evidence,
        classification: CLASSIFICATION.OFFICIAL,
        handoverIds: item.periods.map(period => period.id)
      });
      continue;
    }
    if (conflicted) {
      excluded.push({ ...evidence, classification: CLASSIFICATION.EXCLUDED,
        reason: excludedReason(item, true) });
      continue;
    }
    // Every usable window that is not an accepted official claim remains a
    // traceable trial observation; only unusable or open windows are excluded.
    const traceable = !item.open && item.cycle.status === 'usable';
    if (traceable) {
      trial.push({ ...evidence, classification: CLASSIFICATION.TRIAL,
        reason: trialReason(entry, item) });
    } else {
      excluded.push({ ...evidence, classification: CLASSIFICATION.EXCLUDED,
        reason: excludedReason(item, false) });
    }
  }
  const orderStart = row => {
    const value = row.interval?.startUtc ?? row.nominalStartUtc;
    return value === undefined || value === null ? null : BigInt(value);
  };
  const order = (a, b) => {
    const left = orderStart(a);
    const right = orderStart(b);
    if (left === null && right === null) {
      return 0;
    }
    if (left === null) {
      return 1;
    }
    if (right === null) {
      return -1;
    }
    return left < right ? -1 : left > right ? 1 : 0;
  };
  official.sort(order);
  trial.sort(order);
  excluded.sort(order);
  conflicts.sort((a, b) => BigInt(a.startUtc) < BigInt(b.startUtc) ? -1 : 1);
  return { official, trial, excluded, conflicts };
}

function buildTimeline(entry, classified) {
  const confirmed = entry.body.handovers.filter(handover => handover.status === 'confirmed');
  const anchored = [...classified.official, ...classified.trial,
    ...classified.excluded.filter(row => row.interval)].filter(row => row.interval);
  if (anchored.length === 0) {
    return { segments: [], gaps: [] };
  }
  const points = new Set();
  for (const handover of confirmed) {
    points.add(BigInt(handover.startUtc));
    if (handover.endUtc !== null) {
      points.add(BigInt(handover.endUtc));
    }
  }
  for (const row of anchored) {
    points.add(BigInt(row.interval.startUtc));
    points.add(BigInt(row.interval.endUtc));
  }
  const bounds = [...points].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const domainStart = bounds[0];
  const domainEnd = bounds.at(-1);

  const inside = (point, start, end) => point >= start && point < end;
  const raw = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const start = bounds[i];
    const end = bounds[i + 1];
    if (start === end) {
      continue;
    }
    const periods = confirmed.filter(handover => {
      const periodEnd = handover.endUtc === null ? domainEnd : BigInt(handover.endUtc);
      return BigInt(handover.startUtc) <= start && periodEnd >= end;
    });
    const covering = anchored.filter(row =>
      BigInt(row.interval.startUtc) <= start && BigInt(row.interval.endUtc) >= end);
    const officialRows = covering.filter(row => row.classification === CLASSIFICATION.OFFICIAL);
    let status;
    let reason;
    if (officialRows.length > 0) {
      const devices = new Set(officialRows.map(row => row.device));
      if (devices.size > 1) {
        status = 'conflict';
        reason = 'dual-official-claim';
      } else {
        status = 'official';
      }
    } else if (periods.length > 1) {
      status = 'conflict';
      reason = 'period-overlap';
    } else if (periods.length === 1) {
      status = 'gap';
      reason = covering.some(row => row.classification === CLASSIFICATION.TRIAL)
        ? 'trial-only' : 'no-valid-coverage';
    } else if (covering.length > 0) {
      // Observed and still traceable, but outside any confirmed responsibility.
      status = 'trial';
      reason = 'outside-confirmed-period';
    } else {
      status = 'gap';
      reason = 'no-confirmed-period';
    }
    raw.push({
      startUtc: String(start),
      endUtc: String(end),
      status,
      reason: reason ?? null,
      responsibleDevice: status === 'official' ? officialRows[0].device : null,
      handoverIds: [...new Set(periods.map(period => period.id))].sort((a, b) => a - b),
      evidenceKeys: covering.map(row => ({ source: row.source, key: row.key }))
        .filter((row, index, all) =>
          all.findIndex(other => other.source === row.source && other.key === row.key) === index)
    });
  }

  // Merge neighbours with the same status/reason so the table reads as
  // continuous stretches, while genuinely missing stretches stay broken out.
  const dedupKeys = keys => keys.filter((row, index, all) =>
    all.findIndex(other => other.source === row.source && other.key === row.key) === index);
  const segments = [];
  for (const segment of raw) {
    const previous = segments.at(-1);
    if (previous && previous.status === segment.status && previous.reason === segment.reason &&
      previous.endUtc === segment.startUtc) {
      previous.endUtc = segment.endUtc;
      previous.handoverIds = [...new Set([...previous.handoverIds, ...segment.handoverIds])]
        .sort((a, b) => a - b);
      previous.evidenceKeys = dedupKeys([...previous.evidenceKeys, ...segment.evidenceKeys]);
      continue;
    }
    segments.push(structuredClone(segment));
  }
  const gaps = segments
    .filter(segment => segment.status === 'gap')
    .map(segment => ({
      startUtc: segment.startUtc,
      endUtc: segment.endUtc,
      reason: segment.reason,
      handoverIds: segment.handoverIds
    }));
  return { segments, gaps };
}

export function stationCoverage(stationPath, generation) {
  const entry = lastStationCheckpoint(stationPath, generation);
  if (!entry) {
    throw new Error('station has no committed checkpoint; ingest a source first');
  }
  const enriched = { ...entry, path: stationPath };
  const classified = classify(enriched);
  const timeline = buildTimeline(enriched, classified);
  return {
    schema: 1,
    checkpoint: entry.hash,
    generation: entry.body.generation,
    sources: entry.body.sources.map(source => ({
      id: source.id,
      device: source.device,
      caseGeneration: source.caseGeneration,
      caseCheckpoint: source.caseCheckpoint,
      capture: source.capture,
      calibrationSha256: source.calibrationSha256
    })),
    handovers: structuredClone(entry.body.handovers),
    windows: {
      official: classified.official,
      trial: classified.trial,
      excluded: classified.excluded
    },
    conflicts: classified.conflicts,
    segments: timeline.segments,
    gaps: timeline.gaps
  };
}
