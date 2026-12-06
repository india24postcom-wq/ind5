import { describe, expect, it } from 'vitest';
import fixtureCandles from './btcusdt_15m_fixture.json' with { type: 'json' };
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import { runCausalSRBacktest } from '../analysis/sr-signals/causal-backtest.ts';
import {
  buildAdvancedSRReport,
  computeCausalNakedPocsAsOf,
} from '../analysis/support-resistance/advanced.ts';
import {
  DEFAULT_SMART_ALERT_CONFIG,
  DEFAULT_TECHNICAL_SETTINGS,
  TIMEFRAME_SECONDS,
} from '../shared/constants/index.ts';
import type { Candle, ProviderStatus } from '../shared/types/index.ts';

function makeProviderStatus(): ProviderStatus {
  return {
    symbol: 'BTCUSDT',
    assetClass: 'CRYPTO',
    providerName: 'test',
    hasHistoricalCredentials: false,
    hasStreamingFeed: false,
    connectionStatus: 'CONNECTED',
    lastUpdateTime: null,
    feedDelaySeconds: 0,
  };
}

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

describe('Quant Engine Remediation — Phase 1: Lookahead & Repainting Elimination', () => {
  it('1-2. AVWAP anchors and historical dynamicSeries remain strictly prefix-invariant when future extreme swings arrive', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 60; i++) {
      const wave = Math.sin(i * 0.35) * 400;
      const mid = 85000 + wave;
      baseSpecs.push({
        o: mid - 40,
        h: mid + (i === 18 ? 900 : 140),
        l: mid - (i === 32 ? 900 : 140),
        c: mid + 40,
        v: 1200 + (i % 5) * 150,
        closed: true,
      });
    }
    const prefixCandles = makeSeries(baseSpecs);
    const futureSpecs = Array.from({ length: 24 }, (_, k) => ({
      o: 86500 + k * 250,
      h: 87000 + k * 320,
      l: 86200 + k * 210,
      c: 86800 + k * 300,
      v: 9500,
      closed: true,
    }));
    const fullCandles = makeSeries([...baseSpecs, ...futureSpecs]);

    const snapPrefix = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const snapFull = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: fullCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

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

    expect(repFull.dynamicSeries.slice(0, prefixCandles.length)).toEqual(repPrefix.dynamicSeries);
  });

  it('3. Future 4-bar candle excursions do not inflate S&R zone strengthScore', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 48; i++) {
      const base = 100 + Math.sin(i * 0.45) * 2.2;
      baseSpecs.push({
        o: base - 0.15,
        h: i === 2 ? 115 : base + (i === 12 || i === 26 ? 1.8 : 0.45),
        l: base - (i === 19 || i === 33 ? 1.8 : 0.45),
        c: base + 0.15,
        v: 2000,
        closed: true,
      });
    }
    // At bar 48 (T), price touches lower cluster near 98.2 and closes strongly back at 100.1
    const touchBar = { o: 99.6, h: 100.2, l: 98.0, c: 100.1, v: 2200, closed: true };
    const fixedQuote = {
      symbol: 'BTCUSDT' as const,
      price: 100.2,
      change24h: 0,
      changePercent24h: 0,
      direction: 'bullish' as const,
      provider: 'test',
      feedDelaySeconds: 0,
      connectionStatus: 'CONNECTED' as const,
      marketOpen: true,
      lastUpdateTime: Date.now(),
      providerTimestamp: Date.now(),
      stale: false,
    };
    const snapAtT = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: makeSeries([...baseSpecs, touchBar]),
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: fixedQuote,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

    // Compare strengthScore when 4 future bars bounce mildly vs +12 ATR inside existing [98..115] range
    const mildFuture = Array.from({ length: 4 }, (_, k) => ({
      o: 100.1 + k * 0.05,
      h: 100.3 + k * 0.05,
      l: 100.0 + k * 0.05,
      c: 100.2 + k * 0.05,
      v: 1,
      closed: true,
    }));
    const rallyFuture = Array.from({ length: 4 }, (_, k) => ({
      o: 100.5 + k * 2.5,
      h: 103.5 + k * 2.5,
      l: 100.4 + k * 2.5,
      c: 103.2 + k * 2.5,
      v: 1,
      closed: true,
    }));

    const candlesMild = makeSeries([...baseSpecs, touchBar, ...mildFuture]);
    const candlesRally = makeSeries([...baseSpecs, touchBar, ...rallyFuture]);
    const repMild = buildAdvancedSRReport({
      activeSnapshot: { ...snapAtT, candles: candlesMild, quote: fixedQuote },
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    const repRally = buildAdvancedSRReport({
      activeSnapshot: { ...snapAtT, candles: candlesRally, quote: fixedQuote },
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });

    const supMild = repMild.zones.find((z) => z.lower <= 99.0 && z.upper >= 97.5);
    const supRally = repRally.zones.find((z) => z.lower <= 99.0 && z.upper >= 97.5);
    expect(supMild).toBeDefined();
    expect(supRally).toBeDefined();
    expect(supMild?.strengthScore).toBe(supRally?.strengthScore);
  });

  it('4. Causal naked POC status at time T is invariant to future days and ignores unclosed bars', () => {
    const day0 = Math.floor(Date.UTC(2026, 2, 1, 0, 0, 0) / 1000);
    const bars: Candle[] = [];
    // Day 0: 24 hourly bars centered around 1000 (POC ~ 1000)
    for (let h = 0; h < 24; h++) {
      bars.push({
        time: day0 + h * 3600,
        open: 998,
        high: 1003,
        low: 997,
        close: 1001,
        volume: 1000,
        isClosed: true,
      });
    }
    // Day 1: trades way higher 1050..1060 (never touches Day 0 POC)
    for (let h = 0; h < 24; h++) {
      bars.push({
        time: day0 + (24 + h) * 3600,
        open: 1052,
        high: 1060,
        low: 1050,
        close: 1056,
        volume: 1000,
        isClosed: true,
      });
    }
    const cutoffCount = bars.length;
    // Day 2: crashes through 1000 (clears Day 0 POC later) + trailing unclosed bar
    for (let h = 0; h < 12; h++) {
      bars.push({
        time: day0 + (48 + h) * 3600,
        open: 1050 - h * 5,
        high: 1052 - h * 5,
        low: 990,
        close: 995,
        volume: 1500,
        isClosed: true,
      });
    }

    const nPocsAtDay1End = computeCausalNakedPocsAsOf(bars.slice(0, cutoffCount), cutoffCount - 1, 3600);
    const nPocsWithFutureAsOfDay1 = computeCausalNakedPocsAsOf(bars, cutoffCount - 1, 3600);
    expect(nPocsAtDay1End.length).toBeGreaterThanOrEqual(1);
    expect(nPocsWithFutureAsOfDay1).toEqual(nPocsAtDay1End);

    // By Day 2, Day 0 POC is filled so causal nPOC as of end of Day 2 removes it
    const nPocsAtDay2End = computeCausalNakedPocsAsOf(bars, bars.length - 1, 3600);
    expect(nPocsAtDay2End.some((p) => p >= 996 && p <= 1004)).toBe(false);

    // An unclosed bar dipping into Day 0 POC during Day 1 must NOT invalidate Day 0's nPOC
    const barsWithUnclosedDip = [
      ...bars.slice(0, cutoffCount),
      {
        time: day0 + 48 * 3600,
        open: 1055,
        high: 1056,
        low: 995,
        close: 1050,
        volume: 500,
        isClosed: false,
      },
    ];
    const nPocsUnclosed = computeCausalNakedPocsAsOf(barsWithUnclosedDip, barsWithUnclosedDip.length - 1, 3600);
    expect(nPocsUnclosed).toEqual(nPocsAtDay1End);
  });

  it('5. Zone boundaries [lower, upper] do not shift retroactively when end-of-chart currentPrice flips side', () => {
    const baseSpecs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 40; i++) {
      const mid = 500 + Math.sin(i * 0.4) * 5;
      baseSpecs.push({
        o: mid - 0.5,
        h: mid + (i === 10 || i === 24 ? 3.5 : 1.0),
        l: mid - (i === 17 || i === 31 ? 3.5 : 1.0),
        c: mid + 0.5,
        v: 1500,
        closed: true,
      });
    }
    const candles = makeSeries(baseSpecs);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const repAbove = buildAdvancedSRReport({
      activeSnapshot: {
        ...snap,
        quote: {
          symbol: 'BTCUSDT',
          price: 520,
          change24h: 0,
          changePercent24h: 0,
          direction: 'bullish',
          provider: 'test',
          feedDelaySeconds: 0,
          connectionStatus: 'CONNECTED',
          marketOpen: true,
          lastUpdateTime: Date.now(),
          providerTimestamp: Date.now(),
          stale: false,
        },
      },
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    const repBelow = buildAdvancedSRReport({
      activeSnapshot: {
        ...snap,
        quote: {
          symbol: 'BTCUSDT',
          price: 480,
          change24h: 0,
          changePercent24h: 0,
          direction: 'bearish',
          provider: 'test',
          feedDelaySeconds: 0,
          connectionStatus: 'CONNECTED',
          marketOpen: true,
          lastUpdateTime: Date.now(),
          providerTimestamp: Date.now(),
          stale: false,
        },
      },
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });

    // Every matching structural zone keeps identical [lower, upper] bounds regardless of live quote price side
    for (const za of repAbove.zones) {
      const zb = repBelow.zones.find((z) => Math.abs(z.midpoint - za.midpoint) < 1e-6);
      if (zb) {
        expect(zb.lower).toBe(za.lower);
        expect(zb.upper).toBe(za.upper);
      }
    }
  });

  it('1. Historical S&R causal backtest & markers remain prefix-invariant across major breakouts and spikes', () => {
    const fixtureClosed = (fixtureCandles as Candle[]).map((c) => ({ ...c, isClosed: true }));
    const stepSec = TIMEFRAME_SECONDS['15m'];
    const baseStart = fixtureClosed[0].time;
    const candles15m: Candle[] = Array.from({ length: 240 }, (_, i) => {
      const src = fixtureClosed[i % fixtureClosed.length];
      return {
        ...src,
        time: baseStart + i * stepSec,
        isClosed: true,
      };
    });

    const cutIdx = 179;
    const cutTime = candles15m[cutIdx].time;
    const prefix = candles15m.slice(0, cutIdx + 1);
    const extended = [
      ...prefix,
      ...Array.from({ length: 40 }, (_, k) => ({
        time: cutTime + (k + 1) * stepSec,
        open: candles15m[cutIdx].close + k * 120,
        high: candles15m[cutIdx].close + (k + 1) * 180,
        low: candles15m[cutIdx].close + k * 90,
        close: candles15m[cutIdx].close + (k + 1) * 160,
        volume: 25000 + k * 500,
        isClosed: true,
      })),
    ];

    const btPrefix = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefix,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 200,
    });
    const btExtended = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: extended,
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 200,
    });

    const sigsBeforeT = btExtended.signals.filter((s) => s.entryTime <= cutTime * 1000);
    expect(
      sigsBeforeT.map((s) => `${s.entryTime}:${s.direction}:${s.entryPrice}:${s.stopLoss}:${s.tp1}:${s.tp2}`)
    ).toEqual(
      btPrefix.signals.map((s) => `${s.entryTime}:${s.direction}:${s.entryPrice}:${s.stopLoss}:${s.tp1}:${s.tp2}`)
    );
  });
});

describe('Quant Engine Remediation — Phase 2: Liquidity & Market Structure Causality', () => {
  it('6. Unclosed candles cannot generate sweeps, swings, or leak via <15 closed-candle fallback', async () => {
    const { detectLiquidityPools } = await import('../analysis/liquidity/index.ts');
    const { detectSwingPoints } = await import('../analysis/swing-engine/index.ts');
    const { evaluateDirectionalScore } = await import('../signals/scoring/index.ts');
    const { evaluateSmcCriteriaGate } = await import('../signals/validation/index.ts');
    const { DEFAULT_SIGNAL_SETTINGS } = await import('../shared/constants/index.ts');

    // Build 30 closed bars forming a single clear swing high at index 15 (price 110) while all other closed bars stay <= 102
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 30; i++) {
      specs.push({
        o: 100,
        h: i === 15 ? 110 : 101.5,
        l: 98.5,
        c: 100.2,
        v: 1200,
        closed: true,
      });
    }
    // Append an unclosed live candle that violently spikes above 110 -> must NOT trigger a sweep
    specs.push({ o: 101, h: 125, l: 100, c: 122, v: 5000, closed: false });
    const candles = makeSeries(specs);

    const swings = detectSwingPoints(candles, 'BTCUSDT', '15m', DEFAULT_TECHNICAL_SETTINGS);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const liq = detectLiquidityPools(
      candles,
      swings,
      snap.sessionAnchors,
      snap.atr,
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    );
    const highPools = liq.filter((p) => p.kind === 'buy_side' || p.kind === 'equal_highs');
    expect(highPools.length).toBeGreaterThan(0);
    for (const p of highPools) {
      expect(p.swept).toBe(false);
      expect(p.sweepTime).toBeNull();
    }

    // Scoring and SMC validation must reject any sweep whose sweepTime exceeds latest closed candle time
    const lastClosedTime = candles[candles.length - 2].time;
    const unclosedLeakTime = candles[candles.length - 1].time;
    const leakedSnap = {
      ...snap,
      liquidityPools: [
        {
          ...highPools[0],
          swept: true,
          sweepTime: unclosedLeakTime,
          sweepType: 'stop_hunt' as const,
          confirmationStatus: 'confirmed' as const,
        },
      ],
    };
    const scoreFactors = evaluateDirectionalScore(
      'SELL',
      { '5m': leakedSnap, '15m': leakedSnap, '1H': leakedSnap, '4H': leakedSnap, '1D': leakedSnap },
      DEFAULT_SIGNAL_SETTINGS,
      102
    );
    expect(scoreFactors.hasLiquiditySweep).toBe(false);

    const gateRes = evaluateSmcCriteriaGate(
      'SELL',
      { '5m': leakedSnap, '15m': leakedSnap },
      '5m',
      '15m',
      { requireOrderBlock: false, requireFairValueGap: false, requireLiquiditySweep: true }
    );
    expect(gateRes.passed).toBe(false);
    expect(lastClosedTime).toBeLessThan(unclosedLeakTime);

    // < 15 closed candles with many unclosed candles must NOT fall back to unclosed structural detection
    const shortMixed = makeSeries([
      ...specs.slice(0, 10).map((s) => ({ ...s, closed: true })),
      ...specs.slice(10, 26).map((s) => ({ ...s, closed: false })),
    ]);
    const shortSnap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: shortMixed,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    expect(shortSnap.marketStructure.swings).toEqual([]);
    expect(shortSnap.liquidityPools).toEqual([]);

    // 100% unclosed buffer must return 0 swings
    const allUnclosed = makeSeries(specs.slice(0, 25).map((s) => ({ ...s, closed: false })));
    expect(detectSwingPoints(allUnclosed, 'BTCUSDT', '15m', DEFAULT_TECHNICAL_SETTINGS)).toEqual([]);
  });

  it('7. Swing liquidity sweeps require candle.time > swing confirmationTime and ignore confirmation-window bars', async () => {
    const { detectLiquidityPools } = await import('../analysis/liquidity/index.ts');
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 32; i++) {
      specs.push({
        o: 100,
        h: 101,
        l: 99,
        c: 100,
        v: 1000,
        closed: true,
      });
    }
    // Bar 18 inside confirmation window [10..20] spikes to 112 (if confirmationTime were bar 20, this precedes confirmation)
    specs[18] = { o: 100, h: 112, l: 99, c: 101, v: 1200, closed: true };
    const candles = makeSeries(specs);
    const customHigh = {
      id: 'BTCUSDT:15m:swing:external:high:custom',
      symbol: 'BTCUSDT' as const,
      timeframe: '15m' as const,
      kind: 'high' as const,
      structureLabel: 'SH' as const,
      scope: 'external' as const,
      price: 110,
      candleTime: candles[10].time,
      candleIndex: 10,
      formationTime: candles[10].time,
      confirmationTime: candles[20].time,
      detectionTime: candles[20].time,
      invalidationTime: null,
      confirmationStatus: 'confirmed' as const,
    };

    const pools = detectLiquidityPools(
      candles,
      [customHigh],
      {
        dailyOpen: null,
        dailyOpenTime: null,
        weeklyOpen: null,
        weeklyOpenTime: null,
        prevDayHigh: null,
        prevDayLow: null,
        prevWeekHigh: null,
        prevWeekLow: null,
        prevMonthHigh: null,
        prevMonthLow: null,
      },
      1.0,
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    );
    const bsl = pools.find((p) => p.kind === 'buy_side');
    expect(bsl).toBeDefined();
    // Bar 18 preceded confirmationTime (bar 20) -> must NOT count as a post-confirmation sweep
    expect(bsl?.swept).toBe(false);
    expect(bsl?.sweepTime).toBeNull();
  });

  it('8. PDH/PDL/PWH/PWL anchors never sweep on candles prior to dailyOpenTime/weeklyOpenTime', async () => {
    const { detectLiquidityPools } = await import('../analysis/liquidity/index.ts');
    const day0 = Math.floor(Date.UTC(2026, 2, 2, 0, 0, 0) / 1000); // Monday 00:00 UTC
    const bars: Candle[] = [];
    // Day 0 (yesterday): 24 hourly bars where hour 12 reaches 110 (yesterday's high, PDH)
    for (let h = 0; h < 24; h++) {
      bars.push({
        time: day0 + h * 3600,
        open: 100,
        high: h === 12 ? 110 : 103,
        low: 98,
        close: 101,
        volume: 1000,
        isClosed: true,
      });
    }
    const day1Open = day0 + 24 * 3600;
    // Day 1 (today): 10 hourly bars staying strictly below 106 (never sweeps PDH=110!)
    for (let h = 0; h < 10; h++) {
      bars.push({
        time: day1Open + h * 3600,
        open: 102,
        high: 105,
        low: 99,
        close: 103,
        volume: 1000,
        isClosed: true,
      });
    }

    const dailyBars: Candle[] = [
      { time: day0, open: 100, high: 110, low: 98, close: 101, volume: 24000, isClosed: true },
      { time: day1Open, open: 102, high: 105, low: 99, close: 103, volume: 10000, isClosed: true },
    ];
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '1H',
      candles: bars,
      dailyCandles: dailyBars,
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const pdh = snap.liquidityPools.find((p) => p.kind === 'pdh');
    expect(pdh).toBeDefined();
    expect(pdh?.price).toBe(110);
    // Yesterday's own formation high (or anything before day1Open) must NOT count as sweeping PDH!
    expect(pdh?.swept).toBe(false);
    expect(pdh?.sweepTime).toBeNull();

    // Also when dailyOpenTime/weeklyOpenTime are missing/null, never scan from candles[0]
    const poolsMissingConfirm = detectLiquidityPools(
      bars,
      [],
      {
        dailyOpen: null,
        dailyOpenTime: null,
        weeklyOpen: null,
        weeklyOpenTime: null,
        prevDayHigh: 108,
        prevDayLow: 95,
        prevWeekHigh: 109,
        prevWeekLow: 94,
        prevMonthHigh: null,
        prevMonthLow: null,
      },
      1.0,
      'BTCUSDT',
      '1H',
      DEFAULT_TECHNICAL_SETTINGS
    );
    for (const p of poolsMissingConfirm) {
      expect(p.swept).toBe(false);
    }
  });
});

describe('Quant Engine Remediation — Phase 3: Volume Integrity', () => {
  it('9. Zero/synthetic volume never creates volumeBacked confidence or Volume POC sources, and tick-estimated feeds are sharply down-weighted', () => {
    const startSec = Math.floor(Date.UTC(2026, 2, 1, 0, 0, 0) / 1000);
    const makeMultiDaySpecs = (vol: number): Candle[] => {
      const out: Candle[] = [];
      for (let i = 0; i < 120; i++) {
        const wave = Math.sin(i * 0.35) * 4;
        const base = 2700 + wave;
        out.push({
          time: startSec + i * 3600,
          open: base - 0.5,
          high: base + (i % 15 === 0 ? 5 : 1.5),
          low: base - (i % 15 === 7 ? 5 : 1.5),
          close: base + 0.4,
          volume: vol,
          isClosed: true,
        });
      }
      return out;
    };

    // Case A: Zero-volume XAUUSD -> synthetic_range, NO volumeBacked, NO Volume POC/HVN/nPOC/AVWAP sources
    const zeroVolCandles = makeMultiDaySpecs(0);
    const xauProvider = {
      ...makeProviderStatus(),
      symbol: 'XAUUSD' as const,
      assetClass: 'METALS' as const,
    };
    const zeroSnap = runDeterministicAnalysis({
      symbol: 'XAUUSD',
      timeframe: '1H',
      candles: zeroVolCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: xauProvider,
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const zeroReport = buildAdvancedSRReport({
      activeSnapshot: zeroSnap,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    expect(zeroReport.volumeProfile.volumeQuality).toBe('synthetic_range');
    expect(zeroReport.volumeProfile.realVolumeRatio).toBe(0);
    expect(zeroReport.volumeProfile.poc).toBe(0);
    for (const z of zeroReport.zones) {
      expect(z.volumeBacked).toBe(false);
      expect(z.confluenceSources).not.toContain('Volume POC');
      expect(z.confluenceSources).not.toContain('High-Vol Node');
      expect(z.confluenceSources).not.toContain('Naked POC');
      expect(z.confluenceSources).not.toContain('Prior Day VA');
      expect(z.confluenceSources).not.toContain('AVWAP');
    }

    // Case B: Non-exchange tick-estimated XAUUSD (volume > 0) -> tick_estimated, NEVER volumeBacked: true
    const tickVolCandles = makeMultiDaySpecs(650);
    const tickSnap = runDeterministicAnalysis({
      symbol: 'XAUUSD',
      timeframe: '1H',
      candles: tickVolCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: xauProvider,
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const tickReport = buildAdvancedSRReport({
      activeSnapshot: tickSnap,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    expect(tickReport.volumeProfile.volumeSource).toBe('tick_or_estimated');
    expect(tickReport.volumeProfile.volumeQuality).toBe('tick_estimated');
    for (const z of tickReport.zones) {
      expect(z.volumeBacked).toBe(false);
    }

    // Case C: Real-exchange BTCUSDT (volume > 0) -> real_exchange and allows volumeBacked: true
    const realBtcCandles = (fixtureCandles as Candle[]).map((c) => ({ ...c, isClosed: true }));
    const btcSnap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: realBtcCandles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });
    const btcReport = buildAdvancedSRReport({
      activeSnapshot: btcSnap,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    expect(btcReport.volumeProfile.volumeSource).toBe('exchange');
    expect(btcReport.volumeProfile.volumeQuality).toBe('real_exchange');
    expect(btcReport.volumeProfile.poc).toBeGreaterThan(0);
  });
});

describe('Quant Engine Remediation — Phase 4: Structural Origin Deduplication', () => {
  it('10. Canonical origin deduplication stops double-counting across S&R, swings, liquidity pools, PDH/PWH, and Prior Day/Naked POC', async () => {
    const { detectSupportResistanceZones } = await import('../analysis/support-resistance/index.ts');
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 60; i++) {
      const wave = Math.sin(i * 0.35) * 3;
      const base = 100 + wave;
      specs.push({
        o: base - 0.3,
        h: i === 20 ? 108 : base + 1.2,
        l: i === 35 ? 92 : base - 1.2,
        c: base + 0.3,
        v: 1500,
        closed: true,
      });
    }
    const candles = makeSeries(specs);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

    // Baseline report vs snapshot stripped of redundant derived activeSnapshot.supportResistance (non-pivot) and liquidityPools (pdh/swing duplicates)
    const fullRep = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });
    const strippedSnap = {
      ...snap,
      supportResistance: snap.supportResistance.filter((s) => s.source === 'pivot'),
      liquidityPools: snap.liquidityPools.filter(
        (l) => l.kind === 'equal_highs' || l.kind === 'equal_lows'
      ),
    };
    const strippedRep = buildAdvancedSRReport({
      activeSnapshot: strippedSnap,
      mtfSnapshots: [],
      includeCausalBacktest: false,
    });

    // Because duplicate derived origins are deduplicated before scoring, redundant derived lists must NOT inflate strengthScore or source counts
    for (const fz of fullRep.zones) {
      const sz = strippedRep.zones.find((z) => Math.abs(z.midpoint - fz.midpoint) < 0.3);
      if (sz) {
        expect(fz.strengthScore).toBe(sz.strengthScore);
        expect(fz.confluenceSources.length).toBe(sz.confluenceSources.length);
      }
    }

    // Internal + external swing at identical (candleTime, price) must NOT create a (x2) cluster in detectSupportResistanceZones
    const dupTime = candles[20].time;
    const dupSwings = [
      {
        id: 'ext-20',
        symbol: 'BTCUSDT' as const,
        timeframe: '15m' as const,
        kind: 'high' as const,
        structureLabel: 'HH' as const,
        scope: 'external' as const,
        price: 108,
        candleTime: dupTime,
        candleIndex: 20,
        formationTime: dupTime,
        confirmationTime: candles[23].time,
        detectionTime: candles[23].time,
        invalidationTime: null,
        confirmationStatus: 'confirmed' as const,
      },
      {
        id: 'int-20',
        symbol: 'BTCUSDT' as const,
        timeframe: '15m' as const,
        kind: 'high' as const,
        structureLabel: 'HH' as const,
        scope: 'internal' as const,
        price: 108,
        candleTime: dupTime,
        candleIndex: 20,
        formationTime: dupTime,
        confirmationTime: candles[23].time,
        detectionTime: candles[23].time,
        invalidationTime: null,
        confirmationStatus: 'confirmed' as const,
      },
    ];
    const emptyAnchors = {
      dailyOpen: null,
      dailyOpenTime: null,
      weeklyOpen: null,
      weeklyOpenTime: null,
      prevDayHigh: null,
      prevDayLow: null,
      prevWeekHigh: null,
      prevWeekLow: null,
      prevMonthHigh: null,
      prevMonthLow: null,
    };
    const srDup = detectSupportResistanceZones(
      candles,
      dupSwings,
      emptyAnchors,
      [],
      1.5,
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    );
    const srExtOnly = detectSupportResistanceZones(
      candles,
      [dupSwings[0]],
      emptyAnchors,
      [],
      1.5,
      'BTCUSDT',
      '15m',
      DEFAULT_TECHNICAL_SETTINGS
    );
    expect(srDup.length).toBe(srExtOnly.length);
    expect(srDup[0]?.strengthScore).toBe(srExtOnly[0]?.strengthScore);
    expect(srDup[0]?.label).not.toContain('×2');
  });
});

describe('Quant Engine Remediation — Phase 5: Breakout/Retest Causality & Chart Parity', () => {
  it('11. Breakout/retest marker at bar T is invariant to future high-volatility bars, future PA patterns, and future trendlines', async () => {
    const { evaluateBreakoutRetestSystem } = await import('../analysis/breakout-retest/index.ts');
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 24 }, () => ({
        o: 99.1,
        h: 99.6,
        l: 98.4,
        c: 99.2,
        v: 1000,
        closed: true,
      }));
    // Bar 24: decisive breakout above resistance [100.0 .. 100.5]
    specs.push({ o: 99.5, h: 102.2, l: 99.4, c: 101.9, v: 2100, closed: true });
    // Bar 25: continuation
    specs.push({ o: 101.9, h: 102.6, l: 101.5, c: 102.2, v: 1300, closed: true });
    // Bar 26: pullback retest & bounce off 100.3
    specs.push({ o: 101.8, h: 102.1, l: 100.25, c: 101.7, v: 1500, closed: true });
    // Bar 27..32: quiet continuation
    for (let k = 0; k < 6; k++) {
      specs.push({ o: 101.7, h: 102.3, l: 101.2, c: 101.9, v: 1050, closed: true });
    }
    const prefixCandles = makeSeries(specs);
    const retestBarTime = prefixCandles[26].time;

    // Extended series adds huge volatile future bars + future pattern + future trendline + flipped zone state
    const extSpecs = [
      ...specs,
      ...Array.from({ length: 25 }, (_, i) => ({
        o: 105 + (i % 2 === 0 ? -8 : 8),
        h: 120,
        l: 90,
        c: 105 + (i % 2 === 0 ? 7 : -7),
        v: 6000,
        closed: true,
      })),
    ];
    const fullCandles = makeSeries(extSpecs);

    const makeResZone = (isFlippedLater: boolean) => ({
      id: 'zone:test:res',
      symbol: 'BTCUSDT' as const,
      timeframe: '15m' as const,
      kind: isFlippedLater ? ('support' as const) : ('resistance' as const),
      originalKind: 'resistance' as const,
      isFlip: isFlippedLater,
      flipDirection: isFlippedLater ? ('R_TO_S' as const) : null,
      flippedAtTime: isFlippedLater ? prefixCandles[24].time : null,
      label: 'Test Resistance',
      upper: 100.5,
      lower: 100.0,
      midpoint: 100.25,
      proximal: isFlippedLater ? 100.5 : 100.0,
      distal: isFlippedLater ? 100.0 : 100.5,
      invalidationPrice: 99.6,
      strengthScore: 84,
      tier: 'S' as const,
      freshness: 'Fresh' as const,
      avgReactionAtr: 1.4,
      holdRatePercent: 80,
      lastReactionType: 'Pin Rejection' as const,
      volumeBacked: true,
      volumeQuality: 'real_exchange' as const,
      mtfCount: 2,
      timeframes: ['15m' as const, '1H' as const],
      confluenceSources: ['HTF 1H' as const, 'PDH/PDL' as const],
      touches: 2,
      rejections: 2,
      breakouts: isFlippedLater ? 1 : 0,
      sweeps: 0,
      touchTimes: [prefixCandles[5].time, prefixCandles[12].time],
      rejectionTimes: [prefixCandles[5].time, prefixCandles[12].time],
      breakoutTimes: isFlippedLater ? [prefixCandles[24].time] : [],
      sweepTimes: [],
      firstDetection: prefixCandles[0].time,
      confirmationTime: prefixCandles[4].time,
      lastTest: prefixCandles[12].time,
      distancePercent: 1.5,
      distanceAtr: 1.2,
      status: 'Active' as const,
    });

    const futureOnlyZone = {
      ...makeResZone(false),
      id: 'zone:future:only',
      upper: 101.6,
      lower: 101.2,
      midpoint: 101.4,
      firstDetection: fullCandles[38].time,
      confirmationTime: fullCandles[40].time,
    };

    const futureTrendline = {
      id: 'tl:future',
      symbol: 'BTCUSDT' as const,
      timeframe: '15m' as const,
      kind: 'bearish_resistance' as const,
      status: 'active' as const,
      p1Time: fullCandles[35].time,
      p1Price: 112,
      p2Time: fullCandles[42].time,
      p2Price: 109,
      slopePerBar: -0.4,
      slopePerSec: -0.0004,
      touches: 3,
      touchTimes: [fullCandles[35].time, fullCandles[40].time, fullCandles[42].time],
      score: 85,
      confirmationTime: fullCandles[43].time,
      invalidationTime: null,
      breakoutTime: null,
      retestTime: null,
    } as any;

    const resPrefix = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: prefixCandles,
      atr: 1.1,
      currentPrice: prefixCandles[prefixCandles.length - 1].close,
      zones: [makeResZone(true)],
      trendlines: [],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
    });

    const resFull = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: fullCandles,
      atr: 8.5, // Wild end-of-chart ATR must not taint bar 24/26
      currentPrice: fullCandles[fullCandles.length - 1].close,
      zones: [makeResZone(true), futureOnlyZone],
      trendlines: [futureTrendline],
      config: { ...DEFAULT_SMART_ALERT_CONFIG, includeWeakLevels: true },
    });

    const mkPrefix26 = resPrefix.markers.find((m) => m.time === retestBarTime);
    const mkFull26 = resFull.markers.find((m) => m.time === retestBarTime);
    expect(mkPrefix26).toBeDefined();
    expect(mkFull26).toBeDefined();
    expect(mkFull26!.kind).toBe(mkPrefix26!.kind);
    expect(mkFull26!.direction).toBe(mkPrefix26!.direction);
    expect(mkFull26!.confluenceScore).toBe(mkPrefix26!.confluenceScore);
    // Future-only zone must never produce markers before its confirmationTime
    expect(
      resFull.markers.some((m) => m.sourceId === futureOnlyZone.id && m.time < futureOnlyZone.confirmationTime)
    ).toBe(false);
    // Future-only trendline must never produce markers before its confirmationTime
    expect(
      resFull.markers.some((m) => m.sourceId === futureTrendline.id && m.time < futureTrendline.confirmationTime)
    ).toBe(false);
  });

  it('12. Bounce detector operates in a single causal loop without a 3-bar boundary seam', async () => {
    const { evaluateBreakoutRetestSystem } = await import('../analysis/breakout-retest/index.ts');
    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> =
      Array.from({ length: 24 }, (_, i) => ({
        o: 102.0 - i * 0.02,
        h: 102.4 - i * 0.02,
        l: 101.6 - i * 0.02,
        c: 101.9 - i * 0.02,
        v: 1000,
        closed: true,
      }));
    // Strong sweep & reclaim bounce at bar 24
    specs.push({ o: 100.6, h: 101.6, l: 99.6, c: 101.4, v: 1800, closed: true });
    // Quiet bar 25 (bar 24 is within last 2 closed bars)
    specs.push({ o: 101.4, h: 101.7, l: 101.2, c: 101.5, v: 950, closed: true });

    const shortCandles = makeSeries(specs);
    // Append 3 more quiet closed bars so bar 24 crosses the old 3-bar seam
    const longCandles = makeSeries([
      ...specs,
      { o: 101.5, h: 101.8, l: 101.3, c: 101.6, v: 950, closed: true },
      { o: 101.6, h: 101.9, l: 101.4, c: 101.7, v: 950, closed: true },
      { o: 101.7, h: 102.0, l: 101.5, c: 101.8, v: 950, closed: true },
    ]);

    const strongSup = {
      id: 'zone:sup:seam',
      symbol: 'BTCUSDT' as const,
      timeframe: '15m' as const,
      kind: 'support' as const,
      originalKind: 'support' as const,
      isFlip: false,
      flipDirection: null,
      flippedAtTime: null,
      label: 'Strong Support',
      upper: 100.5,
      lower: 100.0,
      midpoint: 100.25,
      proximal: 100.5,
      distal: 100.0,
      invalidationPrice: 99.5,
      strengthScore: 86,
      tier: 'S' as const,
      freshness: 'Fresh' as const,
      avgReactionAtr: 1.5,
      holdRatePercent: 85,
      lastReactionType: 'Sweep & Reclaim' as const,
      volumeBacked: true,
      volumeQuality: 'real_exchange' as const,
      mtfCount: 2,
      timeframes: ['15m' as const, '1H' as const],
      confluenceSources: ['HTF 1H' as const, 'PDH/PDL' as const],
      touches: 1,
      rejections: 1,
      breakouts: 0,
      sweeps: 0,
      touchTimes: [shortCandles[2].time],
      rejectionTimes: [shortCandles[2].time],
      breakoutTimes: [],
      sweepTimes: [],
      firstDetection: shortCandles[0].time,
      confirmationTime: shortCandles[2].time,
      lastTest: shortCandles[2].time,
      distancePercent: 1.0,
      distanceAtr: 1.0,
      status: 'Active' as const,
    };

    const resShort = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: shortCandles,
      atr: 1.0,
      currentPrice: 101.5,
      zones: [strongSup],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
    });
    const resLong = evaluateBreakoutRetestSystem({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles: longCandles,
      atr: 1.0,
      currentPrice: 101.8,
      zones: [strongSup],
      trendlines: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
    });

    const bounceTime = shortCandles[24].time;
    const mkShort = resShort.markers.find((m) => m.time === bounceTime && m.kind === 'bounce_confirmed');
    const mkLong = resLong.markers.find((m) => m.time === bounceTime && m.kind === 'bounce_confirmed');
    expect(mkShort).toBeDefined();
    expect(mkLong).toBeDefined();
    expect(mkLong!.direction).toBe(mkShort!.direction);
    expect(mkLong!.confluenceScore).toBe(mkShort!.confluenceScore);
  });

  it('13. buildAdvancedSRReport aligns S&R chart markers with causal backtest & TerminalChart consumes authoritative srReport without fabricated zones', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { runCausalSRBacktest } = await import('../analysis/sr-signals/causal-backtest.ts');

    const specs: Array<{ o: number; h: number; l: number; c: number; v?: number; closed?: boolean }> = [];
    for (let i = 0; i < 110; i++) {
      const cyc = Math.sin(i * 0.28) * 5;
      const base = 100 + cyc + (i > 70 ? 4 : 0);
      specs.push({
        o: base - 0.5,
        h: base + 1.3,
        l: base - 1.3,
        c: base + 0.5,
        v: 1400 + (i % 5) * 180,
        closed: true,
      });
    }
    const candles = makeSeries(specs);
    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

    const report = buildAdvancedSRReport({
      activeSnapshot: snap,
      mtfSnapshots: [],
      smartAlertConfig: DEFAULT_SMART_ALERT_CONFIG,
      includeCausalBacktest: true,
    });
    const causal = runCausalSRBacktest({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      mtfCandles: [],
      config: DEFAULT_SMART_ALERT_CONFIG,
      maxRecords: 80,
    });

    for (const mk of causal.markers) {
      const matched = report.breakoutRetestMarkers.find(
        (m) => m.time === mk.time && m.direction === mk.direction
      );
      expect(matched).toBeDefined();
    }

    const chartSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/frontend/charts/TerminalChart.tsx'),
      'utf8'
    );
    expect(chartSource).not.toContain('evaluateBreakoutRetestSystem');
    expect(chartSource).not.toContain('adaptedZones');
    expect(chartSource).toContain('srReport');
  });
});

describe('Quant Engine Remediation — Phase 6: Cross-Engine Signal Arbitration & Basket Integrity', () => {
  it('14. Blocks opposing BUY/SELL across SignalEngine, Strategy Basket, and SmartAlertManager on the same symbol', async () => {
    const { SignalEngine } = await import('../signals/engine.ts');
    const { validateDirectionalCandidate } = await import('../signals/validation/index.ts');
    const { SmartAlertManager } = await import('../monitoring/alerts/smart-alerts.ts');
    const { BACKTEST_STRATEGY_DEFINITIONS } = await import('../backtest/strategies/index.ts');
    const { DEFAULT_SIGNAL_SETTINGS } = await import('../shared/constants/index.ts');

    const nowMs = Date.UTC(2026, 2, 10, 12, 0, 0);
    const barTime = Math.floor(nowMs / 1000) - 900;
    const quote = {
      symbol: 'BTCUSDT' as const,
      price: 85000,
      change24h: 0,
      changePercent24h: 0,
      direction: 'bullish' as const,
      provider: 'Test Feed',
      lastUpdateTime: nowMs,
      providerTimestamp: nowMs,
      feedDelaySeconds: 0,
      connectionStatus: 'CONNECTED' as const,
      marketOpen: true,
      stale: false,
    };
    const provider = {
      ...makeProviderStatus(),
      hasHistoricalCredentials: true,
      lastUpdateTime: nowMs,
    };

    const engine = new SignalEngine();

    // 1. Mixed opposing BUY + SELL candidates in same evaluateBasketCandidates batch: higher score wins, opposing is suppressed
    const batchRes = engine.evaluateBasketCandidates({
      symbol: 'BTCUSDT',
      entryTimeframe: '15m',
      setupTimeframe: '1H',
      closedCandleTime: barTime,
      atrBuffer: 150,
      snapshots: {},
      quote,
      providerStatus: provider,
      maxConcurrentPositions: 4,
      nowMs,
      candidates: [
        {
          strategy: BACKTEST_STRATEGY_DEFINITIONS[0],
          candidate: {
            strategyId: BACKTEST_STRATEGY_DEFINITIONS[0].id,
            direction: 'BUY',
            entryMode: 'market_close',
            entryPrice: 85000,
            entryZone: { lower: 84950, upper: 85050 },
            stopLoss: 84600,
            invalidationLevel: 84550,
            takeProfits: [
              { level: 1, price: 85800, riskReward: 2.0, sourceLabel: 'TP1', hit: false, hitTime: null },
            ],
            confluenceScore: 88,
            entryRationale: ['Higher ranked BUY'],
          },
        },
        {
          strategy: BACKTEST_STRATEGY_DEFINITIONS[1],
          candidate: {
            strategyId: BACKTEST_STRATEGY_DEFINITIONS[1].id,
            direction: 'SELL',
            entryMode: 'market_close',
            entryPrice: 85000,
            entryZone: { lower: 84950, upper: 85050 },
            stopLoss: 85400,
            invalidationLevel: 85450,
            takeProfits: [
              { level: 1, price: 84200, riskReward: 2.0, sourceLabel: 'TP1', hit: false, hitTime: null },
            ],
            confluenceScore: 81,
            entryRationale: ['Lower ranked SELL'],
          },
        },
      ],
    });
    expect(batchRes.emittedSignals).toHaveLength(1);
    expect(batchRes.emittedSignals[0].direction).toBe('BUY');
    expect(batchRes.conflictReasons?.some((r) => r.includes('CONFLICTING_ACTIVE_SIGNAL'))).toBe(true);

    // 2. Subsequent SELL candidate on another timeframe (e.g., 5m) is blocked while BTCUSDT BUY is open
    const crossTfSellRes = engine.evaluateBasketCandidates({
      symbol: 'BTCUSDT',
      entryTimeframe: '5m',
      setupTimeframe: '15m',
      closedCandleTime: barTime + 300,
      atrBuffer: 100,
      snapshots: {},
      quote,
      providerStatus: provider,
      maxConcurrentPositions: 4,
      nowMs: nowMs + 300_000,
      candidates: [
        {
          strategy: BACKTEST_STRATEGY_DEFINITIONS[2],
          candidate: {
            strategyId: BACKTEST_STRATEGY_DEFINITIONS[2].id,
            direction: 'SELL',
            entryMode: 'market_close',
            entryPrice: 85020,
            entryZone: { lower: 84990, upper: 85050 },
            stopLoss: 85320,
            invalidationLevel: 85350,
            takeProfits: [
              { level: 1, price: 84420, riskReward: 2.0, sourceLabel: 'TP1', hit: false, hitTime: null },
            ],
            confluenceScore: 91,
            entryRationale: ['Opposing 5m SELL'],
          },
        },
      ],
    });
    expect(crossTfSellRes.emittedSignals).toHaveLength(0);
    expect(crossTfSellRes.conflictReasons?.some((r) => r.includes('CONFLICTING_ACTIVE_SIGNAL'))).toBe(true);

    // 3. SmartAlertManager blocks incoming RETEST_CONFIRMED SELL setup while BUY SignalEngine signal is active
    const smart = new SmartAlertManager();
    smart.updateConfig({ strictAPlusMode: false });
    const opposingSmartSetup = {
      id: 'smart:opp:sell',
      dedupeKey: 'BTCUSDT:1H:zone:res:SELL:RETEST_CONFIRMED',
      symbol: 'BTCUSDT' as const,
      timeframe: '1H' as const,
      sourceType: 'zone' as const,
      sourceId: 'zone:res',
      sourceLabel: '1H Resistance',
      setupKind: 'breakout_retest' as const,
      direction: 'SELL' as const,
      stage: 'RETEST_CONFIRMED' as const,
      status: 'TRIGGERED' as const,
      retestOutcome: 'confirmed' as const,
      confirmationStatusLabel: 'Retest Confirmed',
      levelStrength: 'Strong' as const,
      levelTier: 'S' as const,
      entryPrice: 85000,
      entryZone: { lower: 84950, upper: 85050 },
      stopLoss: 85400,
      tp1: 84200,
      tp2: 83400,
      riskRewardRatio: 2.0,
      confluenceScore: 87,
      mtfTrend: 'bearish' as const,
      mtfAligned: true,
      hasTrendlineConfluence: false,
      marketStructureContext: '1H Bearish',
      confirmationDetails: ['Bearish engulfing retest'],
      detectedAt: nowMs,
      updatedAt: nowMs,
      triggeredAt: nowMs,
      expiredAt: null,
    } as any;
    const smartSync = smart.syncEvaluatedSetups({
      symbol: 'BTCUSDT',
      timeframe: '1H',
      setups: [opposingSmartSetup],
      currentPrice: 85000,
      nowMs,
      activeExternalSignals: engine.getActiveSignals('BTCUSDT'),
    });
    expect(smartSync.newlyTriggeredNotifications).toHaveLength(0);
    expect(smartSync.suppressedConflicts?.some((r) => r.includes('CONFLICTING_ACTIVE_SIGNAL'))).toBe(true);
    expect(smart.getAlerts({ symbol: 'BTCUSDT', status: 'TRIGGERED' })).toHaveLength(0);

    // 4. validateDirectionalCandidate blocks BUY when an active RETEST_CONFIRMED SELL Smart S&R setup is triggered
    const buyCandidate = {
      direction: 'BUY' as const,
      preRiskScoreBreakdown: {
        htfAlignment: { score: 18, maxScore: 20, met: true, detail: 'Bullish' },
        liquiditySweep: { score: 12, maxScore: 15, met: true, detail: 'SSL' },
        structureConfirmation: { score: 18, maxScore: 20, met: true, detail: 'CHoCH' },
        obFvgConfluence: { score: 13, maxScore: 15, met: true, detail: 'OB' },
        premiumDiscount: { score: 9, maxScore: 10, met: true, detail: 'Discount' },
        volumeMomentum: { score: 9, maxScore: 10, met: true, detail: 'Volume' },
        riskRewardQuality: { score: 9, maxScore: 10, met: true, detail: '2R' },
        totalScore: 88,
        classification: 'Excellent' as const,
      },
      finalScoreBreakdown: {
        htfAlignment: { score: 18, maxScore: 20, met: true, detail: 'Bullish' },
        liquiditySweep: { score: 12, maxScore: 15, met: true, detail: 'SSL' },
        structureConfirmation: { score: 18, maxScore: 20, met: true, detail: 'CHoCH' },
        obFvgConfluence: { score: 13, maxScore: 15, met: true, detail: 'OB' },
        premiumDiscount: { score: 9, maxScore: 10, met: true, detail: 'Discount' },
        volumeMomentum: { score: 9, maxScore: 10, met: true, detail: 'Volume' },
        riskRewardQuality: { score: 9, maxScore: 10, met: true, detail: '2R' },
        totalScore: 88,
        classification: 'Excellent' as const,
      },
      tradePlan: {
        valid: true,
        entryPrice: 85000,
        entryZone: { lower: 84950, upper: 85050 },
        stopLoss: 84600,
        invalidationLevel: 84550,
        atrBuffer: 120,
        takeProfits: [
          { level: 1 as const, price: 85800, riskReward: 2.0, sourceLabel: 'TP1', hit: false, hitTime: null },
        ],
        primaryRR: 2.0,
        maxRR: 2.0,
        planNotes: [],
      },
      hasLiquiditySweep: true,
      hasStructuralConfirmation: true,
      hasClosedCandleConfirmation: true,
      hasConfluenceZone: true,
      hasStrongConflict: false,
      conflictReasons: [],
      confluenceReasons: ['Bullish MSS'],
      anchorCandleTime: barTime,
      htfBias: {
        d1: 'bullish' as const,
        h4: 'bullish' as const,
        h1: 'bullish' as const,
        m15: 'bullish' as const,
        m5: 'bullish' as const,
      },
    };
    const valOutcome = validateDirectionalCandidate(
      buyCandidate,
      [],
      DEFAULT_SIGNAL_SETTINGS,
      undefined,
      [opposingSmartSetup]
    );
    expect(valOutcome.accepted).toBe(false);
    expect(valOutcome.rejectionReasons.some((r) => r.includes('CONFLICTING_ACTIVE_SIGNAL'))).toBe(true);
  });

  it('15. evaluateBasketCandidates enforces evaluateMarketDataIntegrity on corrupted OHLC or disconnected provider', async () => {
    const { SignalEngine } = await import('../signals/engine.ts');
    const { BACKTEST_STRATEGY_DEFINITIONS } = await import('../backtest/strategies/index.ts');

    const nowMs = Date.UTC(2026, 2, 10, 12, 0, 0);
    const startSec = Math.floor(nowMs / 1000) - 40 * 900;
    const candles = makeSeries(
      Array.from({ length: 40 }, () => ({ o: 85000, h: 85100, l: 84900, c: 85020, v: 1200 })),
      startSec,
      900
    );
    // Corrupt last candle OHLC (high < close)
    candles[candles.length - 1] = {
      ...candles[candles.length - 1],
      high: 84800,
    };

    const snap = runDeterministicAnalysis({
      symbol: 'BTCUSDT',
      timeframe: '15m',
      candles,
      dailyCandles: [],
      htfTrend: 'consolidation',
      quote: null,
      providerStatus: makeProviderStatus(),
      settings: DEFAULT_TECHNICAL_SETTINGS,
    });

    const engine = new SignalEngine();
    const res = engine.evaluateBasketCandidates({
      symbol: 'BTCUSDT',
      entryTimeframe: '15m',
      setupTimeframe: '1H',
      closedCandleTime: candles[candles.length - 1].time,
      atrBuffer: 120,
      snapshots: { '15m': snap },
      quote: {
        symbol: 'BTCUSDT',
        price: 85020,
        change24h: 0,
        changePercent24h: 0,
        direction: 'bullish',
        provider: 'Test Feed',
        lastUpdateTime: nowMs,
        providerTimestamp: nowMs,
        feedDelaySeconds: 0,
        connectionStatus: 'CONNECTED',
        marketOpen: true,
        stale: false,
      },
      providerStatus: {
        ...makeProviderStatus(),
        hasHistoricalCredentials: true,
        lastUpdateTime: nowMs,
      },
      maxConcurrentPositions: 4,
      nowMs,
      candidates: [
        {
          strategy: BACKTEST_STRATEGY_DEFINITIONS[0],
          candidate: {
            strategyId: BACKTEST_STRATEGY_DEFINITIONS[0].id,
            direction: 'BUY',
            entryMode: 'market_close',
            entryPrice: 85020,
            entryZone: { lower: 84980, upper: 85060 },
            stopLoss: 84700,
            invalidationLevel: 84650,
            takeProfits: [
              { level: 1, price: 85660, riskReward: 2.0, sourceLabel: 'TP1', hit: false, hitTime: null },
            ],
            confluenceScore: 90,
            entryRationale: ['Corrupted OHLC test'],
          },
        },
      ],
    });

    expect(res.emittedSignals).toHaveLength(0);
    expect(res.blockedReason).toBeDefined();
    expect(res.blockedReason).toContain('Invalid OHLC');
  });
});



