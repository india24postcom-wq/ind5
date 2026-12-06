import type {
  Candle,
  SRAccuracyBreakdownRow,
  SRCalibrationSummary,
  SRSignalHistoryRecord,
  SRSplitMetricsSummary,
  SRSplitValidationReport,
  SRZoneTier,
} from '../../shared/types/index.ts';
import {
  getRecordGrossR,
  getRecordNetR,
  isResolvedSignalOutcome,
} from './history.ts';

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round4(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(4)) : 1;
}

/**
 * Normal CDF approximation (Abramowitz & Stegun 7.1.26) for two-sided expectancy p-values.
 */
function normalCdf(z: number): number {
  const absZ = Math.abs(z);
  const t = 1 / (1 + 0.2316419 * absZ);
  const d = 0.3989422804014327 * Math.exp((-absZ * absZ) / 2);
  const poly =
    t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  const tail = d * poly;
  return z >= 0 ? 1 - tail : tail;
}

/**
 * Computes two-sided p-value testing H0: E[netR] = 0 across resolved signals.
 */
export function computeExpectancyPValue(netRs: number[]): number | null {
  if (netRs.length < 5) return null;
  const n = netRs.length;
  const mean = netRs.reduce((s, v) => s + v, 0) / n;
  const variance = netRs.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (n - 1);
  if (!(variance > 1e-10)) return mean === 0 ? 1 : 0.0001;
  const tStat = mean / Math.sqrt(variance / n);
  // Small-sample conservative penalty for n < 30
  const effectiveZ = n < 30 ? tStat * Math.sqrt((n - 1) / (n + 1.5)) : tStat;
  const twoSided = 2 * (1 - normalCdf(Math.abs(effectiveZ)));
  return round4(Math.max(0, Math.min(1, twoSided)));
}

/**
 * Benjamini-Hochberg false discovery rate adjustment across tested strategy/signal families.
 */
export function computeBenjaminiHochbergQValues(
  pValues: Array<number | null>
): Array<number | null> {
  const indexed = pValues
    .map((p, idx) => ({ p, idx }))
    .filter((item): item is { p: number; idx: number } => item.p !== null && Number.isFinite(item.p));

  const out: Array<number | null> = new Array(pValues.length).fill(null);
  const m = indexed.length;
  if (m === 0) return out;

  indexed.sort((a, b) => a.p - b.p);
  const qTemp = new Array<number>(m);
  let minSoFar = 1;
  for (let i = m - 1; i >= 0; i--) {
    const rank = i + 1;
    const rawQ = (indexed[i].p * m) / rank;
    minSoFar = Math.min(minSoFar, rawQ);
    qTemp[i] = round4(Math.min(1, Math.max(0, minSoFar)));
  }

  for (let i = 0; i < m; i++) {
    out[indexed[i].idx] = qTemp[i];
  }
  return out;
}

export function attachFdrToBreakdownRows(
  rows: SRAccuracyBreakdownRow[],
  recordsByGroup: Map<string, SRSignalHistoryRecord[]>
): SRAccuracyBreakdownRow[] {
  const pVals = rows.map((row) => {
    const group = recordsByGroup.get(row.key) ?? [];
    const resolvedNetRs = group
      .filter((r) => isResolvedSignalOutcome(r.outcome))
      .map(getRecordNetR);
    return computeExpectancyPValue(resolvedNetRs);
  });
  const qVals = computeBenjaminiHochbergQValues(pVals);
  return rows.map((row, idx) => ({
    ...row,
    pValue: pVals[idx],
    fdrQValue: qVals[idx],
  }));
}

function summarizeSplit(
  splitName: SRSplitMetricsSummary['splitName'],
  records: SRSignalHistoryRecord[],
  purgeGapBars: number
): SRSplitMetricsSummary {
  const ordered = [...records].sort((a, b) => a.entryTime - b.entryTime);
  const resolved = ordered.filter((r) => isResolvedSignalOutcome(r.outcome));
  const wins = resolved.filter(
    (r) =>
      r.outcome === 'TP2_HIT' ||
      r.outcome === 'BE_AFTER_TP1' ||
      (r.outcome === 'EXPIRED' && getRecordNetR(r) > 0)
  ).length;
  const netRs = resolved.map(getRecordNetR);
  const grossRs = resolved.map(getRecordGrossR);

  const netWinR = netRs.filter((v) => v > 0).reduce((s, v) => s + v, 0);
  const netLossR = Math.abs(netRs.filter((v) => v < 0).reduce((s, v) => s + v, 0));

  let cumR = 0;
  let peakR = 0;
  let maxDd = 0;
  for (const r of netRs) {
    cumR += r;
    if (cumR > peakR) peakR = cumR;
    maxDd = Math.max(maxDd, peakR - cumR);
  }

  return {
    splitName,
    startTime: ordered.length > 0 ? ordered[0].entryTime : null,
    endTime: ordered.length > 0 ? ordered[ordered.length - 1].entryTime : null,
    purgeGapBars,
    totalSignals: ordered.length,
    resolvedSignals: resolved.length,
    winRate: resolved.length > 0 ? round2((wins / resolved.length) * 100) : 0,
    netAvgR: netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0,
    grossAvgR: grossRs.length > 0 ? round2(grossRs.reduce((s, v) => s + v, 0) / grossRs.length) : 0,
    netProfitFactor:
      resolved.length === 0
        ? null
        : netLossR > 0
          ? round2(netWinR / netLossR)
          : netWinR > 0
            ? round2(netWinR)
            : null,
    maxDrawdownR: round2(maxDd),
    pValue: computeExpectancyPValue(netRs),
    fdrQValue: null,
    passesMinSample: resolved.length >= 30,
  };
}

/**
 * Purged chronological In-Sample (50%), Out-of-Sample (25%), Walk-Forward (3 rolling OOS folds),
 * and strictly isolated Holdout (final 25%) validation with Benjamini-Hochberg FDR multiple-testing control.
 */
export function validateCausalSRSplits(params: {
  records: SRSignalHistoryRecord[];
  candles?: Candle[];
  warmupBars?: number;
  purgeGapBars?: number;
  minOosTradesRequired?: number;
}): {
  validationSummary: SRSplitValidationReport;
  preHoldoutRecords: SRSignalHistoryRecord[];
} {
  const {
    records,
    candles = [],
    warmupBars = 70,
    purgeGapBars = 6,
    minOosTradesRequired = 30,
  } = params;

  const sorted = [...records].sort((a, b) => a.entryTime - b.entryTime);
  const closedCandles = candles.filter((c) => c.isClosed);

  let isRecords: SRSignalHistoryRecord[] = [];
  let oosRecords: SRSignalHistoryRecord[] = [];
  let holdoutRecords: SRSignalHistoryRecord[] = [];
  let preHoldoutRecords: SRSignalHistoryRecord[] = [];
  let walkForwardFolds: SRSplitMetricsSummary[] = [];

  if (closedCandles.length >= warmupBars + 40) {
    const startIdx = Math.min(warmupBars, closedCandles.length - 1);
    const evalSpan = closedCandles.length - startIdx;
    const isEndIdx = startIdx + Math.floor(evalSpan * 0.5) - 1;
    const oosStartIdx = Math.min(closedCandles.length - 1, isEndIdx + purgeGapBars + 1);
    const oosEndIdx = startIdx + Math.floor(evalSpan * 0.75) - 1;
    const holdoutStartIdx = Math.min(closedCandles.length - 1, oosEndIdx + purgeGapBars + 1);

    const isEndMs = closedCandles[Math.max(0, isEndIdx)].time * 1000;
    const oosStartMs = closedCandles[oosStartIdx].time * 1000;
    const oosEndMs = closedCandles[Math.max(oosStartIdx, oosEndIdx)].time * 1000;
    const holdoutStartMs = closedCandles[holdoutStartIdx].time * 1000;

    isRecords = sorted.filter((r) => r.entryTime <= isEndMs);
    oosRecords = sorted.filter((r) => r.entryTime >= oosStartMs && r.entryTime <= oosEndMs);
    holdoutRecords = sorted.filter((r) => r.entryTime >= holdoutStartMs);
    preHoldoutRecords = sorted.filter((r) => r.entryTime <= oosEndMs);

    // 3 rolling walk-forward folds inside pre-holdout window `[startIdx .. oosEndIdx]`
    const preLen = Math.max(1, oosEndIdx - startIdx + 1);
    for (let f = 0; f < 3; f++) {
      const fStartIdx = startIdx + Math.floor((preLen * (f + 1)) / 4);
      const fEndIdx = startIdx + Math.floor((preLen * (f + 2)) / 4) - 1;
      if (fEndIdx <= fStartIdx) continue;
      const fStartMs = closedCandles[Math.min(closedCandles.length - 1, fStartIdx)].time * 1000;
      const fEndMs = closedCandles[Math.min(closedCandles.length - 1, fEndIdx)].time * 1000;
      const foldRecs = preHoldoutRecords.filter((r) => r.entryTime >= fStartMs && r.entryTime <= fEndMs);
      walkForwardFolds.push(summarizeSplit('walk_forward', foldRecs, purgeGapBars));
    }
  } else {
    const n = sorted.length;
    const isEnd = Math.floor(n * 0.5);
    const oosEnd = Math.floor(n * 0.75);
    const purgeSkip = n >= 24 ? 1 : 0;
    isRecords = sorted.slice(0, Math.max(0, isEnd - purgeSkip));
    oosRecords = sorted.slice(isEnd, Math.max(isEnd, oosEnd - purgeSkip));
    holdoutRecords = sorted.slice(oosEnd);
    preHoldoutRecords = sorted.slice(0, oosEnd);

    const foldSize = Math.max(1, Math.floor(preHoldoutRecords.length / 3));
    for (let f = 0; f < 3 && preHoldoutRecords.length >= 6; f++) {
      const slice =
        f === 2
          ? preHoldoutRecords.slice(f * foldSize)
          : preHoldoutRecords.slice(f * foldSize, (f + 1) * foldSize);
      walkForwardFolds.push(summarizeSplit('walk_forward', slice, purgeGapBars));
    }
  }

  const inSample = summarizeSplit('in_sample', isRecords, purgeGapBars);
  const outOfSample = summarizeSplit('out_of_sample', oosRecords, purgeGapBars);
  const holdout = summarizeSplit('holdout', holdoutRecords, purgeGapBars);

  // BH-FDR multiple-testing check across distinct setupKind families on pre-holdout OOS/all-pre records
  const familyPool = oosRecords.length >= 12 ? oosRecords : preHoldoutRecords;
  const familyBuckets = new Map<string, number[]>();
  for (const r of familyPool) {
    if (!isResolvedSignalOutcome(r.outcome)) continue;
    const list = familyBuckets.get(r.setupKind) ?? [];
    list.push(getRecordNetR(r));
    familyBuckets.set(r.setupKind, list);
  }
  const familyEntries = Array.from(familyBuckets.entries());
  const familyPValues = familyEntries.map(([, vals]) => computeExpectancyPValue(vals));
  const familyQValues = computeBenjaminiHochbergQValues(familyPValues);
  const fdrSignificantFamilies = familyQValues.filter(
    (q, idx) => q !== null && q <= 0.1 && (familyBuckets.get(familyEntries[idx][0])?.length ?? 0) >= 15
  ).length;

  let overfitWarning: string | null = null;
  if (outOfSample.resolvedSignals < minOosTradesRequired) {
    overfitWarning = `Provisional sample: ${outOfSample.resolvedSignals}/${minOosTradesRequired} resolved OOS signals — statistical confidence incomplete.`;
  } else if (inSample.netAvgR > 0.2 && outOfSample.netAvgR <= 0) {
    overfitWarning = `Potential IS/OOS degradation: IS net ${inSample.netAvgR >= 0 ? '+' : ''}${inSample.netAvgR.toFixed(2)}R vs OOS ${outOfSample.netAvgR.toFixed(2)}R.`;
  }

  return {
    preHoldoutRecords,
    validationSummary: {
      minOosTradesRequired,
      purgeGapBars,
      holdoutIsolated: true,
      inSample,
      outOfSample,
      walkForwardFolds,
      holdout,
      fdrSignificantFamilies,
      totalFamiliesTested: familyEntries.length,
      overfitWarning,
    },
  };
}

/**
 * Computes empirical tier calibration metrics strictly over pre-holdout signals so
 * the final Holdout slice never leaks into calibration or threshold tuning.
 */
export function computeSRCalibrationSummary(
  preHoldoutRecords: SRSignalHistoryRecord[],
  minRequiredSampleSize = 30
): SRCalibrationSummary {
  const resolved = preHoldoutRecords.filter((r) => isResolvedSignalOutcome(r.outcome));
  const tiers: SRZoneTier[] = ['S', 'A', 'B', 'C'];

  const tierCalibration = tiers.map((tier) => {
    const group = resolved.filter((r) => r.levelTier === tier);
    const wins = group.filter(
      (r) =>
        r.outcome === 'TP2_HIT' ||
        r.outcome === 'BE_AFTER_TP1' ||
        (r.outcome === 'EXPIRED' && getRecordNetR(r) > 0)
    ).length;
    const netRs = group.map(getRecordNetR);
    const netAvgR = netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0;
    return {
      tier,
      resolvedCount: group.length,
      winRate: group.length > 0 ? round2((wins / group.length) * 100) : 0,
      netAvgR,
      calibrated: group.length >= minRequiredSampleSize && netAvgR > 0,
    };
  });

  return {
    provisional: resolved.length < minRequiredSampleSize,
    resolvedSampleSize: resolved.length,
    minRequiredSampleSize,
    calibrationWindow: 'Pre-Holdout IS + OOS Only (Holdout Isolated)',
    tierCalibration,
  };
}
