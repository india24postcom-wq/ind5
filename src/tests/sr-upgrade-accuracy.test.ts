import { describe, expect, it } from 'vitest';
import fixtureCandles from './btcusdt_15m_fixture.json' with { type: 'json' };
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  computeNetRiskReward,
  computeSetupCostR,
  isCostRatioAcceptable,
  isRegimeCompatibleForSR,
} from '../analysis/sr-signals/edge-filters.ts';
import { computeSRAccuracyStats } from '../analysis/sr-signals/history.ts';
import {
  computeOrthogonalSRScoreBreakdown,
  formatSRSetupKindLabel,
  isReversalOrRejectionKind,
} from '../analysis/sr-signals/scoring.ts';
import {
  attachFdrToBreakdownRows,
  computeBenjaminiHochbergQValues,
  computeSRCalibrationSummary,
  validateCausalSRSplits,
} from '../analysis/sr-signals/validation.ts';
import { buildAdvancedSRReport } from '../analysis/support-resistance/advanced.ts';
import { SmartAlertManager } from '../monitoring/alerts/smart-alerts.ts';
import {
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
  getInstrumentMeta,
  TIMEFRAME_SECONDS,
} from '../shared/constants/index.ts';
import type {
  Candle,
  InstrumentSymbol,
  ProviderStatus,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SmartTradeSetupAlert,
} from '../shared/types/index.ts';

function makeProviderStatus(symbol: InstrumentSymbol = 'BTCUSDT'): ProviderStatus {
  return {
    symbol,
    assetClass: getInstrumentMeta(symbol).assetClass,
    providerName: 'test',
    hasHistoricalCredentials: false,
    hasStreamingFeed: false,
    connectionStatus: 'CONNECTED',
    lastUpdateTime: null,
    feedDelaySeconds: 0,
  };
}

function makeSyntheticCandles(
  count: number,
  options: {
    startSec?: number;
    tfSec?: number;
    basePrice?: number;
    amplitude?: number;
    trendPerBar?: number;
  } = {}
): Candle[] {
  const startSec = options.startSec ?? 1_760_000_000;
  const tfSec = options.tfSec ?? 900;
  const basePrice = options.basePrice ?? 85_000;
  const amplitude = options.amplitude ?? 420;
  const trendPerBar = options.trendPerBar ?? 14;
  const out: Candle[] = [];
  let prevClose = basePrice;

  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.24) * amplitude + Math.cos(i * 0.11) * (amplitude * 0.45);
    const regimeShift = i > count * 0.55 ? (i - count * 0.55) * trendPerBar * 0.4 : 0;
    const targetClose = basePrice + i * trendPerBar + wave + regimeShift;
    const open = prevClose;
    const close = targetClose;
    const body = Math.abs(close - open);
    const wick = Math.max(amplitude * 0.18, body * 0.55);
    const high = Math.max(open, close) + wick * (i % 4 === 0 ? 1.7 : 0.9);
    const low = Math.min(open, close) - wick * (i % 5 === 0 ? 1.8 : 0.9);
    out.push({
      time: startSec + i * tfSec,
      open: Number(open.toFixed(2)),
      high: Number(high.toFixed(2)),
      low: Number(low.toFixed(2)),
      close: Number(close.toFixed(2)),
      volume: 1400 + (i % 7) * 380 + (i % 13 === 0 ? 2200 : 0),
      isClosed: true,
    });
    prevClose = close;
  }
  return out;
}

function makeMockHistoryRecord(
  idx: number,
  overrides: Partial<SRSignalHistoryRecord> = {}
): SRSignalHistoryRecord {
  const outcome = overrides.outcome ?? (idx % 2 === 0 ? 'TP2_HIT' : 'SL_HIT');
  const realizedR =
    overrides.realizedR !== undefined
      ? overrides.realizedR
      : outcome === 'TP2_HIT'
        ? 2.2
        : outcome === 'BE_AFTER_TP1'
          ? 0.55
          : outcome === 'SL_HIT'
            ? -1.0
            : outcome === 'EXPIRED'
              ? 0
              : null;
  const costR = overrides.estimatedCostR ?? 0.12;
  const netRealizedR =
    overrides.netRealizedR !== undefined
      ? overrides.netRealizedR
      : realizedR !== null
        ? Number((realizedR - costR).toFixed(2))
        : null;

  const entryTime = 1_760_000_000_000 + idx * 900_000;
  return {
    id: `rec-${idx}`,
    dedupeKey: `rec-${idx}`,
    symbol: 'BTCUSDT',
    timeframe: '15m',
    direction: idx % 2 === 0 ? 'BUY' : 'SELL',
    setupKind: 'support_rejection_buy',
    sourceType: 'sr_zone',
    sourceId: `zone-${idx % 4}`,
    sourceLabel: `Zone ${idx % 4}`,
    levelStrength: 'Strong',
    levelTier: idx % 3 === 0 ? 'S' : 'A',
    zoneRole: 'major',
    zoneFreshness: 'Fresh',
    htfAlignment: 'Aligned',
    sessionName: 'London',
    entryPrice: 85_000,
    entryZone: { lower: 84_920, upper: 85_060 },
    stopLoss: 84_600,
    tp1: 85_640,
    tp2: 85_980,
    riskRewardRatio: 1.6,
    tp2RiskReward: 2.45,
    netRiskRewardRatio: 1.48,
    netTp2RiskReward: 2.33,
    confluenceScore: 82,
    mtfAligned: true,
    mtfTrend: 'bullish',
    paPattern: 'Pin Bar',
    clearToTp1: true,
    isAPlus: true,
    entryTime,
    detectedAt: entryTime,
    updatedAt: entryTime + 3_600_000,
    outcome,
    tp1Hit: outcome === 'TP1_HIT' || outcome === 'TP2_HIT' || outcome === 'BE_AFTER_TP1',
    tp1HitAt: outcome === 'TP1_HIT' || outcome === 'TP2_HIT' ? entryTime + 1_800_000 : null,
    tp2HitAt: outcome === 'TP2_HIT' ? entryTime + 3_600_000 : null,
    slHitAt: outcome === 'SL_HIT' ? entryTime + 1_800_000 : null,
    exitTime: outcome === 'OPEN' || outcome === 'TP1_HIT' ? null : entryTime + 3_600_000,
    exitPrice: outcome === 'OPEN' || outcome === 'TP1_HIT' ? null : 85_500,
    realizedR,
    maxFavorableR: 1.8,
    maxAdverseR: 0.4,
    barsToOutcome: outcome === 'OPEN' || outcome === 'TP1_HIT' ? null : 4,
    estimatedCostR: costR,
    netRealizedR,
    marketRegime: 'Trending',
    outcomeSource: 'candle_replay',
    statusLabel: outcome,
    ...overrides,
  };
}

function makeSmartAlert(overrides: Partial<SmartTradeSetupAlert> = {}): SmartTradeSetupAlert {
  const now = 1_760_050_000_000;
  return {
    id: 'alert-1',
    dedupeKey: 'BTCUSDT:15m:BUY:zone-1',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    direction: 'BUY',
    stage: 'RETEST_CONFIRMED',
    status: 'TRIGGERED',
    retestOutcome: 'confirmed',
    setupKind: 'support_rejection_buy',
    sourceType: 'sr_zone',
    sourceId: 'zone-1',
    sourceLabel: '15m Support',
    levelStrength: 'Strong',
    levelTier: 'A',
    zoneRole: 'major',
    entryZone: { lower: 84_920, upper: 85_060 },
    entryPrice: 85_000,
    stopLoss: 84_600,
    tp1: 85_640,
    tp2: 86_000,
    riskRewardRatio: 1.6,
    tp2RiskReward: 2.5,
    netRiskRewardRatio: 1.48,
    netTp2RiskReward: 2.38,
    confluenceScore: 84,
    confirmationStatusLabel: 'Confirmed Pin Rejection',
    confirmationDetails: ['Closed displacement bar above proximal'],
    obstructionWarning: null,
    marketStructureContext: 'Bullish BOS',
    mtfTrend: 'bullish',
    paPattern: 'Pin Bar',
    volumeRatio: 1.45,
    hasTrendlineConfluence: false,
    estimatedCostR: 0.12,
    breakoutTime: null,
    retestTime: now,
    detectedAt: now - 900_000,
    updatedAt: now,
    triggeredAt: now,
    expiredAt: null,
    ...overrides,
  };
}

describe('Advanced S&R Accuracy Upgrade — Causality, Calibration & Accuracy Tests', () => {
  it('1. Prefix invariance: appending future candles never alters historical causal zones, dynamicSeries, or backtest signals up to cutoff', () => {
    const allCandles = (fixtureCandles as Candle[]).map((c) => ({ ...c, isClosed: true }));
    const cutIdx = Math.min(200, allCandles.length - 40);
    const prefixCandles = allCandles.slice(0, cutIdx);
    const cutoffSec = prefixCandles[prefixCandles.length - 1].time;

    const snapPrefix = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus('BTCUSDT'),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const snapFull = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: allCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus('BTCUSDT'),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

    const btPrefix = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 200,
    });
    const btFull = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: allCandles,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 200,
    });

    const sigsPrefix = btPrefix.signals.map((r) => `${r.entryTime}:${r.direction}:${r.setupKind}:${r.entryPrice}`);
    const sigsFullAtCutoff = btFull.signals
      .filter((r) => r.entryTime <= cutoffSec * 1000)
      .map((r) => `${r.entryTime}:${r.direction}:${r.setupKind}:${r.entryPrice}`);

    expect(sigsFullAtCutoff).toEqual(sigsPrefix);

    const repPrefix = buildAdvancedSRReport({
      activeSnapshot: snapPrefix,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    const repFull = buildAdvancedSRReport({
      activeSnapshot: snapFull,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });

    expect(repPrefix.dynamicSeries.length).toBe(prefixCandles.length);
    for (let i = 0; i < prefixCandles.length; i++) {
      expect(repFull.dynamicSeries[i]).toEqual(repPrefix.dynamicSeries[i]);
    }
  });

  it('2. Unclosed HTF candle isolation: modifying an unclosed 4H candle produces zero change in report zones, MTF lanes, or setups', () => {
    const candles15m = makeSyntheticCandles(240, { tfSec: 900, basePrice: 84_000, amplitude: 360 });
    const closed4h = makeSyntheticCandles(80, {
      startSec: candles15m[0].time - 70 * TIMEFRAME_SECONDS['4H'],
      tfSec: TIMEFRAME_SECONDS['4H'],
      basePrice: 83_000,
      amplitude: 650,
    });

    const lastClosedTime = closed4h[closed4h.length - 1].time;
    const htfNormal: Candle[] = [
      ...closed4h,
      {
        time: lastClosedTime + TIMEFRAME_SECONDS['4H'],
        open: 85_000,
        high: 85_300,
        low: 84_800,
        close: 85_100,
        volume: 1000,
        isClosed: false,
      },
    ];
    const htfMutatedUnclosed: Candle[] = [
      ...closed4h,
      {
        time: lastClosedTime + TIMEFRAME_SECONDS['4H'],
        open: 85_000,
        high: 96_000,
        low: 72_000,
        close: 95_500,
        volume: 99_000,
        isClosed: false,
      },
    ];

    const snap15m = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candles15m,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus('BTCUSDT'),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const make4hSnap = (c4h: Candle[]) =>
      runDeterministicAnalysis({
        symbol: 'BTCUSDT',
        timeframe: '4H',
        candles: c4h,
        dailyCandles: [],
        htfTrend: 'consolidation',
        quote: null,
        providerStatus: makeProviderStatus('BTCUSDT'),
        settings: DEFAULT_TECHNICAL_SETTINGS,
      });

    const repA = buildAdvancedSRReport({
      activeSnapshot: snap15m,
      mtfSnapshots: [{ timeframe: '4H', snapshot: make4hSnap(htfNormal) }],
      includeCausalBacktest: false,
    });
    const repB = buildAdvancedSRReport({
      activeSnapshot: snap15m,
      mtfSnapshots: [{ timeframe: '4H', snapshot: make4hSnap(htfMutatedUnclosed) }],
      includeCausalBacktest: false,
    });

    expect(repA.mtfLanes).toEqual(repB.mtfLanes);
    expect(repA.zones.map((z) => ({ p: z.proximal, d: z.distal, t: z.tier, s: z.strengthScore }))).toEqual(
      repB.zones.map((z) => ({ p: z.proximal, d: z.distal, t: z.tier, s: z.strengthScore }))
    );
    expect(repA.smartSetups.length).toBe(repB.smartSetups.length);
  });

  it('3. Closed win rate strictly excludes open TP1_HIT trades while exposing tp1ReachRate, CI95, and provisional flags', () => {
    const records: SRSignalHistoryRecord[] = [
      makeMockHistoryRecord(1, { outcome: 'TP2_HIT', realizedR: 2.0, netRealizedR: 1.88 }),
      makeMockHistoryRecord(2, { outcome: 'SL_HIT', realizedR: -1.0, netRealizedR: -1.12 }),
      makeMockHistoryRecord(3, { outcome: 'BE_AFTER_TP1', realizedR: 0.5, netRealizedR: 0.38 }),
      makeMockHistoryRecord(4, { outcome: 'TP1_HIT', realizedR: null, netRealizedR: null }),
      makeMockHistoryRecord(5, { outcome: 'OPEN', realizedR: null, netRealizedR: null }),
    ];

    const stats = computeSRAccuracyStats(records);
    // Closed trades: #1 (win), #2 (loss), #3 (win) => 3 closed, 2 wins => 66.67%
    // TP1_HIT (#4) is open after TP1 so must not inflate closed winRate to 3/4 (75%)!
    expect(stats.closedSignals).toBe(3);
    expect(stats.openSignals).toBe(1);
    expect(stats.openAfterTp1Count).toBe(1);
    expect(stats.tp1Wins).toBe(3);
    expect(stats.losses).toBe(1);
    expect(stats.winRate).toBeCloseTo(66.67, 1);
    // tp1ReachRate tracks tp1Wins / (tp1Wins + losses) = 3/4 = 75%
    expect(stats.tp1ReachRate).toBe(75);
    expect(stats.provisionalStats).toBe(true);
    expect(stats.winRateCI95).not.toBeNull();
    expect(stats.winRateCI95!.lower).toBeLessThan(stats.winRate);
    expect(stats.winRateCI95!.upper).toBeGreaterThan(stats.winRate);
    expect(stats.netExpectancyCI95).not.toBeNull();
  });

  it('4. Full-sample grading: runCausalSRBacktest accuracy reflects all causal signals rather than post-slice display cap', () => {
    const longCandles = makeSyntheticCandles(960, {
      tfSec: 900,
      basePrice: 84_000,
      amplitude: 520,
      trendPerBar: 8,
    });
    const fullCap = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: longCandles,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 400,
    });
    const smallCap = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: longCandles,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 5,
    });

    expect(smallCap.signals.length).toBeLessThanOrEqual(5);
    expect(smallCap.accuracy.totalSignals).toBe(fullCap.accuracy.totalSignals);
    expect(smallCap.accuracy.closedSignals).toBe(fullCap.accuracy.closedSignals);
    expect(smallCap.accuracy.winRate).toBe(fullCap.accuracy.winRate);
    expect(smallCap.accuracy.netAvgRealizedR).toBe(fullCap.accuracy.netAvgRealizedR);
  });

  it('5. Execution cost & Net R:R gating rejects bleed setups and logs explicit rejectedSetups', () => {
    const tightCost = computeSetupCostR('BTCUSDT', 85_000, 84_930);
    expect(tightCost).toBeGreaterThan(1.0);
    const costGate = isCostRatioAcceptable('BTCUSDT', '15m', 85_000, 84_930, 85_150, 1.1);
    expect(costGate.ok).toBe(false);
    expect(costGate.reason).toContain('cost');

    const marginalGate = isCostRatioAcceptable('BTCUSDT', '15m', 85_000, 84_500, 85_625, 1.1);
    expect(marginalGate.ok).toBe(false);
    expect(marginalGate.netRR1).toBeLessThan(1.1);

    const viableGate = isCostRatioAcceptable('BTCUSDT', '15m', 85_000, 84_500, 85_875, 1.1);
    expect(viableGate.ok).toBe(true);
    expect(viableGate.netRR1).toBeGreaterThanOrEqual(1.1);

    const netCheck = computeNetRiskReward({
      entryPrice: 85_000,
      stopLoss: 84_500,
      tp1: 85_875,
      tp2: 86_250,
      costR: 0.24,
    });
    expect(netCheck.grossRR1).toBe(1.75);
    expect(netCheck.netRR1).toBe(1.51);

    const candles = makeSyntheticCandles(240, { tfSec: 900, basePrice: 84_000, amplitude: 480 });
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus('BTCUSDT'),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const report = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [],
      smartAlertConfig: {
        ...DEFAULT_SMART_ALERT_CONFIG,
        minNetRiskReward: 2.5,
      },
      includeCausalBacktest: false,
    });
    expect(Array.isArray(report.rejectedSetups)).toBe(true);
    if ((report.rejectedSetups?.length ?? 0) > 0) {
      const sample = report.rejectedSetups![0];
      expect(sample.reason.length).toBeGreaterThan(5);
      expect(['cost', 'rr', 'mtf_conflict', 'regime', 'arbitration', 'confirmation', 'exhausted_zone']).toContain(
        sample.category
      );
    }
  });

  it('6. Signal type classification, regime compatibility, and orthogonal scoring cover all 9+ upgraded S&R strategies cleanly', () => {
    const kinds: SRSignalSetupKind[] = [
      'support_rejection_buy',
      'resistance_rejection_sell',
      'confirmed_breakout',
      'breakout_retest',
      'failed_breakout',
      'liquidity_sweep_reversal',
      'zone_flip',
      'trend_continuation',
      'range_rejection',
      'trendline_retest',
    ];

    for (const k of kinds) {
      expect(formatSRSetupKindLabel(k).length).toBeGreaterThan(3);
    }
    expect(isReversalOrRejectionKind('support_rejection_buy')).toBe(true);
    expect(isReversalOrRejectionKind('failed_breakout')).toBe(true);
    expect(isReversalOrRejectionKind('confirmed_breakout')).toBe(false);
    expect(isReversalOrRejectionKind('zone_flip')).toBe(false);

    expect(
      isRegimeCompatibleForSR({
        regime: 'Ranging',
        setupKind: 'range_rejection',
        timeframe: '15m',
        adx: 15,
        hasBoundedRange: true,
      }).allowed
    ).toBe(true);
    expect(
      isRegimeCompatibleForSR({
        regime: 'Trending',
        setupKind: 'range_rejection',
        timeframe: '15m',
        adx: 34,
        efficiencyRatio: 0.48,
      }).allowed
    ).toBe(false);

    const highScore = computeOrthogonalSRScoreBreakdown({
      zoneStrengthScore: 86,
      zoneTier: 'S',
      zoneRole: 'major',
      zoneFreshness: 'Fresh',
      mtfCount: 3,
      htfAlignment: 'Aligned',
      structureAligned: true,
      hasConfirmedBosOrChoch: true,
      hasPaConfirmation: true,
      paScoreBoost: 14,
      isSweepReclaim: true,
      bodyRatio: 0.65,
      closeLocation: 0.88,
      volumeRatio: 1.6,
      volumeBacked: true,
      regime: 'Trending',
      setupKind: 'liquidity_sweep_reversal',
      estimatedCostR: 0.14,
      netRiskRewardRatio: 1.8,
      provisionalTier: false,
    });
    const weakScore = computeOrthogonalSRScoreBreakdown({
      zoneStrengthScore: 45,
      zoneTier: 'C',
      zoneRole: 'minor',
      zoneFreshness: 'Exhausted',
      mtfCount: 1,
      htfAlignment: 'Counter',
      structureAligned: false,
      hasConfirmedBosOrChoch: false,
      hasPaConfirmation: false,
      bodyRatio: 0.15,
      closeLocation: 0.3,
      volumeRatio: 0.7,
      volumeBacked: false,
      regime: 'Low Volatility',
      setupKind: 'breakout_retest',
      estimatedCostR: 0.42,
      netRiskRewardRatio: 0.9,
      provisionalTier: true,
    });
    expect(highScore.netTotal).toBeGreaterThan(weakScore.netTotal + 25);
    expect(highScore.provisionalTier).toBe(false);
    expect(weakScore.provisionalTier).toBe(true);
  });

  it('7. Symmetric Cross-TF Arbitration guarantees zero simultaneous contradictory BUY/SELL active setups', () => {
    const now = 1_760_050_000_000;
    const m15Buy = makeSmartAlert({
      id: 'm15-buy',
      dedupeKey: 'BTCUSDT:15m:BUY:z1',
      timeframe: '15m',
      direction: 'BUY',
      confluenceScore: 76,
      netRiskRewardRatio: 1.35,
      retestTime: now,
      triggeredAt: now,
      updatedAt: now,
    });
    const h1SellStrong = makeSmartAlert({
      id: 'h1-sell',
      dedupeKey: 'BTCUSDT:1H:SELL:z2',
      timeframe: '1H',
      direction: 'SELL',
      mtfTrend: 'bearish',
      stopLoss: 85_400,
      tp1: 84_300,
      tp2: 83_800,
      confluenceScore: 88,
      netRiskRewardRatio: 1.9,
      retestTime: now + 60_000,
      triggeredAt: now + 60_000,
      updatedAt: now + 60_000,
    });

    // Case A: Weak 15m BUY arrives first, strong 1H SELL supersedes it
    const mgrA = new SmartAlertManager();
    mgrA.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [m15Buy],
      nowMs: now,
    });
    mgrA.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '1H',
      setups: [h1SellStrong],
      nowMs: now + 60_000,
    });
    const activeA = mgrA.getAlerts({ status: 'TRIGGERED' });
    expect(activeA.length).toBe(1);
    expect(activeA[0].direction).toBe('SELL');
    expect(activeA[0].timeframe).toBe('1H');

    // Case B: Strong 1H SELL arrives first, weak 15m BUY is blocked
    const mgrB = new SmartAlertManager();
    mgrB.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '1H',
      setups: [h1SellStrong],
      nowMs: now + 60_000,
    });
    mgrB.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [m15Buy],
      nowMs: now + 120_000,
    });
    const activeB = mgrB.getAlerts({ status: 'TRIGGERED' });
    expect(activeB.length).toBe(1);
    expect(activeB[0].direction).toBe('SELL');
    expect(activeB[0].timeframe).toBe('1H');
  });

  it('8. Purged Chronological Validation, Isolated Holdout Calibration & BH-FDR control', () => {
    const candles = makeSyntheticCandles(360, { tfSec: 900, basePrice: 84_000 });
    const startMs = candles[75].time * 1000;
    const spanMs = (candles[candles.length - 1].time - candles[75].time) * 1000;

    const baseRecords: SRSignalHistoryRecord[] = Array.from({ length: 60 }, (_, i) => {
      const t = startMs + Math.floor((spanMs * i) / 60);
      const isStrongTier = i % 2 === 0;
      const win = isStrongTier ? i % 5 !== 0 : i % 3 === 0;
      return makeMockHistoryRecord(i, {
        entryTime: t,
        detectedAt: t,
        levelTier: isStrongTier ? 'S' : 'B',
        setupKind: isStrongTier ? 'liquidity_sweep_reversal' : 'breakout_retest',
        outcome: win ? 'TP2_HIT' : 'SL_HIT',
        realizedR: win ? 2.1 : -1.0,
        netRealizedR: win ? 1.98 : -1.12,
      });
    });

    const { validationSummary, preHoldoutRecords } = validateCausalSRSplits({
      records: baseRecords,
      candles,
      warmupBars: 70,
      purgeGapBars: 6,
      minOosTradesRequired: 30,
    });

    expect(validationSummary.holdoutIsolated).toBe(true);
    expect(validationSummary.purgeGapBars).toBe(6);
    expect(validationSummary.inSample.totalSignals).toBeGreaterThan(0);
    expect(validationSummary.outOfSample.totalSignals).toBeGreaterThan(0);
    expect(validationSummary.holdout.totalSignals).toBeGreaterThan(0);
    expect(validationSummary.walkForwardFolds.length).toBeGreaterThan(0);

    expect(validationSummary.outOfSample.startTime!).toBeGreaterThan(validationSummary.inSample.endTime!);
    expect(validationSummary.holdout.startTime!).toBeGreaterThan(validationSummary.outOfSample.endTime!);

    const calBefore = computeSRCalibrationSummary(preHoldoutRecords, 30);
    const poisonedRecords = baseRecords.map((r) =>
      r.entryTime >= validationSummary.holdout.startTime!
        ? { ...r, outcome: 'SL_HIT' as const, realizedR: -1, netRealizedR: -5.0 }
        : r
    );
    const { validationSummary: valPoisoned, preHoldoutRecords: prePoisoned } = validateCausalSRSplits({
      records: poisonedRecords,
      candles,
      warmupBars: 70,
      purgeGapBars: 6,
      minOosTradesRequired: 30,
    });
    const calAfterPoison = computeSRCalibrationSummary(prePoisoned, 30);

    expect(calAfterPoison).toEqual(calBefore);
    expect(valPoisoned.holdout.netAvgR).toBeLessThan(validationSummary.holdout.netAvgR);

    const qVals = computeBenjaminiHochbergQValues([0.002, 0.04, 0.35, null, 0.015]);
    expect(qVals[0]).not.toBeNull();
    expect(qVals[3]).toBeNull();
    expect(qVals[0]!).toBeLessThanOrEqual(qVals[4]!);
    expect(qVals[4]!).toBeLessThanOrEqual(qVals[1]!);
    expect(qVals[1]!).toBeLessThanOrEqual(qVals[2]!);
    expect(qVals[0]!).toBeGreaterThanOrEqual(0.002);

    const stats = computeSRAccuracyStats(baseRecords);
    const byKindWithFdr = attachFdrToBreakdownRows(
      stats.bySetupKind,
      new Map([
        ['liquidity_sweep_reversal', baseRecords.filter((r) => r.setupKind === 'liquidity_sweep_reversal')],
        ['breakout_retest', baseRecords.filter((r) => r.setupKind === 'breakout_retest')],
      ])
    );
    expect(byKindWithFdr.every((r) => r.pValue !== undefined && r.fdrQValue !== undefined)).toBe(true);
  });

  it('9. Single-candle zone touch without confirmation does not emit an actionable Stage 3 signal', () => {
    const candles = makeSyntheticCandles(160, {
      tfSec: 900,
      basePrice: 2700,
      amplitude: 14,
      trendPerBar: 0,
    });
    const last = candles[candles.length - 1];
    candles[candles.length - 1] = {
      ...last,
      open: 2705,
      high: 2706,
      low: 2704.5,
      close: 2705.2,
      volume: 500,
    };

    const snap = runDeterministicAnalysis({
      symbol: 'XAUUSD',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus('XAUUSD'),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const report = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });

    const triggered = report.smartSetups.filter((s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED');
    expect(triggered.length).toBe(0);
  });
});
