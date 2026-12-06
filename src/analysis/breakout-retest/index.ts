import type {
  AdvancedSRZone,
  BreakoutRetestMarker,
  Candle,
  CandlestickPattern,
  InstrumentSymbol,
  MarketStructureState,
  MtfSRLane,
  RetestOutcome,
  SetupChecklistItem,
  SignalDirection,
  SmartAlertConfig,
  SmartAlertStage,
  SmartAlertStatus,
  SmartTradeSetupAlert,
  SRAccuracyStats,
  SRCalibrationSummary,
  SRMarketContext,
  SRRejectedSetup,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SRSplitValidationReport,
  SRZoneTier,
  Timeframe,
  Trendline,
  TrendlineSRConfluence,
} from '../../shared/types/index.ts';
import { DEFAULT_SMART_ALERT_CONFIG, TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstCandles,
} from '../sr-signals/history.ts';
import {
  arbitrateSRSetups,
  classifySRMarketContext,
} from '../sr-signals/market-context.ts';
import {
  computeCausalRegimeSeriesSafe,
  computeCausalStructureTrendSeries,
  computeNetRiskReward,
  isCostRatioAcceptable,
  isRegimeCompatibleForSR,
  type CausalStructureSwing,
} from '../sr-signals/edge-filters.ts';
import {
  classifyHtfAlignment,
  classifyTradingSessionBucket,
  computeOrthogonalSRScoreBreakdown,
  formatSRSetupKindLabel,
  resolveBounceRejectionKind,
} from '../sr-signals/scoring.ts';
import {
  attachFdrToBreakdownRows,
  computeSRCalibrationSummary,
  validateCausalSRSplits,
} from '../sr-signals/validation.ts';

export interface EvaluateBreakoutRetestInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  atr: number;
  currentPrice: number;
  zones: AdvancedSRZone[];
  trendlines: Trendline[];
  marketStructure?: MarketStructureState;
  candlestickPatterns?: CandlestickPattern[];
  mtfLanes?: MtfSRLane[];
  mtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  config?: SmartAlertConfig;
  nowMs?: number;
}

export interface EvaluateBreakoutRetestOutput {
  markers: BreakoutRetestMarker[];
  trendlineConfluences: TrendlineSRConfluence[];
  setups: SmartTradeSetupAlert[];
  rejectedSetups?: SRRejectedSetup[];
  historicalSignals: SRSignalHistoryRecord[];
  historicalAccuracy: SRAccuracyStats;
  validationSummary?: SRSplitValidationReport;
  calibration?: SRCalibrationSummary;
  marketContext?: SRMarketContext;
}

function roundPrice(value: number, referencePrice: number): number {
  if (!Number.isFinite(value)) return referencePrice;
  const abs = Math.abs(referencePrice);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return Number(value.toFixed(decimals));
}

function getZoneLevelStrength(zone: AdvancedSRZone): 'Strong' | 'Weak' {
  return zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak';
}

function getTrendlineStrength(
  tl: Trendline,
  tlConf?: TrendlineSRConfluence | null
): 'Strong' | 'Weak' {
  if (tl.touches < 3 || (tl.qualityScore ?? 0) < 75) return 'Weak';
  if (tlConf && tlConf.srTier !== 'S' && tlConf.srTier !== 'A') return 'Weak';
  return 'Strong';
}

function getZoneRole(zone: AdvancedSRZone): 'major' | 'minor' {
  if (zone.zoneRole === 'major' || zone.zoneRole === 'minor') return zone.zoneRole;
  return zone.tier === 'S' || zone.tier === 'A' || zone.mtfCount >= 2 ? 'major' : 'minor';
}

function computeMtfConsensus(
  mtfLanes: MtfSRLane[] | undefined,
  fallbackStructure?: MarketStructureState,
  timeframe?: Timeframe
): 'bullish' | 'bearish' | 'consolidation' {
  if (!mtfLanes || mtfLanes.length === 0) {
    return fallbackStructure?.trend ?? 'consolidation';
  }
  let bull = 0;
  let bear = 0;
  let h1Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
  let h4Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
  for (const lane of mtfLanes) {
    if (!lane.available) continue;
    const weight =
      lane.timeframe === '1M'
        ? 3.5
        : lane.timeframe === '1W'
          ? 3
          : lane.timeframe === '1D'
            ? 2.5
            : lane.timeframe === '4H'
              ? 2
              : lane.timeframe === '1H'
                ? 1.25
                : 0.75;
    if (lane.trend === 'bullish') bull += weight;
    else if (lane.trend === 'bearish') bear += weight;
    if (timeframe === '1m' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') {
      if (lane.timeframe === '1H' && lane.trend !== 'consolidation') h1Trend = lane.trend;
      if (lane.timeframe === '4H' && lane.trend !== 'consolidation') h4Trend = lane.trend;
    }
  }
  const rawConsensus: 'bullish' | 'bearish' | 'consolidation' =
    bull >= bear + 1.5
      ? 'bullish'
      : bear >= bull + 1.5
        ? 'bearish'
        : bull > bear
          ? 'bullish'
          : bear > bull
            ? 'bearish'
            : fallbackStructure?.trend ?? 'consolidation';
  if ((timeframe === '1m' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') && h1Trend && h4Trend && h1Trend !== h4Trend) {
    return 'consolidation';
  }
  const htfAnchorTrend = h4Trend ?? h1Trend;
  if ((timeframe === '1m' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') && htfAnchorTrend && rawConsensus !== htfAnchorTrend) {
    return 'consolidation';
  }
  return rawConsensus;
}

function getCandleConviction(
  bar: Candle,
  direction: SignalDirection
): {
  bodyRatio: number;
  closeLocation: number;
  isPinWithStrongClose: boolean;
  hasStrongConviction: boolean;
} {
  const isBuy = direction === 'BUY';
  const range = Math.max(1e-8, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const closeLocation = isBuy
    ? (bar.close - bar.low) / range
    : (bar.high - bar.close) / range;
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const rejectionWickRatio = (isBuy ? lowerWick : upperWick) / range;
  const isPinWithStrongClose =
    closeLocation >= 0.58 &&
    ((rejectionWickRatio >= 0.45 && closeLocation >= 0.65) ||
      (rejectionWickRatio >= 0.36 && bodyRatio >= 0.16));
  const hasStrongConviction =
    closeLocation >= 0.58 && (bodyRatio >= 0.32 || isPinWithStrongClose);

  return { bodyRatio, closeLocation, isPinWithStrongClose, hasStrongConviction };
}

function isLowEfficiencyChop(
  closedCandles: Candle[],
  idx: number,
  volRatio: number | null
): boolean {
  if (idx < 15) return false;
  const lookback = 14;
  const start = idx - lookback - 1;
  if (start < 0) return false;
  const netMove = Math.abs(closedCandles[idx - 1].close - closedCandles[start].close);
  let pathSum = 0;
  for (let k = start + 1; k <= idx - 1; k++) {
    pathSum += Math.abs(closedCandles[k].close - closedCandles[k - 1].close);
  }
  if (pathSum <= 1e-8) return false;
  const efficiency = netMove / pathSum;
  return efficiency < 0.14 && volRatio !== null && volRatio < 1.05;
}

function computeCausalAtrSeries(candles: Candle[], period = 14): number[] {
  const out = new Array<number>(candles.length);
  if (candles.length === 0) return out;
  const trs = new Array<number>(candles.length);
  trs[0] = Math.max(1e-8, candles[0].high - candles[0].low);
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].close;
    trs[i] = Math.max(
      1e-8,
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose)
    );
  }
  let rollingSum = 0;
  for (let i = 0; i < candles.length; i++) {
    rollingSum += trs[i];
    if (i >= period) {
      rollingSum -= trs[i - period];
    }
    const denom = Math.min(period, i + 1);
    out[i] = Math.max(candles[i].close * 0.0005, rollingSum / denom);
  }
  return out;
}

function computeCausalDynFactorSeries(
  candles: Candle[],
  atrSeries: number[],
  window = 20
): number[] {
  const out = new Array<number>(candles.length);
  let rangeSum = 0;
  for (let i = 0; i < candles.length; i++) {
    rangeSum += Math.max(1e-8, candles[i].high - candles[i].low);
    if (i >= window) {
      rangeSum -= Math.max(1e-8, candles[i - window].high - candles[i - window].low);
    }
    const denom = Math.min(window, i + 1);
    const avgRollRange = rangeSum / Math.max(1, denom);
    out[i] = Math.min(1.15, Math.max(0.9, atrSeries[i] / Math.max(1e-8, avgRollRange)));
  }
  return out;
}

function computeCausalEmaTrend(
  closedCandles: Candle[],
  idx: number
): 'bullish' | 'bearish' | 'consolidation' {
  const start = Math.max(0, idx - 60);
  if (idx - start < 12) return 'consolidation';
  const k20 = 2 / 21;
  const k50 = 2 / 51;
  let ema20 = closedCandles[start].close;
  let ema50 = closedCandles[start].close;
  for (let i = start + 1; i <= idx; i++) {
    const p = closedCandles[i].close;
    ema20 = p * k20 + ema20 * (1 - k20);
    ema50 = p * k50 + ema50 * (1 - k50);
  }
  const slopeRef = closedCandles[Math.max(start, idx - 10)].close;
  const curClose = closedCandles[idx].close;
  if (curClose > ema20 && ema20 > ema50 && curClose > slopeRef) return 'bullish';
  if (curClose < ema20 && ema20 < ema50 && curClose < slopeRef) return 'bearish';
  return 'consolidation';
}

function getAdaptiveLanesForTf(tf: Timeframe): Timeframe[] {
  if (tf === '1m' || tf === '3m' || tf === '5m') return ['1m', '5m', '15m', '1H', '4H'];
  if (tf === '15m' || tf === '30m' || tf === '1H' || tf === '2H') return ['15m', '1H', '4H', '1D'];
  if (tf === '4H' || tf === '6H' || tf === '12H' || tf === '1D') return ['1H', '4H', '1D', '1W'];
  return ['4H', '1D', '1W', '1M'];
}

function tfLaneWeight(tf: Timeframe): number {
  if (tf === '1M') return 3.5;
  if (tf === '1W') return 3;
  if (tf === '1D') return 2.5;
  if (tf === '4H') return 2;
  if (tf === '1H') return 1.25;
  return 0.75;
}

function buildStructureContext(
  direction: SignalDirection,
  marketStructure?: MarketStructureState,
  causalTrend?: 'bullish' | 'bearish' | 'consolidation',
  barTime?: number,
  isLiveBar = false
): {
  text: string;
  aligned: boolean;
  hasConfirmedBreak: boolean;
  isChochOrMss: boolean;
} {
  const expectedTrend = direction === 'BUY' ? 'bullish' : 'bearish';
  const expectedBreakDir = expectedTrend;
  const causalBreaks = marketStructure
    ? marketStructure.breaks.filter(
        (b) =>
          b.confirmationStatus === 'confirmed' &&
          b.direction === expectedBreakDir &&
          (barTime === undefined || (b.confirmationTime ?? b.breakTime) <= barTime)
      )
    : [];
  const recentBreak = causalBreaks.length > 0 ? causalBreaks[causalBreaks.length - 1] : undefined;
  const isChochOrMss = Boolean(
    recentBreak && (recentBreak.type === 'CHoCH' || recentBreak.type === 'MSS')
  );

  if (!isLiveBar || !marketStructure) {
    const resolvedTrend = causalTrend ?? 'consolidation';
    const alignedTrend = resolvedTrend === expectedTrend;
    const breakLabel = recentBreak ? `${recentBreak.type} (${recentBreak.direction})` : 'No recent break';
    return {
      text: `${resolvedTrend.toUpperCase()} (Causal) · ${breakLabel}`,
      aligned: alignedTrend || Boolean(recentBreak),
      hasConfirmedBreak: Boolean(recentBreak),
      isChochOrMss,
    };
  }

  const alignedTrend = marketStructure.trend === expectedTrend;
  const seq = marketStructure.lastExternalLabel !== 'NONE' ? marketStructure.lastExternalLabel : 'Swing';
  const breakLabel = recentBreak ? `${recentBreak.type} (${recentBreak.direction})` : 'No recent break';

  return {
    text: `${marketStructure.trend.toUpperCase()} (${seq}) · ${breakLabel}`,
    aligned: alignedTrend || Boolean(recentBreak),
    hasConfirmedBreak: Boolean(recentBreak),
    isChochOrMss,
  };
}

function findMatchingPaPattern(
  candles: Candle[],
  barIdx: number,
  direction: SignalDirection,
  candlestickPatterns?: CandlestickPattern[]
): { label: string; scoreBoost: number } | null {
  const bar = candles[barIdx];
  if (!bar) return null;
  const expectedDir = direction === 'BUY' ? 'bullish' : 'bearish';

  if (candlestickPatterns && candlestickPatterns.length > 0) {
    const windowSec = Math.max(60, bar.time - (candles[Math.max(0, barIdx - 1)]?.time ?? bar.time)) * 2;
    const match = candlestickPatterns.find(
      (p) =>
        p.direction === expectedDir &&
        p.endTime <= bar.time &&
        bar.time - p.endTime <= windowSec
    );
    if (match) {
      return { label: match.name, scoreBoost: 8 };
    }
  }

  const range = Math.max(1e-8, bar.high - bar.low);
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const prev = barIdx > 0 ? candles[barIdx - 1] : null;

  if (direction === 'BUY') {
    if (
      prev &&
      prev.close < prev.open &&
      bar.close > bar.open &&
      bar.close >= prev.open &&
      bar.open <= prev.close
    ) {
      return { label: 'Bullish Engulfing Close', scoreBoost: 7 };
    }
    if (lowerWick / range >= 0.42 && bar.close >= bar.open - range * 0.1) {
      return { label: 'Bullish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close > bar.open && bodyRatio >= 0.65) {
      return { label: 'Bullish Displacement', scoreBoost: 5 };
    }
  } else {
    if (
      prev &&
      prev.close > prev.open &&
      bar.close < bar.open &&
      bar.close <= prev.open &&
      bar.open >= prev.close
    ) {
      return { label: 'Bearish Engulfing Close', scoreBoost: 7 };
    }
    if (upperWick / range >= 0.42 && bar.close <= bar.open + range * 0.1) {
      return { label: 'Bearish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close < bar.open && bodyRatio >= 0.65) {
      return { label: 'Bearish Displacement', scoreBoost: 5 };
    }
  }
  return null;
}

function projectTrendlinePriceAt(
  tl: Trendline,
  candles: Candle[],
  idx: number,
  timeToIndex: Map<number, number>
): number {
  const c = candles[idx];
  if (!c) return tl.currentProjectedPrice;
  const p1Idx = timeToIndex.get(tl.p1Time) ?? tl.p1Index;
  if (typeof p1Idx === 'number' && typeof tl.slopePerBar === 'number') {
    return tl.p1Price + tl.slopePerBar * (idx - p1Idx);
  }
  return tl.p1Price + tl.slopePerSecond * (c.time - tl.p1Time);
}

function computeSetupTargets(params: {
  direction: SignalDirection;
  entryPrice: number;
  boundaryLow: number;
  boundaryHigh: number;
  retestWickExtreme: number;
  atr: number;
  zones: AdvancedSRZone[];
  minRiskReward: number;
  referencePrice: number;
  capToOppositeWall?: boolean;
}) {
  const {
    direction,
    entryPrice,
    boundaryLow,
    boundaryHigh,
    retestWickExtreme,
    atr,
    zones,
    minRiskReward,
    referencePrice,
    capToOppositeWall = false,
  } = params;

  const safeAtr = Math.max(1e-8, atr);
  const isBuy = direction === 'BUY';

  const rawSl = isBuy
    ? Math.min(boundaryLow, retestWickExtreme) - safeAtr * 0.42
    : Math.max(boundaryHigh, retestWickExtreme) + safeAtr * 0.42;
  const risk = Math.max(
    safeAtr * 0.45,
    isBuy ? entryPrice - rawSl : rawSl - entryPrice
  );
  const stopLoss = isBuy ? entryPrice - risk : entryPrice + risk;

  let ezLower: number;
  let ezUpper: number;
  if (isBuy) {
    const core = Math.max(boundaryLow, Math.min(entryPrice, boundaryHigh));
    ezUpper = core + safeAtr * 0.22;
    if (entryPrice > core && entryPrice <= core + safeAtr * 0.35) {
      ezUpper = Math.max(ezUpper, entryPrice + safeAtr * 0.06);
    }
    ezLower = Math.max(boundaryLow, core - safeAtr * 0.24, ezUpper - safeAtr * 0.55);
    ezUpper = Math.max(ezLower, ezUpper);
  } else {
    const core = Math.min(boundaryHigh, Math.max(entryPrice, boundaryLow));
    ezLower = core - safeAtr * 0.22;
    if (entryPrice < core && entryPrice >= core - safeAtr * 0.35) {
      ezLower = Math.min(ezLower, entryPrice - safeAtr * 0.06);
    }
    ezUpper = Math.min(boundaryHigh, core + safeAtr * 0.24, ezLower + safeAtr * 0.55);
    ezLower = Math.min(ezLower, ezUpper);
  }

  const distFromProximal = isBuy
    ? Math.max(0, entryPrice - boundaryHigh)
    : Math.max(0, boundaryLow - entryPrice);
  const isOverextended = distFromProximal > safeAtr * 2.0 || risk > safeAtr * 2.9;

  const nearestOpposingWall = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower > entryPrice + safeAtr * 0.25
        : z.status !== 'Invalidated' && z.kind === 'support' && z.upper < entryPrice - safeAtr * 0.25
    )
    .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const wallEdge = nearestOpposingWall
    ? isBuy
      ? nearestOpposingWall.lower
      : nearestOpposingWall.upper
    : null;
  const rawWallClearRR =
    wallEdge !== null ? Math.abs(wallEdge - entryPrice) / risk : null;

  const candidateTargets = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.lower > entryPrice + risk * minRiskReward * 0.85
        : z.status !== 'Invalidated' && z.upper < entryPrice - risk * minRiskReward * 0.85
    )
    .map((z) => (isBuy ? z.lower : z.upper))
    .sort((a, b) => (isBuy ? a - b : b - a));

  const minTp1RR = Math.max(minRiskReward, 1.5);
  const minTp1 = isBuy ? entryPrice + risk * minTp1RR : entryPrice - risk * minTp1RR;
  const tp1CapRR = Math.max(2.5, minRiskReward);
  const tp1Cap = isBuy ? entryPrice + risk * tp1CapRR : entryPrice - risk * tp1CapRR;

  let blockedBeforeTp1 = false;
  let tp1: number;

  if (nearestOpposingWall && wallEdge !== null && rawWallClearRR !== null && rawWallClearRR < 1.1) {
    blockedBeforeTp1 = true;
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1
      ? isBuy
        ? Math.min(structuralTp1, tp1Cap)
        : Math.max(structuralTp1, tp1Cap)
      : minTp1;
  } else if (
    nearestOpposingWall &&
    wallEdge !== null &&
    rawWallClearRR !== null &&
    (rawWallClearRR < minTp1RR || capToOppositeWall)
  ) {
    const minAllowedTp1 = isBuy ? entryPrice + risk * 1.15 : entryPrice - risk * 1.15;
    const preWallTarget = isBuy ? wallEdge - safeAtr * 0.1 : wallEdge + safeAtr * 0.1;
    tp1 = isBuy ? Math.max(minAllowedTp1, preWallTarget) : Math.min(minAllowedTp1, preWallTarget);
  } else {
    const structuralTp1 = candidateTargets.find((p) => (isBuy ? p >= minTp1 : p <= minTp1));
    tp1 = structuralTp1
      ? isBuy
        ? Math.min(structuralTp1, tp1Cap)
        : Math.max(structuralTp1, tp1Cap)
      : minTp1;
  }

  const rawRr1 = Math.abs(tp1 - entryPrice) / risk;
  const tp2CapRR = Math.max(3.5, rawRr1 + 0.75);
  const tp2Cap = isBuy ? entryPrice + risk * tp2CapRR : entryPrice - risk * tp2CapRR;
  const minTp2Raw = isBuy
    ? Math.max(tp1 + risk * 0.75, entryPrice + risk * Math.max(rawRr1 * 1.5, 2.2))
    : Math.min(tp1 - risk * 0.75, entryPrice - risk * Math.max(rawRr1 * 1.5, 2.2));
  const minTp2 = isBuy ? Math.min(minTp2Raw, tp2Cap) : Math.max(minTp2Raw, tp2Cap);

  const structuralTp2 = candidateTargets.find((p) => (isBuy ? p >= minTp2 : p <= minTp2));
  const tp2 = structuralTp2
    ? isBuy
      ? Math.min(structuralTp2, tp2Cap)
      : Math.max(structuralTp2, tp2Cap)
    : minTp2;

  const rr1 = Number(rawRr1.toFixed(2));
  const rr2 = Number((Math.abs(tp2 - entryPrice) / risk).toFixed(2));

  const obstructingZone = blockedBeforeTp1
    ? nearestOpposingWall
    : zones
        .filter((z) =>
          isBuy
            ? z.status !== 'Invalidated' &&
              z.kind === 'resistance' &&
              z.lower > entryPrice + safeAtr * 0.25 &&
              z.lower < tp1 - safeAtr * 0.15
            : z.status !== 'Invalidated' &&
              z.kind === 'support' &&
              z.upper < entryPrice - safeAtr * 0.25 &&
              z.upper > tp1 + safeAtr * 0.15
        )
        .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const obstructEdge = obstructingZone
    ? isBuy
      ? obstructingZone.lower
      : obstructingZone.upper
    : null;
  const clearRoomRR =
    obstructEdge !== null ? Number((Math.abs(obstructEdge - entryPrice) / risk).toFixed(2)) : null;

  const obstructionWarning =
    obstructingZone && obstructEdge !== null && clearRoomRR !== null
      ? `${obstructingZone.label} (${obstructingZone.tier}-Tier) sits at ${roundPrice(obstructEdge, referencePrice)} (${clearRoomRR}:1 clear before TP1)`
      : null;

  return {
    entryZone: {
      lower: roundPrice(ezLower, referencePrice),
      upper: roundPrice(ezUpper, referencePrice),
    },
    entryPrice: roundPrice(entryPrice, referencePrice),
    stopLoss: roundPrice(stopLoss, referencePrice),
    tp1: roundPrice(tp1, referencePrice),
    tp2: roundPrice(tp2, referencePrice),
    riskRewardRatio: rr1,
    tp2RiskReward: rr2,
    obstructionWarning,
    clearRoomRR,
    blockedBeforeTp1,
    isOverextended,
  };
}

function buildSetupChecklist(params: {
  direction: SignalDirection;
  stage: SmartAlertStage;
  levelStrength: 'Strong' | 'Weak';
  levelTier: string;
  mtfTrend: 'bullish' | 'bearish' | 'consolidation';
  paPattern: string | null;
  obstructionWarning: string | null;
  volumeRatio: number | null;
  netRiskReward?: number;
}): SetupChecklistItem[] {
  const {
    direction,
    stage,
    levelStrength,
    levelTier,
    mtfTrend,
    paPattern,
    obstructionWarning,
    volumeRatio,
    netRiskReward,
  } = params;
  const mtfAligned =
    (direction === 'BUY' && mtfTrend === 'bullish') ||
    (direction === 'SELL' && mtfTrend === 'bearish');
  const candleConfirmed = stage === 'RETEST_CONFIRMED' || (stage === 'BREAKOUT_CONFIRMED' && Boolean(paPattern));

  return [
    {
      label: 'Level Strength',
      passed: levelStrength === 'Strong',
      detail: `${levelStrength} (${levelTier})`,
    },
    {
      label: 'MTF Trend Alignment',
      passed: mtfAligned,
      detail: mtfAligned ? `Aligned (${mtfTrend.toUpperCase()})` : `Trend ${mtfTrend.toUpperCase()}`,
    },
    {
      label: 'Candle Confirmation',
      passed: candleConfirmed,
      detail: paPattern ?? (stage === 'APPROACH' ? 'Waiting for reaction' : 'Close confirmed'),
    },
    {
      label: 'Clear Room & Volume',
      passed: !obstructionWarning && (netRiskReward === undefined || netRiskReward >= 1.1),
      detail: obstructionWarning
        ? 'Opposing level before TP1'
        : netRiskReward !== undefined
          ? `1:${netRiskReward.toFixed(2)} net${volumeRatio !== null ? ` · ${volumeRatio}x vol` : ''}`
          : volumeRatio !== null
            ? `${volumeRatio}x vol · Clear to TP1`
            : 'Clear path to TP1',
    },
  ];
}

/**
 * Deterministic, Non-Repainting Multi-Type S&R, Breakout, Sweep, Flip & Trendline Signal Engine.
 * Evaluates all 9 canonical S&R signal types + trendline retests cleanly with orthogonal scoring,
 * net-of-cost R:R gating, transparent rejection logging, and causal chronological validation.
 */
export function evaluateBreakoutRetestSystem(
  input: EvaluateBreakoutRetestInput
): EvaluateBreakoutRetestOutput {
  const {
    symbol,
    timeframe,
    candles,
    atr,
    currentPrice,
    zones,
    trendlines,
    marketStructure,
    candlestickPatterns,
    mtfLanes,
    mtfCandles,
    nowMs = Date.now(),
  } = input;

  const config: SmartAlertConfig = {
    ...DEFAULT_SMART_ALERT_CONFIG,
    ...(input.config ?? {}),
    notifyStages: {
      ...DEFAULT_SMART_ALERT_CONFIG.notifyStages,
      ...(input.config?.notifyStages ?? {}),
    },
  };
  const minNetRR = config.minNetRiskReward ?? 1.25;

  if (candles.length < 15 || !Number.isFinite(currentPrice) || currentPrice <= 0) {
    return {
      markers: [],
      trendlineConfluences: [],
      setups: [],
      rejectedSetups: [],
      historicalSignals: [],
      historicalAccuracy: computeSRAccuracyStats([]),
    };
  }

  const safeAtr = Math.max(currentPrice * 0.0005, atr || 0);
  const closedCandles = candles.filter((c) => c.isClosed);
  if (closedCandles.length < 12) {
    return {
      markers: [],
      trendlineConfluences: [],
      setups: [],
      rejectedSetups: [],
      historicalSignals: [],
      historicalAccuracy: computeSRAccuracyStats([]),
    };
  }

  const timeToIndex = new Map<number, number>();
  for (let i = 0; i < closedCandles.length; i++) {
    timeToIndex.set(closedCandles[i].time, i);
  }

  const getAvgVolume = (idx: number): number => {
    const start = Math.max(0, idx - 20);
    let sum = 0;
    let count = 0;
    for (let k = start; k < idx; k++) {
      if (closedCandles[k].volume > 0) {
        sum += closedCandles[k].volume;
        count++;
      }
    }
    return count >= 5 ? sum / count : 0;
  };

  const atrSeries = computeCausalAtrSeries(closedCandles, 14);
  const dynFactorSeries = computeCausalDynFactorSeries(closedCandles, atrSeries, 20);
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;

  const htfPrepared = (mtfCandles ?? [])
    .map((entry) => {
      const closed = entry.candles.filter((c) => c.isClosed);
      const swings: CausalStructureSwing[] = [];
      if (closed.length >= 10) {
        const left = 4;
        const right = 2;
        for (let i = left; i < closed.length - right; i++) {
          const cand = closed[i];
          let isH = true;
          let isL = true;
          for (let j = i - left; j < i; j++) {
            if (closed[j].high >= cand.high) isH = false;
            if (closed[j].low <= cand.low) isL = false;
            if (!isH && !isL) break;
          }
          for (let j = i + 1; j <= i + right; j++) {
            if (closed[j].high > cand.high) isH = false;
            if (closed[j].low < cand.low) isL = false;
            if (!isH && !isL) break;
          }
          if (isH) {
            swings.push({
              price: cand.high,
              candleTime: cand.time,
              confirmTime: closed[i + right].time,
              kind: 'high',
              scope: 'external',
            });
          }
          if (isL) {
            swings.push({
              price: cand.low,
              candleTime: cand.time,
              confirmTime: closed[i + right].time,
              kind: 'low',
              scope: 'external',
            });
          }
        }
      }
      return {
        timeframe: entry.timeframe,
        tfSec: TIMEFRAME_SECONDS[entry.timeframe] ?? 900,
        candles: closed,
        trendSeries: computeCausalStructureTrendSeries(closed, swings),
      };
    })
    .filter((h) => h.candles.length >= 20);

  const hasExplicitMtfLanes = Boolean(mtfLanes && mtfLanes.some((l) => l.available));
  const mtfConsensus = computeMtfConsensus(mtfLanes, marketStructure, timeframe);
  const hasMtfContext = Boolean(hasExplicitMtfLanes || htfPrepared.length > 0 || marketStructure);
  const laneTfs = getAdaptiveLanesForTf(timeframe);

  const getBarTrend = (barIdx: number, barTime: number, lastIdx: number): 'bullish' | 'bearish' | 'consolidation' => {
    if (htfPrepared.length > 0) {
      let bull = 0;
      let bear = 0;
      let availableLanes = 0;
      let h1Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
      let h4Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
      const localTrend = computeCausalEmaTrend(closedCandles, barIdx);
      for (const laneTf of laneTfs) {
        if (laneTf === timeframe) {
          availableLanes++;
          const w = tfLaneWeight(laneTf);
          if (localTrend === 'bullish') bull += w;
          else if (localTrend === 'bearish') bear += w;
          continue;
        }
        const prep = htfPrepared.find((h) => h.timeframe === laneTf);
        if (!prep) continue;
        let lo = 0;
        let hi = prep.candles.length - 1;
        let best = -1;
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          if (prep.candles[mid].time + prep.tfSec <= barTime + barSec) {
            best = mid;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        if (best >= 20) {
          availableLanes++;
          const tr = prep.trendSeries[best];
          const w = tfLaneWeight(laneTf);
          if (tr === 'bullish') bull += w;
          else if (tr === 'bearish') bear += w;
          if (timeframe === '1m' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') {
            if (laneTf === '1H' && tr !== 'consolidation') h1Trend = tr;
            if (laneTf === '4H' && tr !== 'consolidation') h4Trend = tr;
          }
        }
      }
      if (availableLanes > 0) {
        const raw: 'bullish' | 'bearish' | 'consolidation' =
          bull >= bear + 1.5
            ? 'bullish'
            : bear >= bull + 1.5
              ? 'bearish'
              : bull > bear
                ? 'bullish'
                : bear > bull
                  ? 'bearish'
                  : localTrend;
        if ((timeframe === '1m' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') && h1Trend && h4Trend && h1Trend !== h4Trend) {
          return 'consolidation';
        }
        const htfAnchor = h4Trend ?? h1Trend;
        if ((timeframe === '1m' || timeframe === '3m' || timeframe === '5m' || timeframe === '15m') && htfAnchor && raw !== htfAnchor) {
          return 'consolidation';
        }
        return raw;
      }
    }
    if (barIdx === lastIdx && hasExplicitMtfLanes) {
      return mtfConsensus;
    }
    return computeCausalEmaTrend(closedCandles, barIdx);
  };

  const regimeSeries = computeCausalRegimeSeriesSafe(closedCandles);
  const rejectedSetups: SRRejectedSetup[] = [];
  const pushRejection = (item: SRRejectedSetup) => {
    rejectedSetups.push(item);
  };

  const evaluateCostAndRegime = (params: {
    barIdx: number;
    setupKind: SRSignalSetupKind;
    entryPrice: number;
    stopLoss: number;
    tp1: number;
    tp2: number;
    hasBoundedRange?: boolean;
  }) => {
    const regimeFeat = regimeSeries.length > params.barIdx ? regimeSeries[params.barIdx] : null;
    const spreadScale = regimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
    const costCheck = isCostRatioAcceptable(
      symbol,
      timeframe,
      params.entryPrice,
      params.stopLoss,
      params.tp1,
      minNetRR,
      spreadScale
    );
    const netCalc = computeNetRiskReward({
      entryPrice: params.entryPrice,
      stopLoss: params.stopLoss,
      tp1: params.tp1,
      tp2: params.tp2,
      costR: costCheck.costR,
    });
    if (!costCheck.ok) {
      const cat: SRRejectedSetup['category'] = costCheck.costR > costCheck.maxCostR ? 'cost' : 'rr';
      return {
        allowed: false,
        costR: costCheck.costR,
        netRR1: netCalc.netRR1,
        netRR2: netCalc.netRR2,
        regime: regimeFeat?.regime,
        category: cat,
        reason: costCheck.reason ?? `Cost ${costCheck.costR.toFixed(2)}R / Net RR ${netCalc.netRR1.toFixed(2)} rejected`,
      };
    }
    if (regimeFeat && params.barIdx >= 35) {
      const regCheck = isRegimeCompatibleForSR({
        regime: regimeFeat.regime,
        setupKind: params.setupKind,
        timeframe,
        adx: regimeFeat.adx,
        efficiencyRatio: regimeFeat.efficiencyRatio,
        hasBoundedRange: params.hasBoundedRange,
      });
      if (!regCheck.allowed) {
        return {
          allowed: false,
          costR: costCheck.costR,
          netRR1: netCalc.netRR1,
          netRR2: netCalc.netRR2,
          regime: regimeFeat.regime,
          category: 'regime' as const,
          reason: regCheck.reason ?? `Regime ${regimeFeat.regime} blocked`,
        };
      }
    }
    return {
      allowed: true,
      costR: costCheck.costR,
      netRR1: netCalc.netRR1,
      netRR2: netCalc.netRR2,
      regime: regimeFeat?.regime,
      category: undefined as SRRejectedSetup['category'] | undefined,
      reason: undefined as string | undefined,
    };
  };

  const tfMs = barSec * 1000;
  const expiryMs = Math.max(Math.max(15, config.setupExpiryMinutes) * 60 * 1000, tfMs * 6);
  const lastClosedIdx = closedCandles.length - 1;
  const lastClosedTime = closedCandles[lastClosedIdx].time;

  const isZoneObservableAt = (z: AdvancedSRZone, barTime: number): boolean => {
    const confirmAt = z.confirmationTime ?? z.firstDetection ?? 0;
    if (confirmAt > barTime) return false;
    if (z.invalidationTime !== undefined && z.invalidationTime !== null && z.invalidationTime <= barTime) {
      return false;
    }
    return true;
  };

  const getCausalZoneAtBar = (z: AdvancedSRZone, barTime: number): AdvancedSRZone | null => {
    if (!isZoneObservableAt(z, barTime)) return null;
    const isFlippedAtBar = Boolean(z.flippedAtTime && barTime >= z.flippedAtTime);
    const kindAtBar = isFlippedAtBar ? z.kind : (z.originalKind ?? z.kind);
    return {
      ...z,
      kind: kindAtBar,
      isFlip: isFlippedAtBar,
      proximal: kindAtBar === 'support' ? z.upper : z.lower,
      distal: kindAtBar === 'support' ? z.lower : z.upper,
      status: z.status === 'Invalidated' && (!z.invalidationTime || barTime < z.invalidationTime) ? 'Active' : z.status,
    };
  };

  const getCausalZonesAtTime = (barTime: number): AdvancedSRZone[] => {
    const list: AdvancedSRZone[] = [];
    for (const z of zones) {
      if (z.status === 'Invalidated' && !z.invalidationTime) continue;
      const cz = getCausalZoneAtBar(z, barTime);
      if (cz) list.push(cz);
    }
    return list;
  };

  const hasBoundedCorridorAtBar = (
    barZones: AdvancedSRZone[],
    price: number,
    barAtr: number
  ): boolean => {
    const sup = barZones
      .filter((z) => z.status !== 'Invalidated' && z.kind === 'support' && z.upper <= price + barAtr * 0.5)
      .sort((a, b) => b.upper - a.upper)[0];
    const res = barZones
      .filter((z) => z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower >= price - barAtr * 0.5)
      .sort((a, b) => a.lower - b.lower)[0];
    if (!sup || !res) return false;
    const widthAtr = (res.lower - sup.upper) / Math.max(1e-8, barAtr);
    return widthAtr >= 1.6 && widthAtr <= 6.5;
  };

  // 1. Identify Trendline <-> S/R Confluences (observable up to lastClosedTime)
  const trendlineConfluences: TrendlineSRConfluence[] = [];
  for (const tl of trendlines) {
    if (tl.status === 'invalidated') continue;
    if ((tl.confirmationTime ?? tl.p2Time) > lastClosedTime) continue;
    for (const z of zones) {
      if (z.status === 'Invalidated') continue;
      if (!isZoneObservableAt(z, lastClosedTime)) continue;
      const dist = Math.abs(tl.currentProjectedPrice - z.midpoint);
      const overlapsBand =
        tl.currentProjectedPrice >= z.lower - safeAtr * 0.35 &&
        tl.currentProjectedPrice <= z.upper + safeAtr * 0.35;
      if (overlapsBand || dist <= safeAtr * 0.85) {
        const hasBreakoutConfluence =
          tl.status === 'broken' ||
          tl.status === 'retested' ||
          z.status === 'Retesting' ||
          z.status === 'Flip Confirmed' ||
          z.breakouts > 0;
        trendlineConfluences.push({
          id: `${symbol}:${timeframe}:tlconf:${tl.id}:${z.id}`,
          symbol,
          timeframe,
          trendlineId: tl.id,
          trendlineKind: tl.kind,
          trendlineStatus: tl.status,
          srZoneId: z.id,
          srLabel: z.label,
          srKind: z.kind,
          srTier: z.tier,
          projectedPrice: roundPrice(tl.currentProjectedPrice, currentPrice),
          distanceAtr: Number((dist / safeAtr).toFixed(2)),
          hasBreakoutConfluence,
          scoreBoost: hasBreakoutConfluence ? 14 : 9,
        });
      }
    }
  }

  const markers: BreakoutRetestMarker[] = [];
  const setups: SmartTradeSetupAlert[] = [];
  const historicalReplayCandidates: Array<{ setup: SmartTradeSetupAlert; entryIdx: number }> = [];
  const approachCandidates: Array<{
    setup: SmartTradeSetupAlert;
    marker: BreakoutRetestMarker;
    distAtr: number;
  }> = [];

  const scanStartIdx = 4;
  const getCausalBarAtr = (idx: number): number =>
    lastClosedIdx <= 24 ? safeAtr : atrSeries[Math.max(0, idx - 1)];

  const canDirectionPassMtf = (params: {
    mtfDir: SignalDirection;
    barTrend: 'bullish' | 'bearish' | 'consolidation';
    allowStrongCounterReversal?: boolean;
    hasChochOrSweep?: boolean;
    levelStrength: 'Strong' | 'Weak';
  }): boolean => {
    if (!config.requireMtfAlignment || !hasMtfContext) return true;
    const htfAlign = classifyHtfAlignment(params.mtfDir, params.barTrend);
    if (htfAlign === 'Aligned') return true;
    // Allow strong sweeps/failed breakouts/CHoCH reversals when HTF is Neutral or level is Strong
    if (
      params.allowStrongCounterReversal &&
      params.levelStrength === 'Strong' &&
      (htfAlign === 'Neutral' || Boolean(params.hasChochOrSweep))
    ) {
      return true;
    }
    return false;
  };

  const evaluateTierInclusion = (strength: 'Strong' | 'Weak', tier?: SRZoneTier | 'TL'): boolean => {
    if (!config.includeWeakLevels) {
      if (strength === 'Weak' || tier === 'B' || tier === 'C') return false;
    }
    return true;
  };

  // 2. Horizontal S&R Zone Evaluation across ALL 9 Signal Types
  const candidateZones = zones.filter((z) => z.status !== 'Invalidated' || Boolean(z.invalidationTime)).slice(0, 16);

  for (const zone of candidateZones) {
    const levelStrength = getZoneLevelStrength(zone);
    const zoneRole = getZoneRole(zone);
    const linkedTlConf = trendlineConfluences.find((c) => c.srZoneId === zone.id) ?? null;

    let activeBreakout: {
      idx: number;
      direction: SignalDirection;
      boundary: number;
      volumeRatio: number | null;
      bodyRatio: number;
      paLabel: string;
      emittedImmediateConfirmed?: boolean;
    } | null = null;
    let zoneHasActiveBreakoutSetup = false;
    const breakoutActivityBars = new Set<number>();

    for (let i = scanStartIdx; i <= lastClosedIdx; i++) {
      const c = closedCandles[i];
      const prev = closedCandles[i - 1];
      const causalZone = getCausalZoneAtBar(zone, c.time);
      if (!causalZone) {
        activeBreakout = null;
        continue;
      }

      const barAtr = getCausalBarAtr(i);
      const barDynFactor = dynFactorSeries[i];
      const barRetestTol = barAtr * config.retestToleranceAtr * barDynFactor;
      const barBreakoutBuffer = barAtr * config.breakoutCloseBufferAtr * barDynFactor;
      const barTrend = getBarTrend(i, c.time, lastClosedIdx);
      const causalZonesAtBar = getCausalZonesAtTime(c.time);
      const isLiveBar = i === lastClosedIdx;
      const regimeFeat = regimeSeries.length > i ? regimeSeries[i] : null;
      const sessionName = classifyTradingSessionBucket(c.time);

      const range = Math.max(1e-8, c.high - c.low);
      const body = Math.abs(c.close - c.open);
      const bodyRatio = body / range;
      const avgVol = getAvgVolume(i);
      const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

      // A. Active Pending Breakout: check Pullback Retest (`breakout_retest`) OR Trap Failure (`failed_breakout`)
      if (activeBreakout) {
        breakoutActivityBars.add(i);
        const barsSinceBreak = i - activeBreakout.idx;
        if (barsSinceBreak > config.retestMaxBars) {
          activeBreakout = null;
        } else {
          const isBuy = activeBreakout.direction === 'BUY';
          const level = activeBreakout.boundary;

          const failedRetest = isBuy
            ? c.close < zone.lower - barAtr * 0.14 ||
              (c.close < zone.midpoint - barAtr * 0.08 && c.close < c.open && bodyRatio >= 0.4)
            : c.close > zone.upper + barAtr * 0.14 ||
              (c.close > zone.midpoint + barAtr * 0.08 && c.close > c.open && bodyRatio >= 0.4);

          if (failedRetest) {
            const structCtx = buildStructureContext(
              activeBreakout.direction,
              marketStructure,
              barTrend,
              c.time,
              isLiveBar
            );
            markers.push({
              id: `${symbol}:${timeframe}:mk:retfail:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'retest_failed',
              direction: activeBreakout.direction,
              sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'failed',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(level, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Failed to hold broken level',
              mtfTrend: barTrend,
              structureContext: structCtx.text,
              confluenceScore: 35,
              detail: `${zone.label} ${activeBreakout.direction} retest failed — closed back across zone`,
            });

            // Signal Type 5: FAILED BREAKOUT TRAP (`failed_breakout`) when opposing reversal conviction is decisive
            const trapDir: SignalDirection = isBuy ? 'SELL' : 'BUY';
            const trapConviction = getCandleConviction(c, trapDir);
            const trapPa = findMatchingPaPattern(closedCandles, i, trapDir, candlestickPatterns);
            const isRecentTrap = barsSinceBreak <= 5 && evaluateTierInclusion(levelStrength, zone.tier);
            const trapHtf = classifyHtfAlignment(trapDir, barTrend);
            const trapStruct = buildStructureContext(trapDir, marketStructure, barTrend, c.time, isLiveBar);

            if (
              isRecentTrap &&
              trapConviction.hasStrongConviction &&
              trapConviction.closeLocation >= 0.62 &&
              bodyRatio >= 0.36 &&
              canDirectionPassMtf({
                mtfDir: trapDir,
                barTrend,
                allowStrongCounterReversal: true,
                hasChochOrSweep: true,
                levelStrength,
              }) &&
              !isLowEfficiencyChop(closedCandles, i, volRatio)
            ) {
              const trapTargets = computeSetupTargets({
                direction: trapDir,
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: trapDir === 'BUY' ? Math.min(c.low, closedCandles[activeBreakout.idx].low) : Math.max(c.high, closedCandles[activeBreakout.idx].high),
                atr: barAtr,
                zones: causalZonesAtBar,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const trapGate = evaluateCostAndRegime({
                barIdx: i,
                setupKind: 'failed_breakout',
                entryPrice: trapTargets.entryPrice,
                stopLoss: trapTargets.stopLoss,
                tp1: trapTargets.tp1,
                tp2: trapTargets.tp2,
              });

              if (!trapTargets.isOverextended && !trapTargets.blockedBeforeTp1 && trapGate.allowed) {
                const breakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: trapHtf,
                  structureAligned: trapStruct.aligned,
                  hasConfirmedBosOrChoch: trapStruct.hasConfirmedBreak,
                  isChochOrMssReversal: true,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  hasPaConfirmation: true,
                  paScoreBoost: trapPa?.scoreBoost ?? 6,
                  isSweepReclaim: true,
                  bodyRatio,
                  closeLocation: trapConviction.closeLocation,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: trapGate.regime,
                  setupKind: 'failed_breakout',
                  estimatedCostR: trapGate.costR,
                  netRiskRewardRatio: trapGate.netRR1,
                  clearRoomRR: trapTargets.clearRoomRR,
                });
                const paLabel = `${trapDir === 'BUY' ? 'Bear Trap Reversal' : 'Bull Trap Reversal'}${trapPa ? ` · ${trapPa.label}` : ''}`;
                const trapExpired = nowMs - c.time * 1000 > expiryMs;
                const trapSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${zone.id}:${trapDir}:FAILED_BREAKOUT:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:${trapDir}:RETEST_CONFIRMED:failed_bo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: trapDir,
                  stage: 'RETEST_CONFIRMED',
                  status: trapExpired ? 'EXPIRED' : 'TRIGGERED',
                  setupKind: 'failed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength,
                  levelTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: trapHtf,
                  sessionName,
                  entryZone: trapTargets.entryZone,
                  entryPrice: trapTargets.entryPrice,
                  stopLoss: trapTargets.stopLoss,
                  tp1: trapTargets.tp1,
                  tp2: trapTargets.tp2,
                  riskRewardRatio: trapTargets.riskRewardRatio,
                  tp2RiskReward: trapTargets.tp2RiskReward,
                  netRiskRewardRatio: trapGate.netRR1,
                  netTp2RiskReward: trapGate.netRR2,
                  confluenceScore: breakdown.netTotal,
                  scoreBreakdown: breakdown,
                  confirmationStatusLabel: `${trapDir} Failed Breakout Trap Reversal`,
                  confirmationDetails: [
                    `Breakout failed back inside ${zone.label} (${zoneRole.toUpperCase()} ${zone.tier}-Tier)`,
                    `Trap Reversal: ${paLabel}`,
                    `Net R:R 1:${trapGate.netRR1.toFixed(2)} after ${trapGate.costR.toFixed(2)}R cost`,
                  ],
                  obstructionWarning: trapTargets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: trapDir,
                    stage: 'RETEST_CONFIRMED',
                    levelStrength,
                    levelTier: zone.tier,
                    mtfTrend: barTrend,
                    paPattern: paLabel,
                    obstructionWarning: trapTargets.obstructionWarning,
                    volumeRatio: volRatio,
                    netRiskReward: trapGate.netRR1,
                  }),
                  marketStructureContext: trapStruct.text,
                  mtfTrend: barTrend,
                  paPattern: paLabel,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  marketRegime: trapGate.regime,
                  estimatedCostR: trapGate.costR,
                  breakoutTime: closedCandles[activeBreakout.idx].time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: closedCandles[activeBreakout.idx].time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: trapExpired ? c.time * 1000 + expiryMs : null,
                  expiryReason: trapExpired ? 'Historical window expired' : undefined,
                };
                historicalReplayCandidates.push({ setup: trapSetup, entryIdx: i });
                if (i >= lastClosedIdx - 2) {
                  setups.push(trapSetup);
                  zoneHasActiveBreakoutSetup = true;
                }
              } else if (i >= lastClosedIdx - 3) {
                pushRejection({
                  id: `rej:trap:${zone.id}:${c.time}`,
                  symbol,
                  timeframe,
                  direction: trapDir,
                  setupKind: 'failed_breakout',
                  sourceLabel: zone.label,
                  time: c.time,
                  price: trapTargets.entryPrice,
                  score: 0,
                  reason: trapTargets.isOverextended
                    ? 'Overextended trap reversal candle'
                    : trapTargets.blockedBeforeTp1
                      ? 'Blocked by opposing zone under 1.1:1'
                      : trapGate.reason ?? 'Cost/Regime gate rejected trap',
                  category: trapTargets.isOverextended
                    ? 'confirmation'
                    : trapTargets.blockedBeforeTp1
                      ? 'rr'
                      : trapGate.category ?? 'cost',
                });
              }
            }

            activeBreakout = null;
            continue;
          }

          // Check pullback into retest zone (`breakout_retest`)
          const touchedRetestZone = isBuy
            ? c.low <= zone.upper + barRetestTol && c.low >= zone.lower - barRetestTol * 0.8
            : c.high >= zone.lower - barRetestTol && c.high <= zone.upper + barRetestTol * 0.8;

          if (touchedRetestZone) {
            const paMatch = findMatchingPaPattern(closedCandles, i, activeBreakout.direction, candlestickPatterns);
            const conviction = getCandleConviction(c, activeBreakout.direction);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            const upperWick = c.high - Math.max(c.open, c.close);
            const rejWickRatio = (isBuy ? lowerWick : upperWick) / range;
            const wickConfirm = rejWickRatio >= 0.36 && conviction.closeLocation >= 0.65;
            const strictBodyOrPin = isBuy
              ? (c.close > c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68)
              : (c.close < c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const directionalClose = isBuy
              ? c.close > zone.upper + barAtr * 0.04 && strictBodyOrPin
              : c.close < zone.lower - barAtr * 0.04 && strictBodyOrPin;
            const retestVolOk =
              volRatio === null ||
              volRatio >= 0.85 ||
              (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const is5mMomentumExpansion =
              (timeframe === '5m' || timeframe === '3m' || timeframe === '1m') &&
              volRatio !== null &&
              volRatio >= 1.8 &&
              bodyRatio >= 0.55;
            const paOk =
              !config.requirePaConfirmationOnRetest ||
              Boolean(paMatch) ||
              wickConfirm ||
              is5mMomentumExpansion;
            const chopBlocked = isLowEfficiencyChop(closedCandles, i, volRatio);

            if (directionalClose && conviction.hasStrongConviction && retestVolOk && paOk && !chopBlocked) {
              const structCtx = buildStructureContext(
                activeBreakout.direction,
                marketStructure,
                barTrend,
                c.time,
                isLiveBar
              );
              const htfAlign = classifyHtfAlignment(activeBreakout.direction, barTrend);
              const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Directional Hold Close');

              const targets = computeSetupTargets({
                direction: activeBreakout.direction,
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: isBuy ? c.low : c.high,
                atr: barAtr,
                zones: causalZonesAtBar,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const gate = evaluateCostAndRegime({
                barIdx: i,
                setupKind: 'breakout_retest',
                entryPrice: targets.entryPrice,
                stopLoss: targets.stopLoss,
                tp1: targets.tp1,
                tp2: targets.tp2,
              });
              const breakdown = computeOrthogonalSRScoreBreakdown({
                zoneStrengthScore: zone.strengthScore,
                zoneTier: zone.tier,
                zoneRole,
                zoneFreshness: zone.freshness,
                mtfCount: zone.mtfCount,
                htfAlignment: htfAlign,
                structureAligned: structCtx.aligned,
                hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
                isChochOrMssReversal: structCtx.isChochOrMss,
                hasTrendlineConfluence: Boolean(linkedTlConf),
                hasPaConfirmation: true,
                paScoreBoost: paMatch?.scoreBoost ?? 5,
                bodyRatio,
                closeLocation: conviction.closeLocation,
                volumeRatio: volRatio ?? activeBreakout.volumeRatio,
                volumeBacked: zone.volumeBacked,
                regime: gate.regime,
                setupKind: 'breakout_retest',
                estimatedCostR: gate.costR,
                netRiskRewardRatio: gate.netRR1,
                clearRoomRR: targets.clearRoomRR,
              });

              markers.push({
                id: `${symbol}:${timeframe}:mk:retok:${zone.id}:${c.time}`,
                symbol,
                timeframe,
                kind: 'retest_confirmed',
                direction: activeBreakout.direction,
                sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                sourceId: zone.id,
                sourceLabel: zone.label,
                levelStrength,
                stage: 'RETEST_CONFIRMED',
                retestOutcome: 'confirmed',
                time: c.time,
                price: roundPrice(isBuy ? c.low : c.high, c.close),
                levelPrice: roundPrice(level, c.close),
                volumeRatio: volRatio,
                bodyRatio: Number(bodyRatio.toFixed(2)),
                paConfirmation: paText,
                mtfTrend: barTrend,
                structureContext: structCtx.text,
                confluenceScore: breakdown.netTotal,
                detail: `${zone.label} ${activeBreakout.direction} retest confirmed (${paText})`,
              });

              const passesTier = evaluateTierInclusion(levelStrength, zone.tier);
              const passesMtf = canDirectionPassMtf({
                mtfDir: activeBreakout.direction,
                barTrend,
                levelStrength,
              });

              if (passesTier && passesMtf) {
                let setupStatus: SmartAlertStatus = 'TRIGGERED';
                let retestOutcome: SmartTradeSetupAlert['retestOutcome'] = 'confirmed';
                let expiredAt: number | null = null;
                let expiryReason: string | undefined;

                if (targets.isOverextended) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Overextended candle (>2.0 ATR from level) — skipped';
                } else if (targets.blockedBeforeTp1) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Blocked by opposing S&R wall under 1.1:1 R:R';
                } else if (!gate.allowed) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = gate.reason;
                } else {
                  for (let k = i + 1; k <= lastClosedIdx; k++) {
                    const postBar = closedCandles[k];
                    if (isBuy) {
                      if (postBar.low <= targets.stopLoss) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'Stop-loss level reached after retest';
                        break;
                      }
                      if (postBar.high >= targets.tp2) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'TP2 target completed';
                        break;
                      }
                    } else {
                      if (postBar.high >= targets.stopLoss) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'Stop-loss level reached after retest';
                        break;
                      }
                      if (postBar.low <= targets.tp2) {
                        setupStatus = 'EXPIRED';
                        expiredAt = postBar.time * 1000;
                        expiryReason = 'TP2 target completed';
                        break;
                      }
                    }
                  }
                  if (setupStatus === 'TRIGGERED' && nowMs - c.time * 1000 > expiryMs) {
                    setupStatus = 'EXPIRED';
                    expiredAt = c.time * 1000 + expiryMs;
                    expiryReason = `Setup window (${Math.round(expiryMs / 60000)}m) expired`;
                  }
                }

                if (retestOutcome === 'failed' && i >= lastClosedIdx - 4) {
                  pushRejection({
                    id: `rej:br:${zone.id}:${c.time}`,
                    symbol,
                    timeframe,
                    direction: activeBreakout.direction,
                    setupKind: 'breakout_retest',
                    sourceLabel: zone.label,
                    time: c.time,
                    price: targets.entryPrice,
                    score: breakdown.netTotal,
                    reason: expiryReason ?? 'Retest rejected',
                    category: targets.blockedBeforeTp1
                      ? 'rr'
                      : targets.isOverextended
                        ? 'confirmation'
                        : gate.category ?? 'cost',
                  });
                }

                const breakoutTimeSec = closedCandles[activeBreakout.idx].time;
                const confirmationDetails = [
                  `${zoneRole.toUpperCase()} Level: ${levelStrength} ${zone.label} (${zone.tier}-Tier)`,
                  `1. Candle closed decisively ${isBuy ? 'above' : 'below'} zone (${Math.round(activeBreakout.bodyRatio * 100)}% body${activeBreakout.volumeRatio ? `, ${activeBreakout.volumeRatio}x vol` : ''})`,
                  `2. Pullback retest held (${paText}) · Net R:R 1:${gate.netRR1.toFixed(2)}`,
                  `Trend: ${structCtx.text} · MTF ${barTrend.toUpperCase()}`,
                ];
                if (linkedTlConf) {
                  confirmationDetails.push(`Confluence with ${linkedTlConf.trendlineKind.replace(/_/g, ' ')}`);
                }

                const retestSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${zone.id}:${activeBreakout.direction}:RETEST_CONFIRMED:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:${activeBreakout.direction}:RETEST_CONFIRMED:${breakoutTimeSec}`,
                  symbol,
                  timeframe,
                  direction: activeBreakout.direction,
                  stage: 'RETEST_CONFIRMED',
                  status: setupStatus,
                  setupKind: 'breakout_retest',
                  retestOutcome,
                  sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength,
                  levelTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: htfAlign,
                  sessionName,
                  entryZone: targets.entryZone,
                  entryPrice: targets.entryPrice,
                  stopLoss: targets.stopLoss,
                  tp1: targets.tp1,
                  tp2: targets.tp2,
                  riskRewardRatio: targets.riskRewardRatio,
                  tp2RiskReward: targets.tp2RiskReward,
                  netRiskRewardRatio: gate.netRR1,
                  netTp2RiskReward: gate.netRR2,
                  confluenceScore: breakdown.netTotal,
                  scoreBreakdown: breakdown,
                  confirmationStatusLabel:
                    setupStatus === 'EXPIRED'
                      ? retestOutcome === 'failed'
                        ? `Filtered / Skipped (${expiryReason ?? 'Blocked'})`
                        : `Completed / Expired (${expiryReason ?? 'Closed'})`
                      : `${activeBreakout.direction} Setup Ready — Retest Confirmed`,
                  confirmationDetails,
                  obstructionWarning: targets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: activeBreakout.direction,
                    stage: 'RETEST_CONFIRMED',
                    levelStrength,
                    levelTier: zone.tier,
                    mtfTrend: barTrend,
                    paPattern: paText,
                    obstructionWarning: targets.obstructionWarning,
                    volumeRatio: volRatio ?? activeBreakout.volumeRatio,
                    netRiskReward: gate.netRR1,
                  }),
                  marketStructureContext: structCtx.text,
                  mtfTrend: barTrend,
                  paPattern: paText,
                  volumeRatio: volRatio ?? activeBreakout.volumeRatio,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  marketRegime: gate.regime,
                  estimatedCostR: gate.costR,
                  breakoutTime: breakoutTimeSec * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: breakoutTimeSec * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt,
                  expiryReason,
                };
                setups.push(retestSetup);
                if (!targets.isOverextended && !targets.blockedBeforeTp1 && gate.allowed) {
                  historicalReplayCandidates.push({ setup: retestSetup, entryIdx: i });
                }
                zoneHasActiveBreakoutSetup = true;
              } else if (i >= lastClosedIdx - 3) {
                pushRejection({
                  id: `rej:mtf:${zone.id}:${c.time}`,
                  symbol,
                  timeframe,
                  direction: activeBreakout.direction,
                  setupKind: 'breakout_retest',
                  sourceLabel: zone.label,
                  time: c.time,
                  price: targets.entryPrice,
                  score: breakdown.netTotal,
                  reason: !passesTier ? `Excluded ${zone.tier}-Tier under Strict Strong Filter` : `MTF ${barTrend.toUpperCase()} opposes ${activeBreakout.direction}`,
                  category: !passesTier ? 'confirmation' : 'mtf_conflict',
                });
              }

              activeBreakout = null;
              continue;
            }
          }
        }
      }

      // B. Scan candle `i` for Breakout (`confirmed_breakout` OR pending `activeBreakout`) / False Sweep
      if (!activeBreakout) {
        const piercedAbove = c.high > zone.upper + barAtr * 0.08 && prev.close <= zone.upper + barAtr * 0.12;
        if (piercedAbove) {
          const upperWick = c.high - Math.max(c.open, c.close);
          const buyCloseLoc = (c.close - c.low) / range;
          const closedDecisivelyAbove =
            c.close > zone.upper + barBreakoutBuffer &&
            c.close > c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            buyCloseLoc >= 0.58;
          const volPass =
            volRatio === null ||
            volRatio >= config.breakoutVolumeMultiplier ||
            (c.close - zone.upper >= barBreakoutBuffer * 1.75 && bodyRatio >= 0.56);

          if (!closedDecisivelyAbove || !volPass || upperWick / range >= 0.45) {
            const structCtx = buildStructureContext('SELL', marketStructure, barTrend, c.time, isLiveBar);
            markers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'SELL',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.high, c.close),
              levelPrice: roundPrice(zone.upper, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: structCtx.text,
              confluenceScore: 45,
              detail: `Filtered false upside breakout / sweep above ${zone.label}`,
            });
          } else {
            const paMatch = findMatchingPaPattern(closedCandles, i, 'BUY', candlestickPatterns);
            const paText = paMatch?.label ?? 'Decisive Bullish Close';
            const structCtx = buildStructureContext('BUY', marketStructure, barTrend, c.time, isLiveBar);
            const htfAlign = classifyHtfAlignment('BUY', barTrend);

            // Check Signal Type 3: Immediate High-Conviction `confirmed_breakout`
            const distBeyondAtr = (c.close - zone.upper) / Math.max(1e-8, barAtr);
            const explosiveImpulse =
              bodyRatio >= 0.68 &&
              buyCloseLoc >= 0.72 &&
              distBeyondAtr <= 1.25 &&
              htfAlign === 'Aligned' &&
              (volRatio === null ? bodyRatio >= 0.76 : volRatio >= 1.45) &&
              evaluateTierInclusion(levelStrength, zone.tier);

            let emittedImmediate = false;
            if (explosiveImpulse && !isLowEfficiencyChop(closedCandles, i, volRatio)) {
              const boTargets = computeSetupTargets({
                direction: 'BUY',
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: Math.min(c.low, zone.lower),
                atr: barAtr,
                zones: causalZonesAtBar,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const boGate = evaluateCostAndRegime({
                barIdx: i,
                setupKind: 'confirmed_breakout',
                entryPrice: boTargets.entryPrice,
                stopLoss: boTargets.stopLoss,
                tp1: boTargets.tp1,
                tp2: boTargets.tp2,
              });
              if (!boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boGate.allowed) {
                const breakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: htfAlign,
                  structureAligned: structCtx.aligned,
                  hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
                  isChochOrMssReversal: structCtx.isChochOrMss,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  hasPaConfirmation: true,
                  paScoreBoost: paMatch?.scoreBoost ?? 6,
                  bodyRatio,
                  closeLocation: buyCloseLoc,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: boGate.regime,
                  setupKind: 'confirmed_breakout',
                  estimatedCostR: boGate.costR,
                  netRiskRewardRatio: boGate.netRR1,
                  clearRoomRR: boTargets.clearRoomRR,
                });
                const boExpired = nowMs - c.time * 1000 > expiryMs;
                const confBoSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${zone.id}:BUY:CONFIRMED_BO:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:BUY:RETEST_CONFIRMED:cbo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: 'BUY',
                  stage: 'RETEST_CONFIRMED',
                  status: boExpired ? 'EXPIRED' : 'TRIGGERED',
                  setupKind: 'confirmed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength,
                  levelTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: htfAlign,
                  sessionName,
                  entryZone: boTargets.entryZone,
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  riskRewardRatio: boTargets.riskRewardRatio,
                  tp2RiskReward: boTargets.tp2RiskReward,
                  netRiskRewardRatio: boGate.netRR1,
                  netTp2RiskReward: boGate.netRR2,
                  confluenceScore: breakdown.netTotal,
                  scoreBreakdown: breakdown,
                  confirmationStatusLabel: 'BUY Confirmed Breakout — High-Displacement Expansion',
                  confirmationDetails: [
                    `${zoneRole.toUpperCase()} ${zone.label} (${zone.tier}-Tier) cleanly broken`,
                    `Displacement: ${Math.round(bodyRatio * 100)}% body${volRatio ? ` · ${volRatio}x vol` : ''}`,
                    `Net R:R 1:${boGate.netRR1.toFixed(2)} after ${boGate.costR.toFixed(2)}R cost`,
                  ],
                  obstructionWarning: boTargets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: 'BUY',
                    stage: 'RETEST_CONFIRMED',
                    levelStrength,
                    levelTier: zone.tier,
                    mtfTrend: barTrend,
                    paPattern: paText,
                    obstructionWarning: boTargets.obstructionWarning,
                    volumeRatio: volRatio,
                    netRiskReward: boGate.netRR1,
                  }),
                  marketStructureContext: structCtx.text,
                  mtfTrend: barTrend,
                  paPattern: paText,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  marketRegime: boGate.regime,
                  estimatedCostR: boGate.costR,
                  breakoutTime: c.time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: c.time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: boExpired ? c.time * 1000 + expiryMs : null,
                };
                historicalReplayCandidates.push({ setup: confBoSetup, entryIdx: i });
                if (i >= lastClosedIdx - 1) {
                  setups.push(confBoSetup);
                  zoneHasActiveBreakoutSetup = true;
                }
                emittedImmediate = true;
              }
            }

            const confScore = Math.min(
              95,
              Math.round(
                44 +
                  (levelStrength === 'Strong' ? 12 : 5) +
                  (structCtx.aligned ? 10 : 0) +
                  (paMatch ? paMatch.scoreBoost : 4) +
                  (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
                  (volRatio && volRatio >= config.breakoutVolumeMultiplier ? 8 : 2)
              )
            );
            markers.push({
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: 'BUY',
              sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'pending',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(zone.upper, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: paText,
              mtfTrend: barTrend,
              structureContext: structCtx.text,
              confluenceScore: confScore,
              detail: `Confirmed bullish breakout above ${zone.label} (${paText})`,
            });
            breakoutActivityBars.add(i);
            activeBreakout = {
              idx: i,
              direction: 'BUY',
              boundary: zone.upper,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: paText,
              emittedImmediateConfirmed: emittedImmediate,
            };
          }
          continue;
        }

        const piercedBelow = c.low < zone.lower - barAtr * 0.08 && prev.close >= zone.lower - barAtr * 0.12;
        if (piercedBelow) {
          const lowerWick = Math.min(c.open, c.close) - c.low;
          const sellCloseLoc = (c.high - c.close) / range;
          const closedDecisivelyBelow =
            c.close < zone.lower - barBreakoutBuffer &&
            c.close < c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            sellCloseLoc >= 0.58;
          const volPass =
            volRatio === null ||
            volRatio >= config.breakoutVolumeMultiplier ||
            (zone.lower - c.close >= barBreakoutBuffer * 1.75 && bodyRatio >= 0.56);

          if (!closedDecisivelyBelow || !volPass || lowerWick / range >= 0.45) {
            const structCtx = buildStructureContext('BUY', marketStructure, barTrend, c.time, isLiveBar);
            markers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'BUY',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.low, c.close),
              levelPrice: roundPrice(zone.lower, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: structCtx.text,
              confluenceScore: 45,
              detail: `Filtered false downside breakout / sweep below ${zone.label}`,
            });
          } else {
            const paMatch = findMatchingPaPattern(closedCandles, i, 'SELL', candlestickPatterns);
            const paText = paMatch?.label ?? 'Decisive Bearish Close';
            const structCtx = buildStructureContext('SELL', marketStructure, barTrend, c.time, isLiveBar);
            const htfAlign = classifyHtfAlignment('SELL', barTrend);

            const distBeyondAtr = (zone.lower - c.close) / Math.max(1e-8, barAtr);
            const explosiveImpulse =
              bodyRatio >= 0.68 &&
              sellCloseLoc >= 0.72 &&
              distBeyondAtr <= 1.25 &&
              htfAlign === 'Aligned' &&
              (volRatio === null ? bodyRatio >= 0.76 : volRatio >= 1.45) &&
              evaluateTierInclusion(levelStrength, zone.tier);

            let emittedImmediate = false;
            if (explosiveImpulse && !isLowEfficiencyChop(closedCandles, i, volRatio)) {
              const boTargets = computeSetupTargets({
                direction: 'SELL',
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: Math.max(c.high, zone.upper),
                atr: barAtr,
                zones: causalZonesAtBar,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const boGate = evaluateCostAndRegime({
                barIdx: i,
                setupKind: 'confirmed_breakout',
                entryPrice: boTargets.entryPrice,
                stopLoss: boTargets.stopLoss,
                tp1: boTargets.tp1,
                tp2: boTargets.tp2,
              });
              if (!boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boGate.allowed) {
                const breakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: htfAlign,
                  structureAligned: structCtx.aligned,
                  hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
                  isChochOrMssReversal: structCtx.isChochOrMss,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  hasPaConfirmation: true,
                  paScoreBoost: paMatch?.scoreBoost ?? 6,
                  bodyRatio,
                  closeLocation: sellCloseLoc,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: boGate.regime,
                  setupKind: 'confirmed_breakout',
                  estimatedCostR: boGate.costR,
                  netRiskRewardRatio: boGate.netRR1,
                  clearRoomRR: boTargets.clearRoomRR,
                });
                const boExpired = nowMs - c.time * 1000 > expiryMs;
                const confBoSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${zone.id}:SELL:CONFIRMED_BO:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:SELL:RETEST_CONFIRMED:cbo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: 'SELL',
                  stage: 'RETEST_CONFIRMED',
                  status: boExpired ? 'EXPIRED' : 'TRIGGERED',
                  setupKind: 'confirmed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength,
                  levelTier: zone.tier,
                  zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: htfAlign,
                  sessionName,
                  entryZone: boTargets.entryZone,
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  riskRewardRatio: boTargets.riskRewardRatio,
                  tp2RiskReward: boTargets.tp2RiskReward,
                  netRiskRewardRatio: boGate.netRR1,
                  netTp2RiskReward: boGate.netRR2,
                  confluenceScore: breakdown.netTotal,
                  scoreBreakdown: breakdown,
                  confirmationStatusLabel: 'SELL Confirmed Breakdown — High-Displacement Expansion',
                  confirmationDetails: [
                    `${zoneRole.toUpperCase()} ${zone.label} (${zone.tier}-Tier) cleanly broken`,
                    `Displacement: ${Math.round(bodyRatio * 100)}% body${volRatio ? ` · ${volRatio}x vol` : ''}`,
                    `Net R:R 1:${boGate.netRR1.toFixed(2)} after ${boGate.costR.toFixed(2)}R cost`,
                  ],
                  obstructionWarning: boTargets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: 'SELL',
                    stage: 'RETEST_CONFIRMED',
                    levelStrength,
                    levelTier: zone.tier,
                    mtfTrend: barTrend,
                    paPattern: paText,
                    obstructionWarning: boTargets.obstructionWarning,
                    volumeRatio: volRatio,
                    netRiskReward: boGate.netRR1,
                  }),
                  marketStructureContext: structCtx.text,
                  mtfTrend: barTrend,
                  paPattern: paText,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: Boolean(linkedTlConf),
                  marketRegime: boGate.regime,
                  estimatedCostR: boGate.costR,
                  breakoutTime: c.time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: c.time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: boExpired ? c.time * 1000 + expiryMs : null,
                };
                historicalReplayCandidates.push({ setup: confBoSetup, entryIdx: i });
                if (i >= lastClosedIdx - 1) {
                  setups.push(confBoSetup);
                  zoneHasActiveBreakoutSetup = true;
                }
                emittedImmediate = true;
              }
            }

            const confScore = Math.min(
              95,
              Math.round(
                44 +
                  (levelStrength === 'Strong' ? 12 : 5) +
                  (structCtx.aligned ? 10 : 0) +
                  (paMatch ? paMatch.scoreBoost : 4) +
                  (linkedTlConf ? linkedTlConf.scoreBoost : 0) +
                  (volRatio && volRatio >= config.breakoutVolumeMultiplier ? 8 : 2)
              )
            );
            markers.push({
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:SELL:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: 'SELL',
              sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'pending',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(zone.lower, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: paText,
              mtfTrend: barTrend,
              structureContext: structCtx.text,
              confluenceScore: confScore,
              detail: `Confirmed bearish breakout below ${zone.label} (${paText})`,
            });
            breakoutActivityBars.add(i);
            activeBreakout = {
              idx: i,
              direction: 'SELL',
              boundary: zone.lower,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: paText,
              emittedImmediateConfirmed: emittedImmediate,
            };
          }
        }
      }
    }

    // Stage 2 Pending Breakout Watch
    const liveBarTrend = getBarTrend(lastClosedIdx, lastClosedTime, lastClosedIdx);
    const liveZones = getCausalZonesAtTime(lastClosedTime);
    const liveBarAtr = atrSeries[lastClosedIdx];
    if (
      activeBreakout &&
      !activeBreakout.emittedImmediateConfirmed &&
      evaluateTierInclusion(levelStrength, zone.tier) &&
      canDirectionPassMtf({
        mtfDir: activeBreakout.direction,
        barTrend: liveBarTrend,
        levelStrength,
      })
    ) {
      const boBar = closedCandles[activeBreakout.idx];
      const structCtx = buildStructureContext(
        activeBreakout.direction,
        marketStructure,
        liveBarTrend,
        lastClosedTime,
        true
      );
      const isBuy = activeBreakout.direction === 'BUY';
      const targets = computeSetupTargets({
        direction: activeBreakout.direction,
        entryPrice: activeBreakout.boundary,
        boundaryLow: zone.lower,
        boundaryHigh: zone.upper,
        retestWickExtreme: isBuy ? zone.lower : zone.upper,
        atr: liveBarAtr,
        zones: liveZones,
        minRiskReward: config.minRiskReward,
        referencePrice: currentPrice,
      });

      if (!targets.blockedBeforeTp1) {
        const liveGate = evaluateCostAndRegime({
          barIdx: lastClosedIdx,
          setupKind: 'breakout_retest',
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
        });
        const liveAlign = classifyHtfAlignment(activeBreakout.direction, liveBarTrend);
        const breakdown = computeOrthogonalSRScoreBreakdown({
          zoneStrengthScore: zone.strengthScore,
          zoneTier: zone.tier,
          zoneRole,
          zoneFreshness: zone.freshness,
          mtfCount: zone.mtfCount,
          htfAlignment: liveAlign,
          structureAligned: structCtx.aligned,
          hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
          hasTrendlineConfluence: Boolean(linkedTlConf),
          hasPaConfirmation: true,
          paScoreBoost: 5,
          bodyRatio: activeBreakout.bodyRatio,
          closeLocation: 0.72,
          volumeRatio: activeBreakout.volumeRatio,
          volumeBacked: zone.volumeBacked,
          regime: liveGate.regime,
          setupKind: 'breakout_retest',
          estimatedCostR: liveGate.costR,
          netRiskRewardRatio: liveGate.netRR1,
          clearRoomRR: targets.clearRoomRR,
        });

        setups.push({
          id: `${symbol}:${timeframe}:setup:${zone.id}:${activeBreakout.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          dedupeKey: `${symbol}:${timeframe}:${zone.id}:${activeBreakout.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          symbol,
          timeframe,
          direction: activeBreakout.direction,
          stage: 'BREAKOUT_CONFIRMED',
          status: 'ACTIVE',
          setupKind: 'breakout_retest',
          retestOutcome: 'pending',
          sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength,
          levelTier: zone.tier,
          zoneRole,
          zoneFreshness: zone.freshness,
          htfAlignment: liveAlign,
          sessionName: classifyTradingSessionBucket(boBar.time),
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          netRiskRewardRatio: liveGate.netRR1,
          netTp2RiskReward: liveGate.netRR2,
          confluenceScore: breakdown.netTotal,
          scoreBreakdown: breakdown,
          confirmationStatusLabel:
            activeBreakout.direction === 'BUY'
              ? 'Bullish Breakout Confirmed — Wait for Retest'
              : 'Bearish Breakdown Confirmed — Wait for Retest',
          confirmationDetails: [
            `${zoneRole.toUpperCase()} ${zone.label} (${zone.tier}-Tier)`,
            `Confirmed close ${activeBreakout.direction === 'BUY' ? 'above resistance' : 'below support'} (${activeBreakout.paLabel})`,
            'Wait for price to pull back and hold the broken level before entering',
            `Trend: ${structCtx.text} · MTF ${liveBarTrend.toUpperCase()}`,
          ],
          obstructionWarning: targets.obstructionWarning,
          checklist: buildSetupChecklist({
            direction: activeBreakout.direction,
            stage: 'BREAKOUT_CONFIRMED',
            levelStrength,
            levelTier: zone.tier,
            mtfTrend: liveBarTrend,
            paPattern: activeBreakout.paLabel,
            obstructionWarning: targets.obstructionWarning,
            volumeRatio: activeBreakout.volumeRatio,
            netRiskReward: liveGate.netRR1,
          }),
          marketStructureContext: structCtx.text,
          mtfTrend: liveBarTrend,
          paPattern: activeBreakout.paLabel,
          volumeRatio: activeBreakout.volumeRatio,
          hasTrendlineConfluence: Boolean(linkedTlConf),
          marketRegime: liveGate.regime,
          estimatedCostR: liveGate.costR,
          breakoutTime: boBar.time * 1000,
          retestTime: null,
          detectedAt: boBar.time * 1000,
          updatedAt: nowMs,
          triggeredAt: null,
          expiredAt: null,
        });
        zoneHasActiveBreakoutSetup = true;
      }
    }

    // C. Causal Zone Bounce / Liquidity Sweep / Zone Flip / Trend Continuation / Range Rejection Loop
    if (levelStrength === 'Strong') {
      let lastBounceIdx = -10;
      for (let bIdx = scanStartIdx; bIdx <= lastClosedIdx; bIdx++) {
        if (bIdx - lastBounceIdx < 5) continue;
        if (breakoutActivityBars.has(bIdx)) continue;
        const bc = closedCandles[bIdx];
        const causalZone = getCausalZoneAtBar(zone, bc.time);
        if (!causalZone) continue;

        const prevBc = closedCandles[bIdx - 1];
        const barAtr = getCausalBarAtr(bIdx);
        const barDynFactor = dynFactorSeries[bIdx];
        const barRetestTol = barAtr * config.retestToleranceAtr * barDynFactor;
        const barTrend = getBarTrend(bIdx, bc.time, lastClosedIdx);
        const isLiveBar = bIdx === lastClosedIdx;
        const causalZonesAtBar = getCausalZonesAtTime(bc.time);
        const barRegimeFeat = regimeSeries.length > bIdx ? regimeSeries[bIdx] : null;
        const barSession = classifyTradingSessionBucket(bc.time);

        const causalSide: 'support' | 'resistance' = causalZone.isFlip
          ? causalZone.kind
          : prevBc.close >= zone.midpoint || (bc.open >= zone.midpoint && bc.close > zone.upper)
            ? 'support'
            : causalZone.kind;
        const bounceDir: SignalDirection = causalSide === 'support' ? 'BUY' : 'SELL';

        const bRange = Math.max(1e-8, bc.high - bc.low);
        const bodyRatio = Math.abs(bc.close - bc.open) / bRange;
        const paMatch = findMatchingPaPattern(closedCandles, bIdx, bounceDir, candlestickPatterns);
        const conviction = getCandleConviction(bc, bounceDir);
        const avgVol = getAvgVolume(bIdx);
        const bVolRatio =
          avgVol > 0 && bc.volume > 0 ? Number((bc.volume / avgVol).toFixed(2)) : null;
        if (isLowEfficiencyChop(closedCandles, bIdx, bVolRatio)) continue;

        const isSweepReclaim =
          bounceDir === 'BUY'
            ? bc.low < zone.lower && bc.close > zone.upper && bc.close > bc.open
            : bc.high > zone.upper && bc.close < zone.lower && bc.close < bc.open;

        const touchedAndRejected =
          bounceDir === 'BUY'
            ? bc.low <= zone.upper + barRetestTol * 0.4 &&
              bc.low >= zone.lower - barAtr * 1.1 &&
              bc.close > bc.open &&
              bc.close > zone.upper &&
              conviction.hasStrongConviction &&
              (isSweepReclaim || Boolean(paMatch))
            : bc.high >= zone.lower - barRetestTol * 0.4 &&
              bc.high <= zone.upper + barAtr * 1.1 &&
              bc.close < bc.open &&
              bc.close < zone.lower &&
              conviction.hasStrongConviction &&
              (isSweepReclaim || Boolean(paMatch));

        if (!touchedAndRejected) continue;

        const structCtx = buildStructureContext(bounceDir, marketStructure, barTrend, bc.time, isLiveBar);
        const htfAlign = classifyHtfAlignment(bounceDir, barTrend);
        const boundedCorridor = hasBoundedCorridorAtBar(causalZonesAtBar, bc.close, barAtr);
        const isRangeRegime =
          boundedCorridor &&
          (barRegimeFeat?.regime === 'Ranging' ||
            barRegimeFeat?.regime === 'Low Volatility' ||
            barTrend === 'consolidation');

        const specificSetupKind = resolveBounceRejectionKind({
          direction: bounceDir,
          zone: causalZone,
          isSweepReclaim,
          isRangeRegime,
          htfAlignment: htfAlign,
          hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
          structureAligned: structCtx.aligned,
        });

        const passesMtf = canDirectionPassMtf({
          mtfDir: bounceDir,
          barTrend,
          allowStrongCounterReversal:
            specificSetupKind === 'liquidity_sweep_reversal' ||
            specificSetupKind === 'range_rejection',
          hasChochOrSweep: isSweepReclaim || structCtx.isChochOrMss,
          levelStrength,
        });
        if (!passesMtf) {
          if (bIdx >= lastClosedIdx - 3) {
            pushRejection({
              id: `rej:mtf:${zone.id}:${bc.time}`,
              symbol,
              timeframe,
              direction: bounceDir,
              setupKind: specificSetupKind,
              sourceLabel: zone.label,
              time: bc.time,
              price: bc.close,
              score: 0,
              reason: `MTF ${barTrend.toUpperCase()} opposes ${formatSRSetupKindLabel(specificSetupKind)}`,
              category: 'mtf_conflict',
            });
          }
          continue;
        }

        lastBounceIdx = bIdx;

        const paText = isSweepReclaim
          ? `${bounceDir === 'BUY' ? 'Sweep & Reclaim' : 'Upside Sweep & Rejection'}${paMatch ? ` · ${paMatch.label}` : ''}`
          : paMatch?.label ?? `${bounceDir === 'BUY' ? 'Support' : 'Resistance'} Pin Rejection`;

        const targets = computeSetupTargets({
          direction: bounceDir,
          entryPrice: bc.close,
          boundaryLow: zone.lower,
          boundaryHigh: zone.upper,
          retestWickExtreme: bounceDir === 'BUY' ? bc.low : bc.high,
          atr: barAtr,
          zones: causalZonesAtBar,
          minRiskReward: config.minRiskReward,
          referencePrice: bc.close,
          capToOppositeWall: specificSetupKind === 'range_rejection',
        });

        const gate = evaluateCostAndRegime({
          barIdx: bIdx,
          setupKind: specificSetupKind,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          hasBoundedRange: boundedCorridor,
        });

        const breakdown = computeOrthogonalSRScoreBreakdown({
          zoneStrengthScore: zone.strengthScore,
          zoneTier: zone.tier,
          zoneRole,
          zoneFreshness: causalZone.freshness,
          mtfCount: zone.mtfCount,
          htfAlignment: htfAlign,
          structureAligned: structCtx.aligned,
          hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
          isChochOrMssReversal: structCtx.isChochOrMss || isSweepReclaim,
          hasTrendlineConfluence: Boolean(linkedTlConf),
          hasPaConfirmation: true,
          paScoreBoost: paMatch?.scoreBoost ?? 6,
          isSweepReclaim,
          bodyRatio,
          closeLocation: conviction.closeLocation,
          volumeRatio: bVolRatio,
          volumeBacked: zone.volumeBacked,
          regime: gate.regime,
          setupKind: specificSetupKind,
          estimatedCostR: gate.costR,
          netRiskRewardRatio: gate.netRR1,
          clearRoomRR: targets.clearRoomRR,
        });

        markers.push({
          id: `${symbol}:${timeframe}:mk:bounce:${zone.id}:${bc.time}`,
          symbol,
          timeframe,
          kind: 'bounce_confirmed',
          direction: bounceDir,
          sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength,
          stage: 'RETEST_CONFIRMED',
          retestOutcome: 'confirmed',
          time: bc.time,
          price: roundPrice(bounceDir === 'BUY' ? bc.low : bc.high, bc.close),
          levelPrice: roundPrice(zone.midpoint, bc.close),
          volumeRatio: bVolRatio,
          bodyRatio: Number(bodyRatio.toFixed(2)),
          paConfirmation: paText,
          mtfTrend: barTrend,
          structureContext: structCtx.text,
          confluenceScore: breakdown.netTotal,
          detail: `${zone.label} ${formatSRSetupKindLabel(specificSetupKind)} (${paText})`,
        });

        const bounceFiltered = targets.isOverextended || targets.blockedBeforeTp1 || !gate.allowed;
        const bounceExpiryReason = targets.isOverextended
          ? 'Overextended candle (>2.0 ATR from level) — skipped'
          : targets.blockedBeforeTp1
            ? 'Blocked by opposing S&R wall under 1.1:1 R:R'
            : !gate.allowed
              ? gate.reason
              : undefined;

        if (bounceFiltered && bIdx >= lastClosedIdx - 4) {
          pushRejection({
            id: `rej:bounce:${zone.id}:${bc.time}`,
            symbol,
            timeframe,
            direction: bounceDir,
            setupKind: specificSetupKind,
            sourceLabel: zone.label,
            time: bc.time,
            price: targets.entryPrice,
            score: breakdown.netTotal,
            reason: bounceExpiryReason ?? 'Filtered',
            category: targets.isOverextended
              ? 'confirmation'
              : targets.blockedBeforeTp1
                ? 'rr'
                : gate.category ?? 'cost',
          });
        }

        const kindDisplay = formatSRSetupKindLabel(specificSetupKind);
        const bounceSetup: SmartTradeSetupAlert = {
          id: `${symbol}:${timeframe}:setup:${zone.id}:${bounceDir}:BOUNCE:${bc.time}`,
          dedupeKey: `${symbol}:${timeframe}:${zone.id}:${bounceDir}:RETEST_CONFIRMED:bounce:${bc.time}`,
          symbol,
          timeframe,
          direction: bounceDir,
          stage: 'RETEST_CONFIRMED',
          status: bounceFiltered ? 'EXPIRED' : 'TRIGGERED',
          setupKind: specificSetupKind,
          retestOutcome: bounceFiltered ? 'failed' : 'confirmed',
          sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength,
          levelTier: zone.tier,
          zoneRole,
          zoneFreshness: causalZone.freshness,
          htfAlignment: htfAlign,
          sessionName: barSession,
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          netRiskRewardRatio: gate.netRR1,
          netTp2RiskReward: gate.netRR2,
          confluenceScore: breakdown.netTotal,
          scoreBreakdown: breakdown,
          confirmationStatusLabel: bounceFiltered
            ? `Filtered / Skipped (${bounceExpiryReason})`
            : `${bounceDir} Setup Ready — ${kindDisplay}`,
          confirmationDetails: [
            `${zoneRole.toUpperCase()} ${zone.tier}-Tier ${zone.label} (${causalZone.freshness})`,
            `Confirmed ${kindDisplay} (${paText})`,
            `Net R:R 1:${gate.netRR1.toFixed(2)} after ${gate.costR.toFixed(2)}R cost · MTF ${barTrend.toUpperCase()}`,
          ],
          obstructionWarning: targets.obstructionWarning,
          checklist: buildSetupChecklist({
            direction: bounceDir,
            stage: 'RETEST_CONFIRMED',
            levelStrength,
            levelTier: zone.tier,
            mtfTrend: barTrend,
            paPattern: paText,
            obstructionWarning: targets.obstructionWarning,
            volumeRatio: bVolRatio,
            netRiskReward: gate.netRR1,
          }),
          marketStructureContext: structCtx.text,
          mtfTrend: barTrend,
          paPattern: paText,
          volumeRatio: bVolRatio,
          hasTrendlineConfluence: Boolean(linkedTlConf),
          marketRegime: gate.regime,
          estimatedCostR: gate.costR,
          breakoutTime: null,
          retestTime: bc.time * 1000,
          detectedAt: bc.time * 1000,
          updatedAt: bc.time * 1000,
          triggeredAt: bc.time * 1000,
          expiredAt: bounceFiltered ? bc.time * 1000 : null,
          expiryReason: bounceExpiryReason,
        };

        if (!bounceFiltered) {
          historicalReplayCandidates.push({ setup: bounceSetup, entryIdx: bIdx });
        }
        if (!zoneHasActiveBreakoutSetup && bIdx >= lastClosedIdx - 2) {
          setups.push(bounceSetup);
          zoneHasActiveBreakoutSetup = true;
        }
      }
    }

    // D. Stage 1 Approach Watch
    if (!zoneHasActiveBreakoutSetup && isZoneObservableAt(zone, lastClosedTime) && zone.status !== 'Invalidated') {
      const distToZone =
        currentPrice > zone.upper
          ? currentPrice - zone.upper
          : currentPrice < zone.lower
            ? zone.lower - currentPrice
            : 0;
      const insideZone = distToZone === 0;
      const distAtr = distToZone / safeAtr;

      if (distAtr <= config.approachDistanceAtr && (distAtr > 0.04 || insideZone)) {
        const approachDir: SignalDirection = zone.kind === 'support' ? 'BUY' : 'SELL';
        if (
          evaluateTierInclusion(levelStrength, zone.tier) &&
          canDirectionPassMtf({
            mtfDir: approachDir,
            barTrend: liveBarTrend,
            levelStrength,
          })
        ) {
          const structCtx = buildStructureContext(
            approachDir,
            marketStructure,
            liveBarTrend,
            lastClosedTime,
            true
          );
          const targets = computeSetupTargets({
            direction: approachDir,
            entryPrice: approachDir === 'BUY' ? zone.upper : zone.lower,
            boundaryLow: zone.lower,
            boundaryHigh: zone.upper,
            retestWickExtreme: approachDir === 'BUY' ? zone.lower : zone.upper,
            atr: liveBarAtr,
            zones: liveZones,
            minRiskReward: config.minRiskReward,
            referencePrice: currentPrice,
          });
          const liveGate = evaluateCostAndRegime({
            barIdx: lastClosedIdx,
            setupKind: approachDir === 'BUY' ? 'support_rejection_buy' : 'resistance_rejection_sell',
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
          });
          const liveAlign = classifyHtfAlignment(approachDir, liveBarTrend);
          const breakdown = computeOrthogonalSRScoreBreakdown({
            zoneStrengthScore: zone.strengthScore,
            zoneTier: zone.tier,
            zoneRole,
            zoneFreshness: zone.freshness,
            mtfCount: zone.mtfCount,
            htfAlignment: liveAlign,
            structureAligned: structCtx.aligned,
            hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
            hasTrendlineConfluence: Boolean(linkedTlConf),
            hasPaConfirmation: false,
            bodyRatio: 0.4,
            closeLocation: 0.55,
            volumeRatio: null,
            volumeBacked: zone.volumeBacked,
            regime: liveGate.regime,
            setupKind: approachDir === 'BUY' ? 'support_rejection_buy' : 'resistance_rejection_sell',
            estimatedCostR: liveGate.costR,
            netRiskRewardRatio: liveGate.netRR1,
            clearRoomRR: targets.clearRoomRR,
          });

          const marker: BreakoutRetestMarker = {
            id: `${symbol}:${timeframe}:mk:app:${zone.id}:${closedCandles[lastClosedIdx].time}`,
            symbol,
            timeframe,
            kind: 'approach',
            direction: approachDir,
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            stage: 'APPROACH',
            time: closedCandles[lastClosedIdx].time,
            price: roundPrice(currentPrice, currentPrice),
            levelPrice: roundPrice(zone.midpoint, currentPrice),
            volumeRatio: null,
            bodyRatio: 0,
            paConfirmation: `${distAtr.toFixed(2)} ATR away`,
            mtfTrend: liveBarTrend,
            structureContext: structCtx.text,
            confluenceScore: breakdown.netTotal,
            detail:
              approachDir === 'BUY'
                ? `Price is approaching ${levelStrength} Support (${zone.label})`
                : `Price is approaching ${levelStrength} Resistance (${zone.label})`,
          };

          const setup: SmartTradeSetupAlert = {
            id: `${symbol}:${timeframe}:setup:${zone.id}:${approachDir}:APPROACH`,
            dedupeKey: `${symbol}:${timeframe}:${zone.id}:${approachDir}:APPROACH`,
            symbol,
            timeframe,
            direction: approachDir,
            stage: 'APPROACH',
            status: 'ACTIVE',
            setupKind: 'approach_watch',
            retestOutcome: 'pending',
            sourceType: linkedTlConf ? 'confluence' : 'sr_zone',
            sourceId: zone.id,
            sourceLabel: zone.label,
            levelStrength,
            levelTier: zone.tier,
            zoneRole,
            zoneFreshness: zone.freshness,
            htfAlignment: liveAlign,
            sessionName: classifyTradingSessionBucket(closedCandles[lastClosedIdx].time),
            entryZone: targets.entryZone,
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskRewardRatio: targets.riskRewardRatio,
            tp2RiskReward: targets.tp2RiskReward,
            netRiskRewardRatio: liveGate.netRR1,
            netTp2RiskReward: liveGate.netRR2,
            confluenceScore: breakdown.netTotal,
            scoreBreakdown: breakdown,
            confirmationStatusLabel:
              approachDir === 'BUY'
                ? `Approaching ${levelStrength} Support — Watch for Bounce`
                : `Approaching ${levelStrength} Resistance — Watch for Rejection`,
            confirmationDetails: [
              `${distAtr.toFixed(2)} ATR away from ${zone.label} (${zoneRole.toUpperCase()} ${zone.tier}-Tier)`,
              'Watch alert only — wait for bounce rejection or confirmed breakout',
              `Net R:R est. 1:${liveGate.netRR1.toFixed(2)} · Trend ${structCtx.text}`,
            ],
            obstructionWarning: targets.obstructionWarning,
            checklist: buildSetupChecklist({
              direction: approachDir,
              stage: 'APPROACH',
              levelStrength,
              levelTier: zone.tier,
              mtfTrend: liveBarTrend,
              paPattern: null,
              obstructionWarning: targets.obstructionWarning,
              volumeRatio: null,
              netRiskReward: liveGate.netRR1,
            }),
            marketStructureContext: structCtx.text,
            mtfTrend: liveBarTrend,
            paPattern: null,
            volumeRatio: null,
            hasTrendlineConfluence: Boolean(linkedTlConf),
            marketRegime: liveGate.regime,
            estimatedCostR: liveGate.costR,
            breakoutTime: null,
            retestTime: null,
            detectedAt: nowMs,
            updatedAt: nowMs,
            triggeredAt: null,
            expiredAt: null,
          };

          if (!targets.blockedBeforeTp1) {
            approachCandidates.push({ setup, marker, distAtr });
          }
        }
      }
    }
  }

  // 3. Trendline Breakout, Retest & Approach Evaluation (`trendline_retest`)
  for (const tl of trendlines) {
    if (tl.status === 'invalidated' && !tl.invalidationTime) continue;
    const tlConf = trendlineConfluences.find((c) => c.trendlineId === tl.id) ?? null;
    const tlStrength = getTrendlineStrength(tl, tlConf);
    const tlTier: SRZoneTier | 'TL' = tlConf?.srTier ?? 'TL';
    const tlLabel =
      tl.kind === 'bullish_support' ? 'Ascending Support TL' : 'Descending Resistance TL';

    const p2Idx = timeToIndex.get(tl.p2Time) ?? tl.p2Index ?? scanStartIdx;
    const tlConfirmSec = tl.confirmationTime ?? tl.p2Time;
    const tlStartIdx = Math.max(scanStartIdx, p2Idx + 1);

    let tlActiveBreak: {
      idx: number;
      direction: SignalDirection;
      linePrice: number;
      volumeRatio: number | null;
      bodyRatio: number;
      paLabel: string;
    } | null = null;
    let tlHasBreakoutSetup = false;

    for (let i = tlStartIdx; i <= lastClosedIdx; i++) {
      const c = closedCandles[i];
      if (tlConfirmSec > c.time) continue;
      if (tl.invalidationTime !== undefined && tl.invalidationTime !== null && tl.invalidationTime <= c.time) {
        tlActiveBreak = null;
        break;
      }

      const barAtr = getCausalBarAtr(i);
      const barDynFactor = dynFactorSeries[i];
      const barRetestTol = barAtr * config.retestToleranceAtr * barDynFactor;
      const barBreakoutBuffer = barAtr * config.breakoutCloseBufferAtr * barDynFactor;
      const barTrend = getBarTrend(i, c.time, lastClosedIdx);
      const causalZonesAtBar = getCausalZonesAtTime(c.time);
      const isLiveBar = i === lastClosedIdx;

      const linePrice = projectTrendlinePriceAt(tl, closedCandles, i, timeToIndex);
      const range = Math.max(1e-8, c.high - c.low);
      const body = Math.abs(c.close - c.open);
      const bodyRatio = body / range;
      const avgVol = getAvgVolume(i);
      const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

      if (tlActiveBreak) {
        const barsSince = i - tlActiveBreak.idx;
        if (barsSince > config.retestMaxBars) {
          tlActiveBreak = null;
        } else {
          const isBuy = tlActiveBreak.direction === 'BUY';
          const failed = isBuy
            ? c.close < linePrice - barAtr * 0.28
            : c.close > linePrice + barAtr * 0.28;

          if (failed) {
            const structCtx = buildStructureContext(
              tlActiveBreak.direction,
              marketStructure,
              barTrend,
              c.time,
              isLiveBar
            );
            markers.push({
              id: `${symbol}:${timeframe}:mk:tlretfail:${tl.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'tl_retest_failed',
              direction: tlActiveBreak.direction,
              sourceType: tlConf ? 'confluence' : 'trendline',
              sourceId: tl.id,
              sourceLabel: tlLabel,
              levelStrength: tlStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'failed',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(linePrice, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'TL Retest Failed',
              mtfTrend: barTrend,
              structureContext: structCtx.text,
              confluenceScore: 34,
              detail: `${tlLabel} retest failed back across trendline`,
            });
            tlActiveBreak = null;
            continue;
          }

          const touchedTl = isBuy
            ? c.low <= linePrice + barRetestTol && c.low >= linePrice - barRetestTol * 0.75
            : c.high >= linePrice - barRetestTol && c.high <= linePrice + barRetestTol * 0.75;

          if (touchedTl) {
            const paMatch = findMatchingPaPattern(closedCandles, i, tlActiveBreak.direction, candlestickPatterns);
            const conviction = getCandleConviction(c, tlActiveBreak.direction);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            const upperWick = c.high - Math.max(c.open, c.close);
            const rejWickRatio = (isBuy ? lowerWick : upperWick) / range;
            const wickConfirm = rejWickRatio >= 0.36 && conviction.closeLocation >= 0.65;
            const strictBodyOrPin = isBuy
              ? (c.close > c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68)
              : (c.close < c.open && bodyRatio >= 0.34) ||
                (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const retestVolOk =
              volRatio === null ||
              volRatio >= 0.85 ||
              (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
            const paOk =
              !config.requirePaConfirmationOnRetest ||
              Boolean(paMatch) ||
              wickConfirm;
            const directionalHold = isBuy
              ? c.close > linePrice + barAtr * 0.02 && strictBodyOrPin
              : c.close < linePrice - barAtr * 0.02 && strictBodyOrPin;

            if (
              directionalHold &&
              conviction.hasStrongConviction &&
              retestVolOk &&
              paOk &&
              !isLowEfficiencyChop(closedCandles, i, volRatio)
            ) {
              const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Trendline Flip Retest Hold');
              const structCtx = buildStructureContext(
                tlActiveBreak.direction,
                marketStructure,
                barTrend,
                c.time,
                isLiveBar
              );
              const htfAlign = classifyHtfAlignment(tlActiveBreak.direction, barTrend);
              const bandLow = linePrice - barAtr * 0.2;
              const bandHigh = linePrice + barAtr * 0.2;
              const targets = computeSetupTargets({
                direction: tlActiveBreak.direction,
                entryPrice: c.close,
                boundaryLow: bandLow,
                boundaryHigh: bandHigh,
                retestWickExtreme: isBuy ? c.low : c.high,
                atr: barAtr,
                zones: causalZonesAtBar,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const tlGate = evaluateCostAndRegime({
                barIdx: i,
                setupKind: 'trendline_retest',
                entryPrice: targets.entryPrice,
                stopLoss: targets.stopLoss,
                tp1: targets.tp1,
                tp2: targets.tp2,
              });
              const breakdown = computeOrthogonalSRScoreBreakdown({
                zoneTier: tlTier,
                zoneRole: tlConf ? 'major' : 'minor',
                mtfCount: tlConf ? 2 : 1,
                htfAlignment: htfAlign,
                structureAligned: structCtx.aligned,
                hasConfirmedBosOrChoch: structCtx.hasConfirmedBreak,
                hasTrendlineConfluence: true,
                hasPaConfirmation: true,
                paScoreBoost: paMatch?.scoreBoost ?? 5,
                bodyRatio,
                closeLocation: conviction.closeLocation,
                volumeRatio: volRatio ?? tlActiveBreak.volumeRatio,
                regime: tlGate.regime,
                setupKind: 'trendline_retest',
                estimatedCostR: tlGate.costR,
                netRiskRewardRatio: tlGate.netRR1,
                clearRoomRR: targets.clearRoomRR,
              });

              markers.push({
                id: `${symbol}:${timeframe}:mk:tlretok:${tl.id}:${c.time}`,
                symbol,
                timeframe,
                kind: 'tl_retest_confirmed',
                direction: tlActiveBreak.direction,
                sourceType: tlConf ? 'confluence' : 'trendline',
                sourceId: tl.id,
                sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
                levelStrength: tlStrength,
                stage: 'RETEST_CONFIRMED',
                retestOutcome: 'confirmed',
                time: c.time,
                price: roundPrice(isBuy ? c.low : c.high, c.close),
                levelPrice: roundPrice(linePrice, c.close),
                volumeRatio: volRatio,
                bodyRatio: Number(bodyRatio.toFixed(2)),
                paConfirmation: paText,
                mtfTrend: barTrend,
                structureContext: structCtx.text,
                confluenceScore: breakdown.netTotal,
                detail: `${tlLabel} retest confirmed (${paText})`,
              });

              if (
                evaluateTierInclusion(tlStrength, tlTier) &&
                canDirectionPassMtf({ mtfDir: tlActiveBreak.direction, barTrend, levelStrength: tlStrength })
              ) {
                let setupStatus: SmartAlertStatus = 'TRIGGERED';
                let retestOutcome: SmartTradeSetupAlert['retestOutcome'] = 'confirmed';
                let expiredAt: number | null = null;
                let expiryReason: string | undefined;

                if (targets.isOverextended) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Overextended candle (>2.0 ATR from level) — skipped';
                } else if (targets.blockedBeforeTp1) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = 'Blocked by opposing S&R wall under 1.1:1 R:R';
                } else if (!tlGate.allowed) {
                  setupStatus = 'EXPIRED';
                  retestOutcome = 'failed';
                  expiredAt = c.time * 1000;
                  expiryReason = tlGate.reason;
                } else {
                  for (let k = i + 1; k <= lastClosedIdx; k++) {
                    const post = closedCandles[k];
                    if (isBuy ? post.low <= targets.stopLoss : post.high >= targets.stopLoss) {
                      setupStatus = 'EXPIRED';
                      expiredAt = post.time * 1000;
                      expiryReason = 'Stop-loss invalidated';
                      break;
                    }
                    if (isBuy ? post.high >= targets.tp2 : post.low <= targets.tp2) {
                      setupStatus = 'EXPIRED';
                      expiredAt = post.time * 1000;
                      expiryReason = 'TP2 target completed';
                      break;
                    }
                  }
                  if (setupStatus === 'TRIGGERED' && nowMs - c.time * 1000 > expiryMs) {
                    setupStatus = 'EXPIRED';
                    expiredAt = c.time * 1000 + expiryMs;
                    expiryReason = `Setup window (${Math.round(expiryMs / 60000)}m) expired`;
                  }
                }

                const boTimeSec = closedCandles[tlActiveBreak.idx].time;
                const tlRetestSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:setup:${tl.id}:${tlActiveBreak.direction}:RETEST_CONFIRMED:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${tl.id}:${tlActiveBreak.direction}:RETEST_CONFIRMED:${boTimeSec}`,
                  symbol,
                  timeframe,
                  direction: tlActiveBreak.direction,
                  stage: 'RETEST_CONFIRMED',
                  status: setupStatus,
                  setupKind: 'trendline_retest',
                  retestOutcome,
                  sourceType: tlConf ? 'confluence' : 'trendline',
                  sourceId: tl.id,
                  sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
                  levelStrength: tlStrength,
                  levelTier: tlConf?.srTier ?? 'TL',
                  zoneRole: tlConf ? 'major' : 'minor',
                  htfAlignment: htfAlign,
                  sessionName: classifyTradingSessionBucket(c.time),
                  entryZone: targets.entryZone,
                  entryPrice: targets.entryPrice,
                  stopLoss: targets.stopLoss,
                  tp1: targets.tp1,
                  tp2: targets.tp2,
                  riskRewardRatio: targets.riskRewardRatio,
                  tp2RiskReward: targets.tp2RiskReward,
                  netRiskRewardRatio: tlGate.netRR1,
                  netTp2RiskReward: tlGate.netRR2,
                  confluenceScore: breakdown.netTotal,
                  scoreBreakdown: breakdown,
                  confirmationStatusLabel:
                    setupStatus === 'EXPIRED'
                      ? retestOutcome === 'failed'
                        ? `Filtered / Skipped (${expiryReason ?? 'Blocked'})`
                        : `Completed / Expired (${expiryReason ?? 'Closed'})`
                      : `${tlActiveBreak.direction} Setup Ready — Trendline Retest Confirmed`,
                  confirmationDetails: [
                    `${tlLabel} (${tl.touches} touches)`,
                    `Breakout + retest confirmed (${paText}) · Net R:R 1:${tlGate.netRR1.toFixed(2)}`,
                    ...(tlConf ? [`Also aligns with ${tlConf.srLabel} (${tlConf.srTier}-Tier)`] : []),
                    `Trend: ${structCtx.text}`,
                  ],
                  obstructionWarning: targets.obstructionWarning,
                  checklist: buildSetupChecklist({
                    direction: tlActiveBreak.direction,
                    stage: 'RETEST_CONFIRMED',
                    levelStrength: tlStrength,
                    levelTier: tlConf?.srTier ?? 'TL',
                    mtfTrend: barTrend,
                    paPattern: paText,
                    obstructionWarning: targets.obstructionWarning,
                    volumeRatio: volRatio ?? tlActiveBreak.volumeRatio,
                    netRiskReward: tlGate.netRR1,
                  }),
                  marketStructureContext: structCtx.text,
                  mtfTrend: barTrend,
                  paPattern: paText,
                  volumeRatio: volRatio ?? tlActiveBreak.volumeRatio,
                  hasTrendlineConfluence: Boolean(tlConf),
                  marketRegime: tlGate.regime,
                  estimatedCostR: tlGate.costR,
                  breakoutTime: boTimeSec * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: boTimeSec * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt,
                  expiryReason,
                };
                setups.push(tlRetestSetup);
                if (!targets.isOverextended && !targets.blockedBeforeTp1 && tlGate.allowed) {
                  historicalReplayCandidates.push({ setup: tlRetestSetup, entryIdx: i });
                }
                tlHasBreakoutSetup = true;
              }
              tlActiveBreak = null;
              continue;
            }
          }
        }
      }

      if (!tlActiveBreak) {
        const expectedBreakDir: SignalDirection =
          tl.kind === 'bearish_resistance' ? 'BUY' : 'SELL';
        const isBuyBreak = expectedBreakDir === 'BUY';
        const crossed = isBuyBreak
          ? c.close > linePrice + barBreakoutBuffer && c.close > c.open && bodyRatio >= config.breakoutMinBodyRatio
          : c.close < linePrice - barBreakoutBuffer && c.close < c.open && bodyRatio >= config.breakoutMinBodyRatio;

        const wickOnlyPoke = isBuyBreak
          ? c.high > linePrice + barAtr * 0.14 && c.close <= linePrice + barAtr * 0.04
          : c.low < linePrice - barAtr * 0.14 && c.close >= linePrice - barAtr * 0.04;

        if (wickOnlyPoke) {
          const structCtx = buildStructureContext(
            isBuyBreak ? 'SELL' : 'BUY',
            marketStructure,
            barTrend,
            c.time,
            isLiveBar
          );
          markers.push({
            id: `${symbol}:${timeframe}:mk:tlsweep:${tl.id}:${c.time}`,
            symbol,
            timeframe,
            kind: 'false_breakout_sweep',
            direction: isBuyBreak ? 'SELL' : 'BUY',
            sourceType: 'trendline',
            sourceId: tl.id,
            sourceLabel: tlLabel,
            levelStrength: tlStrength,
            stage: 'APPROACH',
            time: c.time,
            price: roundPrice(isBuyBreak ? c.high : c.low, c.close),
            levelPrice: roundPrice(linePrice, c.close),
            volumeRatio: volRatio,
            bodyRatio: Number(bodyRatio.toFixed(2)),
            paConfirmation: 'Trendline Wick Sweep Filtered',
            mtfTrend: barTrend,
            structureContext: structCtx.text,
            confluenceScore: 42,
            detail: `Filtered wick-only break against ${tlLabel}`,
          });
        } else if (crossed) {
          const paMatch = findMatchingPaPattern(closedCandles, i, expectedBreakDir, candlestickPatterns);
          const paText = paMatch?.label ?? `Trendline ${expectedBreakDir} Close`;
          const structCtx = buildStructureContext(
            expectedBreakDir,
            marketStructure,
            barTrend,
            c.time,
            isLiveBar
          );
          const confScore = Math.min(
            95,
            Math.round(
              44 +
                (tlStrength === 'Strong' ? 12 : 6) +
                (structCtx.aligned ? 10 : 0) +
                (tlConf ? tlConf.scoreBoost : 0) +
                (paMatch ? paMatch.scoreBoost : 4) +
                (volRatio && volRatio >= config.breakoutVolumeMultiplier ? 8 : 2)
            )
          );
          markers.push({
            id: `${symbol}:${timeframe}:mk:tlbo:${tl.id}:${c.time}`,
            symbol,
            timeframe,
            kind: 'tl_breakout',
            direction: expectedBreakDir,
            sourceType: tlConf ? 'confluence' : 'trendline',
            sourceId: tl.id,
            sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
            levelStrength: tlStrength,
            stage: 'BREAKOUT_CONFIRMED',
            retestOutcome: 'pending',
            time: c.time,
            price: roundPrice(c.close, c.close),
            levelPrice: roundPrice(linePrice, c.close),
            volumeRatio: volRatio,
            bodyRatio: Number(bodyRatio.toFixed(2)),
            paConfirmation: paText,
            mtfTrend: barTrend,
            structureContext: structCtx.text,
            confluenceScore: confScore,
            detail: `${tlLabel} broken (${paText})`,
          });
          tlActiveBreak = {
            idx: i,
            direction: expectedBreakDir,
            linePrice,
            volumeRatio: volRatio,
            bodyRatio,
            paLabel: paText,
          };
        }
      }
    }

    const liveTlTrend = getBarTrend(lastClosedIdx, lastClosedTime, lastClosedIdx);
    const liveTlZones = getCausalZonesAtTime(lastClosedTime);
    const liveTlAtr = atrSeries[lastClosedIdx];
    if (
      tlActiveBreak &&
      tl.status !== 'invalidated' &&
      evaluateTierInclusion(tlStrength, tlTier) &&
      canDirectionPassMtf({ mtfDir: tlActiveBreak.direction, barTrend: liveTlTrend, levelStrength: tlStrength })
    ) {
      const boBar = closedCandles[tlActiveBreak.idx];
      const structCtx = buildStructureContext(
        tlActiveBreak.direction,
        marketStructure,
        liveTlTrend,
        lastClosedTime,
        true
      );
      const isBuy = tlActiveBreak.direction === 'BUY';
      const targets = computeSetupTargets({
        direction: tlActiveBreak.direction,
        entryPrice: tlActiveBreak.linePrice,
        boundaryLow: tlActiveBreak.linePrice - liveTlAtr * 0.2,
        boundaryHigh: tlActiveBreak.linePrice + liveTlAtr * 0.2,
        retestWickExtreme: isBuy
          ? tlActiveBreak.linePrice - liveTlAtr * 0.25
          : tlActiveBreak.linePrice + liveTlAtr * 0.25,
        atr: liveTlAtr,
        zones: liveTlZones,
        minRiskReward: config.minRiskReward,
        referencePrice: currentPrice,
      });

      if (!targets.blockedBeforeTp1) {
        const tlLiveGate = evaluateCostAndRegime({
          barIdx: lastClosedIdx,
          setupKind: 'trendline_retest',
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
        });
        setups.push({
          id: `${symbol}:${timeframe}:setup:${tl.id}:${tlActiveBreak.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          dedupeKey: `${symbol}:${timeframe}:${tl.id}:${tlActiveBreak.direction}:BREAKOUT_CONFIRMED:${boBar.time}`,
          symbol,
          timeframe,
          direction: tlActiveBreak.direction,
          stage: 'BREAKOUT_CONFIRMED',
          status: 'ACTIVE',
          setupKind: 'trendline_retest',
          retestOutcome: 'pending',
          sourceType: tlConf ? 'confluence' : 'trendline',
          sourceId: tl.id,
          sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
          levelStrength: tlStrength,
          levelTier: tlConf?.srTier ?? 'TL',
          zoneRole: tlConf ? 'major' : 'minor',
          htfAlignment: classifyHtfAlignment(tlActiveBreak.direction, liveTlTrend),
          sessionName: classifyTradingSessionBucket(boBar.time),
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          netRiskRewardRatio: tlLiveGate.netRR1,
          netTp2RiskReward: tlLiveGate.netRR2,
          confluenceScore: Math.min(90, 54 + (structCtx.aligned ? 12 : 4) + (tlConf ? tlConf.scoreBoost : 0)),
          confirmationStatusLabel:
            tlActiveBreak.direction === 'BUY'
              ? 'Trendline Breakout Confirmed — Wait for Retest'
              : 'Trendline Breakdown Confirmed — Wait for Retest',
          confirmationDetails: [
            `${tlLabel} broke with strong close (${tlActiveBreak.paLabel})`,
            ...(tlConf ? [`Confluence with ${tlConf.srLabel}`] : []),
            'Wait for price to pull back and retest the trendline before entering',
          ],
          obstructionWarning: targets.obstructionWarning,
          checklist: buildSetupChecklist({
            direction: tlActiveBreak.direction,
            stage: 'BREAKOUT_CONFIRMED',
            levelStrength: tlStrength,
            levelTier: tlConf?.srTier ?? 'TL',
            mtfTrend: liveTlTrend,
            paPattern: tlActiveBreak.paLabel,
            obstructionWarning: targets.obstructionWarning,
            volumeRatio: tlActiveBreak.volumeRatio,
            netRiskReward: tlLiveGate.netRR1,
          }),
          marketStructureContext: structCtx.text,
          mtfTrend: liveTlTrend,
          paPattern: tlActiveBreak.paLabel,
          volumeRatio: tlActiveBreak.volumeRatio,
          hasTrendlineConfluence: Boolean(tlConf),
          marketRegime: tlLiveGate.regime,
          estimatedCostR: tlLiveGate.costR,
          breakoutTime: boBar.time * 1000,
          retestTime: null,
          detectedAt: boBar.time * 1000,
          updatedAt: nowMs,
          triggeredAt: null,
          expiredAt: null,
        });
        tlHasBreakoutSetup = true;
      }
    }

    if (!tlHasBreakoutSetup && tl.status === 'confirmed' && tlConfirmSec <= lastClosedTime) {
      const dist = Math.abs(currentPrice - tl.currentProjectedPrice);
      const distAtr = dist / safeAtr;
      if (distAtr <= config.approachDistanceAtr) {
        const bounceDir: SignalDirection = tl.kind === 'bullish_support' ? 'BUY' : 'SELL';
        if (
          evaluateTierInclusion(tlStrength, tlTier) &&
          canDirectionPassMtf({ mtfDir: bounceDir, barTrend: liveTlTrend, levelStrength: tlStrength })
        ) {
          const structCtx = buildStructureContext(bounceDir, marketStructure, liveTlTrend, lastClosedTime, true);
          const targets = computeSetupTargets({
            direction: bounceDir,
            entryPrice: tl.currentProjectedPrice,
            boundaryLow: tl.currentProjectedPrice - liveTlAtr * 0.18,
            boundaryHigh: tl.currentProjectedPrice + liveTlAtr * 0.18,
            retestWickExtreme:
              bounceDir === 'BUY'
                ? tl.currentProjectedPrice - liveTlAtr * 0.25
                : tl.currentProjectedPrice + liveTlAtr * 0.25,
            atr: liveTlAtr,
            zones: liveTlZones,
            minRiskReward: config.minRiskReward,
            referencePrice: currentPrice,
          });
          const confScore = Math.min(86, 48 + (structCtx.aligned ? 12 : 4) + (tlConf ? tlConf.scoreBoost : 0));

          const marker: BreakoutRetestMarker = {
            id: `${symbol}:${timeframe}:mk:tlapp:${tl.id}:${closedCandles[lastClosedIdx].time}`,
            symbol,
            timeframe,
            kind: 'approach',
            direction: bounceDir,
            sourceType: tlConf ? 'confluence' : 'trendline',
            sourceId: tl.id,
            sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
            levelStrength: tlStrength,
            stage: 'APPROACH',
            time: closedCandles[lastClosedIdx].time,
            price: roundPrice(currentPrice, currentPrice),
            levelPrice: roundPrice(tl.currentProjectedPrice, currentPrice),
            volumeRatio: null,
            bodyRatio: 0,
            paConfirmation: `${distAtr.toFixed(2)} ATR away`,
            mtfTrend: liveTlTrend,
            structureContext: structCtx.text,
            confluenceScore: confScore,
            detail:
              bounceDir === 'BUY'
                ? `Price is approaching Ascending Support Trendline`
                : `Price is approaching Descending Resistance Trendline`,
          };

          const setup: SmartTradeSetupAlert = {
            id: `${symbol}:${timeframe}:setup:${tl.id}:${bounceDir}:APPROACH`,
            dedupeKey: `${symbol}:${timeframe}:${tl.id}:${bounceDir}:APPROACH`,
            symbol,
            timeframe,
            direction: bounceDir,
            stage: 'APPROACH',
            status: 'ACTIVE',
            setupKind: 'approach_watch',
            retestOutcome: 'pending',
            sourceType: tlConf ? 'confluence' : 'trendline',
            sourceId: tl.id,
            sourceLabel: tlConf ? `${tlLabel} + ${tlConf.srLabel}` : tlLabel,
            levelStrength: tlStrength,
            levelTier: tlConf?.srTier ?? 'TL',
            zoneRole: tlConf ? 'major' : 'minor',
            entryZone: targets.entryZone,
            entryPrice: targets.entryPrice,
            stopLoss: targets.stopLoss,
            tp1: targets.tp1,
            tp2: targets.tp2,
            riskRewardRatio: targets.riskRewardRatio,
            tp2RiskReward: targets.tp2RiskReward,
            confluenceScore: confScore,
            confirmationStatusLabel:
              bounceDir === 'BUY'
                ? `Approaching Up Trendline — Watch for Support Bounce`
                : `Approaching Down Trendline — Watch for Resistance Rejection`,
            confirmationDetails: [
              `${distAtr.toFixed(2)} ATR from ${tlLabel} (${roundPrice(tl.currentProjectedPrice, currentPrice)})`,
              ...(tlConf ? [`S/R Confluence: ${tlConf.srLabel}`] : []),
              `Trend: ${structCtx.text}`,
            ],
            obstructionWarning: targets.obstructionWarning,
            checklist: buildSetupChecklist({
              direction: bounceDir,
              stage: 'APPROACH',
              levelStrength: tlStrength,
              levelTier: tlConf?.srTier ?? 'TL',
              mtfTrend: liveTlTrend,
              paPattern: null,
              obstructionWarning: targets.obstructionWarning,
              volumeRatio: null,
            }),
            marketStructureContext: structCtx.text,
            mtfTrend: liveTlTrend,
            paPattern: null,
            volumeRatio: null,
            hasTrendlineConfluence: Boolean(tlConf),
            breakoutTime: null,
            retestTime: null,
            detectedAt: nowMs,
            updatedAt: nowMs,
            triggeredAt: null,
            expiredAt: null,
          };

          if (!targets.blockedBeforeTp1) {
            approachCandidates.push({ setup, marker, distAtr });
          }
        }
      }
    }
  }

  // 4. Market Context Classification & Deterministic BUY/SELL Arbitration
  const lastRegimeFeat = regimeSeries.length > lastClosedIdx ? regimeSeries[lastClosedIdx] : null;
  const marketContext = classifySRMarketContext({
    timeframe,
    closedCandles,
    atr: safeAtr,
    currentPrice,
    zones,
    trendlines,
    marketStructure,
    mtfConsensus,
    regimeFeat: lastRegimeFeat,
    timeToIndex,
  });

  const stagePriority = (s: SmartAlertStage) =>
    s === 'RETEST_CONFIRMED' ? 3 : s === 'BREAKOUT_CONFIRMED' ? 2 : 1;

  const dedupedByKey = Array.from(new Map(setups.map((s) => [s.dedupeKey, s])).values());
  const arbitrated = arbitrateSRSetups({
    setups: dedupedByKey,
    approachCandidates,
    marketContext,
    mtfConsensus,
    requireMtfAlignment: config.requireMtfAlignment && hasMtfContext,
    atr: safeAtr,
    nowMs,
  });
  for (const r of arbitrated.rejectedSetups) {
    rejectedSetups.push(r);
  }

  const activeOrTriggeredRaw = arbitrated.setups
    .filter((s) => s.status !== 'EXPIRED')
    .sort(
      (a, b) =>
        stagePriority(b.stage) - stagePriority(a.stage) ||
        (b.hasTrendlineConfluence ? 1 : 0) - (a.hasTrendlineConfluence ? 1 : 0) ||
        (b.hasTrendlineConfluence && b.sourceId.startsWith('tl:') ? 1 : 0) -
          (a.hasTrendlineConfluence && a.sourceId.startsWith('tl:') ? 1 : 0) ||
        b.confluenceScore - a.confluenceScore ||
        b.updatedAt - a.updatedAt
    );

  const proximityTol = Math.max(safeAtr * 1.5, currentPrice * 0.005);
  const consolidatedActive: SmartTradeSetupAlert[] = [];
  for (const item of activeOrTriggeredRaw) {
    const dupIdx = consolidatedActive.findIndex(
      (kept) => kept.direction === item.direction
    );
    if (dupIdx === -1) {
      consolidatedActive.push(item);
    } else {
      const kept = consolidatedActive[dupIdx];
      if (
        Math.abs(kept.entryPrice - item.entryPrice) <= proximityTol &&
        !kept.hasTrendlineConfluence &&
        (item.sourceType === 'trendline' || item.hasTrendlineConfluence)
      ) {
        consolidatedActive[dupIdx] = {
          ...kept,
          sourceType: 'confluence',
          hasTrendlineConfluence: true,
        };
      }
    }
  }

  const selectedApproaches = new Map<SignalDirection, (typeof approachCandidates)[number]>();
  const sortedApproaches = [...arbitrated.approachCandidates].sort(
    (a, b) =>
      a.distAtr - b.distAtr ||
      b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sortedApproaches) {
    const dir = cand.setup.direction;
    const coveredByConfirmed = consolidatedActive.some((s) => s.direction === dir);
    if (coveredByConfirmed) continue;

    const existingApp = selectedApproaches.get(dir);
    if (!existingApp) {
      selectedApproaches.set(dir, cand);
    } else if (
      Math.abs(existingApp.setup.entryPrice - cand.setup.entryPrice) <= proximityTol &&
      !existingApp.setup.hasTrendlineConfluence &&
      (cand.setup.sourceType === 'trendline' || cand.setup.hasTrendlineConfluence)
    ) {
      existingApp.setup.sourceType = 'confluence';
      existingApp.setup.hasTrendlineConfluence = true;
    }
  }

  for (const cand of selectedApproaches.values()) {
    consolidatedActive.push(cand.setup);
    markers.push(cand.marker);
  }

  const expiredRaw = arbitrated.setups
    .filter((s) => s.status === 'EXPIRED')
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const consolidatedExpired: SmartTradeSetupAlert[] = [];
  for (const item of expiredRaw) {
    const dup = consolidatedExpired.some(
      (kept) =>
        kept.direction === item.direction &&
        kept.stage === item.stage &&
        Math.abs(kept.entryPrice - item.entryPrice) <= proximityTol
    );
    if (!dup) consolidatedExpired.push(item);
    if (consolidatedExpired.length >= 6) break;
  }

  const markerPriority = (k: BreakoutRetestMarker['kind']) => {
    switch (k) {
      case 'retest_confirmed':
      case 'tl_retest_confirmed':
      case 'bounce_confirmed':
        return 6;
      case 'breakout_confirmed':
      case 'tl_breakout':
        return 5;
      case 'retest_failed':
      case 'tl_retest_failed':
        return 4;
      case 'false_breakout_sweep':
        return 3;
      default:
        return 1;
    }
  };
  const markersByBarDir = new Map<string, BreakoutRetestMarker>();
  for (const m of markers) {
    const barDirKey = `${m.time}:${m.direction}`;
    const prev = markersByBarDir.get(barDirKey);
    const prevPrio = prev ? markerPriority(prev.kind) : -1;
    const nextPrio = markerPriority(m.kind);
    const nextIsTlConfluence = m.kind.startsWith('tl_') && m.sourceType === 'confluence';
    const prevIsTlConfluence = prev ? prev.kind.startsWith('tl_') && prev.sourceType === 'confluence' : false;
    if (
      !prev ||
      nextPrio > prevPrio ||
      (nextPrio === prevPrio &&
        (m.confluenceScore > prev.confluenceScore ||
          (m.confluenceScore === prev.confluenceScore && nextIsTlConfluence && !prevIsTlConfluence)))
    ) {
      markersByBarDir.set(barDirKey, m);
    }
  }
  const uniqueMarkers = Array.from(markersByBarDir.values())
    .sort((a, b) => a.time - b.time)
    .slice(-80);

  const uniqueSetups = [...consolidatedActive, ...consolidatedExpired].sort(
    (a, b) =>
      (b.status === 'TRIGGERED' ? 3 : b.status === 'ACTIVE' ? 2 : 1) -
        (a.status === 'TRIGGERED' ? 3 : a.status === 'ACTIVE' ? 2 : 1) ||
      stagePriority(b.stage) - stagePriority(a.stage) ||
      b.confluenceScore - a.confluenceScore ||
      b.updatedAt - a.updatedAt
  );

  // Full chronological replay stats BEFORE slicing UI list
  const causalSetupPriority = (s: SmartTradeSetupAlert): number => {
    let score = s.scoreBreakdown?.netTotal ?? s.confluenceScore;
    if (
      (s.direction === 'BUY' && s.mtfTrend === 'bullish') ||
      (s.direction === 'SELL' && s.mtfTrend === 'bearish')
    ) {
      score += 55;
    }
    if (s.sourceType === 'confluence') score += 24;
    else if (s.sourceType === 'sr_zone') score += 18;
    else score += 4;
    if (s.zoneRole === 'major') score += 10;
    if (s.levelTier === 'S') score += 18;
    else if (s.levelTier === 'A') score += 12;
    else if (s.levelTier === 'TL') score += 4;
    const effRR = s.netRiskRewardRatio ?? s.riskRewardRatio;
    return score + Math.min(18, effRR * 4.5);
  };

  const bestByReplayBar = new Map<number, { setup: SmartTradeSetupAlert; entryIdx: number }>();
  for (const cand of historicalReplayCandidates) {
    const existingBarCand = bestByReplayBar.get(cand.entryIdx);
    if (!existingBarCand) {
      bestByReplayBar.set(cand.entryIdx, cand);
      continue;
    }
    if (existingBarCand.setup.direction !== cand.setup.direction) {
      if (causalSetupPriority(cand.setup) > causalSetupPriority(existingBarCand.setup)) {
        bestByReplayBar.set(cand.entryIdx, cand);
      }
    } else if (cand.setup.confluenceScore > existingBarCand.setup.confluenceScore) {
      bestByReplayBar.set(cand.entryIdx, cand);
    }
  }

  const dedupedHistoricalCands: Array<{ setup: SmartTradeSetupAlert; entryIdx: number }> = [];
  const sortedHistCands = Array.from(bestByReplayBar.values()).sort(
    (a, b) =>
      a.entryIdx - b.entryIdx ||
      b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sortedHistCands) {
    const dup = dedupedHistoricalCands.some(
      (kept) =>
        kept.setup.direction === cand.setup.direction &&
        Math.abs(kept.entryIdx - cand.entryIdx) <= 2 &&
        Math.abs(kept.setup.entryPrice - cand.setup.entryPrice) <= proximityTol
    );
    if (!dup) dedupedHistoricalCands.push(cand);
  }

  // Grade ALL chronological historical candidates BEFORE computing statistics or slicing
  const allHistoricalSignals: SRSignalHistoryRecord[] = dedupedHistoricalCands
    .map((cand) => {
      const baseRecord = buildSRSignalRecordFromSetup(cand.setup, 'candle_replay');
      const forwardBars = closedCandles.slice(cand.entryIdx + 1);
      return gradeSRSignalAgainstCandles(baseRecord, forwardBars, 'candle_replay').record;
    })
    .sort((a, b) => b.entryTime - a.entryTime);

  const historicalAccuracy = computeSRAccuracyStats(allHistoricalSignals);
  const setupBuckets = new Map<string, SRSignalHistoryRecord[]>();
  const tierBuckets = new Map<string, SRSignalHistoryRecord[]>();
  for (const r of allHistoricalSignals) {
    const sk = setupBuckets.get(r.setupKind);
    if (sk) sk.push(r);
    else setupBuckets.set(r.setupKind, [r]);
    const tk = String(r.levelTier);
    const tb = tierBuckets.get(tk);
    if (tb) tb.push(r);
    else tierBuckets.set(tk, [r]);
  }
  historicalAccuracy.bySetupKind = attachFdrToBreakdownRows(historicalAccuracy.bySetupKind, setupBuckets);
  historicalAccuracy.byTier = attachFdrToBreakdownRows(historicalAccuracy.byTier, tierBuckets);
  const { validationSummary, preHoldoutRecords } = validateCausalSRSplits({
    records: allHistoricalSignals,
    candles: closedCandles,
    warmupBars: scanStartIdx,
    purgeGapBars: 5,
  });
  const calibration = computeSRCalibrationSummary(preHoldoutRecords);

  // Deduplicate rejectedSetups to latest 40 distinct entries
  const seenRej = new Set<string>();
  const uniqueRejections: SRRejectedSetup[] = [];
  for (const r of [...rejectedSetups].sort((a, b) => b.time - a.time)) {
    const key = `${r.category}:${r.setupKind}:${r.direction}:${r.sourceLabel}:${r.time}`;
    if (!seenRej.has(key)) {
      seenRej.add(key);
      uniqueRejections.push(r);
    }
    if (uniqueRejections.length >= 40) break;
  }

  return {
    markers: uniqueMarkers,
    trendlineConfluences: trendlineConfluences.slice(0, 10),
    setups: uniqueSetups.slice(0, 14),
    rejectedSetups: uniqueRejections,
    historicalSignals: allHistoricalSignals.slice(0, 80),
    historicalAccuracy,
    validationSummary,
    calibration,
    marketContext,
  };
}
