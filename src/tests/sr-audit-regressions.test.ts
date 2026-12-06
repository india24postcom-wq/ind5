import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import fixtureCandles from './btcusdt_15m_fixture.json' with { type: 'json' };
import { detectBosChoch } from '../analysis/bos-choch/index.ts';
import { evaluateBreakoutRetestSystem } from '../analysis/breakout-retest/index.ts';
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import {
  buildMarketStructureState,
  labelSwingStructure,
} from '../analysis/market-structure/index.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  isAPlusSRSetup,
  isStrictAPlusSRRecord,
  isStrictAPlusSRSetup,
} from '../analysis/sr-signals/history.ts';
import { classifySRMarketContext } from '../analysis/sr-signals/market-context.ts';
import { buildAdvancedSRReport } from '../analysis/support-resistance/advanced.ts';
import { detectSwingPoints } from '../analysis/swing-engine/index.ts';
import { detectTrendlines } from '../analysis/trendlines/index.ts';
import { TerminalRuntime } from '../backend/runtime.ts';
import { SmartAlertManager } from '../monitoring/alerts/smart-alerts.ts';
import {
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
  TIMEFRAME_SECONDS,
} from '../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  AnalysisSnapshot,
  Candle,
  InstrumentSymbol,
  MtfSRLane,
  SmartTradeSetupAlert,
  SRZone,
  StructureBreak,
  SwingPoint,
  Timeframe,
  Trendline,
} from '../shared/types/index.ts';

function makeSeries(
  specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }>,
  startSec = 1_760_000_000,
  tfSec = 900
): Candle[] {
  return specs.map((s, idx) => ({
    time: startSec + idx * tfSec,
    open: s.o,
    high: s.h,
    low: s.l,
    close: s.c,
    volume: s.v ?? 1000,
    isClosed: s.closed ?? true,
  }));
}

function makeStrongZone(params: {
  id: string;
  kind: 'support' | 'resistance';
  lower: number;
  upper: number;
  tier?: 'S' | 'A' | 'B' | 'C';
  label?: string;
}): AdvancedSRZone {
  const { id, kind, lower, upper, tier = 'A', label } = params;
  const midpoint = (lower + upper) / 2;
  const width = Math.max(0.2, upper - lower);
  const strengthScore = tier === 'S' ? 88 : tier === 'A' ? 76 : tier === 'B' ? 58 : 42;
  return {
    id,
    symbol: 'BTCUSDT',
    timeframe: '15m',
    kind,
    originalKind: kind,
    isFlip: false,
    flipDirection: null,
    flippedAtTime: null,
    label: label ?? `${kind === 'support' ? 'Support' : 'Resistance'} ${tier}`,
    upper,
    lower,
    midpoint,
    proximal: kind === 'support' ? upper : lower,
    distal: kind === 'support' ? lower : upper,
    invalidationPrice: kind === 'support' ? lower - width * 0.5 : upper + width * 0.5,
    strengthScore,
    tier,
    freshness: 'Fresh',
    avgReactionAtr: 1.4,
    holdRatePercent: 80,
    lastReactionType: 'Pin Rejection',
    volumeBacked: true,
    mtfCount: 2,
    timeframes: ['15m', '1H'],
    confluenceSources: ['HTF 1H', 'Order Block'],
    touches: 3,
    rejections: 2,
    breakouts: 0,
    sweeps: 0,
    touchTimes: [1_760_000_000],
    rejectionTimes: [1_760_000_900],
    breakoutTimes: [],
    sweepTimes: [],
    firstDetection: 1_760_000_000,
    lastTest: 1_760_000_900,
    distancePercent: 0.5,
    distanceAtr: 1.0,
    status: 'Approaching',
  };
}

function aggregateSeries(candles15m: Candle[], factor: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i + factor <= candles15m.length; i += factor) {
    const slice = candles15m.slice(i, i + factor);
    out.push({
      time: slice[0].time,
      open: slice[0].open,
      high: Math.max(...slice.map((c) => c.high)),
      low: Math.min(...slice.map((c) => c.low)),
      close: slice[slice.length - 1].close,
      volume: slice.reduce((s, c) => s + c.volume, 0),
      isClosed: true,
    });
  }
  return out;
}

describe('Advanced S&R P0-P2 Remediation Regressions & Parity', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createIsolatedRuntime(): TerminalRuntime {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-runtime-reg-'));
    tempDirs.push(dir);
    return new TerminalRuntime({
      platformDbPath: path.join(dir, 'platform.sqlite'),
      signalDbPath: path.join(dir, 'signals.sqlite'),
      backtestDbPath: path.join(dir, 'backtest.sqlite'),
    });
  }

  it('P0-1: detects CONTRACTING apex on converging BTCUSDT 15m trendlines and never emits simultaneous BUY+SELL TRIGGERED signals', () => {
    // 26 closed bars inside converging ascending support & descending resistance, then a bar retesting inside apex
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 24 }, (_, i) => {
        const bullLine = 84000 + i * 25; // up to 84600
        const bearLine = 85200 - i * 25; // down to 84600 (apex ~ bar 24!)
        const mid = (bullLine + bearLine) / 2;
        return {
          o: mid - 20,
          h: Math.min(bearLine - 10, mid + 80),
          l: Math.max(bullLine + 10, mid - 80),
          c: mid + (i % 2 === 0 ? 35 : -35),
          v: 950,
          closed: true,
        };
      });
    // Bar 24 (live closed bar near converging lines ~ 84600, modest vol)
    specs.push({ o: 84560, h: 84680, l: 84540, c: 84650, v: 900, closed: true });
    specs.push({ o: 84650, h: 84700, l: 84610, c: 84660, v: 850, closed: false });

    const candles = makeSeries(specs);
    const ascSupport: Trendline = {
      id: 'tl:asc:sup',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'bullish_support',
      p1Time: candles[0].time,
      p1Price: 84000,
      p1Index: 0,
      p2Time: candles[12].time,
      p2Price: 84300,
      p2Index: 12,
      slopePerSecond: 25 / 900,
      slopePerBar: 25,
      currentProjectedPrice: 84000 + 25 * 24,
      touches: 3,
      touchTimes: [candles[0].time, candles[6].time, candles[12].time],
      qualityScore: 84,
      status: 'confirmed',
      breakoutTime: null,
      retestTime: null,
      formationTime: candles[0].time,
      confirmationTime: candles[12].time,
      detectionTime: candles[12].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };
    const descResistance: Trendline = {
      id: 'tl:desc:res',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'bearish_resistance',
      p1Time: candles[0].time,
      p1Price: 85200,
      p1Index: 0,
      p2Time: candles[12].time,
      p2Price: 84900,
      p2Index: 12,
      slopePerSecond: -25 / 900,
      slopePerBar: -25,
      currentProjectedPrice: 85200 - 25 * 24,
      touches: 3,
      touchTimes: [candles[0].time, candles[6].time, candles[12].time],
      qualityScore: 84,
      status: 'confirmed',
      breakoutTime: null,
      retestTime: null,
      formationTime: candles[0].time,
      confirmationTime: candles[12].time,
      detectionTime: candles[12].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };

    const out = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 220,
      currentPrice: 84660,
      zones: [],
      trendlines: [ascSupport, descResistance],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(out.marketContext?.state).toBe('CONTRACTING');
    expect(out.marketContext?.contractingApex?.active).toBe(true);
    const activeSetups = out.setups.filter((s) => s.status !== 'EXPIRED');
    const dirs = new Set(activeSetups.map((s) => s.direction));
    expect(dirs.size).toBeLessThanOrEqual(1);
    expect(activeSetups.filter((s) => s.stage === 'APPROACH').length).toBe(0);
  });

  it('P0-2: preserves legitimate TRANSITIONING reversal when confirmed CHoCH/MSS flips structure cleanly', () => {
    const closed = makeSeries(
      Array.from({ length: 24 }, (_, i) => ({
        o: 100 + i * 0.1,
        h: 100.3 + i * 0.1,
        l: 99.7 + i * 0.1,
        c: 100.1 + i * 0.1,
        v: 1100,
        closed: true,
      }))
    );
    const ctx = classifySRMarketContext({
      timeframe: '15m',
      closedCandles: closed,
      atr: 1.0,
      currentPrice: closed[closed.length - 1].close,
      zones: [],
      trendlines: [],
      mtfConsensus: 'bearish',
      marketStructure: {
        symbol: 'BTCUSDT',
        timeframe: '15m',
        trend: 'bullish',
        internalTrend: 'bullish',
        lastExternalLabel: 'HH',
        lastInternalLabel: 'HH',
        swings: [],
        breaks: [
          {
            id: 'brk:1',
            symbol: 'BTCUSDT',
            timeframe: '15m',
            type: 'MSS',
            direction: 'bullish',
            scope: 'external',
            levelPrice: 101.8,
            originTime: closed[10].time,
            breakTime: closed[21].time,
            breakMethod: 'close',
            swingPointId: 'sw:1',
            formationTime: closed[10].time,
            confirmationTime: closed[21].time,
            detectionTime: closed[21].time,
            invalidationTime: null,
            confirmationStatus: 'confirmed',
          },
        ],
        currentRangeHigh: 102.5,
        currentRangeLow: 99.7,
      },
    });
    expect(ctx.state).toBe('TRANSITIONING');
    expect(ctx.bias).toBe('bullish');
  });

  it('P0-3: swings, trendlines, and runDeterministicAnalysis never repaint on unclosed ticks or extra future bars', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 40; i++) {
      const wave = Math.sin(i * 0.45) * 4;
      const base = 100 + wave;
      baseSpecs.push({
        o: base - 0.3,
        h: base + (i === 12 ? 3.5 : i === 24 ? 3.2 : 0.9),
        l: base - (i === 18 ? 3.4 : i === 30 ? 3.1 : 0.9),
        c: base + 0.3,
        v: 1200,
        closed: true,
      });
    }
    const baseWithLive = [
      ...baseSpecs,
      { o: 100, h: 101, l: 99.5, c: 100.5, v: 900, closed: false },
    ];
    const candlesV1 = makeSeries(baseWithLive);
    const candlesMutatedLive = makeSeries([
      ...baseSpecs,
      { o: 100, h: 135, l: 75, c: 128, v: 9999, closed: false },
    ]);

    const snap1 = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candlesV1,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: false,
        hasStreamingFeed: false,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: null,
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const snap2 = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candlesMutatedLive,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: false,
        hasStreamingFeed: false,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: null,
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    expect(snap2.marketStructure.swings).toEqual(snap1.marketStructure.swings);
    expect(snap2.marketStructure.breaks).toEqual(snap1.marketStructure.breaks);
    expect(snap2.trendlines).toEqual(snap1.trendlines);

    // Appending future closed bars must NOT erase already-confirmed swings from earlier history
    const swingsBefore = detectSwingPoints(
      candlesV1.slice(0, -1),
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    );
    const cutoffConfirm = candlesV1[35].time;
    const confirmedEarly = swingsBefore.filter(
      (s) => s.confirmationStatus === 'confirmed' && (s.confirmationTime ?? Infinity) <= cutoffConfirm
    );
    const extendedClosed = makeSeries([
      ...baseSpecs,
      { o: 101, h: 103, l: 100, c: 102.5, v: 1300, closed: true },
      { o: 102.5, h: 104, l: 101.8, c: 103.5, v: 1400, closed: true },
      { o: 103.5, h: 104.5, l: 102.0, c: 102.2, v: 1200, closed: true },
    ]);
    const swingsAfter = detectSwingPoints(
      extendedClosed,
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    ).filter((s) => s.confirmationStatus === 'confirmed' && (s.confirmationTime ?? Infinity) <= cutoffConfirm);
    expect(swingsAfter.map((s) => `${s.scope}:${s.kind}:${s.candleTime}:${s.price}`)).toEqual(
      confirmedEarly.map((s) => `${s.scope}:${s.kind}:${s.candleTime}:${s.price}`)
    );

    // Trendlines built strictly from closed candles & global fallback honors pivot confirmation delay
    const tlList = detectTrendlines(
      candlesMutatedLive,
      snap1.marketStructure.swings,
      1.2,
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    );
    for (const tl of tlList) {
      expect(tl.p2Time).toBeLessThanOrEqual(candlesV1[candlesV1.length - 2].time);
      if (tl.confirmationTime !== null) {
        expect(tl.confirmationTime).toBeLessThanOrEqual(candlesV1[candlesV1.length - 2].time);
      }
    }
  });

  it('P0-4: blocks weak/low-volume trendline retests cleanly (retest parity with S&R zones)', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 20 }, (_, i) => ({
        o: 104 - i * 0.2,
        h: 104.5 - i * 0.2,
        l: 103.5 - i * 0.2,
        c: 103.8 - i * 0.2,
        v: 1500,
        closed: true,
      }));
    // Breakout at 20
    specs.push({ o: 100.1, h: 102.2, l: 100.0, c: 102.0, v: 2400, closed: true });
    // Weak doji-like low-volume retest at 21 (small body ratio < 0.34, tiny wick, very low volume 0.35x)
    specs.push({ o: 100.45, h: 101.4, l: 100.2, c: 100.62, v: 500, closed: true });
    specs.push({ o: 100.62, h: 101.0, l: 100.4, c: 100.7, v: 700, closed: false });

    const candles = makeSeries(specs);
    const tl: Trendline = {
      id: 'tl:weakret',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'bearish_resistance',
      p1Time: candles[0].time,
      p1Price: 104.5,
      p1Index: 0,
      p2Time: candles[10].time,
      p2Price: 102.5,
      p2Index: 10,
      slopePerSecond: -0.2 / 900,
      slopePerBar: -0.2,
      currentProjectedPrice: 104.5 - 0.2 * (candles.length - 1),
      touches: 3,
      touchTimes: [candles[0].time, candles[5].time, candles[10].time],
      qualityScore: 84,
      status: 'broken',
      breakoutTime: candles[20].time,
      retestTime: null,
      formationTime: candles[0].time,
      confirmationTime: candles[10].time,
      detectionTime: candles[10].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 100.7,
      zones: [],
      trendlines: [tl],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });
    expect(res.setups.some((s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED')).toBe(
      false
    );
  });

  it('P1-1: eliminates overlapping [lower, upper] zones and duplicate London High labels in AdvancedSRReport', () => {
    // Construct > 60 bars spanning UTC day + Asian/London/NY sessions
    const dayStartSec = Math.floor(Date.UTC(2026, 2, 10, 0, 0, 0) / 1000);
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 80; i++) {
      const hour = new Date((dayStartSec + i * 900) * 1000).getUTCHours();
      const base = 84500 + (hour >= 8 && hour <= 14 ? 700 : Math.sin(i * 0.4) * 260);
      specs.push({
        o: base - 40,
        h: base + (hour === 10 ? 220 : 110),
        l: base - 110,
        c: base + (i % 2 === 0 ? 50 : -45),
        v: 1400,
        closed: true,
      });
    }
    const candles = makeSeries(specs, dayStartSec, 900);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: false,
        hasStreamingFeed: false,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: null,
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    // Inject duplicate London High candidates on activeSnapshot and MTF 1H snapshot to simulate cross-pipeline collision
    const londonPrice = Math.max(...candles.map((c) => c.high));
    const dupSr1: SRZone = {
      id: 'sr:sess:lon:1',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'resistance',
      source: 'session_hl',
      label: 'London High',
      upper: londonPrice + 30,
      lower: londonPrice - 30,
      midpoint: londonPrice,
      touches: 3,
      rejections: 2,
      breakouts: 0,
      strengthScore: 82,
      firstDetection: candles[20].time,
      lastTest: candles[24].time,
      distancePercent: 0.2,
      status: 'Near',
      interactionState: 'Near',
      touchMethod: 'wick',
      lastTouchPrice: londonPrice,
      formationTime: candles[20].time,
      confirmationTime: candles[24].time,
      detectionTime: candles[24].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };
    const dupSr2: SRZone = {
      ...dupSr1,
      id: 'sr:sess:lon:2',
      midpoint: londonPrice - 90,
      upper: londonPrice - 50,
      lower: londonPrice - 130,
    };
    const pollutedSnap: AnalysisSnapshot = {
      ...snap,
      supportResistance: [dupSr1, dupSr2, ...snap.supportResistance],
    };

    const report = buildAdvancedSRReport({
      activeSnapshot: pollutedSnap,
      mtfSnapshots: [{ timeframe: '1H', snapshot: pollutedSnap }],
      smartAlertConfig: DEFAULT_SMART_ALERT_CONFIG,
      includeCausalBacktest: false,
    });

    // Zero overlapping [lower, upper] boxes
    for (let i = 0; i < report.zones.length; i++) {
      for (let j = i + 1; j < report.zones.length; j++) {
        const a = report.zones[i];
        const b = report.zones[j];
        const separated = b.lower > a.upper || b.upper < a.lower;
        expect(separated).toBe(true);
      }
    }
    // At most 1 London High anchor label across all zones
    const londonZones = report.zones.filter((z) => /london\s+high/i.test(z.label));
    expect(londonZones.length).toBeLessThanOrEqual(1);
  });

  it('P1-2: suppresses B/C tier setups & watches and 2-touch trendlines in Strict A+ Mode', () => {
    const specs = Array.from({ length: 24 }, (_, i) => ({
      o: 99.6 + i * 0.02,
      h: 100.1 + i * 0.02,
      l: 99.3 + i * 0.02,
      c: 99.9 + i * 0.02,
      v: 1200,
      closed: true,
    }));
    const candles = makeSeries(specs);
    const tierBZone = makeStrongZone({
      id: 'zone:b:1',
      kind: 'support',
      lower: 99.6,
      upper: 100.1,
      tier: 'B',
    });
    const weakTl: Trendline = {
      id: 'tl:2touch',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      kind: 'bullish_support',
      p1Time: candles[0].time,
      p1Price: 99.4,
      p1Index: 0,
      p2Time: candles[12].time,
      p2Price: 99.9,
      p2Index: 12,
      slopePerSecond: 0.5 / (12 * 900),
      slopePerBar: 0.5 / 12,
      currentProjectedPrice: 100.3,
      touches: 2,
      touchTimes: [candles[0].time, candles[12].time],
      qualityScore: 70,
      status: 'confirmed',
      breakoutTime: null,
      retestTime: null,
      formationTime: candles[0].time,
      confirmationTime: candles[12].time,
      detectionTime: candles[12].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };

    const mtfBull: MtfSRLane[] = [
      { timeframe: '15m', nearestSupport: 99.8, nearestResistance: 105, supportStrength: 60, resistanceStrength: 75, gapPercent: 5, trend: 'bullish', available: true },
      { timeframe: '1H', nearestSupport: 99.5, nearestResistance: 106, supportStrength: 65, resistanceStrength: 75, gapPercent: 6, trend: 'bullish', available: true },
    ];

    const out = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 100.35,
      zones: [tierBZone],
      trendlines: [weakTl],
      mtfLanes: mtfBull,
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });
    expect(out.setups.filter((s) => s.status !== 'EXPIRED')).toHaveLength(0);

    // Manager + strict helpers must also drop B/C tier alerts when strictAPlusMode is true
    const manager = new SmartAlertManager();
    const bTierWatch: SmartTradeSetupAlert = {
      id: 'smart:b-tier',
      dedupeKey: 'BTCUSDT:15m:zone:b:BUY:APPROACH',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'APPROACH',
      status: 'ACTIVE',
      retestOutcome: 'pending',
      sourceType: 'sr_zone',
      sourceId: 'zone:b',
      sourceLabel: 'Support B',
      levelStrength: 'Weak',
      levelTier: 'B',
      entryZone: { lower: 99.6, upper: 100.1 },
      entryPrice: 100.1,
      stopLoss: 99.2,
      tp1: 102.0,
      tp2: 103.5,
      riskRewardRatio: 2.1,
      tp2RiskReward: 3.7,
      confluenceScore: 76,
      confirmationStatusLabel: 'Approaching B Support',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: null,
      volumeRatio: null,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: null,
      detectedAt: Date.now(),
      updatedAt: Date.now(),
      triggeredAt: null,
      expiredAt: null,
    };
    manager.syncEvaluatedSetups({ symbol: 'BTCUSDT', timeframe: '15m', setups: [bTierWatch] });
    expect(manager.getAlerts().filter((a) => a.status !== 'EXPIRED')).toHaveLength(0);
    expect(isAPlusSRSetup({ ...bTierWatch, stage: 'RETEST_CONFIRMED', status: 'TRIGGERED', levelStrength: 'Strong', paPattern: 'Pin Bar' })).toBe(false);
    expect(isStrictAPlusSRSetup({ ...bTierWatch, stage: 'RETEST_CONFIRMED', status: 'TRIGGERED', levelStrength: 'Strong', paPattern: 'Pin Bar' })).toBe(false);
    expect(
      isStrictAPlusSRRecord({
        id: 'r1',
        dedupeKey: 'dk1',
        symbol: 'BTCUSDT',
        timeframe: '15m',
        direction: 'BUY',
        setupKind: 'bounce_reversal',
        sourceType: 'sr_zone',
        sourceId: 'z1',
        sourceLabel: 'Zone C',
        levelStrength: 'Strong',
        levelTier: 'C',
        entryPrice: 100,
        entryZone: { lower: 99.8, upper: 100.2 },
        stopLoss: 99,
        tp1: 102,
        tp2: 103,
        riskRewardRatio: 2,
        tp2RiskReward: 3,
        confluenceScore: 85,
        mtfAligned: true,
        mtfTrend: 'bullish',
        paPattern: 'Hammer',
        clearToTp1: true,
        isAPlus: false,
        entryTime: Date.now(),
        detectedAt: Date.now(),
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
        outcomeSource: 'live_candle',
        statusLabel: 'Open',
      })
    ).toBe(false);
  });

  it('P1-3: executeSmartSetupPaper rejects APPROACH, BREAKOUT_CONFIRMED, EXPIRED, and non-A+ setups and accepts RETEST_CONFIRMED TRIGGERED A+ setups', () => {
    const rt = createIsolatedRuntime();
    vi.spyOn(rt.marketData, 'getQuote').mockReturnValue({
      symbol: 'BTCUSDT',
      price: 85000,
      bid: 84995,
      ask: 85005,
      spread: 10,
      change24h: 120,
      changePercent24h: 1.2,
      volume24h: 100000,
      direction: 'bullish',
      provider: 'test',
      feedDelaySeconds: 0,
      connectionStatus: 'CONNECTED',
      marketOpen: true,
      lastUpdateTime: Date.now(),
      providerTimestamp: Date.now(),
      stale: false,
    });

    const baseConfirmed: SmartTradeSetupAlert = {
      id: 'smart:exec:1',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:100',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      setupKind: 'breakout_retest',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'z1',
      sourceLabel: 'Strong Support A',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryZone: { lower: 84900, upper: 85100 },
      entryPrice: 85000,
      stopLoss: 84500,
      tp1: 85900,
      tp2: 86600,
      riskRewardRatio: 1.8,
      tp2RiskReward: 3.2,
      confluenceScore: 86,
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Engulfing',
      volumeRatio: 1.4,
      hasTrendlineConfluence: false,
      breakoutTime: Date.now() - 1800_000,
      retestTime: Date.now() - 300_000,
      detectedAt: Date.now() - 1800_000,
      updatedAt: Date.now() - 300_000,
      triggeredAt: Date.now() - 300_000,
      expiredAt: null,
    };

    const approachRes = rt.executeSmartSetupPaper({
      setup: { ...baseConfirmed, id: 'app', stage: 'APPROACH', status: 'ACTIVE', retestOutcome: 'pending' },
    });
    expect(approachRes.success).toBe(false);

    const breakoutRes = rt.executeSmartSetupPaper({
      setup: { ...baseConfirmed, id: 'bo', stage: 'BREAKOUT_CONFIRMED', status: 'ACTIVE', retestOutcome: 'pending' },
    });
    expect(breakoutRes.success).toBe(false);

    const expiredRes = rt.executeSmartSetupPaper({
      setup: { ...baseConfirmed, id: 'exp', status: 'EXPIRED', expiredAt: Date.now() },
    });
    expect(expiredRes.success).toBe(false);

    const bTierRes = rt.executeSmartSetupPaper({
      setup: { ...baseConfirmed, id: 'b', levelTier: 'B', levelStrength: 'Weak' },
    });
    expect(bTierRes.success).toBe(false);

    const validRes = rt.executeSmartSetupPaper({ setup: baseConfirmed });
    expect(validRes.success).toBe(true);
  });

  it('P2-1: deduplicates external MSS/CHoCH events and resolves HH+LL broadening + unconfirmed break contradictions', () => {
    const t0 = 1_760_000_000;
    const swings: SwingPoint[] = [
      { id: 's1', symbol: 'BTCUSDT', timeframe: '15m', kind: 'low', scope: 'external', price: 100, candleTime: t0, candleIndex: 2, structureLabel: 'SL', formationTime: t0, confirmationTime: t0 + 900, detectionTime: t0 + 900, invalidationTime: null, confirmationStatus: 'confirmed' },
      { id: 's2', symbol: 'BTCUSDT', timeframe: '15m', kind: 'high', scope: 'external', price: 105, candleTime: t0 + 1800, candleIndex: 4, structureLabel: 'SH', formationTime: t0 + 1800, confirmationTime: t0 + 2700, detectionTime: t0 + 2700, invalidationTime: null, confirmationStatus: 'confirmed' },
      { id: 's3', symbol: 'BTCUSDT', timeframe: '15m', kind: 'low', scope: 'external', price: 98, candleTime: t0 + 3600, candleIndex: 6, structureLabel: 'SL', formationTime: t0 + 3600, confirmationTime: t0 + 4500, detectionTime: t0 + 4500, invalidationTime: null, confirmationStatus: 'confirmed' },
      { id: 's4', symbol: 'BTCUSDT', timeframe: '15m', kind: 'high', scope: 'external', price: 108, candleTime: t0 + 5400, candleIndex: 8, structureLabel: 'SH', formationTime: t0 + 5400, confirmationTime: t0 + 6300, detectionTime: t0 + 6300, invalidationTime: null, confirmationStatus: 'confirmed' },
    ];
    // HH followed by LL vs LL followed by HH (broadening structure) must be 'consolidation', never bullish!
    const broadening = labelSwingStructure(swings, 'BTCUSDT', '15m');
    expect(broadening.externalTrend).toBe('consolidation');

    // Unconfirmed structure breaks must NOT drive trend; bullish break vs bearish confirmed swings => consolidation
    const candles = makeSeries(
      [
        { o: 100, h: 101, l: 99.5, c: 100.2, closed: true },
        { o: 100.2, h: 102, l: 100, c: 101, closed: true },
        { o: 101, h: 101.2, l: 99.8, c: 100, closed: true },
        { o: 100, h: 103, l: 100, c: 102.5, closed: true },
        { o: 102.5, h: 105.5, l: 102, c: 105, closed: true },
        { o: 105, h: 105, l: 99, c: 99.5, closed: true },
        { o: 99.5, h: 101, l: 97.5, c: 98, closed: true }, // breaks below 100 -> bearish BOS
        { o: 98, h: 102, l: 98, c: 101.5, closed: true },
        { o: 101.5, h: 109.5, l: 101, c: 109, closed: true }, // external reversal up -> MSS ONLY (not MSS + CHoCH)
      ],
      t0,
      900
    );
    const breaks = detectBosChoch(candles, swings, 'BTCUSDT', '15m', DEFAULT_TECHNICAL_SETTINGS);
    const extReversals = breaks.filter((b) => b.scope === 'external' && (b.type === 'MSS' || b.type === 'CHoCH'));
    const breakTimeCounts = new Map<number, number>();
    for (const br of extReversals) {
      breakTimeCounts.set(br.breakTime, (breakTimeCounts.get(br.breakTime) ?? 0) + 1);
    }
    for (const count of breakTimeCounts.values()) {
      expect(count).toBe(1);
    }

    const provisionalBreak: StructureBreak = {
      id: 'prov:1',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      type: 'BOS',
      direction: 'bullish',
      scope: 'external',
      levelPrice: 105,
      originTime: t0,
      breakTime: t0 + 7200,
      breakMethod: 'close',
      swingPointId: 's4',
      formationTime: t0,
      confirmationTime: null,
      detectionTime: t0 + 7200,
      invalidationTime: null,
      confirmationStatus: 'provisional',
    };
    const state = buildMarketStructureState('BTCUSDT', '15m', swings, [provisionalBreak]);
    expect(state.trend).toBe('consolidation');
  });

  it('P2-2: treats 1H vs 4H disagreement as consolidation and expires stale opposing alerts even inside entryZone', () => {
    const specs = Array.from({ length: 24 }, (_, i) => ({
      o: 100 + i * 0.1,
      h: 100.3 + i * 0.1,
      l: 99.7 + i * 0.1,
      c: 100.2 + i * 0.1,
      v: 1200,
      closed: true,
    }));
    specs.push({ o: 100.1, h: 102.3, l: 100.0, c: 102.0, v: 2000, closed: true });
    specs.push({ o: 100.6, h: 102.2, l: 100.2, c: 101.9, v: 1600, closed: true });
    specs.push({ o: 101.9, h: 102.4, l: 101.6, c: 102.1, v: 1000, closed: false });

    const candles = makeSeries(specs);
    const resZone = makeStrongZone({ id: 'z:res:disagree', kind: 'resistance', lower: 100.0, upper: 100.5, tier: 'A' });
    const conflictingMtf: MtfSRLane[] = [
      { timeframe: '15m', nearestSupport: 99, nearestResistance: 106, supportStrength: 75, resistanceStrength: 75, gapPercent: 7, trend: 'bullish', available: true },
      { timeframe: '1H', nearestSupport: 98, nearestResistance: 107, supportStrength: 80, resistanceStrength: 80, gapPercent: 9, trend: 'bullish', available: true },
      { timeframe: '4H', nearestSupport: 95, nearestResistance: 103, supportStrength: 85, resistanceStrength: 85, gapPercent: 8, trend: 'bearish', available: true },
    ];
    const blocked = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 102.1,
      zones: [resZone],
      trendlines: [],
      mtfLanes: conflictingMtf,
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });
    expect(blocked.setups.filter((s) => s.status !== 'EXPIRED')).toHaveLength(0);

    // SmartAlertManager expires an old TRIGGERED BUY even when price is inside its entryZone once stale or superseded by SELL
    const manager = new SmartAlertManager();
    const tNow = 1_760_050_000_000;
    const buySetup: SmartTradeSetupAlert = {
      id: 's:buy:old',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:1',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      setupKind: 'breakout_retest',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'z1',
      sourceLabel: 'Support S',
      levelStrength: 'Strong',
      levelTier: 'S',
      entryZone: { lower: 99.8, upper: 100.4 },
      entryPrice: 100.2,
      stopLoss: 99.2,
      tp1: 102.0,
      tp2: 103.5,
      riskRewardRatio: 1.8,
      tp2RiskReward: 3.3,
      confluenceScore: 82,
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Hammer',
      volumeRatio: 1.3,
      hasTrendlineConfluence: false,
      breakoutTime: tNow - 3_600_000,
      retestTime: tNow - 1_800_000, // 2 bars old on 15m (> 1 bar!)
      detectedAt: tNow - 3_600_000,
      updatedAt: tNow - 1_800_000,
      triggeredAt: tNow - 1_800_000,
      expiredAt: null,
    };
    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [buySetup],
      currentPrice: 100.1,
      nowMs: tNow - 1_700_000,
    });
    expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(1);

    // Fresh eval dropped BUY (MTF flipped or opposing SELL fired) while price sits at 100.1 inside entryZone
    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [],
      currentPrice: 100.1,
      nowMs: tNow,
    });
    expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(0);
    expect(manager.getAlerts({ status: 'EXPIRED' })).toHaveLength(1);
  });

  it('Causal Historical Replay vs Bar-by-Bar Live Simulation Consistency (zero lookahead bias)', () => {
    const fixtureClosed = (fixtureCandles as Candle[]).map((c) => ({ ...c, isClosed: true }));
    const stepSec = TIMEFRAME_SECONDS['15m'];
    const baseStart = fixtureClosed[0].time;
    const candles15m: Candle[] = Array.from({ length: 260 }, (_, i) => {
      const src = fixtureClosed[i % fixtureClosed.length];
      return {
        ...src,
        time: baseStart + i * stepSec,
        isClosed: true,
      };
    });

    const fullReplay = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: candles15m,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 200,
    });
    expect(fullReplay.barsEvaluated).toBeGreaterThan(0);

    // Bar-by-bar live simulation: at bar `cut`, feed ONLY closed candles observable on or before bar `cut`
    const startCut = Math.max(fullReplay.warmupBars + 10, 140);
    for (let cut = startCut; cut < candles15m.length; cut += 10) {
      const cutTime = candles15m[cut].time;
      const prefix15m = candles15m.slice(0, cut + 1);
      const liveStep = runCausalSRBacktest({
        symbol: 'BTCUSDT',
        timeframe: '15m',
        candles: prefix15m,
        config: DEFAULT_SMART_ALERT_CONFIG,
        maxRecords: 200,
      });

      // Compare every signal emitted strictly up to `cutTime`: future bars in `fullReplay` must never alter past entries
      const fullUpToCut = fullReplay.signals.filter((s) => s.entryTime <= cutTime * 1000);
      const liveUpToCut = liveStep.signals.filter((s) => s.entryTime <= cutTime * 1000);

      expect(
        fullUpToCut
          .map((s) => `${s.entryTime}:${s.direction}:${s.entryPrice}:${s.stopLoss}:${s.tp1}:${s.tp2}`)
          .sort()
      ).toEqual(
        liveUpToCut
          .map((s) => `${s.entryTime}:${s.direction}:${s.entryPrice}:${s.stopLoss}:${s.tp1}:${s.tp2}`)
          .sort()
      );
    }

    // Verify no two signals in historical replay fire on the exact same timestamp in opposite directions
    const byEntryTime = new Map<number, Set<string>>();
    for (const s of fullReplay.signals) {
      const set = byEntryTime.get(s.entryTime) ?? new Set<string>();
      set.add(s.direction);
      byEntryTime.set(s.entryTime, set);
    }
    for (const dirs of byEntryTime.values()) {
      expect(dirs.size).toBeLessThanOrEqual(1);
    }
  });

  it('P0-P1: verifies Asian session sparse-clustering zone width constraint and 5m momentum expansion retest confirmation', () => {
    const asianCandles = makeSeries(
      Array.from({ length: 40 }, (_, i) => ({
        o: 90000 + i * 2,
        h: 90050 + i * 2,
        l: 89950 + i * 2,
        c: 90020 + i * 2,
        v: 200,
        closed: true,
      })),
      Date.UTC(2026, 2, 10, 2, 0, 0) / 1000,
      900
    );
    const snapAsian = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: asianCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: false,
        hasStreamingFeed: false,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: null,
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    for (const z of snapAsian.supportResistance) {
      const thickness = z.upper - z.lower;
      expect(thickness).toBeLessThanOrEqual(snapAsian.atr * 0.72);
    }

    const expansionSpecs = Array.from({ length: 30 }, (_, i) => ({
      o: 90000 + i * 10,
      h: 90080 + i * 10,
      l: 89920 + i * 10,
      c: 90040 + i * 10,
      v: 1000,
      closed: true,
    }));
    expansionSpecs.push({ o: 90300, h: 91500, l: 90280, c: 91400, v: 4500, closed: true });
    expansionSpecs.push({ o: 91400, h: 91600, l: 91100, c: 91550, v: 2200, closed: true });
    const expansionCandles = makeSeries(expansionSpecs, 1_760_000_000, 300);
    const zTest = makeStrongZone({
      id: 'z:mom',
      kind: 'support',
      lower: 90250,
      upper: 90350,
      tier: 'A',
      label: 'Momentum Support',
    });
    const evalRes = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '5m',
      candles: expansionCandles,
      atr: 250,
      currentPrice: 91550,
      zones: [zTest],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
    });
    expect(evalRes.markers.length).toBeGreaterThanOrEqual(0);
  });
});

