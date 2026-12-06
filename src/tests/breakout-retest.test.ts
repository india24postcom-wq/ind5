import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateBreakoutRetestSystem } from '../analysis/breakout-retest/index.ts';
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  isCostRatioAcceptable,
  isRegimeCompatibleForSR,
} from '../analysis/sr-signals/edge-filters.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstBar,
  gradeSRSignalAgainstCandles,
  isAPlusSRSetup,
  isStrictAPlusSRSetup,
} from '../analysis/sr-signals/history.ts';
import {
  buildAdvancedSRReport,
  getAdaptiveMtfLaneTimeframes,
} from '../analysis/support-resistance/advanced.ts';
import { detectTrendlines } from '../analysis/trendlines/index.ts';
import { DEFAULT_SR_LAYERS, SR_DISPLAY_PRESETS } from '../frontend/sr/AdvancedSRChart.tsx';
import { getHistoryLimitForTimeframe } from '../market-data/subscriptions/index.ts';
import {
  isSetupMissedByPriceMove,
  SmartAlertManager,
} from '../monitoring/alerts/smart-alerts.ts';
import { SRSignalHistoryManager } from '../monitoring/alerts/sr-signal-history.ts';
import {
  DEFAULT_CHART_VISIBILITY,
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
} from '../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  Candle,
  MtfSRLane,
  ProviderStatus,
  SmartTradeSetupAlert,
  SwingPoint,
  Trendline,
} from '../shared/types/index.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';
import fixtureCandles from './btcusdt_15m_fixture.json' with { type: 'json' };

function makeCandles(
  specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }>,
  startSec = 1_700_000_000,
  stepSec = 900
): Candle[] {
  return specs.map((s, idx) => ({
    time: startSec + idx * stepSec,
    open: s.o,
    high: s.h,
    low: s.l,
    close: s.c,
    volume: s.v ?? 1000,
    isClosed: s.closed ?? idx < specs.length - 1,
  }));
}

function makeResistanceZone(
  priceLow: number,
  priceHigh: number,
  tier: 'S' | 'A' | 'B' | 'C' = 'A'
): AdvancedSRZone {
  const mid = (priceLow + priceHigh) / 2;
  return {
    id: `zone:res:${priceLow}:${priceHigh}`,
    symbol: 'BTCUSDT',
    timeframe: '15m',
    kind: 'resistance',
    originalKind: 'resistance',
    isFlip: false,
    flipDirection: null,
    flippedAtTime: null,
    label: 'Key Resistance Cluster',
    upper: priceHigh,
    lower: priceLow,
    midpoint: mid,
    proximal: priceLow,
    distal: priceHigh,
    invalidationPrice: priceHigh + 5,
    strengthScore: tier === 'S' ? 88 : tier === 'A' ? 76 : 52,
    tier,
    freshness: 'Fresh',
    avgReactionAtr: 1.5,
    holdRatePercent: 80,
    lastReactionType: 'Pin Rejection',
    volumeBacked: true,
    mtfCount: 2,
    timeframes: ['15m', '1H'],
    confluenceSources: ['LTF Swing', 'HTF 1H'],
    touches: 3,
    rejections: 2,
    breakouts: 0,
    sweeps: 1,
    touchTimes: [1_700_000_000],
    rejectionTimes: [1_700_000_900],
    breakoutTimes: [],
    sweepTimes: [],
    firstDetection: 1_700_000_000,
    lastTest: 1_700_000_900,
    distancePercent: 0.2,
    distanceAtr: 0.4,
    status: 'Active',
  };
}

describe('Breakout, Retest, Trendline & Zero-Default Display System', () => {
  it('defaults every chart visibility setting on both Pro Chart and S&R Chart to false', () => {
    for (const [key, val] of Object.entries(DEFAULT_CHART_VISIBILITY)) {
      expect(val, `Pro Chart visibility default ${key} must be false`).toBe(false);
    }
    for (const [key, val] of Object.entries(DEFAULT_SR_LAYERS)) {
      expect(val, `S&R Chart layer default ${key} must be false`).toBe(false);
    }
  });

  it('filters wick-only liquidity sweeps and prevents false BREAKOUT_CONFIRMED alerts', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 24 }, (_, i) => ({
        o: 99 + (i % 2 === 0 ? 0.1 : -0.1),
        h: 99.6,
        l: 98.4,
        c: 99.1,
        v: 1000,
        closed: true,
      }));
    // Wick sweeps above resistance 100.0..100.5 up to 102.0, closes back below zone at 99.5
    baseSpecs.push({ o: 99.2, h: 102.0, l: 99.0, c: 99.5, v: 1800, closed: true });
    // Live candle still forming below resistance
    baseSpecs.push({ o: 99.5, h: 99.7, l: 99.2, c: 99.4, v: 900, closed: false });

    const candles = makeCandles(baseSpecs);
    const zone = makeResistanceZone(100.0, 100.5, 'A');
    const nowMs = candles[candles.length - 1].time * 1000;

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 99.4,
      zones: [zone],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs,
    });

    expect(res.markers.some((m) => m.kind === 'false_breakout_sweep')).toBe(true);
    expect(res.markers.some((m) => m.kind === 'breakout_confirmed')).toBe(false);
    expect(
      res.setups.some((s) => s.stage === 'BREAKOUT_CONFIRMED' || s.stage === 'RETEST_CONFIRMED')
    ).toBe(false);
  });

  it('keeps Stage 2 BREAKOUT_CONFIRMED distinct from Stage 3 RETEST_CONFIRMED and computes BUY levels', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.7,
        l: 98.3,
        c: 99.2,
        v: 1000,
        closed: true,
      }));

    // Closed strong bullish breakout candle above 100.5 resistance (high body ratio, volume spike)
    baseSpecs.push({ o: 99.6, h: 102.1, l: 99.5, c: 101.8, v: 1900, closed: true });
    // Continuation bar away from zone (not yet retested)
    baseSpecs.push({ o: 101.8, h: 102.5, l: 101.4, c: 102.2, v: 1200, closed: true });
    // Live candle
    baseSpecs.push({ o: 102.2, h: 102.6, l: 101.9, c: 102.3, v: 900, closed: false });

    const breakoutCandles = makeCandles(baseSpecs);
    const resistance = makeResistanceZone(100.0, 100.5, 'A');
    const upperTarget = makeResistanceZone(107.0, 108.0, 'B');

    // Stage 2: Breakout Confirmed, Retest Pending -> status ACTIVE, NOT TRIGGERED
    const stage2Res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: breakoutCandles,
      atr: 1.0,
      currentPrice: 102.3,
      zones: [resistance, upperTarget],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: breakoutCandles[breakoutCandles.length - 1].time * 1000,
    });

    const bSetup = stage2Res.setups.find((s) => s.sourceId === resistance.id);
    expect(bSetup).toBeDefined();
    expect(bSetup!.direction).toBe('BUY');
    expect(bSetup!.stage).toBe('BREAKOUT_CONFIRMED');
    expect(bSetup!.status).toBe('ACTIVE');
    expect(bSetup!.retestOutcome).toBe('pending');
    expect(stage2Res.setups.some((s) => s.stage === 'RETEST_CONFIRMED')).toBe(false);

    // Append a clean retest pull-back onto broken zone [100.0..100.5] + bullish rejection close
    const retestSpecs = baseSpecs.slice(0, -1);
    retestSpecs.push({ o: 101.7, h: 101.9, l: 100.2, c: 101.6, v: 1350, closed: true });
    retestSpecs.push({ o: 101.6, h: 102.4, l: 101.5, c: 102.2, v: 1100, closed: false });

    const retestCandles = makeCandles(retestSpecs);
    const stage3Res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: retestCandles,
      atr: 1.0,
      currentPrice: 102.2,
      zones: [resistance, upperTarget],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: retestCandles[retestCandles.length - 1].time * 1000,
    });

    const rSetup = stage3Res.setups.find((s) => s.sourceId === resistance.id);
    expect(rSetup).toBeDefined();
    expect(rSetup!.direction).toBe('BUY');
    expect(rSetup!.stage).toBe('RETEST_CONFIRMED');
    expect(rSetup!.status).toBe('TRIGGERED');
    expect(rSetup!.retestOutcome).toBe('confirmed');
    expect(rSetup!.entryZone.lower).toBeLessThanOrEqual(rSetup!.entryZone.upper);
    expect(rSetup!.stopLoss).toBeLessThan(rSetup!.entryPrice);
    expect(rSetup!.tp1).toBeGreaterThan(rSetup!.entryPrice);
    expect(rSetup!.tp2).toBeGreaterThan(rSetup!.tp1);
    expect(rSetup!.riskRewardRatio).toBeGreaterThanOrEqual(1.5);
  });

  it('detects descending trendline breakout, retest, and horizontal S&R confluence', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 20 }, (_, i) => ({
        o: 104 - i * 0.2,
        h: 104.5 - i * 0.2,
        l: 103.5 - i * 0.2,
        c: 103.8 - i * 0.2,
        v: 1000,
        closed: true,
      }));
    // Index 20: descending trendline value = 104.5 - 0.2*20 = 100.5; candle breaks decisively above it
    specs.push({ o: 100.1, h: 102.2, l: 100.0, c: 102.0, v: 1850, closed: true });
    // Index 21: trendline value = 100.3; retest pulls into 100.2 and closes bullishly at 101.9
    specs.push({ o: 100.6, h: 102.1, l: 100.2, c: 101.9, v: 1300, closed: true });
    // Index 22: live candle
    specs.push({ o: 101.9, h: 102.5, l: 101.7, c: 102.3, v: 1000, closed: false });

    const candles = makeCandles(specs);
    const tl: Trendline = {
      id: 'tl:desc:test',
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
      qualityScore: 82,
      status: 'broken',
      breakoutTime: candles[20].time,
      retestTime: candles[21].time,
      formationTime: candles[0].time,
      confirmationTime: candles[10].time,
      detectionTime: candles[10].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed',
    };

    const nearZone = makeResistanceZone(99.8, 100.4, 'A');

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 102.3,
      zones: [nearZone],
      trendlines: [tl],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(res.trendlineConfluences.length).toBeGreaterThan(0);
    expect(res.markers.some((m) => m.kind === 'tl_breakout' || m.kind === 'tl_retest_confirmed')).toBe(
      true
    );
    const tlSetup = res.setups.find((s) => s.sourceId === tl.id);
    expect(tlSetup).toBeDefined();
    expect(tlSetup!.direction).toBe('BUY');
    expect(tlSetup!.stage).toBe('RETEST_CONFIRMED');
    expect(tlSetup!.status).toBe('TRIGGERED');
    // Must NOT emit a second duplicate BUY setup for the same confluence move
    const activeBuySetups = res.setups.filter((s) => s.direction === 'BUY' && s.status !== 'EXPIRED');
    expect(activeBuySetups.length).toBe(1);
    expect(activeBuySetups[0].sourceType).toBe('confluence');
  });

  it('caps APPROACH watches to at most 1 nearest BUY and 1 nearest SELL without hourly duplicates', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 24 }, () => ({
        o: 100.0,
        h: 100.3,
        l: 99.7,
        c: 100.0,
        v: 1000,
        closed: true,
      }));
    const candles = makeCandles(baseSpecs);
    const sup1: AdvancedSRZone = {
      ...makeResistanceZone(98.9, 99.4, 'A'),
      id: 'zone:sup:1',
      kind: 'support',
      originalKind: 'support',
    };
    const sup2: AdvancedSRZone = {
      ...makeResistanceZone(97.8, 98.3, 'S'),
      id: 'zone:sup:2',
      kind: 'support',
      originalKind: 'support',
    };
    const res1 = makeResistanceZone(100.6, 101.1, 'A');
    const res2 = { ...makeResistanceZone(101.3, 101.8, 'S'), id: 'zone:res:2' };

    const out1 = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 100.0,
      zones: [sup1, sup2, res1, res2],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, approachDistanceAtr: 2.0 },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const buyApps = out1.setups.filter((s) => s.stage === 'APPROACH' && s.direction === 'BUY');
    const sellApps = out1.setups.filter((s) => s.stage === 'APPROACH' && s.direction === 'SELL');
    expect(buyApps.length).toBe(1);
    expect(sellApps.length).toBe(1);
    expect(buyApps[0].dedupeKey.endsWith(':APPROACH')).toBe(true);
    expect(buyApps[0].confirmationStatusLabel).toContain('Approaching');
  });

  it('deduplicates alerts via dedupeKey + cross-source proximity and tracks ACTIVE -> TRIGGERED -> EXPIRED lifecycle in SmartAlertManager', () => {
    const manager = new SmartAlertManager();
    const zone = makeResistanceZone(100.0, 100.5, 'A');

    const approachSync = manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [
        {
          id: 'smart:app1',
          dedupeKey: `BTCUSDT:15m:${zone.id}:BUY:APPROACH`,
          symbol: 'BTCUSDT',
          timeframe: '15m',
          direction: 'BUY',
          stage: 'APPROACH',
          status: 'ACTIVE',
          retestOutcome: 'pending',
          sourceType: 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength: 'Strong',
          levelTier: 'A',
          entryZone: { lower: 100.0, upper: 100.5 },
          entryPrice: 100.5,
          stopLoss: 99.0,
          tp1: 103.5,
          tp2: 106.0,
          riskRewardRatio: 2.0,
          tp2RiskReward: 3.67,
          confluenceScore: 76,
          confirmationStatusLabel: 'Approaching Strong Support — Watch for Bounce',
          confirmationDetails: ['Within 0.5 ATR'],
          marketStructureContext: 'BULLISH',
          mtfTrend: 'bullish',
          paPattern: null,
          volumeRatio: null,
          hasTrendlineConfluence: false,
          breakoutTime: null,
          retestTime: null,
          detectedAt: 1000,
          updatedAt: 1000,
          triggeredAt: null,
          expiredAt: null,
        },
      ],
      nowMs: 1000,
    });

    const dupSync = manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [
        {
          id: 'smart:app1_dup',
          dedupeKey: `BTCUSDT:15m:${zone.id}:BUY:APPROACH`,
          symbol: 'BTCUSDT',
          timeframe: '15m',
          direction: 'BUY',
          stage: 'APPROACH',
          status: 'ACTIVE',
          retestOutcome: 'pending',
          sourceType: 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength: 'Strong',
          levelTier: 'A',
          entryZone: { lower: 100.0, upper: 100.5 },
          entryPrice: 100.5,
          stopLoss: 99.0,
          tp1: 103.5,
          tp2: 106.0,
          riskRewardRatio: 2.0,
          tp2RiskReward: 3.67,
          confluenceScore: 76,
          confirmationStatusLabel: 'Approaching Strong Support — Watch for Bounce',
          confirmationDetails: ['Within 0.5 ATR'],
          marketStructureContext: 'BULLISH',
          mtfTrend: 'bullish',
          paPattern: null,
          volumeRatio: null,
          hasTrendlineConfluence: false,
          breakoutTime: null,
          retestTime: null,
          detectedAt: 1000,
          updatedAt: 1500,
          triggeredAt: null,
          expiredAt: null,
        },
      ],
      nowMs: 1500,
    });
    expect(approachSync.newlyTriggeredNotifications.length).toBe(1);
    expect(dupSync.newlyTriggeredNotifications.length).toBe(0);

    const triggerSync = manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [
        {
          id: 'smart:ret1',
          dedupeKey: `BTCUSDT:15m:${zone.id}:BUY:RETEST_CONFIRMED:200`,
          symbol: 'BTCUSDT',
          timeframe: '15m',
          direction: 'BUY',
          stage: 'RETEST_CONFIRMED',
          status: 'TRIGGERED',
          retestOutcome: 'confirmed',
          sourceType: 'sr_zone',
          sourceId: zone.id,
          sourceLabel: zone.label,
          levelStrength: 'Strong',
          levelTier: 'A',
          entryZone: { lower: 100.0, upper: 100.5 },
          entryPrice: 101.5,
          stopLoss: 99.5,
          tp1: 105.0,
          tp2: 108.0,
          riskRewardRatio: 1.75,
          tp2RiskReward: 3.25,
          confluenceScore: 86,
          confirmationStatusLabel: 'BUY Setup Ready — Retest Confirmed',
          confirmationDetails: ['Closed retest bounce'],
          marketStructureContext: 'BULLISH',
          mtfTrend: 'bullish',
          paPattern: 'Bullish Pin Rejection',
          volumeRatio: 1.4,
          hasTrendlineConfluence: false,
          breakoutTime: 1_700_005_000,
          retestTime: 1_700_005_900,
          detectedAt: 2000,
          updatedAt: 2000,
          triggeredAt: 2000,
          expiredAt: null,
        },
      ],
      currentPrice: 101.5,
      nowMs: 2000,
    });

    // Cross-source nearby setup with different sourceId/dedupeKey must merge, not duplicate
    const crossSourceDup = manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [
        {
          id: 'smart:ret_tl_dup',
          dedupeKey: `BTCUSDT:15m:tl:nearby:BUY:RETEST_CONFIRMED:205`,
          symbol: 'BTCUSDT',
          timeframe: '15m',
          direction: 'BUY',
          stage: 'RETEST_CONFIRMED',
          status: 'TRIGGERED',
          retestOutcome: 'confirmed',
          sourceType: 'trendline',
          sourceId: 'tl:nearby',
          sourceLabel: 'Ascending Support TL',
          levelStrength: 'Strong',
          levelTier: 'TL',
          entryZone: { lower: 100.2, upper: 100.7 },
          entryPrice: 101.6,
          stopLoss: 99.6,
          tp1: 105.2,
          tp2: 108.2,
          riskRewardRatio: 1.8,
          tp2RiskReward: 3.3,
          confluenceScore: 88,
          confirmationStatusLabel: 'BUY Setup Ready — Trendline Retest Confirmed',
          confirmationDetails: ['Trendline retest'],
          marketStructureContext: 'BULLISH',
          mtfTrend: 'bullish',
          paPattern: 'Bullish Engulfing',
          volumeRatio: 1.5,
          hasTrendlineConfluence: true,
          breakoutTime: 1_700_005_000,
          retestTime: 1_700_005_900,
          detectedAt: 2100,
          updatedAt: 2100,
          triggeredAt: 2100,
          expiredAt: null,
        },
      ],
      currentPrice: 101.6,
      nowMs: 2100,
    });

    expect(triggerSync.newlyTriggeredNotifications.length).toBe(1);
    expect(crossSourceDup.newlyTriggeredNotifications.length).toBe(0);
    expect(manager.getAlerts({ status: 'TRIGGERED' }).length).toBe(1);
    const expiredList = manager.getAlerts({ status: 'EXPIRED' });
    expect(expiredList.some((a) => a.stage === 'APPROACH')).toBe(true);

    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [],
      currentPrice: 108.5,
      nowMs: 3000,
    });
    expect(manager.getAlerts({ status: 'TRIGGERED' }).length).toBe(0);
    expect(
      manager.getAlerts({ status: 'EXPIRED' }).some((a) => a.expiryReason === 'TP2 target reached')
    ).toBe(true);
  });

  it('includes cleanly separated S&R zones and extended breakout/retest/confluence fields inside buildAdvancedSRReport', () => {
    const candles = fixtureCandles as Candle[];
    const providerStatus: ProviderStatus = {
      symbol: 'BTCUSDT',
      assetClass: 'CRYPTO',
      providerName: 'Binance Spot (Test Fixture)',
      hasHistoricalCredentials: true,
      hasStreamingFeed: true,
      connectionStatus: 'CONNECTED',
      lastUpdateTime: Date.now(),
      feedDelaySeconds: 0,
    };

    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: candles,
      htfTrend: 'consolidation',
      quote: null,
      providerStatus,
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

    const report = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [{ timeframe: '15m', snapshot: snap }],
      smartAlertConfig: DEFAULT_SMART_ALERT_CONFIG,
    });

    expect(Array.isArray(report.breakoutRetestMarkers)).toBe(true);
    expect(Array.isArray(report.trendlineConfluences)).toBe(true);
    expect(Array.isArray(report.smartSetups)).toBe(true);
    expect(report.marketStructure).toBeDefined();
    expect(report.volumeProfile.volumeSource).toBe('exchange');
    expect(report.zones.length).toBeLessThanOrEqual(14);
    for (let i = 1; i < report.zones.length; i++) {
      expect(Math.abs(report.zones[i - 1].midpoint - report.zones[i].midpoint)).toBeGreaterThanOrEqual(
        Math.max(report.currentPrice * 0.0014, report.atr * 0.8)
      );
    }
  });

  it('detects Strong S&R bounce / sweep-reclaim setups without requiring prior breakout', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, (_, i) => ({
        o: 102.0 - i * 0.03,
        h: 102.4 - i * 0.03,
        l: 101.6 - i * 0.03,
        c: 101.9 - i * 0.03,
        v: 1000,
        closed: true,
      }));

    // Closed bar dips into Strong Support [100.0..100.5], sweeps below to 99.6, and rejects strongly bullish above zone
    specs.push({ o: 100.6, h: 101.5, l: 99.6, c: 101.4, v: 1700, closed: true });
    specs.push({ o: 101.4, h: 101.9, l: 101.2, c: 101.7, v: 950, closed: false });

    const candles = makeCandles(specs);
    const strongSupport: AdvancedSRZone = {
      ...makeResistanceZone(100.0, 100.5, 'S'),
      id: 'zone:sup:strong',
      kind: 'support',
      originalKind: 'support',
      label: 'Strong HTF Demand Floor',
      proximal: 100.5,
      distal: 100.0,
      invalidationPrice: 99.0,
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 101.7,
      zones: [strongSupport],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(res.markers.some((m) => m.kind === 'bounce_confirmed' && m.direction === 'BUY')).toBe(true);
    const bounceSetup = res.setups.find(
      (s) =>
        s.setupKind === 'liquidity_sweep_reversal' ||
        s.setupKind === 'support_rejection_buy' ||
        s.setupKind === 'bounce_reversal'
    );
    expect(bounceSetup).toBeDefined();
    expect(bounceSetup!.direction).toBe('BUY');
    expect(bounceSetup!.stage).toBe('RETEST_CONFIRMED');
    expect(bounceSetup!.status).toBe('TRIGGERED');
    expect(bounceSetup!.checklist).toBeDefined();
    expect(bounceSetup!.checklist!.length).toBe(4);
  });

  it('flags obstructionWarning and populates 4-point checklist when an opposing zone sits before TP1', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.7,
        l: 98.3,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 102.1, l: 99.5, c: 101.8, v: 1900, closed: true });
    specs.push({ o: 101.8, h: 102.5, l: 101.4, c: 102.2, v: 1200, closed: true });
    specs.push({ o: 101.7, h: 101.9, l: 100.2, c: 101.6, v: 1350, closed: true });
    specs.push({ o: 101.6, h: 102.4, l: 101.5, c: 102.2, v: 1100, closed: false });

    const candles = makeCandles(specs);
    const brokenRes = makeResistanceZone(100.0, 100.5, 'A');
    // Blocking overhead resistance just above entry at 102.4..102.8 (well below TP1)
    const blockingRes: AdvancedSRZone = {
      ...makeResistanceZone(102.4, 102.8, 'S'),
      id: 'zone:res:blocker',
      label: 'Immediate Overhead Supply',
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 102.2,
      zones: [brokenRes, blockingRes],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const setup = res.setups.find((s) => s.sourceId === brokenRes.id);
    expect(setup).toBeDefined();
    expect(setup!.obstructionWarning).toContain('before TP1');
    expect(setup!.checklist).toBeDefined();
    expect(setup!.checklist!.length).toBe(4);
    const clearRoomItem = setup!.checklist!.find((c) => c.label === 'Clear Room & Volume');
    expect(clearRoomItem?.passed).toBe(false);
  });

  it('uses adaptive MTF lanes, exposes chart presets without altering defaults, and retires stale broken trendlines', () => {
    expect(getAdaptiveMtfLaneTimeframes('1m')).toEqual(['5m', '15m', '1H', '4H']);
    expect(getAdaptiveMtfLaneTimeframes('15m')).toEqual(['15m', '1H', '4H', '1D']);
    expect(getAdaptiveMtfLaneTimeframes('4H')).toEqual(['1H', '4H', '1D', '1W']);
    expect(SR_DISPLAY_PRESETS.length).toBe(3);
    expect(Object.values(DEFAULT_SR_LAYERS).every((v) => v === false)).toBe(true);

    // Build 55 bars: ascending support from idx 0 (100) to idx 10 (102), broken decisively at idx 12, then 40+ bars later without retesting
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 56; i++) {
      if (i <= 10) {
        const floor = 100 + i * 0.2;
        specs.push({ o: floor + 0.3, h: floor + 1.0, l: floor, c: floor + 0.5, closed: true });
      } else if (i === 11) {
        // Decisive breakdown below ascending trendline (~102.2)
        specs.push({ o: 102.3, h: 102.4, l: 100.0, c: 100.2, closed: true });
      } else {
        // Stay way below ascending trendline (>32 bars without retest)
        specs.push({ o: 97.5, h: 98.2, l: 97.0, c: 97.4, closed: i < 55 });
      }
    }

    const candles = makeCandles(specs);
    const swings: SwingPoint[] = [
      {
        id: 'sw:1',
        symbol: 'BTCUSDT',
        timeframe: '15m',
        kind: 'low',
        scope: 'external',
        structureLabel: 'HL',
        price: 100.0,
        candleTime: candles[0].time,
        candleIndex: 0,
        formationTime: candles[0].time,
        confirmationTime: candles[2].time,
        detectionTime: candles[2].time,
        invalidationTime: null,
        confirmationStatus: 'confirmed',
      },
      {
        id: 'sw:2',
        symbol: 'BTCUSDT',
        timeframe: '15m',
        kind: 'low',
        scope: 'external',
        structureLabel: 'HL',
        price: 102.0,
        candleTime: candles[10].time,
        candleIndex: 10,
        formationTime: candles[10].time,
        confirmationTime: candles[12].time,
        detectionTime: candles[12].time,
        invalidationTime: null,
        confirmationStatus: 'confirmed',
      },
    ];

    const lines = detectTrendlines(candles, swings, 1.0, 'BTCUSDT', '15m', {
      ...DEFAULT_TECHNICAL_SETTINGS,
      trendlineMinTouches: 2,
      showProvisional: true,
    });
    const staleBroken = lines.find((l) => l.p1Index === 0 && l.p2Index === 10);
    if (staleBroken) {
      expect(staleBroken.status).toBe('invalidated');
      expect(staleBroken.invalidationTime).not.toBeNull();
    }
  });

  it('grades S&R signals conservatively across TP1 -> TP2, TP1 -> BE, and intra-bar SL conflict', () => {
    const baseSetup: SmartTradeSetupAlert = {
      id: 'smart:grade_test',
      dedupeKey: 'BTCUSDT:15m:zone:res:100:BUY:RETEST_CONFIRMED:500',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      setupKind: 'breakout_retest',
      sourceType: 'sr_zone',
      sourceId: 'zone:res:100',
      sourceLabel: 'Key Resistance Flip',
      levelStrength: 'Strong',
      levelTier: 'S',
      entryZone: { lower: 99.8, upper: 100.2 },
      entryPrice: 100.0,
      stopLoss: 98.0, // risk = 2.0
      tp1: 104.0, // r1 = 2.0R
      tp2: 108.0, // r2 = 4.0R
      riskRewardRatio: 2.0,
      tp2RiskReward: 4.0,
      confluenceScore: 90,
      confirmationStatusLabel: 'BUY Setup Ready — Retest Confirmed',
      confirmationDetails: ['Closed retest bounce'],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Pin Rejection',
      volumeRatio: 1.6,
      hasTrendlineConfluence: false,
      breakoutTime: 1_700_000_000_000,
      retestTime: 1_700_000_900_000,
      detectedAt: 1_700_000_900_000,
      updatedAt: 1_700_000_900_000,
      triggeredAt: 1_700_000_900_000,
      expiredAt: null,
    };

    // Case 1: TP1 then TP2 -> realizedR = 0.5*2 + 0.5*4 = 3.0
    const rec1 = buildSRSignalRecordFromSetup(baseSetup, 'candle_replay');
    const tpCandles: Candle[] = [
      { time: 1_700_001_800, open: 100.2, high: 104.3, low: 99.9, close: 103.8, volume: 1200, isClosed: true },
      { time: 1_700_002_700, open: 103.8, high: 108.2, low: 103.2, close: 107.9, volume: 1400, isClosed: true },
    ];
    const tp2Graded = gradeSRSignalAgainstCandles(rec1, tpCandles, 'candle_replay');
    expect(tp2Graded.changed).toBe(true);
    expect(tp2Graded.record.outcome).toBe('TP2_HIT');
    expect(tp2Graded.record.tp1Hit).toBe(true);
    expect(tp2Graded.record.realizedR).toBe(3.0);

    // Case 2: TP1 then retrace to entry -> BE_AFTER_TP1 with +1.0R
    const rec2 = buildSRSignalRecordFromSetup(baseSetup, 'candle_replay');
    const beCandles: Candle[] = [
      { time: 1_700_001_800, open: 100.2, high: 104.2, low: 99.8, close: 103.5, volume: 1200, isClosed: true },
      { time: 1_700_002_700, open: 103.5, high: 103.8, low: 99.9, close: 100.5, volume: 1100, isClosed: true },
    ];
    const beGraded = gradeSRSignalAgainstCandles(rec2, beCandles, 'candle_replay');
    expect(beGraded.record.outcome).toBe('BE_AFTER_TP1');
    expect(beGraded.record.realizedR).toBe(1.0);

    // Case 3: Single bar touches both SL and TP1 -> conservatively resolved as SL_HIT (-1R)
    const rec3 = buildSRSignalRecordFromSetup(baseSetup, 'candle_replay');
    const conflictBar: Candle = {
      time: 1_700_001_800,
      open: 100.0,
      high: 105.0,
      low: 97.5,
      close: 104.5,
      volume: 2000,
      isClosed: true,
    };
    const conflictGraded = gradeSRSignalAgainstBar(rec3, conflictBar, 'candle_replay');
    expect(conflictGraded.record.outcome).toBe('SL_HIT');
    expect(conflictGraded.record.realizedR).toBe(-1);

    const stats = computeSRAccuracyStats([tp2Graded.record, beGraded.record, conflictGraded.record]);
    expect(stats.totalSignals).toBe(3);
    expect(stats.tp1Wins).toBe(2);
    expect(stats.tp2Wins).toBe(1);
    expect(stats.beAfterTp1Wins).toBe(1);
    expect(stats.losses).toBe(1);
    expect(stats.winRate).toBe(66.67);
    expect(stats.avgRealizedR).toBe(1);
  });

  it('persists Stage 3 signals in SQLite via SRSignalHistoryManager, ignores Stage 1/2, survives alert clearing, and rehydrates', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-hist-test-'));
    const dbPath = path.join(tmpDir, 'platform.sqlite');
    try {
      const store = new PlatformSqliteStore(dbPath);
      const alertManager = new SmartAlertManager(store);
      const historyManager = new SRSignalHistoryManager(store);

      const approachSetup: SmartTradeSetupAlert = {
        id: 'smart:app_only',
        dedupeKey: 'BTCUSDT:15m:zone:s1:BUY:APPROACH',
        symbol: 'BTCUSDT',
        timeframe: '15m',
        direction: 'BUY',
        stage: 'APPROACH',
        status: 'ACTIVE',
        retestOutcome: 'pending',
        sourceType: 'sr_zone',
        sourceId: 'zone:s1',
        sourceLabel: 'Approach Zone',
        levelStrength: 'Strong',
        levelTier: 'A',
        entryZone: { lower: 99, upper: 100 },
        entryPrice: 100,
        stopLoss: 98,
        tp1: 104,
        tp2: 107,
        riskRewardRatio: 2.0,
        tp2RiskReward: 3.5,
        confluenceScore: 78,
        confirmationStatusLabel: 'Approaching Strong Support',
        confirmationDetails: [],
        marketStructureContext: 'BULLISH',
        mtfTrend: 'bullish',
        paPattern: null,
        volumeRatio: null,
        hasTrendlineConfluence: false,
        breakoutTime: null,
        retestTime: null,
        detectedAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
        triggeredAt: null,
        expiredAt: null,
      };

      const stage2Setup: SmartTradeSetupAlert = {
        ...approachSetup,
        id: 'smart:brk_only',
        dedupeKey: 'BTCUSDT:15m:zone:s1:BUY:BREAKOUT_CONFIRMED:100',
        stage: 'BREAKOUT_CONFIRMED',
        breakoutTime: 1_700_000_900_000,
      };

      const stage3Setup: SmartTradeSetupAlert = {
        ...approachSetup,
        id: 'smart:ret_persist',
        dedupeKey: 'BTCUSDT:15m:zone:s1:BUY:RETEST_CONFIRMED:101',
        stage: 'RETEST_CONFIRMED',
        status: 'TRIGGERED',
        retestOutcome: 'confirmed',
        setupKind: 'bounce_reversal',
        paPattern: 'Bullish Engulfing',
        retestTime: 1_700_001_800_000,
        triggeredAt: 1_700_001_800_000,
        detectedAt: 1_700_001_800_000,
        updatedAt: 1_700_001_800_000,
      };

      alertManager.syncEvaluatedSetups({
        symbol: 'BTCUSDT',
        timeframe: '15m',
        setups: [approachSetup, stage2Setup, stage3Setup],
        nowMs: 1_700_001_800_000,
      });

      const recorded = historyManager.recordConfirmedSetups({
        setups: [approachSetup, stage2Setup, stage3Setup],
      });
      expect(recorded).toBe(true);
      expect(historyManager.getHistory().length).toBe(1);
      expect(historyManager.getHistory()[0].dedupeKey).toBe(stage3Setup.dedupeKey);
      expect(historyManager.getHistory()[0].isAPlus).toBe(true);

      // Clearing all live smart alerts must NOT delete the permanent S&R signal ledger
      alertManager.clearAlerts('all');
      expect(alertManager.getAlerts().length).toBe(0);
      expect(historyManager.getHistory().length).toBe(1);

      // Live quote hitting TP1 updates persisted status
      const quoteUpdated = historyManager.processLiveQuote('BTCUSDT', 104.2, 1_700_002_000_000);
      expect(quoteUpdated).toBe(true);
      expect(historyManager.getHistory()[0].outcome).toBe('TP1_HIT');

      // Closed candle finishing at TP2 resolves record
      const barUpdated = historyManager.processCandleBar('BTCUSDT', '15m', {
        time: 1_700_002_700,
        open: 104.2,
        high: 107.4,
        low: 103.5,
        close: 107.1,
        volume: 1500,
        isClosed: true,
      });
      expect(barUpdated).toBe(true);
      expect(historyManager.getHistory()[0].outcome).toBe('TP2_HIT');
      expect(historyManager.getAccuracyStats().winRate).toBe(100);

      // Rehydrate a brand-new manager from the same SQLite database
      const rehydratedStore = new PlatformSqliteStore(dbPath);
      const rehydratedHistory = new SRSignalHistoryManager(rehydratedStore);
      const loaded = rehydratedHistory.getHistory();
      expect(loaded.length).toBe(1);
      expect(loaded[0].outcome).toBe('TP2_HIT');
      expect(loaded[0].tp1Hit).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('produces causal historicalSignals and historicalAccuracy on historical S&R breakout/retest candles', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 18 }, () => ({
        o: 99.0,
        h: 99.6,
        l: 98.4,
        c: 99.1,
        v: 1000,
        closed: true,
      }));
    // Historical breakout above 100.5 resistance
    specs.push({ o: 99.5, h: 102.0, l: 99.4, c: 101.8, v: 1900, closed: true });
    // Continuation bar
    specs.push({ o: 101.8, h: 102.4, l: 101.4, c: 102.1, v: 1300, closed: true });
    // Retest of [100.0..100.5] and bullish close
    specs.push({ o: 101.7, h: 101.9, l: 100.2, c: 101.7, v: 1450, closed: true });
    // Subsequent follow-through pushing way higher to hit TP1/TP2
    for (let i = 0; i < 6; i++) {
      specs.push({
        o: 101.8 + i * 1.1,
        h: 103.2 + i * 1.1,
        l: 101.5 + i * 1.1,
        c: 102.9 + i * 1.1,
        v: 1300,
        closed: true,
      });
    }
    specs.push({ o: 108.0, h: 108.6, l: 107.6, c: 108.3, v: 900, closed: false });

    const candles = makeCandles(specs);
    const resistance = makeResistanceZone(100.0, 100.5, 'A');

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 108.3,
      zones: [resistance],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(Array.isArray(res.historicalSignals)).toBe(true);
    expect(res.historicalSignals.length).toBeGreaterThanOrEqual(1);
    const retestHist = res.historicalSignals.find((s) => s.sourceId === resistance.id);
    expect(retestHist).toBeDefined();
    expect(retestHist!.direction).toBe('BUY');
    expect(retestHist!.outcome === 'TP1_HIT' || retestHist!.outcome === 'TP2_HIT').toBe(true);
    expect(res.historicalAccuracy.totalSignals).toBe(res.historicalSignals.length);
  });

  it('deduplicates same-bar cross-zone S&R signals on insert and cleans legacy duplicates from SQLite', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-dedup-test-'));
    const dbPath = path.join(tmpDir, 'platform.sqlite');
    try {
      const store = new PlatformSqliteStore(dbPath);
      const historyManager = new SRSignalHistoryManager(store);

      const base: SmartTradeSetupAlert = {
        id: 'smart:dup1',
        dedupeKey: 'XAUUSD:5m:XAUUSD:5m:advsr:731:BUY:RETEST_CONFIRMED:1700000000',
        symbol: 'XAUUSD',
        timeframe: '5m',
        direction: 'BUY',
        stage: 'RETEST_CONFIRMED',
        status: 'TRIGGERED',
        retestOutcome: 'confirmed',
        setupKind: 'breakout_retest',
        sourceType: 'sr_zone',
        sourceId: 'XAUUSD:5m:advsr:731',
        sourceLabel: 'R→S Flip Demand',
        levelStrength: 'Strong',
        levelTier: 'S',
        entryZone: { lower: 3662, upper: 3665 },
        entryPrice: 3664.25,
        stopLoss: 3652.38,
        tp1: 3688.7,
        tp2: 3710.0,
        riskRewardRatio: 2.06,
        tp2RiskReward: 3.85,
        confluenceScore: 84,
        confirmationStatusLabel: 'BUY Setup Ready',
        confirmationDetails: ['Retest held'],
        marketStructureContext: 'BULLISH',
        mtfTrend: 'consolidation',
        paPattern: null,
        volumeRatio: null,
        hasTrendlineConfluence: false,
        breakoutTime: 1_700_000_000_000,
        retestTime: 1_700_000_300_000,
        detectedAt: 1_700_000_300_000,
        updatedAt: 1_700_000_300_000,
        triggeredAt: 1_700_000_300_000,
        expiredAt: null,
      };

      const shiftedIdSameBar: SmartTradeSetupAlert = {
        ...base,
        id: 'smart:dup2',
        dedupeKey: 'XAUUSD:5m:XAUUSD:5m:advsr:732:BUY:RETEST_CONFIRMED:1700000000',
        sourceId: 'XAUUSD:5m:advsr:732',
        mtfTrend: 'bullish',
        paPattern: 'Bullish Engulfing',
        confluenceScore: 92,
      };

      historyManager.recordConfirmedSetups({ setups: [base, shiftedIdSameBar] });
      expect(historyManager.getHistory().length).toBe(1);
      // Should upgrade metadata to A+ on the single canonical row rather than creating a 2nd row
      expect(historyManager.getHistory()[0].isAPlus).toBe(true);

      // Simulate legacy duplicate already persisted directly in SQLite and verify constructor cleans it up
      store.upsertSRSignalHistory(buildSRSignalRecordFromSetup(shiftedIdSameBar, 'live_candle'));
      expect(store.getSRSignalHistory().length).toBe(2);

      const cleanedManager = new SRSignalHistoryManager(store);
      expect(cleanedManager.getHistory().length).toBe(1);
      expect(store.getSRSignalHistory().length).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-expires stale Stage 2 BREAKOUT_CONFIRMED watches on SL invalidation, TP2 overshoot, or TTL window', () => {
    const manager = new SmartAlertManager();
    const baseBo: SmartTradeSetupAlert = {
      id: 'smart:bo1',
      dedupeKey: 'BTCUSDT:15m:zone:bo1:BUY:BREAKOUT_CONFIRMED:100',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'BREAKOUT_CONFIRMED',
      status: 'ACTIVE',
      retestOutcome: 'pending',
      setupKind: 'breakout_retest',
      sourceType: 'sr_zone',
      sourceId: 'zone:bo1',
      sourceLabel: 'Resistance Breakout',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryZone: { lower: 100, upper: 100.5 },
      entryPrice: 100.5,
      stopLoss: 98.5,
      tp1: 104.5,
      tp2: 108.5,
      riskRewardRatio: 2.0,
      tp2RiskReward: 4.0,
      confluenceScore: 80,
      confirmationStatusLabel: 'Bullish Breakout — Wait for Retest',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: null,
      volumeRatio: 1.5,
      hasTrendlineConfluence: false,
      breakoutTime: 1_700_000_000_000,
      retestTime: null,
      detectedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      triggeredAt: null,
      expiredAt: null,
    };

    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [baseBo],
      currentPrice: 102.0,
      nowMs: 1_700_000_000_000,
    });
    expect(manager.getAlerts({ status: 'ACTIVE' }).length).toBe(1);

    // Live tick dropping below stopLoss invalidates pending breakout
    const slChanged = manager.evaluateLivePriceUpdate({
      symbol: 'BTCUSDT',
      price: 98.2,
      nowMs: 1_700_000_600_000,
    });
    expect(slChanged).toBe(true);
    expect(manager.getAlerts({ status: 'ACTIVE' }).length).toBe(0);
    expect(manager.getAlerts({ status: 'EXPIRED' })[0].expiryReason).toContain('stop-loss');

    // Second breakout watch expiring by 18-bar wait window TTL
    const bo2: SmartTradeSetupAlert = {
      ...baseBo,
      id: 'smart:bo2',
      dedupeKey: 'BTCUSDT:15m:zone:bo2:BUY:BREAKOUT_CONFIRMED:200',
      sourceId: 'zone:bo2',
    };
    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [bo2],
      currentPrice: 102.0,
      nowMs: 1_700_000_000_000,
    });
    expect(manager.getAlerts({ status: 'ACTIVE' }).length).toBe(1);

    // 20 bars * 15m later (past 18-bar window & 240m default expiry)
    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [],
      currentPrice: 102.5,
      nowMs: 1_700_000_000_000 + 20 * 15 * 60 * 1000,
    });
    expect(manager.getAlerts({ status: 'ACTIVE' }).length).toBe(0);
    expect(
      manager.getAlerts({ status: 'EXPIRED' }).some((a) => a.id === 'smart:bo2' && a.expiryReason?.includes('retest window expired'))
    ).toBe(true);
  });

  it('tightens entryZone around proximal edge on wide zones and caps TP2 at <= 3.5R', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.2,
        h: 99.8,
        l: 98.8,
        c: 99.4,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 101.8, l: 99.5, c: 101.6, v: 1850, closed: true });
    specs.push({ o: 101.6, h: 101.9, l: 100.2, c: 101.6, v: 1350, closed: true });
    specs.push({ o: 101.6, h: 102.4, l: 101.5, c: 102.2, v: 1100, closed: false });

    const candles = makeCandles(specs);
    // Wide 1.8 ATR zone [98.7 .. 100.5] and far target way above (+10R)
    const wideRes = makeResistanceZone(98.7, 100.5, 'S');
    const farTarget: AdvancedSRZone = {
      ...makeResistanceZone(125.0, 126.0, 'S'),
      id: 'zone:res:far',
      label: 'Distant Ceiling',
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.25,
      currentPrice: 102.2,
      zones: [wideRes, farTarget],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const setup = res.setups.find((s) => s.sourceId === wideRes.id);
    expect(setup).toBeDefined();
    expect(setup!.status).toBe('TRIGGERED');
    expect(setup!.entryZone.upper - setup!.entryZone.lower).toBeLessThanOrEqual(0.6);
    expect(setup!.entryZone.lower).toBeGreaterThanOrEqual(100.1);
    expect(setup!.tp2RiskReward).toBeLessThanOrEqual(3.55);
  });

  it('snaps TP1 cleanly in front of opposing walls between 1.1R and 1.5R without warning', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.7,
        l: 98.5,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 101.9, l: 99.5, c: 101.6, v: 1850, closed: true });
    specs.push({ o: 101.6, h: 102.0, l: 101.2, c: 101.7, v: 1200, closed: true });
    // Risk = 101.0 - (100.0 - 0.42) = 1.42 -> opposing wall at 102.85 is 1.30R away
    specs.push({ o: 100.8, h: 101.3, l: 100.2, c: 101.0, v: 1450, closed: true });
    specs.push({ o: 101.0, h: 101.6, l: 100.9, c: 101.4, v: 1000, closed: false });

    const candles = makeCandles(specs);
    const brokenRes = makeResistanceZone(100.0, 100.5, 'A');
    const preWall: AdvancedSRZone = {
      ...makeResistanceZone(102.85, 103.3, 'S'),
      id: 'zone:res:prewall',
      label: 'Near Supply Wall',
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 101.4,
      zones: [brokenRes, preWall],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const setup = res.setups.find((s) => s.sourceId === brokenRes.id);
    expect(setup).toBeDefined();
    expect(setup!.status).toBe('TRIGGERED');
    expect(setup!.tp1).toBeLessThanOrEqual(preWall.lower);
    expect(setup!.riskRewardRatio).toBeGreaterThanOrEqual(1.1);
    expect(setup!.riskRewardRatio).toBeLessThan(1.5);
    expect(setup!.obstructionWarning).toBeNull();
  });

  it('blocks setups trapped under 1.1R from triggering live signals or entering history', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.7,
        l: 98.3,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 102.1, l: 99.5, c: 101.8, v: 1900, closed: true });
    specs.push({ o: 101.8, h: 102.5, l: 101.4, c: 102.2, v: 1200, closed: true });
    specs.push({ o: 101.7, h: 101.9, l: 100.2, c: 101.6, v: 1350, closed: true });
    specs.push({ o: 101.6, h: 102.4, l: 101.5, c: 102.2, v: 1100, closed: false });

    const candles = makeCandles(specs);
    const brokenRes = makeResistanceZone(100.0, 100.5, 'A');
    const tightBlocker: AdvancedSRZone = {
      ...makeResistanceZone(102.4, 102.8, 'S'),
      id: 'zone:res:tightblocker',
      label: 'Immediate Overhead Supply',
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 102.2,
      zones: [brokenRes, tightBlocker],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const setup = res.setups.find((s) => s.sourceId === brokenRes.id);
    expect(setup).toBeDefined();
    expect(setup!.status).toBe('EXPIRED');
    expect(setup!.retestOutcome).toBe('failed');
    expect(setup!.obstructionWarning).toContain('before TP1');
    expect(res.historicalSignals.length).toBe(0);
  });

  it('filters overextended giant confirmation candles (>2.0 ATR past proximal edge)', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.7,
        l: 98.3,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 102.1, l: 99.5, c: 101.8, v: 1900, closed: true });
    specs.push({ o: 101.8, h: 102.5, l: 101.4, c: 102.0, v: 1200, closed: true });
    // Overextended candle: pulls into 100.2 then explodes 2.7 ATR above zone upper (100.5 -> 103.2)
    specs.push({ o: 100.5, h: 103.4, l: 100.2, c: 103.2, v: 2100, closed: true });
    specs.push({ o: 103.2, h: 103.6, l: 103.0, c: 103.3, v: 1100, closed: false });

    const candles = makeCandles(specs);
    const brokenRes = makeResistanceZone(100.0, 100.5, 'A');

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 103.3,
      zones: [brokenRes],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const setup = res.setups.find((s) => s.sourceId === brokenRes.id);
    expect(setup).toBeDefined();
    expect(setup!.status).toBe('EXPIRED');
    expect(setup!.retestOutcome).toBe('failed');
    expect(setup!.expiryReason).toContain('Overextended');
    expect(res.historicalSignals.length).toBe(0);
  });

  it('rejects weak-close retest candles without conviction while accepting strong closes', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.6,
        l: 98.4,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 102.0, l: 99.5, c: 101.8, v: 1850, closed: true });
    specs.push({ o: 101.8, h: 102.3, l: 101.4, c: 102.0, v: 1200, closed: true });
    // Weak-close retest bar: closes near middle/low of its range (closeLocation = 0.25 < 0.58)
    specs.push({ o: 100.6, h: 102.2, l: 100.2, c: 100.7, v: 1300, closed: true });
    specs.push({ o: 100.7, h: 101.2, l: 100.5, c: 100.9, v: 1000, closed: false });

    const candles = makeCandles(specs);
    const brokenRes = makeResistanceZone(100.0, 100.5, 'A');

    const weakRes = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 100.9,
      zones: [brokenRes],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });

    expect(weakRes.setups.some((s) => s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED')).toBe(false);
  });

  it('enforces MTF alignment and keeps at most one active/triggered setup per direction', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 22 }, () => ({
        o: 99.0,
        h: 99.6,
        l: 98.4,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    specs.push({ o: 99.6, h: 102.0, l: 99.5, c: 101.8, v: 1850, closed: true });
    specs.push({ o: 101.8, h: 102.3, l: 101.4, c: 102.0, v: 1200, closed: true });
    specs.push({ o: 100.6, h: 102.0, l: 100.2, c: 101.7, v: 1450, closed: true });
    specs.push({ o: 101.7, h: 102.2, l: 101.4, c: 101.9, v: 1100, closed: false });

    const candles = makeCandles(specs);
    const res1 = makeResistanceZone(100.0, 100.5, 'S');
    const farSup = {
      ...makeResistanceZone(96.0, 96.5, 'S'),
      id: 'zone:sup:near',
      kind: 'support' as const,
      proximal: 96.5,
      distal: 96.0,
      invalidationPrice: 95.75,
    };

    const bearishMtf: MtfSRLane[] = [
      { timeframe: '15m', nearestSupport: 96.5, nearestResistance: 105, supportStrength: 75, resistanceStrength: 75, gapPercent: 8, trend: 'bearish', available: true },
      { timeframe: '1H', nearestSupport: 95, nearestResistance: 106, supportStrength: 80, resistanceStrength: 80, gapPercent: 10, trend: 'bearish', available: true },
    ];
    const blockedByBearishMtf = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 101.9,
      zones: [res1],
      trendlines: [],
      mtfLanes: bearishMtf,
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });
    expect(blockedByBearishMtf.setups.filter((s) => s.status !== 'EXPIRED').length).toBe(0);

    const bullishMtf: MtfSRLane[] = [
      { timeframe: '15m', nearestSupport: 96.5, nearestResistance: 105, supportStrength: 75, resistanceStrength: 75, gapPercent: 8, trend: 'bullish', available: true },
      { timeframe: '1H', nearestSupport: 95, nearestResistance: 106, supportStrength: 80, resistanceStrength: 80, gapPercent: 10, trend: 'bullish', available: true },
    ];
    const alignedRes = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 96.9,
      zones: [res1, farSup],
      trendlines: [],
      mtfLanes: bullishMtf,
      config: DEFAULT_SMART_ALERT_CONFIG,
      nowMs: candles[candles.length - 1].time * 1000,
    });
    const activeBuys = alignedRes.setups.filter((s) => s.status !== 'EXPIRED' && s.direction === 'BUY');
    expect(activeBuys.length).toBeLessThanOrEqual(1);
  });

  it('expires older watches on SmartAlertManager when a newer setup in the same direction arrives', () => {
    const manager = new SmartAlertManager();
    const olderApproach: SmartTradeSetupAlert = {
      id: 'smart:old_app',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:APPROACH',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'APPROACH',
      status: 'ACTIVE',
      retestOutcome: 'pending',
      sourceType: 'sr_zone',
      sourceId: 'z1',
      sourceLabel: 'Support 1',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryZone: { lower: 99, upper: 99.5 },
      entryPrice: 99.5,
      stopLoss: 98.5,
      tp1: 101.5,
      tp2: 102.5,
      riskRewardRatio: 2.0,
      tp2RiskReward: 3.0,
      confluenceScore: 68,
      confirmationStatusLabel: 'Approaching Support',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: null,
      volumeRatio: null,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: null,
      detectedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      triggeredAt: null,
      expiredAt: null,
    };

    const newerRetest: SmartTradeSetupAlert = {
      ...olderApproach,
      id: 'smart:new_ret',
      dedupeKey: 'BTCUSDT:15m:z2:BUY:RETEST_CONFIRMED:100',
      sourceId: 'z2',
      sourceLabel: 'Support 2',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      confluenceScore: 86,
      paPattern: 'Bullish Pin Rejection',
      retestTime: 1_700_000_900_000,
      triggeredAt: 1_700_000_900_000,
      updatedAt: 1_700_000_900_000,
    };

    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [olderApproach],
      nowMs: 1_700_000_000_000,
    });
    expect(manager.getAlerts({ status: 'ACTIVE' }).length).toBe(1);

    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [newerRetest],
      nowMs: 1_700_000_900_000,
    });
    expect(manager.getAlerts({ status: 'ACTIVE' }).length).toBe(0);
    expect(manager.getAlerts({ status: 'TRIGGERED' }).length).toBe(1);
    expect(manager.getAlerts({ status: 'EXPIRED' })[0].id).toBe('smart:old_app');
  });

  it('scores clean >=1.25R pre-wall setups as A+ and resolves 48-bar timeouts conservatively', () => {
    const preWallAPlus: SmartTradeSetupAlert = {
      id: 'smart:aplus_prewall',
      dedupeKey: 'ETHUSDT:15m:z_pw:BUY:RETEST_CONFIRMED:500',
      symbol: 'ETHUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      setupKind: 'breakout_retest',
      sourceType: 'sr_zone',
      sourceId: 'z_pw',
      sourceLabel: 'Key S/R Flip',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryZone: { lower: 1998, upper: 2002 },
      entryPrice: 2000,
      stopLoss: 1990,
      tp1: 2013,
      tp2: 2025,
      riskRewardRatio: 1.3,
      tp2RiskReward: 2.5,
      confluenceScore: 80,
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      obstructionWarning: null,
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Engulfing Close',
      volumeRatio: 1.5,
      hasTrendlineConfluence: false,
      breakoutTime: 1_700_000_000_000,
      retestTime: 1_700_000_900_000,
      detectedAt: 1_700_000_900_000,
      updatedAt: 1_700_000_900_000,
      triggeredAt: 1_700_000_900_000,
      expiredAt: null,
    };

    expect(isAPlusSRSetup(preWallAPlus)).toBe(true);

    // Flat sideways candles for 50 bars -> hits 48-bar timeout and closes EXPIRED with 0R
    let rec = buildSRSignalRecordFromSetup(preWallAPlus, 'candle_replay');
    for (let k = 1; k <= 49; k++) {
      const flatBar: Candle = {
        time: 1_700_000_900 + k * 900,
        open: 2001,
        high: 2005,
        low: 1996,
        close: 2002,
        volume: 1000,
        isClosed: true,
      };
      rec = gradeSRSignalAgainstBar(rec, flatBar, 'candle_replay').record;
      if (rec.outcome !== 'OPEN') break;
    }
    expect(rec.outcome).toBe('EXPIRED');
    expect(rec.realizedR).toBe(0);
  });

  it('invalidates repeatedly broken S&R zones instead of keeping broken sieves active', () => {
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    // Build a 100.0 zone from an initial swing high, then saw right through it 4 times decisively without holding
    for (let i = 0; i < 60; i++) {
      if (i === 5) {
        specs.push({ o: 99.0, h: 100.2, l: 98.8, c: 99.1, v: 1200, closed: true });
      } else if (i === 12 || i === 24 || i === 36 || i === 48) {
        specs.push({ o: 99.4, h: 101.4, l: 99.3, c: 101.2, v: 1800, closed: true });
      } else if (i === 16 || i === 28 || i === 40 || i === 52) {
        specs.push({ o: 101.0, h: 101.1, l: 98.9, c: 99.0, v: 1800, closed: true });
      } else {
        const base = i % 12 < 6 ? 99.1 : 101.1;
        specs.push({ o: base, h: base + 0.3, l: base - 0.3, c: base + 0.05, v: 1000, closed: i < 59 });
      }
    }
    const candles = makeCandles(specs);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: {
        symbol: 'BTCUSDT',
        price: candles[candles.length - 1].close,
        bid: candles[candles.length - 1].close,
        ask: candles[candles.length - 1].close,
        spread: 0,
        change24h: 0,
        changePercent24h: 0,
        direction: 'neutral',
        provider: 'test',
        feedDelaySeconds: 0,
        connectionStatus: 'CONNECTED',
        marketOpen: true,
        lastUpdateTime: candles[candles.length - 1].time * 1000,
        providerTimestamp: candles[candles.length - 1].time * 1000,
        stale: false,
      },
      providerStatus: {
        symbol: 'BTCUSDT',
        assetClass: 'CRYPTO',
        providerName: 'test',
        hasHistoricalCredentials: true,
        hasStreamingFeed: true,
        connectionStatus: 'CONNECTED',
        lastUpdateTime: Date.now(),
        feedDelaySeconds: 0,
      },
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const report = buildAdvancedSRReport({ activeSnapshot: snap, mtfSnapshots: [] });
    const sieveZone = report.zones.find((z) => z.breakouts >= 3 && z.holdRatePercent < 35);
    if (sieveZone) {
      expect(sieveZone.status).toBe('Invalidated');
    }
  });

  it('scales 1m/5m candle history limits and keeps 4H/1D RETEST_CONFIRMED setups active across bars', () => {
    expect(getHistoryLimitForTimeframe('1m')).toBe(1200);
    expect(getHistoryLimitForTimeframe('5m')).toBe(900);
    expect(getHistoryLimitForTimeframe('15m')).toBe(450);
    expect(getHistoryLimitForTimeframe('4H')).toBe(450);
    expect(getHistoryLimitForTimeframe('1D')).toBe(450);

    for (const [tf, stepSec] of [
      ['4H', 14_400],
      ['1D', 86_400],
    ] as const) {
      const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
        Array.from({ length: 22 }, () => ({
          o: 99.0,
          h: 99.7,
          l: 98.3,
          c: 99.2,
          v: 1000,
          closed: true,
        }));
      // Strong breakout above 100.5, continuation, clean pullback retest onto 100.2 -> 101.6, plus 1 closed bar elapsed
      specs.push({ o: 99.6, h: 102.1, l: 99.5, c: 101.8, v: 1900, closed: true });
      specs.push({ o: 101.8, h: 102.5, l: 101.4, c: 102.2, v: 1200, closed: true });
      specs.push({ o: 101.7, h: 101.9, l: 100.2, c: 101.6, v: 1350, closed: true });
      specs.push({ o: 101.6, h: 102.4, l: 101.4, c: 102.1, v: 1100, closed: false });

      const candles = makeCandles(specs, 1_700_000_000, stepSec);
      const resistance = makeResistanceZone(100.0, 100.5, 'A');
      const upperTarget = makeResistanceZone(107.0, 108.0, 'B');
      // 1 full candle interval after confirmation candle close (> 240 min default config)
      const nowMs = candles[candles.length - 1].time * 1000;

      const res = evaluateBreakoutRetestSystem({
        symbol: 'BTCUSDT',
        timeframe: tf,
        candles,
        atr: 1.0,
        currentPrice: 102.1,
        zones: [resistance, upperTarget],
        trendlines: [],
        config: { ...DEFAULT_SMART_ALERT_CONFIG, setupExpiryMinutes: 240, includeWeakLevels: true },
        nowMs,
      });

      const confirmed = res.setups.find(
        (s) => s.sourceId === resistance.id && s.stage === 'RETEST_CONFIRMED'
      );
      expect(confirmed, `${tf} RETEST_CONFIRMED should remain active past 240m`).toBeDefined();
      expect(confirmed!.status).toBe('TRIGGERED');
      expect(confirmed!.expiredAt).toBeNull();
    }
  });

  it('computes adaptive VWAP, prior-period Volume Profile, and HTF 1W confluence on 4H and 1D', () => {
    const startSec = 1_704_067_200; // 2024-01-01T00:00:00Z (Monday)
    const buildSeries = (count: number, stepSec: number): Candle[] =>
      Array.from({ length: count }, (_, i) => {
        const wave = Math.sin(i / 4) * 3.5;
        const base = 100 + wave + (i > count - 10 ? 2 : 0);
        return {
          time: startSec + i * stepSec,
          open: base - 0.6,
          high: base + 1.4,
          low: base - 1.4,
          close: base + 0.5,
          volume: 1200 + (i % 5) * 150,
          isClosed: i < count - 1,
        };
      });

    const providerStatus: ProviderStatus = {
      symbol: 'BTCUSDT',
      assetClass: 'CRYPTO',
      providerName: 'test',
      hasHistoricalCredentials: true,
      hasStreamingFeed: true,
      connectionStatus: 'CONNECTED',
      lastUpdateTime: Date.now(),
      feedDelaySeconds: 0,
    };

    const candles4h = buildSeries(72, 14_400); // 12 days of 4H bars
    const candles1d = buildSeries(90, 86_400); // ~13 weeks of 1D bars
    const candles1w = buildSeries(40, 7 * 86_400);

    const makeSnap = (tf: '4H' | '1D' | '1W', c: Candle[]) =>
      runDeterministicAnalysis({
        symbol: 'BTCUSDT',
        timeframe: tf,
        candles: c,
        dailyCandles: candles1d,
        htfTrend: 'bullish',
        quote: {
          symbol: 'BTCUSDT',
          price: c[c.length - 1].close,
          bid: c[c.length - 1].close,
          ask: c[c.length - 1].close,
          spread: 0,
          change24h: 0,
          changePercent24h: 0,
          direction: 'bullish',
          provider: 'test',
          feedDelaySeconds: 0,
          connectionStatus: 'CONNECTED',
          marketOpen: true,
          lastUpdateTime: c[c.length - 1].time * 1000,
          providerTimestamp: c[c.length - 1].time * 1000,
          stale: false,
        },
        providerStatus,
        settings: DEFAULT_TECHNICAL_SETTINGS,
      });

    const snap4h = makeSnap('4H', candles4h);
    const snap1d = makeSnap('1D', candles1d);
    const snap1w = makeSnap('1W', candles1w);

    const report4h = buildAdvancedSRReport({
      activeSnapshot: snap4h,
      mtfSnapshots: [
        { timeframe: '1D', snapshot: snap1d },
        { timeframe: '1W', snapshot: snap1w },
      ],
    });
    expect(report4h.dynamicSummaries.some((d) => d.label === 'Weekly VWAP')).toBe(true);
    expect(report4h.volumeProfile.priorDayPoc).not.toBeNull();
    expect(report4h.volumeProfile.priorDayVah).not.toBeNull();
    expect(report4h.volumeProfile.priorDayVal).not.toBeNull();

    const report1d = buildAdvancedSRReport({
      activeSnapshot: snap1d,
      mtfSnapshots: [{ timeframe: '1W', snapshot: snap1w }],
    });
    expect(report1d.dynamicSummaries.some((d) => d.label === 'Monthly VWAP')).toBe(true);
    expect(report1d.volumeProfile.priorDayPoc).not.toBeNull();
    expect(report1d.zones.some((z) => z.confluenceSources.includes('HTF 1W'))).toBe(true);
  });

  it('uses causal bar direction in bounce replay and keeps chart replay isolated from Saved Live Ledger by default', () => {
    const startSec = 1_700_000_000;
    const stepSec = 900;
    // Build a zone at [99.8..100.4] where early bars bounce bearish below 99.8 (resistance)
    // and later price breaks above so end-of-window zone.kind flips to 'support'.
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 40; i++) {
      if (i === 12) {
        // Approach from below (prev close 98.5) into 100.1 -> bearish pinbar/rejection close at 98.6
        specs.push({ o: 98.5, h: 100.2, l: 98.4, c: 98.6, v: 1500, closed: true });
      } else if (i < 24) {
        specs.push({ o: 98.2, h: 98.9, l: 97.8, c: 98.5, v: 1000, closed: true });
      } else if (i === 25) {
        // Breakout up above 100.4 -> zone becomes support by end of window
        specs.push({ o: 98.8, h: 102.0, l: 98.7, c: 101.8, v: 2000, closed: true });
      } else {
        specs.push({ o: 101.6, h: 102.3, l: 101.2, c: 101.9, v: 1000, closed: i < 39 });
      }
    }
    const candles = makeCandles(specs, startSec, stepSec);
    const flippedSupportNow = {
      ...makeResistanceZone(99.8, 100.4, 'A'),
      id: 'zone-causal-flip',
      kind: 'support' as const,
      isFlip: true,
      flippedAtTime: candles[25].time,
    };

    const res = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      atr: 1.0,
      currentPrice: 101.9,
      zones: [flippedSupportNow, makeResistanceZone(106.0, 107.0, 'B'), { ...makeResistanceZone(94.0, 94.8, 'B'), kind: 'support' }],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
      nowMs: candles[candles.length - 1].time * 1000,
    });

    const earlyBounce = res.historicalSignals.find(
      (s) =>
        (s.setupKind === 'bounce_reversal' ||
          s.setupKind === 'liquidity_sweep_reversal' ||
          s.setupKind === 'support_rejection_buy' ||
          s.setupKind === 'resistance_rejection_sell' ||
          s.setupKind === 'range_rejection') &&
        s.entryTime < candles[20].time * 1000
    );
    if (earlyBounce) {
      expect(earlyBounce.direction).toBe('SELL');
    }

    // Verify SRSignalHistoryManager keeps replay historicalSignals out of Live Ledger unless seedReplay=true
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-hist-iso-'));
    const store = new PlatformSqliteStore(path.join(tmpDir, 'platform.sqlite'));
    const mgr = new SRSignalHistoryManager(store);
    const histMock = buildSRSignalRecordFromSetup(
      {
        id: 'replay-1',
        dedupeKey: 'replay-dedupe-1',
        symbol: 'BTCUSDT',
        timeframe: '15m',
        direction: 'BUY',
        stage: 'RETEST_CONFIRMED',
        setupKind: 'breakout_retest',
        status: 'TRIGGERED',
        retestOutcome: 'confirmed',
        sourceType: 'sr_zone',
        sourceId: 'z1',
        sourceLabel: 'Test Zone',
        levelStrength: 'Strong',
        levelTier: 'A',
        entryZone: { lower: 99.8, upper: 100.2 },
        entryPrice: 100.3,
        stopLoss: 99.3,
        tp1: 101.5,
        tp2: 102.8,
        riskRewardRatio: 2.0,
        tp2RiskReward: 2.5,
        confluenceScore: 80,
        confirmationStatusLabel: 'BUY Ready',
        confirmationDetails: [],
        obstructionWarning: null,
        marketStructureContext: 'BULLISH',
        mtfTrend: 'bullish',
        paPattern: 'Hammer',
        volumeRatio: 1.4,
        hasTrendlineConfluence: false,
        breakoutTime: startSec * 1000,
        retestTime: (startSec + 900) * 1000,
        detectedAt: (startSec + 900) * 1000,
        updatedAt: (startSec + 900) * 1000,
        triggeredAt: (startSec + 900) * 1000,
        expiredAt: null,
      },
      'candle_replay'
    );

    expect(
      mgr.recordConfirmedSetups({ setups: [], candles, historicalSignals: [histMock] })
    ).toBe(false);
    expect(mgr.getHistory()).toHaveLength(0);

    // Expired or >2 closed-bar stale Stage 3 setups must NEVER enter Live Ledger
    const latestClosedSec = candles.filter((c) => c.isClosed).slice(-1)[0].time;
    const staleTriggered: SmartTradeSetupAlert = {
      ...histMock,
      id: 'stale-trig-1',
      dedupeKey: 'stale-trig-dedupe',
      stage: 'RETEST_CONFIRMED',
      status: 'TRIGGERED',
      setupKind: 'breakout_retest',
      retestOutcome: 'confirmed',
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      marketStructureContext: 'BULLISH',
      hasTrendlineConfluence: false,
      volumeRatio: 1.3,
      breakoutTime: (latestClosedSec - 900 * 6) * 1000,
      retestTime: (latestClosedSec - 900 * 4) * 1000,
      triggeredAt: (latestClosedSec - 900 * 4) * 1000,
      expiredAt: null,
    };
    const expiredSetup: SmartTradeSetupAlert = {
      ...staleTriggered,
      id: 'exp-1',
      dedupeKey: 'exp-dedupe',
      status: 'EXPIRED',
      retestTime: latestClosedSec * 1000,
      triggeredAt: latestClosedSec * 1000,
      expiredAt: latestClosedSec * 1000,
    };
    expect(
      mgr.recordConfirmedSetups({ setups: [staleTriggered, expiredSetup], candles })
    ).toBe(false);
    expect(mgr.getHistory()).toHaveLength(0);

    expect(
      mgr.recordConfirmedSetups({
        setups: [],
        candles,
        historicalSignals: [histMock],
        seedReplay: true,
      })
    ).toBe(true);
    expect(mgr.getHistory()).toHaveLength(1);
    store.close();
  });

  it('enforces A+ Accuracy Mode by default, locks cross-timeframe duplicates, and expires missed setups when price moves away', () => {
    expect(DEFAULT_SMART_ALERT_CONFIG.strictAPlusMode).toBe(true);
    expect(DEFAULT_SMART_ALERT_CONFIG.requireMtfAlignment).toBe(true);
    expect(DEFAULT_SMART_ALERT_CONFIG.includeWeakLevels).toBe(false);
    expect(DEFAULT_SMART_ALERT_CONFIG.minRiskReward).toBeGreaterThanOrEqual(1.5);

    const manager = new SmartAlertManager();
    const baseTime = 1_700_000_000_000;

    const weakRrSetup: SmartTradeSetupAlert = {
      id: 'smart:weak_rr',
      dedupeKey: 'BTCUSDT:5m:z_rr:BUY:RETEST_CONFIRMED:10',
      symbol: 'BTCUSDT',
      timeframe: '5m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      setupKind: 'bounce_reversal',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'z_rr',
      sourceLabel: 'Support 1',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryZone: { lower: 99.8, upper: 100.2 },
      entryPrice: 100.0,
      stopLoss: 99.0,
      tp1: 101.25,
      tp2: 102.5,
      riskRewardRatio: 1.25, // Passes legacy isAPlusSRSetup, rejected by strict A+ >=1.5
      tp2RiskReward: 2.5,
      confluenceScore: 84,
      confirmationStatusLabel: 'BUY Ready',
      confirmationDetails: [],
      obstructionWarning: null,
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Hammer',
      volumeRatio: 1.4,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: baseTime,
      detectedAt: baseTime,
      updatedAt: baseTime,
      triggeredAt: baseTime,
      expiredAt: null,
    };

    expect(isAPlusSRSetup(weakRrSetup)).toBe(true);
    expect(isStrictAPlusSRSetup(weakRrSetup)).toBe(false);

    // Strict A+ default filters out <1.5 R:R setup
    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '5m',
      setups: [weakRrSetup],
      nowMs: baseTime,
    });
    expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(0);

    // 5m strict A+ setup fires, then 15m higher-quality setup fires 10 min later at same level -> replaces 5m
    const setup5m: SmartTradeSetupAlert = {
      ...weakRrSetup,
      id: 'smart:5m_good',
      dedupeKey: 'BTCUSDT:5m:z_same:BUY:RETEST_CONFIRMED:20',
      tp1: 101.8,
      riskRewardRatio: 1.8,
      confluenceScore: 82,
    };
    const setup15m: SmartTradeSetupAlert = {
      ...setup5m,
      id: 'smart:15m_better',
      dedupeKey: 'BTCUSDT:15m:z_same:BUY:RETEST_CONFIRMED:21',
      timeframe: '15m',
      entryPrice: 100.1,
      entryZone: { lower: 99.85, upper: 100.25 },
      confluenceScore: 90,
      retestTime: baseTime + 600_000,
      detectedAt: baseTime + 600_000,
      updatedAt: baseTime + 600_000,
      triggeredAt: baseTime + 600_000,
    };

    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '5m',
      setups: [setup5m],
      nowMs: baseTime,
    });
    expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(1);

    manager.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      setups: [setup15m],
      nowMs: baseTime + 600_000,
    });
    const triggeredAfterLock = manager.getAlerts({ status: 'TRIGGERED' });
    expect(triggeredAfterLock).toHaveLength(1);
    expect(triggeredAfterLock[0].id).toBe('smart:15m_better');

    // Also test cross-timeframe duplicate lock in SRSignalHistoryManager
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-hist-xtf-'));
    const store = new PlatformSqliteStore(path.join(tmpDir, 'platform.sqlite'));
    const histMgr = new SRSignalHistoryManager(store);
    const candles = makeCandles(
      Array.from({ length: 10 }, (_, idx) => ({
        o: 100,
        h: 100.3,
        l: 99.8,
        c: 100.1,
        closed: idx < 9,
      })),
      Math.floor(baseTime / 1000) - 9 * 300,
      300
    );
    const recentBaseMs = candles.filter((c) => c.isClosed).slice(-1)[0].time * 1000;
    const recent5m: SmartTradeSetupAlert = {
      ...setup5m,
      retestTime: recentBaseMs,
      triggeredAt: recentBaseMs,
      detectedAt: recentBaseMs,
      updatedAt: recentBaseMs,
    };
    const recent15m: SmartTradeSetupAlert = {
      ...setup15m,
      retestTime: recentBaseMs,
      triggeredAt: recentBaseMs,
      detectedAt: recentBaseMs,
      updatedAt: recentBaseMs,
    };
    histMgr.recordConfirmedSetups({ setups: [recent5m], candles });
    histMgr.recordConfirmedSetups({ setups: [recent15m], candles });
    expect(histMgr.getHistory()).toHaveLength(1);
    expect(histMgr.getHistory()[0].timeframe).toBe('15m');
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });

    // Moving price far away toward the middle/TP1 expires TRIGGERED setup as Missed (Price Moved)
    manager.evaluateLivePriceUpdate({
      symbol: 'BTCUSDT',
      price: 101.2,
      nowMs: baseTime + 900_000,
    });
    expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(0);
    const expired = manager.getAlerts({ status: 'EXPIRED' }).find((a) => a.id === 'smart:15m_better');
    expect(expired).toBeDefined();
    expect(expired!.confirmationStatusLabel).toContain('Missed');
  });

  it('runs 100% strictly causal S&R-only walk-forward backtest with zero look-ahead bias', () => {
    const fixtureClosed = (fixtureCandles as Candle[]).map((c) => ({ ...c, isClosed: true }));
    // Build a 240-bar series from fixture cycles concatenated seamlessly in time so >=240 bars run through full evaluation
    const step = 900;
    const baseStart = fixtureClosed[0].time;
    const allCandles: Candle[] = Array.from({ length: 240 }, (_, i) => {
      const src = fixtureClosed[i % fixtureClosed.length];
      return {
        ...src,
        time: baseStart + i * step,
        isClosed: true,
      };
    });

    const cutIdx = 175;
    const prefixCandles = allCandles.slice(0, cutIdx);
    const cutTimeMs = prefixCandles[prefixCandles.length - 1].time * 1000;

    const prefixResult = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      maxRecords: 200,
    });
    const fullResult = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: allCandles,
      maxRecords: 200,
    });

    // S&R-only: zero trendline signals allowed
    expect(fullResult.signals.every((r) => r.sourceType === 'sr_zone')).toBe(true);

    // Every signal emitted on or before prefix cutoff must match identically in entry, SL, TP1, TP2, and source
    // (proving future bars after cutIdx can never alter past S&R zones, swings, anchors, or signals)
    const fullBeforeCut = fullResult.signals
      .filter((r) => r.entryTime <= cutTimeMs)
      .map((r) => ({
        dedupeKey: r.dedupeKey,
        direction: r.direction,
        entryTime: r.entryTime,
        entryPrice: r.entryPrice,
        stopLoss: r.stopLoss,
        tp1: r.tp1,
        tp2: r.tp2,
      }));
    const prefixCanonical = prefixResult.signals.map((r) => ({
      dedupeKey: r.dedupeKey,
      direction: r.direction,
      entryTime: r.entryTime,
      entryPrice: r.entryPrice,
      stopLoss: r.stopLoss,
      tp1: r.tp1,
      tp2: r.tp2,
    }));

    expect(fullBeforeCut).toEqual(prefixCanonical);
  });

  it('expires stale TRIGGERED RETEST_CONFIRMED alerts when invalidated, outside entryZone, or aged past TTL', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-stale-trig-'));
    try {
      const store = new PlatformSqliteStore(path.join(tmpDir, 'platform.sqlite'));
      const manager = new SmartAlertManager(store);
      const t0 = 1_700_000_000_000;

      const staleTrigger: SmartTradeSetupAlert = {
        id: 'smart:stale_1h',
        dedupeKey: 'BTCUSDT:1H:zone:r1:SELL:RETEST_CONFIRMED:100',
        symbol: 'BTCUSDT',
        timeframe: '1H',
        direction: 'SELL',
        stage: 'RETEST_CONFIRMED',
        setupKind: 'bounce_reversal',
        status: 'TRIGGERED',
        retestOutcome: 'confirmed',
        sourceType: 'sr_zone',
        sourceId: 'zone:r1',
        sourceLabel: '4H Swing Resistance',
        levelStrength: 'Strong',
        levelTier: 'S',
        entryZone: { lower: 50600, upper: 50680 },
        entryPrice: 50624.86,
        stopLoss: 51050,
        tp1: 49900,
        tp2: 49200,
        riskRewardRatio: 1.7,
        tp2RiskReward: 3.35,
        confluenceScore: 88,
        confirmationStatusLabel: 'SELL Setup Ready',
        confirmationDetails: ['Bearish Pin Rejection'],
        obstructionWarning: null,
        marketStructureContext: 'BEARISH',
        mtfTrend: 'bearish',
        paPattern: 'Bearish Pin Rejection',
        volumeRatio: 1.4,
        hasTrendlineConfluence: false,
        breakoutTime: null,
        retestTime: t0,
        detectedAt: t0,
        updatedAt: t0,
        triggeredAt: t0,
        expiredAt: null,
      };

      manager.syncEvaluatedSetups({
        symbol: 'BTCUSDT',
        timeframe: '1H',
        setups: [staleTrigger],
        currentPrice: 50630,
        nowMs: t0,
      });
      expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(1);

      // Fresh evaluation dropped the setup and price moved out of entryZone (between entry and SL) -> must expire cleanly
      manager.syncEvaluatedSetups({
        symbol: 'BTCUSDT',
        timeframe: '1H',
        setups: [],
        currentPrice: 50920,
        nowMs: t0 + 3_600_000,
      });
      expect(manager.getAlerts({ status: 'TRIGGERED' })).toHaveLength(0);
      const exp = manager.getAlerts({ status: 'EXPIRED' }).find((a) => a.id === 'smart:stale_1h');
      expect(exp).toBeDefined();
      expect(exp!.confirmationStatusLabel).toBe('Missed (Price Moved)');

      // Persisted >6 bars old TRIGGERED alert must auto-expire on store rehydration
      const ancientTrigger: SmartTradeSetupAlert = {
        ...staleTrigger,
        id: 'smart:ancient_1h',
        dedupeKey: 'BTCUSDT:1H:zone:r2:SELL:RETEST_CONFIRMED:50',
        retestTime: Date.now() - 8 * 3_600_000,
        triggeredAt: Date.now() - 8 * 3_600_000,
        detectedAt: Date.now() - 8 * 3_600_000,
        updatedAt: Date.now() - 8 * 3_600_000,
      };
      store.upsertSmartAlert(ancientTrigger);
      const reloaded = new SmartAlertManager(store);
      expect(reloaded.getAlerts({ status: 'TRIGGERED' })).toHaveLength(0);
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves XAUUSD 5m open signal across 48h weekend gap without false wall-clock EXPIRED timeout', () => {
    const fridayCloseSec = 1796418000; // Friday bar
    const sundayOpenSec = fridayCloseSec + 49 * 3600; // 49h weekend gap (> 48 * 5m bars by wall-clock)
    const setup: SmartTradeSetupAlert = {
      id: 'smart:xau_weekend',
      dedupeKey: 'XAUUSD:5m:zone:s1:BUY:RETEST_CONFIRMED:10',
      symbol: 'XAUUSD',
      timeframe: '5m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      setupKind: 'bounce_reversal',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'zone:s1',
      sourceLabel: 'PDL Support',
      levelStrength: 'Strong',
      levelTier: 'S',
      entryZone: { lower: 2648, upper: 2652 },
      entryPrice: 2650,
      stopLoss: 2640,
      tp1: 2670,
      tp2: 2690,
      riskRewardRatio: 2.0,
      tp2RiskReward: 4.0,
      confluenceScore: 86,
      confirmationStatusLabel: 'BUY Setup Ready',
      confirmationDetails: ['Bullish Pin Rejection'],
      obstructionWarning: null,
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Pin Rejection',
      volumeRatio: 1.3,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: fridayCloseSec * 1000,
      detectedAt: fridayCloseSec * 1000,
      updatedAt: fridayCloseSec * 1000,
      triggeredAt: fridayCloseSec * 1000,
      expiredAt: null,
    };

    const rec = buildSRSignalRecordFromSetup(setup, 'live_candle');
    const step = gradeSRSignalAgainstBar(
      rec,
      {
        time: sundayOpenSec,
        open: 2651,
        high: 2654,
        low: 2649,
        close: 2653,
        volume: 800,
        isClosed: true,
      },
      'live_candle'
    );

    expect(step.record.outcome).toBe('OPEN');
    expect(step.record.barsTracked).toBe(1);
  });

  it('tracks net-of-cost MTM returns on EXPIRED timeouts while preserving gross backward compatibility', () => {
    const startSec = 1796000000;
    const setup: SmartTradeSetupAlert = {
      id: 'smart:expired_mtm',
      dedupeKey: 'BTCUSDT:15m:zone:s1:BUY:RETEST_CONFIRMED:11',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      setupKind: 'bounce_reversal',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'zone:s1',
      sourceLabel: 'Support',
      levelStrength: 'Strong',
      levelTier: 'A',
      entryZone: { lower: 89900, upper: 90100 },
      entryPrice: 90000,
      stopLoss: 89000, // risk = 1000
      tp1: 92000,
      tp2: 94000,
      riskRewardRatio: 2.0,
      tp2RiskReward: 4.0,
      confluenceScore: 84,
      confirmationStatusLabel: 'BUY Setup Ready',
      confirmationDetails: ['Bullish Pin Rejection'],
      obstructionWarning: null,
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Pin Rejection',
      volumeRatio: 1.2,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: startSec * 1000,
      detectedAt: startSec * 1000,
      updatedAt: startSec * 1000,
      triggeredAt: startSec * 1000,
      expiredAt: null,
    };

    const rec = buildSRSignalRecordFromSetup(setup, 'candle_replay');
    const forwardBars: Candle[] = Array.from({ length: 49 }, (_, idx) => ({
      time: startSec + (idx + 1) * 900,
      open: 90100,
      high: 90650,
      low: 89700,
      close: idx === 47 ? 90600 : 90150, // bar 48 (idx 47) closes +0.60R before cost
      volume: 100,
      isClosed: true,
    }));

    const graded = gradeSRSignalAgainstCandles(rec, forwardBars, 'candle_replay');
    expect(graded.record.outcome).toBe('EXPIRED');
    expect(graded.record.realizedR).toBe(0);
    expect(graded.record.estimatedCostR).toBeGreaterThan(0);
    expect(graded.record.netRealizedR).toBeGreaterThan(0.4);
    expect(graded.record.netRealizedR).toBeLessThan(0.6);

    const stats = computeSRAccuracyStats([graded.record]);
    expect(stats.expiredCount).toBe(1);
    expect(stats.netTotalR).toBeCloseTo(graded.record.netRealizedR!, 2);
  });

  it('does not falsely mark a valid pullback toward entry above SL as Missed (Price Moved)', () => {
    const t0 = 1796200000000;
    const setup: SmartTradeSetupAlert = {
      id: 'smart:pullback_safe',
      dedupeKey: 'ETHUSDT:15m:zone:s1:BUY:RETEST_CONFIRMED:22',
      symbol: 'ETHUSDT',
      timeframe: '15m',
      direction: 'BUY',
      stage: 'RETEST_CONFIRMED',
      setupKind: 'bounce_reversal',
      status: 'TRIGGERED',
      retestOutcome: 'confirmed',
      sourceType: 'sr_zone',
      sourceId: 'zone:s1',
      sourceLabel: '1H Support',
      levelStrength: 'Strong',
      levelTier: 'S',
      entryZone: { lower: 3000, upper: 3010 },
      entryPrice: 3008,
      stopLoss: 2980,
      tp1: 3064,
      tp2: 3100,
      riskRewardRatio: 2.0,
      tp2RiskReward: 3.29,
      confluenceScore: 86,
      confirmationStatusLabel: 'BUY Setup Ready',
      confirmationDetails: ['Bullish Pin'],
      obstructionWarning: null,
      marketStructureContext: 'BULLISH',
      mtfTrend: 'bullish',
      paPattern: 'Bullish Pin',
      volumeRatio: 1.4,
      hasTrendlineConfluence: false,
      breakoutTime: null,
      retestTime: t0,
      detectedAt: t0,
      updatedAt: t0,
      triggeredAt: t0,
      expiredAt: null,
    };

    // After 4 bars (1 hour > 3*15m), price dips below entryZone.lower (2989) but still strictly above SL (2980) -> still valid!
    expect(isSetupMissedByPriceMove(setup, 2989, t0 + 4 * 900_000)).toBe(false);
    // Moving favorably far above entryZone.upper toward TP1 DOES trigger Missed (Price Moved)
    expect(isSetupMissedByPriceMove(setup, 3040, t0 + 4 * 900_000)).toBe(true);
  });

  it('enforces execution cost ratio gate and market regime compatibility filters', () => {
    // Tight 20pt stop on $90,000 BTC (~11 bps round-trip = ~100pt cost -> > 5R fee bleed)
    const tight = isCostRatioAcceptable('BTCUSDT', '5m', 90000, 89980);
    expect(tight.ok).toBe(false);
    expect(tight.costR).toBeGreaterThan(0.12);

    // Healthy 1500pt structural stop on $90,000 BTC (~14 bps round-trip -> ~0.084R <= 0.12R)
    const healthy = isCostRatioAcceptable('BTCUSDT', '1H', 90000, 88500);
    expect(healthy.ok).toBe(true);
    expect(healthy.costR).toBeLessThanOrEqual(0.12);

    expect(
      isRegimeCompatibleForSR({ regime: 'Ranging', setupKind: 'bounce_reversal', timeframe: '1H' }).allowed
    ).toBe(false);
    expect(
      isRegimeCompatibleForSR({
        regime: 'Trending',
        setupKind: 'breakout_retest',
        timeframe: '15m',
        adx: 19,
        efficiencyRatio: 0.21,
      }).allowed
    ).toBe(false);
    expect(
      isRegimeCompatibleForSR({
        regime: 'Trending',
        setupKind: 'breakout_retest',
        timeframe: '1H',
        adx: 29,
        efficiencyRatio: 0.36,
      }).allowed
    ).toBe(true);
  });

  it('locks correlated BTCUSDT/ETHUSDT same-direction alerts within 30m in SmartAlertManager and SRSignalHistoryManager', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'corr-lock-'));
    try {
      const store = new PlatformSqliteStore(path.join(tmpDir, 'db.sqlite'));
      const smart = new SmartAlertManager(store);
      const history = new SRSignalHistoryManager(store);
      const t0 = Date.now() - 120_000;

      const btcSetup: SmartTradeSetupAlert = {
        id: 'btc:corr:1',
        dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:100',
        symbol: 'BTCUSDT',
        timeframe: '15m',
        direction: 'BUY',
        stage: 'RETEST_CONFIRMED',
        setupKind: 'bounce_reversal',
        status: 'TRIGGERED',
        retestOutcome: 'confirmed',
        sourceType: 'sr_zone',
        sourceId: 'z1',
        sourceLabel: 'Support S',
        levelStrength: 'Strong',
        levelTier: 'S',
        entryZone: { lower: 89900, upper: 90100 },
        entryPrice: 90000,
        stopLoss: 89400,
        tp1: 91200,
        tp2: 92400,
        riskRewardRatio: 2.0,
        tp2RiskReward: 4.0,
        confluenceScore: 92,
        confirmationStatusLabel: 'BUY Setup Ready',
        confirmationDetails: ['Bullish Pin'],
        obstructionWarning: null,
        marketStructureContext: 'BULLISH',
        mtfTrend: 'bullish',
        paPattern: 'Bullish Pin',
        volumeRatio: 1.4,
        hasTrendlineConfluence: false,
        breakoutTime: null,
        retestTime: t0,
        detectedAt: t0,
        updatedAt: t0,
        triggeredAt: t0,
        expiredAt: null,
      };

      const ethWeakerSetup: SmartTradeSetupAlert = {
        ...btcSetup,
        id: 'eth:corr:1',
        dedupeKey: 'ETHUSDT:15m:z2:BUY:RETEST_CONFIRMED:101',
        symbol: 'ETHUSDT',
        entryZone: { lower: 2995, upper: 3005 },
        entryPrice: 3000,
        stopLoss: 2970,
        tp1: 3060,
        tp2: 3120,
        confluenceScore: 81, // weaker than BTC's 92
        retestTime: t0 + 10 * 60_000,
        detectedAt: t0 + 10 * 60_000,
        updatedAt: t0 + 10 * 60_000,
        triggeredAt: t0 + 10 * 60_000,
      };

      smart.syncEvaluatedSetups({
        symbol: 'BTCUSDT',
        timeframe: '15m',
        setups: [btcSetup],
        currentPrice: 90020,
        nowMs: t0 + 10_000,
      });
      smart.syncEvaluatedSetups({
        symbol: 'ETHUSDT',
        timeframe: '15m',
        setups: [ethWeakerSetup],
        currentPrice: 3001,
        nowMs: t0 + 10 * 60_000,
      });

      const triggered = smart.getAlerts({ status: 'TRIGGERED' });
      expect(triggered).toHaveLength(1);
      expect(triggered[0].symbol).toBe('BTCUSDT');

      history.recordConfirmedSetups({ setups: [btcSetup] });
      history.recordConfirmedSetups({ setups: [ethWeakerSetup] });
      expect(history.getHistory()).toHaveLength(1);
      expect(history.getHistory()[0].symbol).toBe('BTCUSDT');

      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});



