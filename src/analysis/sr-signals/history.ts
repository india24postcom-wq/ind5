import { getInstrumentMeta, TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  Candle,
  SRAccuracyBreakdownRow,
  SRAccuracyStats,
  SRConfidenceInterval,
  SRSignalHistoryRecord,
  SRSignalOutcome,
  SRSignalSetupKind,
  SmartTradeSetupAlert,
} from '../../shared/types/index.ts';
import { computeNetRiskReward, computeSetupCostR } from './edge-filters.ts';
import {
  classifyHtfAlignment,
  classifyTradingSessionBucket,
  formatSRSetupKindLabel,
} from './scoring.ts';

function round2(n: number): number {
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

const VALID_SIGNAL_KINDS = new Set<SRSignalSetupKind>([
  'support_rejection_buy',
  'resistance_rejection_sell',
  'confirmed_breakout',
  'breakout_retest',
  'failed_breakout',
  'liquidity_sweep_reversal',
  'zone_flip',
  'trend_continuation',
  'range_rejection',
  'bounce_reversal',
  'trendline_retest',
]);

export function classifySRSetupKind(setup: SmartTradeSetupAlert): SRSignalSetupKind {
  if (setup.setupKind && setup.setupKind !== 'approach_watch' && VALID_SIGNAL_KINDS.has(setup.setupKind)) {
    return setup.setupKind;
  }
  if (setup.sourceType === 'trendline' || setup.sourceId.startsWith('tl:')) {
    return 'trendline_retest';
  }
  return 'breakout_retest';
}

export function isMtfAlignedForSetup(
  direction: 'BUY' | 'SELL',
  mtfTrend: 'bullish' | 'bearish' | 'consolidation'
): boolean {
  return (
    (direction === 'BUY' && mtfTrend === 'bullish') ||
    (direction === 'SELL' && mtfTrend === 'bearish')
  );
}

export function isAPlusSRSetup(setup: SmartTradeSetupAlert): boolean {
  if (setup.stage !== 'RETEST_CONFIRMED') return false;
  if (setup.levelStrength !== 'Strong') return false;
  if (setup.levelTier === 'B' || setup.levelTier === 'C') return false;
  if (!isMtfAlignedForSetup(setup.direction, setup.mtfTrend)) return false;
  if (!setup.paPattern) return false;
  if (setup.obstructionWarning) return false;
  const netRr =
    typeof setup.netRiskRewardRatio === 'number' && Number.isFinite(setup.netRiskRewardRatio)
      ? setup.netRiskRewardRatio
      : setup.riskRewardRatio;
  return setup.riskRewardRatio >= 1.25 && netRr >= 1.1 && setup.confluenceScore >= 75;
}

export function isStrictAPlusSRSetup(setup: SmartTradeSetupAlert): boolean {
  if (!isAPlusSRSetup(setup)) return false;
  const netRr =
    typeof setup.netRiskRewardRatio === 'number' && Number.isFinite(setup.netRiskRewardRatio)
      ? setup.netRiskRewardRatio
      : setup.riskRewardRatio;
  return setup.riskRewardRatio >= 1.5 && netRr >= 1.25;
}

export function isStrictAPlusSRRecord(rec: SRSignalHistoryRecord): boolean {
  if (rec.levelStrength !== 'Strong') return false;
  if (rec.levelTier === 'B' || rec.levelTier === 'C') return false;
  if (!rec.mtfAligned) return false;
  if (!rec.paPattern) return false;
  if (!rec.clearToTp1) return false;
  const netRr =
    typeof rec.netRiskRewardRatio === 'number' && Number.isFinite(rec.netRiskRewardRatio)
      ? rec.netRiskRewardRatio
      : rec.riskRewardRatio;
  return rec.riskRewardRatio >= 1.5 && netRr >= 1.2 && rec.confluenceScore >= 75;
}

export function buildSRSignalRecordFromSetup(
  setup: SmartTradeSetupAlert,
  outcomeSource: SRSignalHistoryRecord['outcomeSource'] = 'live_candle'
): SRSignalHistoryRecord {
  const entryTime = setup.retestTime ?? setup.triggeredAt ?? setup.detectedAt;
  const setupKind = classifySRSetupKind(setup);
  const mtfAligned = isMtfAlignedForSetup(setup.direction, setup.mtfTrend);
  const clearToTp1 = !setup.obstructionWarning;
  const isAPlus = isAPlusSRSetup(setup);
  const estimatedCostR =
    typeof setup.estimatedCostR === 'number' && Number.isFinite(setup.estimatedCostR)
      ? setup.estimatedCostR
      : computeSetupCostR(setup.symbol, setup.entryPrice, setup.stopLoss);

  const netCalc =
    typeof setup.netRiskRewardRatio === 'number' && Number.isFinite(setup.netRiskRewardRatio)
      ? {
          netRR1: setup.netRiskRewardRatio,
          netRR2: setup.netTp2RiskReward ?? Math.max(0, round2(setup.tp2RiskReward - estimatedCostR)),
        }
      : computeNetRiskReward({
          entryPrice: setup.entryPrice,
          stopLoss: setup.stopLoss,
          tp1: setup.tp1,
          tp2: setup.tp2,
          costR: estimatedCostR,
        });

  const htfAlignment = setup.htfAlignment ?? classifyHtfAlignment(setup.direction, setup.mtfTrend);
  const sessionName = setup.sessionName ?? classifyTradingSessionBucket(Math.floor(entryTime / 1000));

  return {
    id: `srhist:${setup.dedupeKey}`,
    dedupeKey: setup.dedupeKey,
    symbol: setup.symbol,
    timeframe: setup.timeframe,
    direction: setup.direction,
    setupKind,
    sourceType: setup.sourceType,
    sourceId: setup.sourceId,
    sourceLabel: setup.sourceLabel,
    levelStrength: setup.levelStrength,
    levelTier: setup.levelTier,
    zoneRole: setup.zoneRole,
    zoneFreshness: setup.zoneFreshness,
    htfAlignment,
    sessionName,
    entryPrice: setup.entryPrice,
    entryZone: { ...setup.entryZone },
    stopLoss: setup.stopLoss,
    tp1: setup.tp1,
    tp2: setup.tp2,
    riskRewardRatio: setup.riskRewardRatio,
    tp2RiskReward: setup.tp2RiskReward,
    netRiskRewardRatio: netCalc.netRR1,
    netTp2RiskReward: netCalc.netRR2,
    confluenceScore: setup.confluenceScore,
    scoreBreakdown: setup.scoreBreakdown,
    mtfAligned,
    mtfTrend: setup.mtfTrend,
    paPattern: setup.paPattern,
    clearToTp1,
    isAPlus,
    entryTime,
    detectedAt: setup.detectedAt,
    updatedAt: Date.now(),
    outcome: 'OPEN',
    tp1Hit: false,
    tp1HitAt: null,
    tp2HitAt: null,
    slHitAt: null,
    exitTime: null,
    exitPrice: null,
    realizedR: null,
    maxFavorableR: 0,
    maxAdverseR: 0,
    barsToOutcome: null,
    barsTracked: 0,
    estimatedCostR,
    netRealizedR: null,
    marketRegime: setup.marketRegime,
    outcomeSource,
    statusLabel: 'Open · Monitoring TP1 & Stop Loss',
  };
}

export function isResolvedSignalOutcome(outcome: SRSignalOutcome): boolean {
  return (
    outcome === 'TP2_HIT' ||
    outcome === 'BE_AFTER_TP1' ||
    outcome === 'SL_HIT' ||
    outcome === 'EXPIRED'
  );
}

/**
 * Strictly causal forward grading of an S&R/PA signal against subsequent closed candles.
 * Conservative intra-bar policy:
 * - Before TP1 hits: SL is checked BEFORE TP1 on the same candle so win rate is never inflated.
 * - After TP1 hits (50% closed at +TP1 RR, remainder protected at entry breakeven):
 *   Breakeven stop at entryPrice is checked BEFORE TP2 on the same candle.
 */
export function gradeSRSignalAgainstBar(
  record: SRSignalHistoryRecord,
  bar: Candle,
  source: SRSignalHistoryRecord['outcomeSource'] = 'live_candle',
  options?: { isLiveQuote?: boolean }
): { record: SRSignalHistoryRecord; changed: boolean } {
  if (isResolvedSignalOutcome(record.outcome)) {
    return { record, changed: false };
  }

  const barTimeMs = bar.time * 1000;
  if (barTimeMs <= record.entryTime) {
    return { record, changed: false };
  }

  const risk = Math.abs(record.entryPrice - record.stopLoss);
  if (!(risk > 0)) {
    return { record, changed: false };
  }

  const isBuy = record.direction === 'BUY';
  const r1 = Math.max(0.5, Math.abs(record.tp1 - record.entryPrice) / risk);
  const r2 = Math.max(r1, Math.abs(record.tp2 - record.entryPrice) / risk);
  const costR =
    typeof record.estimatedCostR === 'number' && Number.isFinite(record.estimatedCostR)
      ? record.estimatedCostR
      : computeSetupCostR(record.symbol, record.entryPrice, record.stopLoss);

  const barFavR = isBuy
    ? Math.max(0, (bar.high - record.entryPrice) / risk)
    : Math.max(0, (record.entryPrice - bar.low) / risk);
  const barAdvR = isBuy
    ? Math.max(0, (record.entryPrice - bar.low) / risk)
    : Math.max(0, (bar.high - record.entryPrice) / risk);

  const nextMfe = round2(Math.max(record.maxFavorableR, barFavR));
  const nextMae = round2(Math.max(record.maxAdverseR, barAdvR));

  const tfMs = (TIMEFRAME_SECONDS[record.timeframe] ?? 900) * 1000;
  const prevTracked = typeof record.barsTracked === 'number' && Number.isFinite(record.barsTracked)
    ? record.barsTracked
    : 0;
  const isNewBarTimestamp = prevTracked === 0 || barTimeMs > record.updatedAt;
  let elapsedBars: number;
  if (options?.isLiveQuote) {
    elapsedBars = Math.max(1, prevTracked || 1);
  } else if (prevTracked > 0) {
    elapsedBars = isNewBarTimestamp ? prevTracked + 1 : prevTracked;
  } else {
    const rawDeltaBars = Math.max(1, Math.round((barTimeMs - record.entryTime) / tfMs));
    const isMarketCloseGap =
      tfMs < 86_400_000 && barTimeMs - record.entryTime > Math.max(tfMs * 8, 4 * 3_600_000);
    elapsedBars = isMarketCloseGap ? 1 : rawDeltaBars;
  }

  const touchedSl = isBuy ? bar.low <= record.stopLoss : bar.high >= record.stopLoss;
  const touchedBe = isBuy ? bar.low <= record.entryPrice : bar.high >= record.entryPrice;
  const touchedTp1 = isBuy ? bar.high >= record.tp1 : bar.low <= record.tp1;
  const touchedTp2 = isBuy ? bar.high >= record.tp2 : bar.low <= record.tp2;

  if (!record.tp1Hit) {
    // Check SL conservatively first before TP1 on an unseen/same candle
    if (touchedSl) {
      const netR = round2(-1 - costR);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'SL_HIT',
          slHitAt: barTimeMs,
          exitTime: barTimeMs,
          exitPrice: record.stopLoss,
          realizedR: -1,
          netRealizedR: netR,
          estimatedCostR: costR,
          maxFavorableR: nextMfe,
          maxAdverseR: Math.max(nextMae, 1),
          barsToOutcome: elapsedBars,
          barsTracked: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: 'Stop Loss Hit (-1.00R)',
        },
      };
    }

    if (touchedTp1) {
      if (touchedTp2) {
        const combinedR = round2(0.5 * r1 + 0.5 * r2);
        const netR = round2(combinedR - costR);
        return {
          changed: true,
          record: {
            ...record,
            outcome: 'TP2_HIT',
            tp1Hit: true,
            tp1HitAt: barTimeMs,
            tp2HitAt: barTimeMs,
            exitTime: barTimeMs,
            exitPrice: record.tp2,
            realizedR: combinedR,
            netRealizedR: netR,
            estimatedCostR: costR,
            maxFavorableR: Math.max(nextMfe, round2(r2)),
            maxAdverseR: nextMae,
            barsToOutcome: elapsedBars,
            barsTracked: elapsedBars,
            outcomeSource: source,
            updatedAt: barTimeMs,
            statusLabel: `Target 2 Hit (+${combinedR.toFixed(2)}R)`,
          },
        };
      }

      const partialR = round2(0.5 * r1);
      const partialNetR = round2(partialR - costR);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'TP1_HIT',
          tp1Hit: true,
          tp1HitAt: barTimeMs,
          realizedR: partialR,
          netRealizedR: partialNetR,
          estimatedCostR: costR,
          maxFavorableR: Math.max(nextMfe, round2(r1)),
          maxAdverseR: nextMae,
          barsToOutcome: elapsedBars,
          barsTracked: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `Target 1 Hit (+${partialR.toFixed(2)}R locked · Runner Open to TP2)`,
        },
      };
    }
  } else {
    // TP1 already secured on an earlier bar — stop moved to breakeven at entryPrice
    if (touchedBe) {
      const securedR = round2(0.5 * r1);
      const netR = round2(securedR - costR);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'BE_AFTER_TP1',
          exitTime: barTimeMs,
          exitPrice: record.entryPrice,
          realizedR: securedR,
          netRealizedR: netR,
          estimatedCostR: costR,
          maxFavorableR: nextMfe,
          maxAdverseR: nextMae,
          barsToOutcome: record.barsToOutcome ?? elapsedBars,
          barsTracked: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `TP1 Won (+${securedR.toFixed(2)}R · Remainder at BE)`,
        },
      };
    }

    if (touchedTp2) {
      const combinedR = round2(0.5 * r1 + 0.5 * r2);
      const netR = round2(combinedR - costR);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'TP2_HIT',
          tp2HitAt: barTimeMs,
          exitTime: barTimeMs,
          exitPrice: record.tp2,
          realizedR: combinedR,
          netRealizedR: netR,
          estimatedCostR: costR,
          maxFavorableR: Math.max(nextMfe, round2(r2)),
          maxAdverseR: nextMae,
          barsToOutcome: elapsedBars,
          barsTracked: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `Target 2 Hit (+${combinedR.toFixed(2)}R)`,
        },
      };
    }

    if (!options?.isLiveQuote && elapsedBars >= 72) {
      const securedR = round2(0.5 * r1);
      const mtmRunnerR = isBuy
        ? (bar.close - record.entryPrice) / risk
        : (record.entryPrice - bar.close) / risk;
      const grossTimeoutR = round2(0.5 * r1 + 0.5 * Math.max(0, Math.min(r2, mtmRunnerR)));
      const netTimeoutR = round2(grossTimeoutR - costR);
      return {
        changed: true,
        record: {
          ...record,
          outcome: 'BE_AFTER_TP1',
          exitTime: barTimeMs,
          exitPrice: record.entryPrice,
          realizedR: securedR,
          netRealizedR: netTimeoutR,
          estimatedCostR: costR,
          maxFavorableR: nextMfe,
          maxAdverseR: nextMae,
          barsToOutcome: record.barsToOutcome ?? elapsedBars,
          barsTracked: elapsedBars,
          outcomeSource: source,
          updatedAt: barTimeMs,
          statusLabel: `TP1 Won (+${securedR.toFixed(2)}R · Runner Timed Out)`,
        },
      };
    }
  }

  if (!options?.isLiveQuote && !record.tp1Hit && elapsedBars >= 48) {
    const rawMtmR = isBuy
      ? (bar.close - record.entryPrice) / risk
      : (record.entryPrice - bar.close) / risk;
    const boundedMtmR = round2(Math.max(-1, Math.min(r1, rawMtmR)));
    const netMtmR = round2(boundedMtmR - costR);
    return {
      changed: true,
      record: {
        ...record,
        outcome: 'EXPIRED',
        exitTime: barTimeMs,
        exitPrice: bar.close,
        realizedR: 0,
        netRealizedR: netMtmR,
        estimatedCostR: costR,
        maxFavorableR: nextMfe,
        maxAdverseR: nextMae,
        barsToOutcome: elapsedBars,
        barsTracked: elapsedBars,
        outcomeSource: source,
        updatedAt: barTimeMs,
        statusLabel: `Expired · 48-Bar Timeout (${netMtmR >= 0 ? '+' : ''}${netMtmR.toFixed(2)}R net)`,
      },
    };
  }

  const mfeChanged =
    nextMfe !== record.maxFavorableR ||
    nextMae !== record.maxAdverseR ||
    elapsedBars !== (record.barsTracked ?? 0);
  if (!mfeChanged) return { record, changed: false };
  return {
    changed: true,
    record: {
      ...record,
      maxFavorableR: nextMfe,
      maxAdverseR: nextMae,
      barsTracked: elapsedBars,
      estimatedCostR: costR,
      updatedAt: barTimeMs,
    },
  };
}

export function gradeSRSignalAgainstCandles(
  record: SRSignalHistoryRecord,
  candles: Candle[],
  source: SRSignalHistoryRecord['outcomeSource'] = 'candle_replay'
): { record: SRSignalHistoryRecord; changed: boolean } {
  let current = record;
  let anyChanged = false;
  for (const bar of candles) {
    if (isResolvedSignalOutcome(current.outcome)) break;
    const step = gradeSRSignalAgainstBar(current, bar, source);
    if (step.changed) {
      current = step.record;
      anyChanged = true;
    }
  }
  return { record: current, changed: anyChanged };
}

export function gradeSRSignalAgainstLivePrice(
  record: SRSignalHistoryRecord,
  livePrice: number,
  nowMs = Date.now()
): { record: SRSignalHistoryRecord; changed: boolean } {
  if (!Number.isFinite(livePrice) || livePrice <= 0) {
    return { record, changed: false };
  }
  if (isResolvedSignalOutcome(record.outcome) || nowMs <= record.entryTime) {
    return { record, changed: false };
  }
  const syntheticBar: Candle = {
    time: Math.floor(nowMs / 1000),
    open: livePrice,
    high: livePrice,
    low: livePrice,
    close: livePrice,
    volume: 0,
    isClosed: true,
  };
  return gradeSRSignalAgainstBar(record, syntheticBar, 'live_quote', { isLiveQuote: true });
}

function isClosedWin(r: SRSignalHistoryRecord): boolean {
  return (
    r.outcome === 'TP2_HIT' ||
    r.outcome === 'BE_AFTER_TP1' ||
    (r.outcome === 'EXPIRED' && (r.netRealizedR ?? r.realizedR ?? 0) > 0)
  );
}

function isClosedLoss(r: SRSignalHistoryRecord): boolean {
  return (
    r.outcome === 'SL_HIT' ||
    (r.outcome === 'EXPIRED' && (r.netRealizedR ?? r.realizedR ?? 0) <= 0)
  );
}

export function getRecordNetR(r: SRSignalHistoryRecord): number {
  if (typeof r.netRealizedR === 'number' && Number.isFinite(r.netRealizedR)) {
    return r.netRealizedR;
  }
  const fallbackCost =
    typeof r.estimatedCostR === 'number' && Number.isFinite(r.estimatedCostR)
      ? r.estimatedCostR
      : computeSetupCostR(r.symbol, r.entryPrice, r.stopLoss);
  return round2((r.realizedR ?? 0) - fallbackCost);
}

export function getRecordGrossR(r: SRSignalHistoryRecord): number {
  return typeof r.realizedR === 'number' && Number.isFinite(r.realizedR) ? r.realizedR : 0;
}

/**
 * Wilson score 95% confidence interval for a binomial proportion (returned in 0..100%).
 */
export function computeWilson95CI(wins: number, total: number): SRConfidenceInterval | null {
  if (total <= 0) return null;
  const z = 1.95996;
  const z2 = z * z;
  const p = Math.max(0, Math.min(1, wins / total));
  const denom = 1 + z2 / total;
  const center = (p + z2 / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom;
  return {
    lower: round2(Math.max(0, (center - half) * 100)),
    upper: round2(Math.min(100, (center + half) * 100)),
    level: 0.95,
    sampleSize: total,
  };
}

/**
 * Normal/t-scaled 95% confidence interval around mean net R-multiple.
 */
export function computeExpectancy95CI(values: number[]): SRConfidenceInterval | null {
  if (values.length < 2) return null;
  const n = values.length;
  const mean = values.reduce((s, v) => s + v, 0) / n;
  const variance = values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (n - 1);
  const se = Math.sqrt(Math.max(0, variance) / n);
  const tCrit = n < 30 ? 2.045 : 1.96;
  return {
    lower: round2(mean - tCrit * se),
    upper: round2(mean + tCrit * se),
    level: 0.95,
    sampleSize: n,
  };
}

function buildBreakdown(
  records: SRSignalHistoryRecord[],
  keyFn: (r: SRSignalHistoryRecord) => string,
  labelFn: (key: string) => string
): SRAccuracyBreakdownRow[] {
  const buckets = new Map<string, SRSignalHistoryRecord[]>();
  for (const r of records) {
    const k = keyFn(r);
    const list = buckets.get(k);
    if (list) list.push(r);
    else buckets.set(k, [r]);
  }
  const rows: SRAccuracyBreakdownRow[] = [];
  for (const [key, group] of buckets.entries()) {
    const resolved = group.filter((r) => isResolvedSignalOutcome(r.outcome));
    const wins = resolved.filter(isClosedWin).length;
    const tp2Wins = resolved.filter((r) => r.outcome === 'TP2_HIT').length;
    const losses = resolved.filter(isClosedLoss).length;
    const open = group.filter((r) => r.outcome === 'OPEN' || r.outcome === 'TP1_HIT').length;
    const grossRs = resolved.map(getRecordGrossR);
    const netRs = resolved.map(getRecordNetR);
    const netWinR = netRs.filter((v) => v > 0).reduce((s, v) => s + v, 0);
    const netLossR = Math.abs(netRs.filter((v) => v < 0).reduce((s, v) => s + v, 0));

    rows.push({
      key,
      label: labelFn(key),
      total: group.length,
      resolved: resolved.length,
      wins,
      tp2Wins,
      losses,
      open,
      winRate: resolved.length > 0 ? round2((wins / resolved.length) * 100) : 0,
      avgR:
        grossRs.length > 0
          ? round2(grossRs.reduce((acc, v) => acc + v, 0) / grossRs.length)
          : 0,
      netAvgR:
        netRs.length > 0
          ? round2(netRs.reduce((acc, v) => acc + v, 0) / netRs.length)
          : 0,
      profitFactor:
        resolved.length === 0
          ? null
          : netLossR > 0
            ? round2(netWinR / netLossR)
            : netWinR > 0
              ? round2(netWinR)
              : null,
    });
  }
  return rows.sort((a, b) => b.total - a.total || (b.netAvgR ?? 0) - (a.netAvgR ?? 0));
}

export function computeSRAccuracyStats(records: SRSignalHistoryRecord[]): SRAccuracyStats {
  const totalSignals = records.length;
  const openSignals = records.filter((r) => r.outcome === 'OPEN').length;
  const openAfterTp1Count = records.filter((r) => r.outcome === 'TP1_HIT').length;
  const resolvedRecords = records.filter((r) => isResolvedSignalOutcome(r.outcome));
  const resolvedSignals = resolvedRecords.length;
  const closedSignals = resolvedSignals;

  const tp1Wins = records.filter(
    (r) => r.outcome === 'TP1_HIT' || r.outcome === 'TP2_HIT' || r.outcome === 'BE_AFTER_TP1'
  ).length;
  const closedWins = resolvedRecords.filter(isClosedWin).length;
  const tp2Wins = resolvedRecords.filter((r) => r.outcome === 'TP2_HIT').length;
  const beAfterTp1Wins = resolvedRecords.filter((r) => r.outcome === 'BE_AFTER_TP1').length;
  const losses = resolvedRecords.filter((r) => r.outcome === 'SL_HIT').length;
  const closedLosses = resolvedRecords.filter(isClosedLoss).length;
  const expiredCount = resolvedRecords.filter((r) => r.outcome === 'EXPIRED').length;

  const resolvedWinRate = resolvedSignals > 0 ? round2((closedWins / resolvedSignals) * 100) : 0;
  const winRate = resolvedWinRate;
  const tp1JudgedCount = tp1Wins + losses;
  const tp1ReachRate = tp1JudgedCount > 0 ? round2((tp1Wins / tp1JudgedCount) * 100) : 0;
  const tp2HitRate = resolvedSignals > 0 ? round2((tp2Wins / resolvedSignals) * 100) : 0;
  const lossRate = resolvedSignals > 0 ? round2((closedLosses / resolvedSignals) * 100) : 0;

  // Same closed-trade denominator for both gross & net metrics (excludes OPEN and open TP1_HIT)
  const realizedRs = resolvedRecords.map(getRecordGrossR);
  const netRs = resolvedRecords.map(getRecordNetR);

  const avgRealizedR =
    realizedRs.length > 0
      ? round2(realizedRs.reduce((sum, v) => sum + v, 0) / realizedRs.length)
      : 0;
  const grossWinR = realizedRs.filter((r) => r > 0).reduce((s, v) => s + v, 0);
  const grossLossR = Math.abs(realizedRs.filter((r) => r < 0).reduce((s, v) => s + v, 0));
  const profitFactor =
    resolvedSignals === 0
      ? null
      : grossLossR > 0
        ? round2(grossWinR / grossLossR)
        : grossWinR > 0
          ? round2(grossWinR)
          : null;
  const grossTotalR = round2(realizedRs.reduce((s, v) => s + v, 0));

  const netAvgRealizedR =
    netRs.length > 0 ? round2(netRs.reduce((s, v) => s + v, 0) / netRs.length) : 0;
  const netTotalR = round2(netRs.reduce((s, v) => s + v, 0));
  const netWinsList = netRs.filter((r) => r > 0);
  const netLossesList = netRs.filter((r) => r < 0);
  const netWinR = netWinsList.reduce((s, v) => s + v, 0);
  const netLossR = Math.abs(netLossesList.reduce((s, v) => s + v, 0));
  const netProfitFactor =
    resolvedSignals === 0
      ? null
      : netLossR > 0
        ? round2(netWinR / netLossR)
        : netWinR > 0
          ? round2(netWinR)
          : null;
  const avgWinR =
    netWinsList.length > 0 ? round2(netWinR / netWinsList.length) : 0;
  const avgLossR =
    netLossesList.length > 0 ? round2(netLossR / netLossesList.length) : 0;

  // Chronological peak-to-trough max drawdown in net R
  const chronologicalResolved = [...resolvedRecords].sort((a, b) => a.entryTime - b.entryTime);
  let cumR = 0;
  let peakR = 0;
  let maxDrawdownR = 0;
  for (const r of chronologicalResolved) {
    cumR += getRecordNetR(r);
    if (cumR > peakR) peakR = cumR;
    const dd = peakR - cumR;
    if (dd > maxDrawdownR) maxDrawdownR = dd;
  }

  // Breakout failure & zone reaction rates
  const breakoutResolved = resolvedRecords.filter(
    (r) =>
      r.setupKind === 'confirmed_breakout' ||
      r.setupKind === 'breakout_retest' ||
      r.setupKind === 'trendline_retest'
  );
  const breakoutLosses = breakoutResolved.filter(isClosedLoss).length;
  const falseBreakoutRate =
    breakoutResolved.length > 0 ? round2((breakoutLosses / breakoutResolved.length) * 100) : 0;

  const nonOpenRecords = records.filter((r) => r.outcome !== 'OPEN');
  const reactedRecords = nonOpenRecords.filter(
    (r) => r.tp1Hit || r.maxFavorableR >= 0.65 || isClosedWin(r)
  ).length;
  const zoneReactionRate =
    nonOpenRecords.length > 0 ? round2((reactedRecords / nonOpenRecords.length) * 100) : 0;

  const costVals = records
    .map((r) =>
      typeof r.estimatedCostR === 'number' && Number.isFinite(r.estimatedCostR)
        ? r.estimatedCostR
        : computeSetupCostR(r.symbol, r.entryPrice, r.stopLoss)
    )
    .filter((v) => Number.isFinite(v));
  const avgEstimatedCostR =
    costVals.length > 0
      ? Number((costVals.reduce((s, v) => s + v, 0) / costVals.length).toFixed(3))
      : 0;

  const avgMfeR =
    records.length > 0
      ? round2(records.reduce((s, r) => s + r.maxFavorableR, 0) / records.length)
      : 0;
  const avgMaeR =
    records.length > 0
      ? round2(records.reduce((s, r) => s + r.maxAdverseR, 0) / records.length)
      : 0;

  const barsList = resolvedRecords
    .map((r) => r.barsToOutcome)
    .filter((b): b is number => b !== null && Number.isFinite(b));
  const avgBarsToOutcome =
    barsList.length > 0
      ? round2(barsList.reduce((s, b) => s + b, 0) / barsList.length)
      : null;

  return {
    totalSignals,
    closedSignals,
    resolvedSignals,
    openSignals,
    openAfterTp1Count,
    tp1Wins,
    tp2Wins,
    beAfterTp1Wins,
    losses,
    expiredCount,
    winRate,
    tp1ReachRate,
    resolvedWinRate,
    tp2HitRate,
    lossRate,
    avgRealizedR,
    avgWinR,
    avgLossR,
    maxDrawdownR: round2(maxDrawdownR),
    falseBreakoutRate,
    zoneReactionRate,
    profitFactor,
    netAvgRealizedR,
    netProfitFactor,
    netTotalR,
    grossTotalR,
    avgEstimatedCostR,
    avgMfeR,
    avgMaeR,
    avgBarsToOutcome,
    winRateCI95: computeWilson95CI(closedWins, resolvedSignals),
    netExpectancyCI95: computeExpectancy95CI(netRs),
    provisionalStats: resolvedSignals < 30,
    bySetupKind: buildBreakdown(
      records,
      (r) => r.setupKind,
      (k) => formatSRSetupKindLabel(k as SRSignalSetupKind)
    ),
    byTier: buildBreakdown(
      records,
      (r) => String(r.levelTier),
      (k) => (k === 'TL' ? 'Trendline (TL)' : `${k}-Tier Zone`)
    ),
    byMtfAlignment: buildBreakdown(
      records,
      (r) => (r.mtfAligned ? 'aligned' : 'counter'),
      (k) => (k === 'aligned' ? 'With MTF Trend' : 'Counter / Sideways MTF')
    ),
    bySymbol: buildBreakdown(
      records,
      (r) => r.symbol,
      (k) => getInstrumentMeta(k as SRSignalHistoryRecord['symbol'])?.symbol ?? k
    ),
    byTimeframe: buildBreakdown(
      records,
      (r) => r.timeframe,
      (k) => k
    ),
    bySession: buildBreakdown(
      records,
      (r) => r.sessionName ?? classifyTradingSessionBucket(Math.floor(r.entryTime / 1000)),
      (k) => k
    ),
    byMarketRegime: buildBreakdown(
      records,
      (r) => r.marketRegime ?? 'Unknown',
      (k) => k
    ),
    byFreshness: buildBreakdown(
      records,
      (r) => r.zoneFreshness ?? 'Unknown',
      (k) => k
    ),
  };
}
