import type {
  AdvancedSRReport,
  AdvancedSRRoleStatus,
  AdvancedSRZone,
  AnalysisSnapshot,
  BreakoutRetestMarker,
  Candle,
  DynamicSRIndicatorSummary,
  DynamicSRPoint,
  FibonacciConfluenceLevel,
  InstrumentSymbol,
  MtfSRLane,
  PivotLevelItem,
  RoundNumberLevel,
  SessionLevelItem,
  SmartAlertConfig,
  SmartAlertTimeframeConfig,
  SRConfluenceSource,
  SRReactionType,
  SRZoneFreshness,
  SRZoneRole,
  SRZoneScoreComponents,
  SRZoneTier,
  Timeframe,
  VolumeProfileBin,
  VolumeProfileData,
} from '../../shared/types/index.ts';
import { evaluateBreakoutRetestSystem } from '../breakout-retest/index.ts';
import { runCausalSRBacktest } from '../sr-signals/causal-backtest.ts';
import { computeSRAccuracyStats } from '../sr-signals/history.ts';

interface RawConfluenceCandidate {
  price: number;
  upper?: number;
  lower?: number;
  time: number;
  confirmTime?: number;
  initialRole?: 'support' | 'resistance' | null;
  timeframe: Timeframe;
  source: SRConfluenceSource;
  originFamily?: string;
  label: string;
  weight: number;
}

export function getAdaptiveMtfLaneTimeframes(
  timeframe: Timeframe,
  custom?: SmartAlertTimeframeConfig
): Timeframe[] {
  if (custom) {
    const picked = [
      custom.confirmTf,
      custom.setupTf ?? timeframe,
      custom.htfBias,
      custom.htfMajor,
    ].filter((tf): tf is Timeframe => Boolean(tf));
    if (picked.length >= 2) {
      return Array.from(new Set<Timeframe>(picked));
    }
  }
  if (timeframe === '1m' || timeframe === '3m' || timeframe === '5m') {
    return ['5m', '15m', '1H', '4H'];
  }
  if (timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H') {
    return ['15m', '1H', '4H', '1D'];
  }
  if (timeframe === '4H' || timeframe === '6H' || timeframe === '12H' || timeframe === '1D') {
    return ['1H', '4H', '1D', '1W'];
  }
  return ['4H', '1D', '1W', '1M'];
}

function roundStepForInstrument(
  symbol: InstrumentSymbol,
  currentPrice: number,
  timeframe: Timeframe
): number {
  const isScalp = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
  const isIntraday =
    timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H';

  switch (symbol) {
    case 'XAUUSD':
      if (isScalp) return currentPrice > 2000 ? 10 : 5;
      if (isIntraday) return currentPrice > 2000 ? 25 : 20;
      return 50;
    case 'XAGUSD':
      if (isScalp) return 0.5;
      if (isIntraday) return 1;
      return 2;
    case 'BTCUSDT':
      if (isScalp) return currentPrice > 50000 ? 500 : 250;
      if (isIntraday) return currentPrice > 50000 ? 1000 : 500;
      return currentPrice > 50000 ? 2500 : 1000;
    case 'ETHUSDT':
      if (isScalp) return currentPrice > 2000 ? 25 : 20;
      if (isIntraday) return currentPrice > 2000 ? 50 : 25;
      return currentPrice > 2000 ? 100 : 50;
    default:
      return Math.max(1, Number((currentPrice * (isScalp ? 0.005 : 0.01)).toPrecision(1)));
  }
}

function computeEMA(candles: Candle[], period: number): number[] {
  if (candles.length === 0) return [];
  const k = 2 / (period + 1);
  const out: number[] = new Array(candles.length);
  let ema = candles[0].close;
  out[0] = ema;
  for (let i = 1; i < candles.length; i++) {
    ema = candles[i].close * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function getUtcWeekKey(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  const diffToMon = (d.getUTCDay() + 6) % 7;
  const mon = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon));
  return mon.toISOString().slice(0, 10);
}

function computeDynamicSeries(
  candles: Candle[],
  currentPrice: number,
  atr: number
): {
  series: DynamicSRPoint[];
  summaries: DynamicSRIndicatorSummary[];
  avwapHighTime: number;
  avwapLowTime: number;
} {
  if (candles.length === 0) {
    return { series: [], summaries: [], avwapHighTime: 0, avwapLowTime: 0 };
  }

  const ema20Arr = computeEMA(candles, 20);
  const ema50Arr = computeEMA(candles, 50);
  const ema200Arr = computeEMA(candles, 200);

  // Strictly causal swing-anchored VWAPs: pivots confirm only after `rightConfirm` closed bars
  // and update forward without ever mutating historical series[0..i-1].
  const leftLookback = 5;
  const rightConfirm = 3;
  let activeHighAnchorIdx = -1;
  let activeHighConfirmIdx = -1;
  let activeHighAnchorPrice = -Infinity;
  let activeLowAnchorIdx = -1;
  let activeLowConfirmIdx = -1;
  let activeLowAnchorPrice = Infinity;

  let cumPV = 0;
  let cumV = 0;
  let cumPV2 = 0;
  let prevResetKey = '';
  const barIntervalSec = candles.length >= 2 ? Math.max(60, candles[1].time - candles[0].time) : 900;
  const vwapMode: 'daily' | 'weekly' | 'monthly' =
    barIntervalSec < 4 * 3600 ? 'daily' : barIntervalSec < 86400 ? 'weekly' : 'monthly';

  let avwapHighPV = 0;
  let avwapHighV = 0;
  let avwapLowPV = 0;
  let avwapLowV = 0;

  const candleVol = (c: Candle): number =>
    c.volume > 0 ? c.volume : Math.max(1, Math.abs(c.high - c.low) * 100);
  const candleTypical = (c: Candle): number => (c.high + c.low + c.close) / 3;

  const series: DynamicSRPoint[] = [];
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i];
    const resetKey =
      vwapMode === 'daily'
        ? new Date(c.time * 1000).toISOString().slice(0, 10)
        : vwapMode === 'weekly'
          ? getUtcWeekKey(c.time)
          : new Date(c.time * 1000).toISOString().slice(0, 7);
    if (resetKey !== prevResetKey) {
      cumPV = 0;
      cumV = 0;
      cumPV2 = 0;
      prevResetKey = resetKey;
    }

    const typical = candleTypical(c);
    const vol = candleVol(c);
    cumPV += typical * vol;
    cumV += vol;
    cumPV2 += typical * typical * vol;

    const vwap = cumV > 0 ? cumPV / cumV : typical;
    const variance = cumV > 0 ? Math.max(0, cumPV2 / cumV - vwap * vwap) : 0;
    const stdDev = Math.sqrt(variance);

    // Check if a causal pivot at p = i - rightConfirm just confirmed on closed bar i
    if (c.isClosed && i >= leftLookback + rightConfirm) {
      const p = i - rightConfirm;
      const cand = candles[p];
      if (cand.isClosed) {
        let isSwingHigh = true;
        let isSwingLow = true;
        for (let k = p - leftLookback; k <= i; k++) {
          if (k === p) continue;
          if (!candles[k].isClosed) {
            isSwingHigh = false;
            isSwingLow = false;
            break;
          }
          if (k < p) {
            if (candles[k].high >= cand.high) isSwingHigh = false;
            if (candles[k].low <= cand.low) isSwingLow = false;
          } else {
            if (candles[k].high > cand.high) isSwingHigh = false;
            if (candles[k].low < cand.low) isSwingLow = false;
          }
          if (!isSwingHigh && !isSwingLow) break;
        }

        if (
          isSwingHigh &&
          (activeHighAnchorIdx === -1 ||
            cand.high >= activeHighAnchorPrice ||
            i - activeHighConfirmIdx >= 240)
        ) {
          activeHighAnchorIdx = p;
          activeHighConfirmIdx = i;
          activeHighAnchorPrice = cand.high;
          avwapHighPV = 0;
          avwapHighV = 0;
          for (let k = p; k < i; k++) {
            const tv = candleTypical(candles[k]);
            const kv = candleVol(candles[k]);
            avwapHighPV += tv * kv;
            avwapHighV += kv;
          }
        }

        if (
          isSwingLow &&
          (activeLowAnchorIdx === -1 ||
            cand.low <= activeLowAnchorPrice ||
            i - activeLowConfirmIdx >= 240)
        ) {
          activeLowAnchorIdx = p;
          activeLowConfirmIdx = i;
          activeLowAnchorPrice = cand.low;
          avwapLowPV = 0;
          avwapLowV = 0;
          for (let k = p; k < i; k++) {
            const tv = candleTypical(candles[k]);
            const kv = candleVol(candles[k]);
            avwapLowPV += tv * kv;
            avwapLowV += kv;
          }
        }
      }
    }

    let avwapHigh: number | null = null;
    if (activeHighAnchorIdx !== -1) {
      avwapHighPV += typical * vol;
      avwapHighV += vol;
      avwapHigh = avwapHighV > 0 ? avwapHighPV / avwapHighV : typical;
    }

    let avwapLow: number | null = null;
    if (activeLowAnchorIdx !== -1) {
      avwapLowPV += typical * vol;
      avwapLowV += vol;
      avwapLow = avwapLowV > 0 ? avwapLowPV / avwapLowV : typical;
    }

    series.push({
      time: c.time,
      vwap,
      vwapUpper1: vwap + stdDev,
      vwapLower1: vwap - stdDev,
      vwapUpper2: vwap + stdDev * 2,
      vwapLower2: vwap - stdDev * 2,
      avwapHigh,
      avwapLow,
      ema20: ema20Arr[i] ?? c.close,
      ema50: ema50Arr[i] ?? c.close,
      ema200: ema200Arr[i] ?? c.close,
    });
  }

  const latest = series[series.length - 1];
  const safePrice = Math.max(1e-8, currentPrice);
  const safeAtr = Math.max(1e-8, atr);

  const summarize = (
    id: DynamicSRIndicatorSummary['id'],
    label: string,
    value: number
  ): DynamicSRIndicatorSummary => {
    const diff = currentPrice - value;
    const distPct = Number(((Math.abs(diff) / safePrice) * 100).toFixed(3));
    const distAtr = Number((Math.abs(diff) / safeAtr).toFixed(2));
    const role: DynamicSRIndicatorSummary['role'] =
      Math.abs(diff) <= safeAtr * 0.15
        ? 'neutral'
        : diff > 0
          ? 'support'
          : 'resistance';
    return {
      id,
      label,
      value,
      role,
      distancePercent: distPct,
      distanceAtr: distAtr,
    };
  };

  const vwapLabel =
    vwapMode === 'daily' ? 'Session VWAP' : vwapMode === 'weekly' ? 'Weekly VWAP' : 'Monthly VWAP';

  const summaries: DynamicSRIndicatorSummary[] = [
    summarize('vwap', vwapLabel, latest.vwap),
    ...(latest.avwapHigh !== null
      ? [summarize('avwap_high', 'Anchored VWAP (Swing High)', latest.avwapHigh)]
      : []),
    ...(latest.avwapLow !== null
      ? [summarize('avwap_low', 'Anchored VWAP (Swing Low)', latest.avwapLow)]
      : []),
    summarize('ema20', 'EMA 20 (Fast Dynamic)', latest.ema20),
    summarize('ema50', 'EMA 50 (Medium Dynamic)', latest.ema50),
    summarize('ema200', 'EMA 200 (Macro Trend)', latest.ema200),
  ];

  return {
    series,
    summaries,
    avwapHighTime: activeHighAnchorIdx >= 0 ? candles[activeHighAnchorIdx].time : candles[0].time,
    avwapLowTime: activeLowAnchorIdx >= 0 ? candles[activeLowAnchorIdx].time : candles[0].time,
  };
}

function computeProfileSlice(
  windowCandles: Candle[],
  binCount: number
): { poc: number; vah: number; val: number; hvnLevels: number[]; lvnLevels: number[]; totalVolume: number; bins: VolumeProfileBin[] } {
  if (windowCandles.length === 0) {
    return { poc: 0, vah: 0, val: 0, hvnLevels: [], lvnLevels: [], totalVolume: 0, bins: [] };
  }

  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const c of windowCandles) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
  }

  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    const p = windowCandles[windowCandles.length - 1]?.close ?? 0;
    return { poc: p, vah: p, val: p, hvnLevels: [], lvnLevels: [], totalVolume: 0, bins: [] };
  }

  const step = (maxHigh - minLow) / binCount;
  const bins: VolumeProfileBin[] = Array.from({ length: binCount }, (_, idx) => {
    const priceLow = minLow + idx * step;
    const priceHigh = priceLow + step;
    return {
      priceLow,
      priceHigh,
      priceMid: (priceLow + priceHigh) / 2,
      totalVolume: 0,
      upVolume: 0,
      downVolume: 0,
      isPoc: false,
      isValueArea: false,
      nodeType: 'NORMAL',
    };
  });

  let totalVolume = 0;
  for (const c of windowCandles) {
    const rawVol = c.volume > 0 ? c.volume : Math.max(1, (c.high - c.low) * 100);
    const isUp = c.close >= c.open;

    // 70% volume concentrated inside the candle body [open..close], 30% across full [low..high]
    const bodyLow = Math.min(c.open, c.close);
    const bodyHigh = Math.max(c.open, c.close);
    const bStart = Math.max(0, Math.min(binCount - 1, Math.floor((bodyLow - minLow) / step)));
    const bEnd = Math.max(0, Math.min(binCount - 1, Math.floor((bodyHigh - minLow) / step)));
    const bSpan = Math.max(1, bEnd - bStart + 1);

    const wStart = Math.max(0, Math.min(binCount - 1, Math.floor((c.low - minLow) / step)));
    const wEnd = Math.max(0, Math.min(binCount - 1, Math.floor((c.high - minLow) / step)));
    const wSpan = Math.max(1, wEnd - wStart + 1);

    const bodySlice = (rawVol * 0.7) / bSpan;
    const wickSlice = (rawVol * 0.3) / wSpan;

    for (let b = wStart; b <= wEnd; b++) {
      bins[b].totalVolume += wickSlice;
      if (isUp) bins[b].upVolume += wickSlice;
      else bins[b].downVolume += wickSlice;
    }
    for (let b = bStart; b <= bEnd; b++) {
      bins[b].totalVolume += bodySlice;
      if (isUp) bins[b].upVolume += bodySlice;
      else bins[b].downVolume += bodySlice;
    }
    totalVolume += rawVol;
  }

  let pocIdx = 0;
  for (let i = 1; i < bins.length; i++) {
    if (bins[i].totalVolume > bins[pocIdx].totalVolume) pocIdx = i;
  }
  bins[pocIdx].isPoc = true;
  bins[pocIdx].isValueArea = true;
  bins[pocIdx].nodeType = 'POC';

  const targetAreaVol = totalVolume * 0.7;
  let areaVol = bins[pocIdx].totalVolume;
  let loIdx = pocIdx;
  let hiIdx = pocIdx;

  while (areaVol < targetAreaVol && (loIdx > 0 || hiIdx < binCount - 1)) {
    const prevVol = loIdx > 0 ? bins[loIdx - 1].totalVolume : -1;
    const nextVol = hiIdx < binCount - 1 ? bins[hiIdx + 1].totalVolume : -1;
    if (nextVol >= prevVol && hiIdx < binCount - 1) {
      hiIdx++;
      bins[hiIdx].isValueArea = true;
      areaVol += bins[hiIdx].totalVolume;
    } else if (loIdx > 0) {
      loIdx--;
      bins[loIdx].isValueArea = true;
      areaVol += bins[loIdx].totalVolume;
    } else {
      break;
    }
  }

  const avgBinVol = totalVolume / Math.max(1, binCount);
  const hvnLevels: number[] = [];
  const lvnLevels: number[] = [];
  for (let i = 1; i < binCount - 1; i++) {
    if (i === pocIdx) continue;
    const v = bins[i].totalVolume;
    const left = bins[i - 1].totalVolume;
    const right = bins[i + 1].totalVolume;
    if (v >= avgBinVol * 1.32 && v >= left && v >= right) {
      bins[i].nodeType = 'HVN';
      hvnLevels.push(bins[i].priceMid);
    } else if (v <= avgBinVol * 0.55 && v <= left && v <= right && v > 0) {
      bins[i].nodeType = 'LVN';
      lvnLevels.push(bins[i].priceMid);
    }
  }

  return {
    poc: bins[pocIdx].priceMid,
    vah: bins[hiIdx].priceHigh,
    val: bins[loIdx].priceLow,
    hvnLevels,
    lvnLevels,
    totalVolume,
    bins,
  };
}

export function computeCausalNakedPocsAsOf(
  candles: Candle[],
  asOfIdx: number,
  barIntervalSec = 900
): number[] {
  const closedPrefix = candles
    .slice(0, Math.max(0, asOfIdx + 1))
    .filter((c) => c.isClosed);
  if (closedPrefix.length < 16 || barIntervalSec > 86400) return [];
  const groupWeekly = barIntervalSec > 4 * 3600;
  const byPeriod = new Map<string, Candle[]>();
  for (const c of closedPrefix) {
    const key = groupWeekly
      ? getUtcWeekKey(c.time)
      : new Date(c.time * 1000).toISOString().slice(0, 10);
    const arr = byPeriod.get(key) ?? [];
    arr.push(c);
    byPeriod.set(key, arr);
  }
  const periodKeys = Array.from(byPeriod.keys()).sort();
  if (periodKeys.length < 2) return [];

  const nakedPocs: number[] = [];
  for (let d = 0; d < periodKeys.length - 1; d++) {
    const periodBars = byPeriod.get(periodKeys[d])!;
    if (periodBars.length < 4) continue;
    const prof = computeProfileSlice(periodBars, 24);
    if (!prof.poc) continue;
    let touchedLater = false;
    for (let after = d + 1; after < periodKeys.length; after++) {
      for (const cb of byPeriod.get(periodKeys[after])!) {
        if (cb.low <= prof.poc && cb.high >= prof.poc) {
          touchedLater = true;
          break;
        }
      }
      if (touchedLater) break;
    }
    if (!touchedLater) {
      nakedPocs.push(prof.poc);
    }
  }
  return nakedPocs.slice(-4);
}

function computeVolumeProfile(
  symbol: InstrumentSymbol,
  candles: Candle[],
  binCount = 48
): VolumeProfileData {
  const closedCandles = candles.filter((c) => c.isClosed);
  const profileCandles = closedCandles.length > 0 ? closedCandles : candles;
  const barIntervalSec =
    profileCandles.length >= 2
      ? Math.max(60, profileCandles[1].time - profileCandles[0].time)
      : 900;
  const profileLookback = barIntervalSec <= 300 ? 480 : 240;
  const recentWindow = profileCandles.slice(-profileLookback);
  const positiveVolCount = recentWindow.filter(
    (c) => Number.isFinite(c.volume) && c.volume > 0
  ).length;
  const realVolumeRatio =
    recentWindow.length > 0 ? Number((positiveVolCount / recentWindow.length).toFixed(3)) : 0;
  const volumeQuality: NonNullable<VolumeProfileData['volumeQuality']> =
    realVolumeRatio < 0.25
      ? 'synthetic_range'
      : (symbol === 'BTCUSDT' || symbol === 'ETHUSDT') && realVolumeRatio >= 0.75
        ? 'real_exchange'
        : 'tick_estimated';
  const volumeSource: VolumeProfileData['volumeSource'] =
    volumeQuality === 'real_exchange' ? 'exchange' : 'tick_or_estimated';

  if (volumeQuality === 'synthetic_range') {
    return {
      poc: 0,
      vah: 0,
      val: 0,
      hvnLevels: [],
      lvnLevels: [],
      priorDayPoc: null,
      priorDayVah: null,
      priorDayVal: null,
      nakedPocs: [],
      totalVolume: 0,
      volumeSource,
      volumeQuality,
      realVolumeRatio,
      bins: [],
    };
  }

  const main = computeProfileSlice(recentWindow, binCount);

  let priorDayPoc: number | null = null;
  let priorDayVah: number | null = null;
  let priorDayVal: number | null = null;
  let nakedPocs: number[] = [];

  // Build Daily profiles on <= 4H charts and Weekly profiles on 1D charts (strictly closed bars)
  if (closedCandles.length >= 16 && barIntervalSec <= 86400) {
    const groupWeekly = barIntervalSec > 4 * 3600;
    const byPeriod = new Map<string, Candle[]>();
    for (const c of closedCandles) {
      const key = groupWeekly
        ? getUtcWeekKey(c.time)
        : new Date(c.time * 1000).toISOString().slice(0, 10);
      const arr = byPeriod.get(key) ?? [];
      arr.push(c);
      byPeriod.set(key, arr);
    }
    const periodKeys = Array.from(byPeriod.keys()).sort();
    if (periodKeys.length >= 2) {
      const prevKey = periodKeys[periodKeys.length - 2];
      const prevSlice = computeProfileSlice(byPeriod.get(prevKey)!, 28);
      priorDayPoc = prevSlice.poc || null;
      priorDayVah = prevSlice.vah || null;
      priorDayVal = prevSlice.val || null;
      nakedPocs = computeCausalNakedPocsAsOf(
        closedCandles,
        closedCandles.length - 1,
        barIntervalSec
      );
    }
  }

  return {
    ...main,
    volumeSource,
    volumeQuality,
    realVolumeRatio,
    priorDayPoc,
    priorDayVah,
    priorDayVal,
    nakedPocs,
  };
}

function computePivots(snapshot: AnalysisSnapshot, currentPrice: number): PivotLevelItem[] {
  const { sessionAnchors } = snapshot;
  const items: PivotLevelItem[] = [];
  const safePrice = Math.max(1e-8, currentPrice);

  const pushPivot = (family: PivotLevelItem['family'], label: string, price: number | null) => {
    if (price === null || !Number.isFinite(price)) return;
    const role: PivotLevelItem['role'] =
      Math.abs(price - currentPrice) / safePrice < 0.0005
        ? 'pivot'
        : price < currentPrice
          ? 'support'
          : 'resistance';
    items.push({
      id: `${family}:${label}`,
      family,
      label,
      price,
      role,
      distancePercent: Number(((Math.abs(currentPrice - price) / safePrice) * 100).toFixed(3)),
    });
  };

  pushPivot('Anchor', 'PDH (Prev Day High)', sessionAnchors.prevDayHigh);
  pushPivot('Anchor', 'PDL (Prev Day Low)', sessionAnchors.prevDayLow);
  pushPivot('Anchor', 'PWH (Prev Week High)', sessionAnchors.prevWeekHigh);
  pushPivot('Anchor', 'PWL (Prev Week Low)', sessionAnchors.prevWeekLow);
  pushPivot('Anchor', 'PMH (Prev Month High)', sessionAnchors.prevMonthHigh);
  pushPivot('Anchor', 'PML (Prev Month Low)', sessionAnchors.prevMonthLow);
  pushPivot('Anchor', 'Daily Open', sessionAnchors.dailyOpen);
  pushPivot('Anchor', 'Weekly Open', sessionAnchors.weeklyOpen);

  const prevClose = sessionAnchors.prevDayClose ?? sessionAnchors.dailyOpen;
  if (
    sessionAnchors.prevDayHigh !== null &&
    sessionAnchors.prevDayLow !== null &&
    prevClose !== null
  ) {
    const h = sessionAnchors.prevDayHigh;
    const l = sessionAnchors.prevDayLow;
    const c = prevClose;
    const range = h - l;
    const pp = (h + l + c) / 3;

    pushPivot('Classic', 'Pivot PP', pp);
    pushPivot('Classic', 'Classic R1', 2 * pp - l);
    pushPivot('Classic', 'Classic R2', pp + range);
    pushPivot('Classic', 'Classic R3', h + 2 * (pp - l));
    pushPivot('Classic', 'Classic S1', 2 * pp - h);
    pushPivot('Classic', 'Classic S2', pp - range);
    pushPivot('Classic', 'Classic S3', l - 2 * (h - pp));

    pushPivot('Camarilla', 'Camarilla H3', c + (range * 1.1) / 4);
    pushPivot('Camarilla', 'Camarilla H4', c + (range * 1.1) / 2);
    pushPivot('Camarilla', 'Camarilla L3', c - (range * 1.1) / 4);
    pushPivot('Camarilla', 'Camarilla L4', c - (range * 1.1) / 2);
  }

  return items.sort((a, b) => b.price - a.price);
}

function computeRoundNumbers(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  candles: Candle[],
  currentPrice: number,
  atr: number
): RoundNumberLevel[] {
  if (candles.length === 0) return [];
  const stepSize = roundStepForInstrument(symbol, currentPrice, timeframe);
  const base = Math.floor(currentPrice / stepSize) * stepSize;
  const tol = Math.max(stepSize * 0.08, atr * 0.25);
  const precision = stepSize < 1 || symbol === 'XAGUSD' ? 2 : 0;

  const levels: RoundNumberLevel[] = [];
  for (let m = -3; m <= 4; m++) {
    const price = Number((base + m * stepSize).toFixed(precision));
    if (price <= 0) continue;
    let touches = 0;
    for (const c of candles) {
      if (c.low <= price + tol && c.high >= price - tol) touches++;
    }
    levels.push({
      price,
      label: `$${price.toLocaleString('en-US', { minimumFractionDigits: precision, maximumFractionDigits: precision })}`,
      stepSize,
      kind: currentPrice >= price ? 'support' : 'resistance',
      touches,
      distancePercent: Number(
        ((Math.abs(currentPrice - price) / Math.max(1e-8, currentPrice)) * 100).toFixed(3)
      ),
    });
  }

  return levels.sort((a, b) => b.price - a.price);
}

function computeFibLevels(
  snapshot: AnalysisSnapshot,
  currentPrice: number
): FibonacciConfluenceLevel[] {
  const dr = snapshot.dealingRange;
  if (!dr || dr.rangeHigh <= dr.rangeLow) return [];
  const span = dr.rangeHigh - dr.rangeLow;
  const isBull = dr.lowTime <= dr.highTime;
  const safePrice = Math.max(1e-8, currentPrice);

  const ratios = [
    { ratio: 0.236, label: 'Fib 0.236', gp: false, ote: false },
    { ratio: 0.382, label: 'Fib 0.382', gp: false, ote: false },
    { ratio: 0.5, label: 'Equilibrium (0.50)', gp: false, ote: false },
    { ratio: 0.618, label: 'Golden Pocket (0.618)', gp: true, ote: false },
    { ratio: 0.65, label: 'Golden Pocket (0.650)', gp: true, ote: false },
    { ratio: 0.705, label: 'OTE Sweet Spot (0.705)', gp: false, ote: true },
    { ratio: 0.786, label: 'OTE Deep (0.786)', gp: false, ote: true },
  ];

  return ratios
    .map((r) => {
      const price = isBull ? dr.rangeHigh - span * r.ratio : dr.rangeLow + span * r.ratio;
      const role: FibonacciConfluenceLevel['role'] =
        r.ratio === 0.5
          ? 'equilibrium'
          : currentPrice >= price
            ? 'support'
            : 'resistance';
      return {
        ratio: r.ratio,
        label: r.label,
        price,
        isGoldenPocket: r.gp,
        isOte: r.ote,
        role,
        distancePercent: Number(((Math.abs(currentPrice - price) / safePrice) * 100).toFixed(3)),
      };
    })
    .sort((a, b) => b.price - a.price);
}

function computeSessionLevels(
  snapshot: AnalysisSnapshot,
  currentPrice: number
): SessionLevelItem[] {
  const safePrice = Math.max(1e-8, currentPrice);
  const targets: Array<'Asian' | 'London' | 'New York'> = ['Asian', 'London', 'New York'];
  const out: SessionLevelItem[] = [];

  for (const sName of targets) {
    const matching = snapshot.sessions.filter((s) => s.session === sName);
    const latest = matching[matching.length - 1];
    if (!latest) continue;
    out.push(
      {
        id: `${latest.id}:H`,
        session: sName,
        label: `${sName} High`,
        price: latest.highPrice,
        kind: currentPrice >= latest.highPrice ? 'support' : 'resistance',
        swept: latest.sweptPrevHigh,
        startTime: latest.startTime,
        distancePercent: Number(
          ((Math.abs(currentPrice - latest.highPrice) / safePrice) * 100).toFixed(3)
        ),
      },
      {
        id: `${latest.id}:L`,
        session: sName,
        label: `${sName} Low`,
        price: latest.lowPrice,
        kind: currentPrice >= latest.lowPrice ? 'support' : 'resistance',
        swept: latest.sweptPrevLow,
        startTime: latest.startTime,
        distancePercent: Number(
          ((Math.abs(currentPrice - latest.lowPrice) / safePrice) * 100).toFixed(3)
        ),
      }
    );
  }
  return out.sort((a, b) => b.price - a.price);
}

function htfSourceForTf(tf: Timeframe): SRConfluenceSource | null {
  if (tf === '1H') return 'HTF 1H';
  if (tf === '4H') return 'HTF 4H';
  if (tf === '1D') return 'HTF 1D';
  if (tf === '1W') return 'HTF 1W';
  if (tf === '1M') return 'HTF 1M';
  return null;
}

export function buildAdvancedSRReport(params: {
  activeSnapshot: AnalysisSnapshot;
  mtfSnapshots: Array<{ timeframe: Timeframe; snapshot: AnalysisSnapshot | null }>;
  dailyCandles?: Candle[];
  backtestCandles?: Candle[];
  backtestDailyCandles?: Candle[];
  backtestMtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  smartAlertConfig?: SmartAlertConfig;
  includeCausalBacktest?: boolean;
}): AdvancedSRReport {
  const {
    activeSnapshot,
    mtfSnapshots,
    dailyCandles = [],
    backtestCandles,
    backtestDailyCandles,
    backtestMtfCandles,
    smartAlertConfig,
    includeCausalBacktest = true,
  } = params;
  const { symbol, timeframe, candles, atr, sessionAnchors } = activeSnapshot;
  const currentPrice =
    activeSnapshot.quote?.price && activeSnapshot.quote.price > 0
      ? activeSnapshot.quote.price
      : candles[candles.length - 1]?.close ?? 0;

  const safeAtr = Math.max(1e-8, atr);
  const safePrice = Math.max(1e-8, currentPrice);

  const volumeProfile = computeVolumeProfile(symbol, candles, 48);
  const {
    series: dynamicSeries,
    summaries: dynamicSummaries,
    avwapHighTime,
    avwapLowTime,
  } = computeDynamicSeries(candles, currentPrice, safeAtr);
  const pivots = computePivots(activeSnapshot, currentPrice);
  const roundNumbers = computeRoundNumbers(symbol, timeframe, candles, currentPrice, safeAtr);
  const fibLevels = computeFibLevels(activeSnapshot, currentPrice);
  const sessionLevels = computeSessionLevels(activeSnapshot, currentPrice);

  // Collect multi-source institutional & MTF candidates
  const candidates: RawConfluenceCandidate[] = [];
  const firstTime = candles[0]?.time ?? Math.floor(Date.now() / 1000);
  const dayAnchorTime = Math.max(firstTime, sessionAnchors.dailyOpenTime ?? firstTime);
  const weekAnchorTime = Math.max(firstTime, sessionAnchors.weeklyOpenTime ?? firstTime);
  const fibAnchorTime = activeSnapshot.dealingRange
    ? Math.max(firstTime, Math.min(activeSnapshot.dealingRange.highTime, activeSnapshot.dealingRange.lowTime))
    : firstTime;
  const barIntervalSec = candles.length >= 2 ? Math.max(60, candles[1].time - candles[0].time) : 900;
  const vpLookback = barIntervalSec <= 300 ? 480 : 240;
  const vpStartTime = Math.max(
    firstTime,
    candles[Math.max(0, candles.length - vpLookback)]?.time ?? firstTime
  );
  const vpPeriodAnchorTime = barIntervalSec > 4 * 3600 ? weekAnchorTime : dayAnchorTime;

  const closedMainCandles = candles.filter((c) => c.isClosed);
  const lastClosedMainTime = closedMainCandles[closedMainCandles.length - 1]?.time ?? firstTime;

  for (const sr of activeSnapshot.supportResistance) {
    if (sr.source !== 'pivot') continue;
    candidates.push({
      price: sr.midpoint,
      upper: sr.upper,
      lower: sr.lower,
      time: sr.firstDetection,
      confirmTime: sr.confirmationTime ?? sr.firstDetection,
      initialRole: sr.kind,
      timeframe,
      source: 'Pivot',
      originFamily: `pivot:${sr.label}`,
      label: sr.label,
      weight: Math.round(sr.strengthScore * 0.4),
    });
  }
  for (const sw of activeSnapshot.marketStructure.swings) {
    if (sw.confirmationStatus !== 'confirmed') continue;
    if (sw.confirmationTime !== null && sw.confirmationTime > lastClosedMainTime) continue;
    candidates.push({
      price: sw.price,
      time: sw.candleTime,
      confirmTime: sw.confirmationTime ?? sw.candleTime,
      initialRole: sw.kind === 'low' ? 'support' : 'resistance',
      timeframe,
      source: 'LTF Swing',
      originFamily: 'swing',
      label: sw.scope === 'external' ? 'External Swing' : 'Internal Swing',
      weight: sw.scope === 'external' ? 22 : 11,
    });
  }
  for (const ob of activeSnapshot.orderBlocks) {
    if (!ob.valid || ob.mitigated || ob.confirmationStatus !== 'confirmed') continue;
    if (ob.confirmationTime !== null && ob.confirmationTime > lastClosedMainTime) continue;
    const isBull = ob.kind === 'bullish_ob' || ob.kind === 'breaker_block';
    const smcImpulseBucket = Math.floor(ob.originTime / Math.max(60, barIntervalSec * 3));
    candidates.push({
      price: ob.midpoint,
      upper: ob.upper,
      lower: ob.lower,
      time: ob.originTime,
      confirmTime: ob.confirmationTime ?? ob.originTime,
      initialRole: ob.kind === 'bullish_ob' ? 'support' : ob.kind === 'bearish_ob' ? 'resistance' : null,
      timeframe,
      source: 'Order Block',
      originFamily: `smc:${isBull ? 'bull' : 'bear'}:${smcImpulseBucket}`,
      label: ob.kind === 'bullish_ob' ? 'Bullish OB' : ob.kind === 'bearish_ob' ? 'Bearish OB' : 'Breaker Block',
      weight: 23,
    });
  }
  for (const sd of activeSnapshot.supplyDemand) {
    if (sd.freshness === 'invalidated' || sd.freshness === 'fully_mitigated') continue;
    if (sd.confirmationStatus !== 'confirmed') continue;
    if (sd.confirmationTime !== null && sd.confirmationTime > lastClosedMainTime) continue;
    const smcImpulseBucket = Math.floor(sd.originCandleTime / Math.max(60, barIntervalSec * 3));
    candidates.push({
      price: sd.midpoint,
      upper: Math.max(sd.proximal, sd.distal),
      lower: Math.min(sd.proximal, sd.distal),
      time: sd.originCandleTime,
      confirmTime: sd.confirmationTime ?? sd.originCandleTime,
      initialRole: sd.kind === 'demand' ? 'support' : 'resistance',
      timeframe,
      source: 'Supply/Demand',
      originFamily: `smc:${sd.kind === 'demand' ? 'bull' : 'bear'}:${smcImpulseBucket}`,
      label: `${sd.kind === 'demand' ? 'Demand' : 'Supply'} (${sd.patternType})`,
      weight: 21,
    });
  }
  for (const fvg of activeSnapshot.fairValueGaps) {
    if (fvg.status === 'fully_filled' || fvg.status === 'inverted') continue;
    if (fvg.confirmationStatus !== 'confirmed') continue;
    if (fvg.confirmationTime !== null && fvg.confirmationTime > lastClosedMainTime) continue;
    const smcImpulseBucket = Math.floor(fvg.originTime / Math.max(60, barIntervalSec * 3));
    candidates.push({
      price: fvg.consequentEncroachment,
      upper: fvg.upper,
      lower: fvg.lower,
      time: fvg.originTime,
      confirmTime: fvg.confirmationTime ?? fvg.originTime,
      initialRole: fvg.kind === 'bullish_fvg' ? 'support' : 'resistance',
      timeframe,
      source: 'FVG Imbalance',
      originFamily: `smc:${fvg.kind === 'bullish_fvg' ? 'bull' : 'bear'}:${smcImpulseBucket}`,
      label: fvg.kind === 'bullish_fvg' ? 'Bullish FVG' : 'Bearish FVG',
      weight: 17,
    });
  }
  for (const lp of activeSnapshot.liquidityPools) {
    if (lp.swept || lp.confirmationStatus !== 'confirmed') continue;
    if (lp.confirmationTime !== null && lp.confirmationTime > lastClosedMainTime) continue;
    if (lp.kind === 'pdh' || lp.kind === 'pdl' || lp.kind === 'pwh' || lp.kind === 'pwl') continue;
    const isEqualPool = lp.kind === 'equal_highs' || lp.kind === 'equal_lows';
    candidates.push({
      price: lp.price,
      time: lp.originTimes[0] ?? firstTime,
      confirmTime: lp.confirmationTime ?? lp.originTimes[0] ?? firstTime,
      initialRole: lp.kind === 'sell_side' || lp.kind === 'equal_lows' ? 'support' : 'resistance',
      timeframe,
      source: 'Liquidity Pool',
      originFamily: isEqualPool ? `equal_liquidity:${lp.kind}` : 'swing',
      label: lp.label,
      weight: isEqualPool ? 20 : 14,
    });
  }

  // Multi-Timeframe S&R & External Swings (strictly CLOSED HTF bars only — never unclosed HTF candle info)
  for (const entry of mtfSnapshots) {
    if (!entry.snapshot || entry.timeframe === timeframe) continue;
    const closedHtf = entry.snapshot.candles.filter((c) => c.isClosed);
    if (closedHtf.length === 0) continue;
    const lastClosedHtfTime = closedHtf[closedHtf.length - 1].time;
    const htfSource = htfSourceForTf(entry.timeframe) ?? 'LTF Swing';
    const tfWeight =
      entry.timeframe === '1M'
        ? 42
        : entry.timeframe === '1W'
          ? 40
          : entry.timeframe === '1D'
            ? 36
            : entry.timeframe === '4H'
              ? 30
              : entry.timeframe === '1H'
                ? 24
                : 14;
    const confirmedExtSwings = entry.snapshot.marketStructure.swings.filter(
      (sw) =>
        sw.confirmationStatus === 'confirmed' &&
        sw.scope === 'external' &&
        (sw.confirmationTime === null || sw.confirmationTime <= lastClosedHtfTime)
    );
    if (confirmedExtSwings.length > 0) {
      for (const sw of confirmedExtSwings) {
        candidates.push({
          price: sw.price,
          time: Math.max(firstTime, sw.candleTime),
          confirmTime: Math.max(firstTime, sw.confirmationTime ?? sw.candleTime),
          initialRole: sw.kind === 'low' ? 'support' : 'resistance',
          timeframe: entry.timeframe,
          source: htfSource,
          originFamily: 'swing',
          label: `${entry.timeframe} Major Swing`,
          weight: Math.round(tfWeight * 0.8),
        });
      }
    } else {
      for (const sr of entry.snapshot.supportResistance) {
        if (sr.source !== 'swing_cluster') continue;
        if (sr.confirmationTime && sr.confirmationTime > lastClosedHtfTime) continue;
        candidates.push({
          price: sr.midpoint,
          upper: sr.upper,
          lower: sr.lower,
          time: Math.max(firstTime, sr.firstDetection),
          confirmTime: Math.max(firstTime, sr.confirmationTime ?? sr.firstDetection),
          initialRole: sr.kind,
          timeframe: entry.timeframe,
          source: htfSource,
          originFamily: 'swing',
          label: `${entry.timeframe} ${sr.label}`,
          weight: tfWeight,
        });
      }
    }
  }

  // Volume Profile POC, HVN, Prior Day VA & Naked POCs (only when volume isn't synthetic/zero; sharply down-weighted on tick_estimated)
  const vpQuality = volumeProfile.volumeQuality ?? 'synthetic_range';
  const vpWeightScale = vpQuality === 'real_exchange' ? 1 : vpQuality === 'tick_estimated' ? 0.35 : 0;
  const isWeeklyVpPeriod = barIntervalSec > 4 * 3600;
  const vpPeriodTf: Timeframe = isWeeklyVpPeriod ? '1W' : '1D';
  const vpPeriodPrefix = isWeeklyVpPeriod ? 'Prior Week' : 'Prior Day';

  if (vpWeightScale > 0) {
    if (volumeProfile.poc > 0) {
      candidates.push({
        price: volumeProfile.poc,
        time: vpStartTime,
        timeframe,
        source: 'Volume POC',
        originFamily: 'volume_poc',
        label: vpQuality === 'tick_estimated' ? 'Tick-Est. POC' : 'Volume POC',
        weight: Math.round(28 * vpWeightScale),
      });
    }
    for (const hvn of volumeProfile.hvnLevels) {
      candidates.push({
        price: hvn,
        time: vpStartTime,
        timeframe,
        source: 'High-Vol Node',
        originFamily: 'hvn',
        label: vpQuality === 'tick_estimated' ? 'Tick-Est. HVN' : 'High-Vol Node',
        weight: Math.round(18 * vpWeightScale),
      });
    }
    for (const npoc of volumeProfile.nakedPocs) {
      candidates.push({
        price: npoc,
        time: vpPeriodAnchorTime,
        timeframe: vpPeriodTf,
        source: 'Naked POC',
        originFamily: 'prior_period_poc',
        label: vpQuality === 'tick_estimated' ? 'Naked POC (Est.)' : 'Naked POC (nPOC)',
        weight: Math.round(30 * vpWeightScale),
      });
    }
    if (volumeProfile.priorDayPoc) {
      candidates.push({
        price: volumeProfile.priorDayPoc,
        time: vpPeriodAnchorTime,
        timeframe: vpPeriodTf,
        source: 'Prior Day VA',
        originFamily: 'prior_period_poc',
        label: `${vpPeriodPrefix} POC`,
        weight: Math.round(24 * vpWeightScale),
      });
    }
    if (volumeProfile.priorDayVah) {
      candidates.push({
        price: volumeProfile.priorDayVah,
        time: vpPeriodAnchorTime,
        timeframe: vpPeriodTf,
        source: 'Prior Day VA',
        originFamily: 'prior_period_vah',
        label: `${vpPeriodPrefix} VAH`,
        weight: Math.round(18 * vpWeightScale),
      });
    }
    if (volumeProfile.priorDayVal) {
      candidates.push({
        price: volumeProfile.priorDayVal,
        time: vpPeriodAnchorTime,
        timeframe: vpPeriodTf,
        source: 'Prior Day VA',
        originFamily: 'prior_period_val',
        label: `${vpPeriodPrefix} VAL`,
        weight: Math.round(18 * vpWeightScale),
      });
    }
  }

  // Fibonacci Golden Pocket & Equilibrium
  for (const fib of fibLevels) {
    if (fib.isGoldenPocket || fib.ratio === 0.5) {
      candidates.push({
        price: fib.price,
        time: fibAnchorTime,
        timeframe,
        source: 'Golden Pocket',
        originFamily: `fib:${fib.ratio}`,
        label: fib.label,
        weight: fib.isGoldenPocket ? 22 : 16,
      });
    }
  }

  // Session Highs / Lows (deduplicated per session anchor label so only 1 zone per session H/L anchor)
  const seenSessionLabels = new Set<string>();
  for (const sl of sessionLevels) {
    const norm = sl.label.trim().toLowerCase();
    if (seenSessionLabels.has(norm)) continue;
    seenSessionLabels.add(norm);
    candidates.push({
      price: sl.price,
      time: Math.max(firstTime, sl.startTime ?? firstTime),
      timeframe,
      source: 'Session High/Low',
      originFamily: `session_hl:${norm}`,
      label: sl.label,
      weight: 20,
    });
  }

  // Dynamic Swing-Anchored VWAPs (only when genuine or tick-estimated volume exists, never on synthetic range proxy)
  const latestDyn = dynamicSeries[dynamicSeries.length - 1];
  if (vpWeightScale > 0) {
    if (latestDyn?.avwapHigh) {
      candidates.push({
        price: latestDyn.avwapHigh,
        time: Math.max(firstTime, avwapHighTime),
        timeframe,
        source: 'AVWAP',
        originFamily: 'avwap_high',
        label: 'AVWAP High',
        weight: Math.round(20 * vpWeightScale),
      });
    }
    if (latestDyn?.avwapLow) {
      candidates.push({
        price: latestDyn.avwapLow,
        time: Math.max(firstTime, avwapLowTime),
        timeframe,
        source: 'AVWAP',
        originFamily: 'avwap_low',
        label: 'AVWAP Low',
        weight: Math.round(20 * vpWeightScale),
      });
    }
  }

  // Institutional Anchors
  if (sessionAnchors.prevDayHigh !== null) {
    candidates.push({ price: sessionAnchors.prevDayHigh, time: dayAnchorTime, timeframe: '1D', source: 'PDH/PDL', originFamily: 'anchor:pdh', label: 'PDH', weight: 28 });
  }
  if (sessionAnchors.prevDayLow !== null) {
    candidates.push({ price: sessionAnchors.prevDayLow, time: dayAnchorTime, timeframe: '1D', source: 'PDH/PDL', originFamily: 'anchor:pdl', label: 'PDL', weight: 28 });
  }
  if (sessionAnchors.prevWeekHigh !== null) {
    candidates.push({ price: sessionAnchors.prevWeekHigh, time: weekAnchorTime, timeframe: '1W', source: 'PWH/PWL', originFamily: 'anchor:pwh', label: 'PWH', weight: 32 });
  }
  if (sessionAnchors.prevWeekLow !== null) {
    candidates.push({ price: sessionAnchors.prevWeekLow, time: weekAnchorTime, timeframe: '1W', source: 'PWH/PWL', originFamily: 'anchor:pwl', label: 'PWL', weight: 32 });
  }
  if (sessionAnchors.prevMonthHigh !== null) {
    candidates.push({ price: sessionAnchors.prevMonthHigh, time: firstTime, timeframe: '1M', source: 'PMH/PML', originFamily: 'anchor:pmh', label: 'PMH', weight: 34 });
  }
  if (sessionAnchors.prevMonthLow !== null) {
    candidates.push({ price: sessionAnchors.prevMonthLow, time: firstTime, timeframe: '1M', source: 'PMH/PML', originFamily: 'anchor:pml', label: 'PML', weight: 34 });
  }
  if (sessionAnchors.dailyOpen !== null) {
    candidates.push({ price: sessionAnchors.dailyOpen, time: Math.max(firstTime, sessionAnchors.dailyOpenTime ?? firstTime), timeframe: '1D', source: 'Daily/Weekly Open', originFamily: 'anchor:daily_open', label: 'Daily Open', weight: 19 });
  }
  if (sessionAnchors.weeklyOpen !== null) {
    candidates.push({ price: sessionAnchors.weeklyOpen, time: Math.max(firstTime, sessionAnchors.weeklyOpenTime ?? firstTime), timeframe: '1W', source: 'Daily/Weekly Open', originFamily: 'anchor:weekly_open', label: 'Weekly Open', weight: 21 });
  }

  // Canonical structural origin deduplication BEFORE clustering & weighting (anti-double-counting SMC + swings)
  const originPriceStep = Math.max(1e-6, safeAtr * 0.08);
  const canonicalByOrigin = new Map<string, RawConfluenceCandidate>();
  for (const cand of candidates) {
    const family = cand.originFamily ?? cand.source;
    const tfSec = Math.max(60, barIntervalSec);
    const timeBucket = Math.floor(cand.time / tfSec);
    const priceBucket = Math.round(cand.price / originPriceStep);
    const key = `${family}:${cand.timeframe}:${timeBucket}:${priceBucket}`;
    const existing = canonicalByOrigin.get(key);
    if (!existing || cand.weight > existing.weight) {
      canonicalByOrigin.set(key, cand);
    }
  }
  const deduplicatedCandidates = Array.from(canonicalByOrigin.values());

  // Causal per-bar volume average & volatility expansion ratio (strictly [0..i], zero lookahead)
  const closedCandles = candles.filter((c) => c.isClosed);
  const relVolByIdx: number[] = new Array(closedCandles.length).fill(1);
  const volExpandByIdx: number[] = new Array(closedCandles.length).fill(1);
  const trSeries: number[] = new Array(closedCandles.length).fill(safeAtr);
  let volRunning = 0;
  let shortTrSum = 0;
  let longTrSum = 0;
  for (let i = 0; i < closedCandles.length; i++) {
    volRunning += closedCandles[i].volume;
    if (i >= 20) volRunning -= closedCandles[i - 20].volume;
    const avgV = volRunning / Math.min(20, i + 1);
    relVolByIdx[i] = avgV > 1e-8 ? closedCandles[i].volume / avgV : 1;

    const tr =
      i === 0
        ? Math.max(1e-8, closedCandles[0].high - closedCandles[0].low)
        : Math.max(
            closedCandles[i].high - closedCandles[i].low,
            Math.abs(closedCandles[i].high - closedCandles[i - 1].close),
            Math.abs(closedCandles[i].low - closedCandles[i - 1].close)
          );
    trSeries[i] = tr;
    shortTrSum += tr;
    longTrSum += tr;
    if (i >= 10) shortTrSum -= trSeries[i - 10];
    if (i >= 40) longTrSum -= trSeries[i - 40];
    const shortAvg = shortTrSum / Math.min(10, i + 1);
    const longAvg = longTrSum / Math.min(40, i + 1);
    volExpandByIdx[i] = longAvg > 1e-8 ? Math.max(0.82, Math.min(1.22, shortAvg / longAvg)) : 1;
  }

  const getCausalVolExpandAtTime = (targetTime: number): number => {
    if (closedCandles.length === 0) return 1;
    let lo = 0;
    let hi = closedCandles.length - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (closedCandles[mid].time <= targetTime) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best >= 0 ? volExpandByIdx[best] : 1;
  };

  // 1. Centroid/Density Clustering (No chaining drift: sort by authority weight first, anchor to seed)
  const clusterRadius = Math.max(safePrice * 0.001, safeAtr * 0.55);
  const sortedCandidates = [...deduplicatedCandidates].sort((a, b) => b.weight - a.weight || a.price - b.price);

  const clusters: Array<{ seedPrice: number; items: RawConfluenceCandidate[] }> = [];
  for (const cand of sortedCandidates) {
    let bestCluster: { seedPrice: number; items: RawConfluenceCandidate[] } | null = null;
    let bestDist = Infinity;
    for (const cl of clusters) {
      const d = Math.abs(cand.price - cl.seedPrice);
      if (d <= clusterRadius && d < bestDist) {
        bestDist = d;
        bestCluster = cl;
      }
    }
    if (bestCluster) {
      bestCluster.items.push(cand);
    } else {
      clusters.push({ seedPrice: cand.price, items: [cand] });
    }
  }

  const nearTol = safeAtr * 0.55;
  const approachTol = safeAtr * 1.4;
  const zones: AdvancedSRZone[] = [];

  for (const cluster of clusters) {
    const group = cluster.items;
    // Deduplicate same-impulse SMC sources inside a cluster so OB+SD+FVG on 1 candle don't 3x count
    const bestBySmcFamily = new Map<string, number>();
    let dedupWeightSum = 0;
    for (const g of group) {
      if (g.originFamily?.startsWith('smc:')) {
        const prev = bestBySmcFamily.get(g.originFamily) ?? 0;
        if (g.weight > prev) {
          dedupWeightSum += g.weight - prev + (prev > 0 ? 4 : 0);
          bestBySmcFamily.set(g.originFamily, g.weight);
        } else {
          dedupWeightSum += 3; // modest synergy bonus only
        }
      } else {
        dedupWeightSum += g.weight;
      }
    }
    const totalWeight = Math.round(dedupWeightSum);
    const uniqueSources = Array.from(new Set(group.map((g) => g.source)));
    const uniqueTfs = Array.from(new Set(group.map((g) => g.timeframe)));

    if (group.length === 1 && totalWeight < 20) continue;

    // Weight-averaged center anchored to highest-authority candidates
    const rawWeightTotal = group.reduce((s, c) => s + c.weight, 0);
    const midpoint =
      group.reduce((s, g) => s + g.price * g.weight, 0) / Math.max(1, rawWeightTotal);

    const firstCandleTime = Math.min(...group.map((g) => g.time));
    const formationEndTime = Math.max(...group.map((g) => g.time));
    const localVolExpand = getCausalVolExpandAtTime(formationEndTime);
    const maxZoneThickness = Math.max(safePrice * 0.0045, safeAtr * 0.95 * localVolExpand);
    const halfZoneMin = Math.max(safePrice * 0.0005, safeAtr * 0.18 * Math.min(1.1, localVolExpand));
    const dTime = new Date(firstCandleTime * 1000);
    const utcHour = dTime.getUTCHours();
    const isAsianSession = utcHour >= 0 && utcHour < 8;
    const isLondonSession = utcHour >= 8 && utcHour < 16;
    const isNewYorkSession = utcHour >= 13 && utcHour < 21;
    const isSparseCluster = group.length <= 2 || uniqueSources.length <= 1;
    let effectiveMaxThickness = maxZoneThickness;
    if (isAsianSession || (isSparseCluster && !isLondonSession && !isNewYorkSession)) {
      effectiveMaxThickness = Math.min(maxZoneThickness, safeAtr * 0.70);
    }

    // Refine structural wick-to-body boundaries from candles touching the zone
    let rawLower = Math.min(...group.map((g) => g.lower ?? g.price));
    let rawUpper = Math.max(...group.map((g) => g.upper ?? g.price));
    rawLower = Math.min(rawLower, midpoint - halfZoneMin);
    rawUpper = Math.max(rawUpper, midpoint + halfZoneMin);

    if (rawUpper - rawLower > effectiveMaxThickness) {
      rawLower = midpoint - effectiveMaxThickness / 2;
      rawUpper = midpoint + effectiveMaxThickness / 2;
    }

    const firstDetection = Math.min(...group.map((g) => g.time));
    const confirmationTime = Math.max(firstDetection, ...group.map((g) => g.confirmTime ?? g.time));
    const firstBarAfter =
      closedCandles.find((c) => c.time >= confirmationTime) ?? closedCandles[0] ?? candles[0];
    const roleVotes = group.reduce(
      (acc, g) =>
        acc + (g.initialRole === 'support' ? g.weight : g.initialRole === 'resistance' ? -g.weight : 0),
      0
    );
    const originalKind: 'support' | 'resistance' =
      roleVotes > 0
        ? 'support'
        : roleVotes < 0
          ? 'resistance'
          : (firstBarAfter?.close ?? midpoint) >= midpoint
            ? 'support'
            : 'resistance';

    // Snap proximal edge causally using ONLY closed candles up to zone formation time
    // and original structural role (never end-of-chart currentPrice or future candles).
    const supportBodies: number[] = [];
    const resistanceBodies: number[] = [];
    for (const c of closedCandles) {
      if (c.time > formationEndTime) break;
      if (c.low <= rawUpper && c.high >= rawLower) {
        const bLo = Math.min(c.open, c.close);
        const bHi = Math.max(c.open, c.close);
        if (c.close >= midpoint) {
          if (bLo >= rawLower - safeAtr * 0.25 && bLo <= rawUpper + safeAtr * 0.25) supportBodies.push(bLo);
        } else {
          if (bHi >= rawLower - safeAtr * 0.25 && bHi <= rawUpper + safeAtr * 0.25) resistanceBodies.push(bHi);
        }
      }
    }
    let lower = rawLower;
    let upper = rawUpper;
    if (originalKind === 'support' && supportBodies.length >= 2) {
      supportBodies.sort((a, b) => a - b);
      const medBody = supportBodies[Math.floor(supportBodies.length / 2)];
      if (medBody > lower && medBody <= upper + safeAtr * 0.2) {
        upper = Math.min(midpoint + effectiveMaxThickness * 0.55, Math.max(upper, medBody));
      }
    } else if (originalKind === 'resistance' && resistanceBodies.length >= 2) {
      resistanceBodies.sort((a, b) => a - b);
      const medBody = resistanceBodies[Math.floor(resistanceBodies.length / 2)];
      if (medBody < upper && medBody >= lower - safeAtr * 0.2) {
        lower = Math.max(midpoint - effectiveMaxThickness * 0.55, Math.min(lower, medBody));
      }
    }

    // 2. Institutional Reaction Tracer: Sweep & Reclaim vs Displacement Breakout vs Rejection (strictly >= confirmationTime)
    let touches = 0;
    let rejections = 0;
    let breakouts = 0;
    let sweeps = 0;
    let wickTouches = 0;
    let bodyTouches = 0;
    let absorptionCount = 0;
    const touchVolRatios: number[] = [];
    const touchTimes: number[] = [];
    const rejectionTimes: number[] = [];
    const breakoutTimes: number[] = [];
    const sweepTimes: number[] = [];
    const reactionExcursionsAtr: number[] = [];
    let lastTest: number | null = null;
    let lastReactionType: SRReactionType = 'Untested';

    let rollingRole: 'support' | 'resistance' = originalKind;
    let flippedAtTime: number | null = null;
    let postFlipRetests = 0;
    let consecutiveOutside = 0;

    for (let i = 0; i < closedCandles.length; i++) {
      const c = closedCandles[i];
      if (c.time < confirmationTime) continue;
      const range = Math.max(1e-8, c.high - c.low);
      const body = Math.abs(c.close - c.open);
      const bodyRatio = body / range;
      const relVol = relVolByIdx[i] ?? 1;

      const overlaps = c.low <= upper && c.high >= lower;
      if (overlaps) {
        touches++;
        lastTest = c.time;
        touchTimes.push(c.time);
        touchVolRatios.push(relVol);
        const bodyInside = Math.max(c.open, c.close) >= lower && Math.min(c.open, c.close) <= upper;
        if (bodyInside) bodyTouches++;
        else wickTouches++;

        if (rollingRole === 'support') {
          const sweptBelowAndReclaimed = c.low < lower - safeAtr * 0.05 && c.close > lower;
          const strongBreakBelow =
            c.close < lower - safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1);

          if (sweptBelowAndReclaimed) {
            sweeps++;
            rejections++;
            sweepTimes.push(c.time);
            rejectionTimes.push(c.time);
            lastReactionType = 'Sweep & Reclaim';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
            const closeDisp = Math.max(0, c.close - lower) / safeAtr;
            if (closeDisp > 0) reactionExcursionsAtr.push(closeDisp);
          } else if (c.close > upper) {
            rejections++;
            rejectionTimes.push(c.time);
            const lowerWick = Math.min(c.open, c.close) - c.low;
            if (lowerWick < body * 1.1 && flippedAtTime === null) absorptionCount++;
            lastReactionType =
              flippedAtTime !== null
                ? 'Flip Retest'
                : lowerWick >= body * 1.1
                  ? 'Pin Rejection'
                  : 'Absorption';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
            const closeDisp = Math.max(0, c.close - upper) / safeAtr;
            if (closeDisp > 0) reactionExcursionsAtr.push(closeDisp);
          } else if (strongBreakBelow) {
            breakouts++;
            breakoutTimes.push(c.time);
            rollingRole = 'resistance';
            flippedAtTime = c.time;
            lastReactionType = 'Impulsive Break';
            consecutiveOutside = 0;
          } else if (c.close < lower) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        } else {
          const sweptAboveAndReclaimed = c.high > upper + safeAtr * 0.05 && c.close < upper;
          const strongBreakAbove =
            c.close > upper + safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1);

          if (sweptAboveAndReclaimed) {
            sweeps++;
            rejections++;
            sweepTimes.push(c.time);
            rejectionTimes.push(c.time);
            lastReactionType = 'Sweep & Reclaim';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
            const closeDisp = Math.max(0, upper - c.close) / safeAtr;
            if (closeDisp > 0) reactionExcursionsAtr.push(closeDisp);
          } else if (c.close < lower) {
            rejections++;
            rejectionTimes.push(c.time);
            const upperWick = c.high - Math.max(c.open, c.close);
            if (upperWick < body * 1.1 && flippedAtTime === null) absorptionCount++;
            lastReactionType =
              flippedAtTime !== null
                ? 'Flip Retest'
                : upperWick >= body * 1.1
                  ? 'Pin Rejection'
                  : 'Absorption';
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
            const closeDisp = Math.max(0, lower - c.close) / safeAtr;
            if (closeDisp > 0) reactionExcursionsAtr.push(closeDisp);
          } else if (strongBreakAbove) {
            breakouts++;
            breakoutTimes.push(c.time);
            rollingRole = 'support';
            flippedAtTime = c.time;
            lastReactionType = 'Impulsive Break';
            consecutiveOutside = 0;
          } else if (c.close > upper) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        }
      } else {
        if (rollingRole === 'support' && c.close < lower - safeAtr * 0.22 && c.open >= lower) {
          breakouts++;
          breakoutTimes.push(c.time);
          rollingRole = 'resistance';
          flippedAtTime = c.time;
          lastReactionType = 'Impulsive Break';
          consecutiveOutside = 0;
        } else if (rollingRole === 'resistance' && c.close > upper + safeAtr * 0.22 && c.open <= upper) {
          breakouts++;
          breakoutTimes.push(c.time);
          rollingRole = 'support';
          flippedAtTime = c.time;
          lastReactionType = 'Impulsive Break';
          consecutiveOutside = 0;
        }
      }
    }

    const kind: 'support' | 'resistance' =
      (closedCandles[closedCandles.length - 1]?.close ?? currentPrice) >= midpoint
        ? 'support'
        : 'resistance';
    const proximal = kind === 'support' ? upper : lower;
    const distal = kind === 'support' ? lower : upper;
    const invalidationPrice =
      kind === 'support' ? distal - safeAtr * 0.25 : distal + safeAtr * 0.25;

    const isFlip = flippedAtTime !== null && rollingRole !== originalKind;
    const flipDirection = isFlip
      ? originalKind === 'support'
        ? 'S_TO_R'
        : 'R_TO_S'
      : null;

    const distAbs =
      currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
    const distancePercent = Number(((distAbs / safePrice) * 100).toFixed(3));
    const distanceAtr = Number((distAbs / safeAtr).toFixed(2));
    const lastClosed = closedCandles[closedCandles.length - 1];

    const holdRatePercent =
      rejections + breakouts > 0
        ? Math.round((rejections / (rejections + breakouts)) * 100)
        : 100;

    const isRepeatedlyBroken =
      (breakouts >= 4 && rejections === 0) ||
      (breakouts >= 3 && holdRatePercent < 35 && (!isFlip || postFlipRetests === 0));

    let status: AdvancedSRRoleStatus = 'Active';
    if (isRepeatedlyBroken) {
      status = 'Invalidated';
    } else if (lastClosed && lastClosed.low <= upper && lastClosed.high >= lower) {
      if (
        (kind === 'support' && lastClosed.low < lower && lastClosed.close > lower) ||
        (kind === 'resistance' && lastClosed.high > upper && lastClosed.close < upper)
      ) {
        status = 'Swept & Reclaimed';
      } else if (
        (kind === 'support' && lastClosed.close > upper) ||
        (kind === 'resistance' && lastClosed.close < lower)
      ) {
        status = 'Rejected';
      } else if (
        (kind === 'support' && lastClosed.close < lower - safeAtr * 0.2) ||
        (kind === 'resistance' && lastClosed.close > upper + safeAtr * 0.2)
      ) {
        status = 'Broken';
      } else {
        status = 'Touched';
      }
    } else if (isFlip && (postFlipRetests > 0 || distAbs <= nearTol)) {
      status = distAbs <= nearTol ? 'Retesting' : 'Flip Confirmed';
    } else if (distAbs <= nearTol) {
      status = 'Near';
    } else if (distAbs <= approachTol) {
      status = 'Approaching';
    }

    const isRealExchangeVol = volumeProfile.volumeQuality === 'real_exchange';
    const volumeBacked =
      isRealExchangeVol &&
      (uniqueSources.includes('Volume POC') ||
        uniqueSources.includes('High-Vol Node') ||
        uniqueSources.includes('Naked POC') ||
        uniqueSources.includes('Prior Day VA') ||
        (volumeProfile.poc > 0 && volumeProfile.poc >= lower && volumeProfile.poc <= upper));

    const matchingRound = roundNumbers.find((r) => r.price >= lower && r.price <= upper);
    if (matchingRound && !uniqueSources.includes('Round Number')) {
      uniqueSources.push('Round Number');
    }

    // Freshness & Liquidity Exhaustion Logic
    const freshness: SRZoneFreshness =
      touches === 0
        ? 'Fresh'
        : touches === 1
          ? '1st Retest'
          : touches <= 3
            ? 'Tested'
            : 'Exhausted';

    const freshnessBonus =
      freshness === 'Fresh' ? 6 : freshness === '1st Retest' ? 5 : freshness === 'Exhausted' ? -10 : 1;

    const avgReactionAtr =
      reactionExcursionsAtr.length > 0
        ? Number(
            (
              reactionExcursionsAtr.reduce((s, v) => s + v, 0) / reactionExcursionsAtr.length
            ).toFixed(2)
          )
        : 0;

    const relativeVolumeRatio =
      touchVolRatios.length > 0
        ? Number((touchVolRatios.reduce((s, v) => s + v, 0) / touchVolRatios.length).toFixed(2))
        : 1;
    const hasLiquiditySource =
      uniqueSources.includes('Liquidity Pool') ||
      uniqueSources.includes('PDH/PDL') ||
      uniqueSources.includes('PWH/PWL') ||
      uniqueSources.includes('PMH/PML') ||
      uniqueSources.includes('Session High/Low') ||
      uniqueSources.includes('Session H/L');
    const liquidityScore = Math.min(
      100,
      Math.round(
        (hasLiquiditySource ? 35 : 10) +
          Math.min(35, sweeps * 18) +
          (volumeBacked ? 18 : 0) +
          Math.max(0, Math.min(12, (relativeVolumeRatio - 1) * 18))
      )
    );

    const originAuthorityComp = Math.min(28, Math.round(totalWeight * 0.28));
    const htfConfluenceComp = Math.min(16, Math.max(0, uniqueTfs.length - 1) * 8);
    const reactionQualityComp = Math.min(16, rejections * 4 + (isFlip && postFlipRetests > 0 ? 6 : isFlip ? 3 : 0));
    const freshnessWeightComp = freshnessBonus;
    const volumeLiquidityComp = Math.min(
      16,
      (volumeBacked ? 6 : 0) + Math.min(6, sweeps * 3) + (relativeVolumeRatio >= 1.25 ? 4 : 0)
    );
    const sourceSynergyComp = Math.min(14, uniqueSources.length * 3.5);
    const penaltyComp =
      Math.max(0, breakouts - 1) * 7 + (rejections + breakouts >= 2 && holdRatePercent < 50 ? 10 : 0);

    const rawStrength =
      originAuthorityComp +
      sourceSynergyComp +
      htfConfluenceComp +
      reactionQualityComp +
      freshnessWeightComp +
      volumeLiquidityComp -
      penaltyComp;

    const strengthScore = Math.max(20, Math.min(100, Math.round(rawStrength)));
    const tier: SRZoneTier =
      strengthScore >= 82 ? 'S' : strengthScore >= 68 ? 'A' : strengthScore >= 52 ? 'B' : 'C';

    const hasMajorAuthority = uniqueSources.some(
      (src) =>
        src === 'HTF 1M' ||
        src === 'HTF 1W' ||
        src === 'HTF 1D' ||
        src === 'HTF 4H' ||
        src === 'PWH/PWL' ||
        src === 'PMH/PML' ||
        src === 'PDH/PDL' ||
        src === 'Naked POC'
    );
    const zoneRole: SRZoneRole =
      hasMajorAuthority ||
      (strengthScore >= 72 && (uniqueSources.length >= 2 || rejections >= 2 || sweeps >= 1)) ||
      tier === 'S'
        ? 'major'
        : 'minor';

    const scoreComponents: SRZoneScoreComponents = {
      originAuthority: originAuthorityComp + Math.round(sourceSynergyComp),
      htfConfluence: htfConfluenceComp,
      reactionQuality: reactionQualityComp,
      freshnessWeight: freshnessWeightComp,
      volumeLiquidity: volumeLiquidityComp,
      penalty: -penaltyComp,
    };

    const priorityOrder: SRConfluenceSource[] = [
      'HTF 1M',
      'HTF 1W',
      'HTF 1D',
      'HTF 4H',
      'Naked POC',
      'Volume POC',
      'PMH/PML',
      'PWH/PWL',
      'PDH/PDL',
      'Order Block',
      'Supply/Demand',
      'FVG Imbalance',
      'HTF 1H',
      'Golden Pocket',
      'Prior Day VA',
      'Liquidity Pool',
      'High-Vol Node',
      'Session High/Low',
      'AVWAP',
      'Pivot',
      'Daily/Weekly Open',
      'Round Number',
      'Session H/L',
      'LTF Swing',
    ];
    uniqueSources.sort((a, b) => priorityOrder.indexOf(a) - priorityOrder.indexOf(b));

    const isSessionLeadLabel = (lbl: string) =>
      /^(Asian|London|New York)\s+(High|Low)$/i.test(lbl.trim());
    const preferredLead =
      group.find((g) => g.source !== 'LTF Swing' && !isSessionLeadLabel(g.label)) ??
      group.find((g) => g.source !== 'LTF Swing') ??
      group[0];
    const sessionLead = group.find((g) => isSessionLeadLabel(g.label));
    const leadCandidate = sessionLead && preferredLead.source === 'LTF Swing' ? sessionLead : preferredLead;
    const baseName = isFlip
      ? `${flipDirection === 'R_TO_S' ? 'R→S Flip' : 'S→R Flip'} · ${leadCandidate.label}`
      : leadCandidate.label;

    const priceUnit = Math.pow(10, Math.floor(Math.log10(Math.max(1e-6, safePrice))) - 3);
    const stableStep = Math.max(1e-5, priceUnit * 5);
    const stableBucket = Math.round(midpoint / stableStep);

    zones.push({
      id: `${symbol}:${timeframe}:advsr:${kind}:${stableBucket}:${Math.abs(Math.round(midpoint * 100)) % 100000}`,
      symbol,
      timeframe,
      kind,
      originalKind,
      zoneRole,
      isFlip,
      flipDirection,
      flippedAtTime,
      label: uniqueSources.length > 1 ? `${baseName} (+${uniqueSources.length - 1})` : baseName,
      upper,
      lower,
      midpoint,
      proximal,
      distal,
      invalidationPrice,
      strengthScore,
      tier,
      freshness,
      avgReactionAtr,
      holdRatePercent,
      lastReactionType,
      volumeBacked,
      volumeQuality: vpQuality,
      relativeVolumeRatio,
      liquidityScore,
      touchMethodSummary: {
        wickTouches,
        bodyTouches,
        absorptionCount,
      },
      scoreComponents,
      mtfCount: uniqueTfs.length,
      timeframes: uniqueTfs,
      confluenceSources: uniqueSources,
      touches,
      rejections,
      breakouts,
      sweeps,
      touchTimes: touchTimes.slice(-20),
      rejectionTimes: rejectionTimes.slice(-20),
      breakoutTimes: breakoutTimes.slice(-10),
      sweepTimes: sweepTimes.slice(-10),
      firstDetection,
      confirmationTime,
      invalidationTime: isRepeatedlyBroken
        ? (breakoutTimes[breakoutTimes.length - 1] ?? lastTest ?? null)
        : null,
      lastTest,
      distancePercent,
      distanceAtr,
      status,
    });
  }

  // Prefer higher quality & active zones with strict [lower, upper] interval non-overlap and midpoint separation
  zones.sort(
    (a, b) =>
      (b.status === 'Invalidated' ? 0 : 1) - (a.status === 'Invalidated' ? 0 : 1) ||
      (b.isFlip ? 1 : 0) - (a.isFlip ? 1 : 0) ||
      b.strengthScore - a.strengthScore ||
      a.distanceAtr - b.distanceAtr
  );
  const separatedZones: AdvancedSRZone[] = [];
  const minAnyDist = Math.max(safePrice * 0.0015, safeAtr * 0.85);
  const minSameKindDist = Math.max(safePrice * 0.0022, safeAtr * 1.15);
  const minEdgeGap = Math.max(safePrice * 0.0003, safeAtr * 0.12);
  const usedSessionBaseAnchors = new Set<string>();
  const extractSessionAnchor = (label: string): string | null => {
    const m = label.match(/(Asian|London|New York)\s+(High|Low)/i);
    return m ? `${m[1].toLowerCase()}:${m[2].toLowerCase()}` : null;
  };
  for (const z of zones) {
    const tooClose = separatedZones.some((kept) => {
      const intervalsOverlap = !(z.lower > kept.upper + minEdgeGap || z.upper < kept.lower - minEdgeGap);
      if (intervalsOverlap) return true;
      const dist = Math.abs(kept.midpoint - z.midpoint);
      if (dist < minAnyDist) return true;
      if (kept.kind === z.kind && !kept.isFlip && !z.isFlip && dist < minSameKindDist) return true;
      return false;
    });
    if (tooClose) continue;
    const sessKey = extractSessionAnchor(z.label);
    if (sessKey && usedSessionBaseAnchors.has(sessKey)) {
      continue;
    }
    if (sessKey) usedSessionBaseAnchors.add(sessKey);
    separatedZones.push(z);
  }

  // Balance top clear Supports below price and top clear Resistances above price
  const scoreRank = (z: AdvancedSRZone) =>
    z.strengthScore + (z.isFlip ? 10 : 0) + (z.distanceAtr <= 4 ? 8 : 0) - Math.min(18, z.distanceAtr * 1.2);

  const balancedSupports = separatedZones
    .filter((z) => z.kind === 'support' && z.status !== 'Invalidated')
    .sort((a, b) => scoreRank(b) - scoreRank(a))
    .slice(0, 7);
  const balancedResistances = separatedZones
    .filter((z) => z.kind === 'resistance' && z.status !== 'Invalidated')
    .sort((a, b) => scoreRank(b) - scoreRank(a))
    .slice(0, 7);

  const selectedIds = new Set<string>();
  const dedupedZones: AdvancedSRZone[] = [];
  for (const z of [...balancedSupports, ...balancedResistances]) {
    if (!selectedIds.has(z.id)) {
      selectedIds.add(z.id);
      dedupedZones.push(z);
    }
  }

  dedupedZones.sort((a, b) => b.midpoint - a.midpoint);

  const activeSupports = dedupedZones
    .filter((z) => z.kind === 'support' && z.status !== 'Invalidated')
    .sort((a, b) => b.midpoint - a.midpoint);
  const activeResistances = dedupedZones
    .filter((z) => z.kind === 'resistance' && z.status !== 'Invalidated')
    .sort((a, b) => a.midpoint - b.midpoint);

  const nearestSupport = activeSupports[0] ?? null;
  const nearestResistance = activeResistances[0] ?? null;

  const roomToSupportPercent = nearestSupport
    ? Number((((currentPrice - nearestSupport.upper) / safePrice) * 100).toFixed(3))
    : null;
  const roomToResistancePercent = nearestResistance
    ? Number((((nearestResistance.lower - currentPrice) / safePrice) * 100).toFixed(3))
    : null;

  const rrRoomRatio =
    roomToResistancePercent !== null &&
    roomToSupportPercent !== null &&
    roomToSupportPercent > 0.02
      ? Number((roomToResistancePercent / roomToSupportPercent).toFixed(2))
      : null;

  let marketPosition: AdvancedSRReport['marketPosition'] = 'Mid-Range Equilibrium';
  if (
    nearestSupport &&
    (nearestSupport.status === 'Retesting' ||
      nearestSupport.status === 'Swept & Reclaimed' ||
      (nearestSupport.isFlip && nearestSupport.distanceAtr <= 0.7))
  ) {
    marketPosition = 'Breakout Retest';
  } else if (
    nearestResistance &&
    (nearestResistance.status === 'Retesting' ||
      nearestResistance.status === 'Swept & Reclaimed' ||
      (nearestResistance.isFlip && nearestResistance.distanceAtr <= 0.7))
  ) {
    marketPosition = 'Breakout Retest';
  } else if (nearestSupport && nearestSupport.distanceAtr <= 0.65) {
    marketPosition = 'Testing Support';
  } else if (nearestResistance && nearestResistance.distanceAtr <= 0.65) {
    marketPosition = 'Testing Resistance';
  } else if (
    roomToResistancePercent !== null &&
    roomToSupportPercent !== null &&
    roomToResistancePercent < roomToSupportPercent * 0.65
  ) {
    marketPosition = 'Upper Range';
  } else if (
    roomToResistancePercent !== null &&
    roomToSupportPercent !== null &&
    roomToSupportPercent < roomToResistancePercent * 0.65
  ) {
    marketPosition = 'Lower Range';
  }

  const laneTimeframes: Timeframe[] = getAdaptiveMtfLaneTimeframes(
    timeframe,
    smartAlertConfig?.timeframes
  );
  const mtfLanes: MtfSRLane[] = laneTimeframes.map((tf) => {
    const snap = mtfSnapshots.find((m) => m.timeframe === tf)?.snapshot ?? null;
    const closedSnapCandles = snap ? snap.candles.filter((c) => c.isClosed) : [];
    if (!snap || closedSnapCandles.length === 0) {
      return {
        timeframe: tf,
        available: false,
        trend: 'consolidation',
        nearestSupport: null,
        nearestResistance: null,
        supportStrength: null,
        resistanceStrength: null,
        gapPercent: null,
      };
    }
    const lastClosedHtfTime = closedSnapCandles[closedSnapCandles.length - 1].time;
    const htfRefPrice = closedSnapCandles[closedSnapCandles.length - 1].close;
    const causalConfirmedSr = snap.supportResistance.filter(
      (s) => (s.confirmationTime ?? s.firstDetection ?? 0) <= lastClosedHtfTime
    );
    const sup = causalConfirmedSr
      .filter((s) => s.kind === 'support' && s.midpoint <= htfRefPrice * 1.002)
      .sort((a, b) => b.midpoint - a.midpoint)[0];
    const res = causalConfirmedSr
      .filter((s) => s.kind === 'resistance' && s.midpoint >= htfRefPrice * 0.998)
      .sort((a, b) => a.midpoint - b.midpoint)[0];
    const gapPercent =
      sup && res
        ? Number((((res.midpoint - sup.midpoint) / safePrice) * 100).toFixed(2))
        : null;
    const confirmedHtfBreaks = snap.marketStructure.breaks.filter(
      (b) => b.confirmationStatus === 'confirmed' && (b.confirmationTime ?? b.breakTime) <= lastClosedHtfTime
    );
    const lastConfirmedHtfBreak =
      confirmedHtfBreaks.length > 0 ? confirmedHtfBreaks[confirmedHtfBreaks.length - 1] : null;
    const htfTrend: MtfSRLane['trend'] =
      snap.candles.length === closedSnapCandles.length
        ? snap.marketStructure.trend
        : lastConfirmedHtfBreak
          ? lastConfirmedHtfBreak.direction
          : 'consolidation';
    return {
      timeframe: tf,
      available: true,
      trend: htfTrend,
      nearestSupport: sup ? sup.midpoint : null,
      nearestResistance: res ? res.midpoint : null,
      supportStrength: sup ? sup.strengthScore : null,
      resistanceStrength: res ? res.strengthScore : null,
      gapPercent,
    };
  });

  const resolvedDailyCandles = (
    backtestDailyCandles && backtestDailyCandles.length > 0
      ? backtestDailyCandles
      : dailyCandles.length > 0
        ? dailyCandles
        : timeframe === '1D'
          ? candles
          : mtfSnapshots.find((m) => m.timeframe === '1D')?.snapshot?.candles ?? []
  ).filter((c) => c.isClosed);

  const causalBacktestCandles =
    backtestCandles && backtestCandles.length > candles.length ? backtestCandles : candles;

  const causalBacktestMtf = (
    backtestMtfCandles && backtestMtfCandles.length > 0
      ? backtestMtfCandles
      : mtfSnapshots
          .filter((m) => m.snapshot && m.snapshot.candles.length > 0)
          .map((m) => ({
            timeframe: m.timeframe,
            candles: m.snapshot!.candles,
          }))
  ).map((m) => ({
    timeframe: m.timeframe,
    candles: m.candles.filter((c) => c.isClosed),
  }));

  const breakoutRetest = evaluateBreakoutRetestSystem({
    symbol,
    timeframe,
    candles,
    atr: safeAtr,
    currentPrice,
    zones: dedupedZones,
    trendlines: activeSnapshot.trendlines,
    marketStructure: activeSnapshot.marketStructure,
    candlestickPatterns: activeSnapshot.candlestickPatterns,
    mtfLanes,
    mtfCandles: causalBacktestMtf,
    config: smartAlertConfig,
  });

  const causalBacktest = includeCausalBacktest
    ? runCausalSRBacktest({
        symbol,
        timeframe,
        candles: causalBacktestCandles,
        dailyCandles: resolvedDailyCandles,
        mtfCandles: causalBacktestMtf,
        config: smartAlertConfig,
        maxRecords: 120,
      })
    : null;

  const alignedBreakoutRetestMarkers: BreakoutRetestMarker[] = (() => {
    if (!causalBacktest || causalBacktest.barsEvaluated <= 0) {
      return breakoutRetest.markers;
    }
    const merged: BreakoutRetestMarker[] = [
      ...causalBacktest.markers,
      ...breakoutRetest.markers.filter(
        (m) => m.kind.startsWith('tl_') || m.kind === 'approach'
      ),
    ];
    const rank = (k: BreakoutRetestMarker['kind']) => {
      switch (k) {
        case 'retest_confirmed':
        case 'bounce_confirmed':
          return 7;
        case 'tl_retest_confirmed':
          return 6;
        case 'breakout_confirmed':
          return 5;
        case 'tl_breakout':
          return 4;
        case 'retest_failed':
        case 'tl_retest_failed':
          return 3;
        case 'false_breakout_sweep':
          return 2;
        default:
          return 1;
      }
    };
    const byBarDir = new Map<string, BreakoutRetestMarker>();
    for (const mk of merged) {
      const key = `${mk.time}:${mk.direction}`;
      const prev = byBarDir.get(key);
      if (
        !prev ||
        rank(mk.kind) > rank(prev.kind) ||
        (rank(mk.kind) === rank(prev.kind) && mk.confluenceScore > prev.confluenceScore)
      ) {
        byBarDir.set(key, mk);
      }
    }
    return Array.from(byBarDir.values()).sort((a, b) => a.time - b.time);
  })();

  const majorZonesCount = dedupedZones.filter((z) => z.zoneRole === 'major').length;
  const minorZonesCount = dedupedZones.length - majorZonesCount;
  const totalZoneTouches = dedupedZones.reduce((s, z) => s + z.touches, 0);
  const totalZoneRejections = dedupedZones.reduce((s, z) => s + z.rejections, 0);
  const zoneReactionRate =
    totalZoneTouches > 0 ? Number(((totalZoneRejections / totalZoneTouches) * 100).toFixed(1)) : 0;

  return {
    symbol,
    timeframe,
    currentPrice,
    atr: safeAtr,
    marketPosition,
    nearestSupport,
    nearestResistance,
    roomToSupportPercent,
    roomToResistancePercent,
    rrRoomRatio,
    majorZonesCount,
    minorZonesCount,
    zoneReactionRate,
    zones: dedupedZones,
    volumeProfile,
    dynamicSeries,
    dynamicSummaries,
    pivots,
    roundNumbers,
    fibLevels,
    sessionLevels,
    dealingRange: activeSnapshot.dealingRange,
    mtfLanes,
    candles,
    trendlines: activeSnapshot.trendlines,
    liquidityPools: activeSnapshot.liquidityPools,
    orderBlocks: activeSnapshot.orderBlocks,
    supplyDemand: activeSnapshot.supplyDemand,
    fairValueGaps: activeSnapshot.fairValueGaps,
    sessionAnchors,
    marketStructure: activeSnapshot.marketStructure,
    breakoutRetestMarkers: alignedBreakoutRetestMarkers,
    trendlineConfluences: breakoutRetest.trendlineConfluences,
    smartSetups: breakoutRetest.setups,
    rejectedSetups:
      (causalBacktest?.rejectedSetups?.length ?? 0) > 0 || (breakoutRetest.rejectedSetups?.length ?? 0) > 0
        ? [...(breakoutRetest.rejectedSetups ?? []), ...(causalBacktest?.rejectedSetups ?? [])].slice(0, 40)
        : [],
    marketContext: breakoutRetest.marketContext,
    historicalSignals: causalBacktest ? causalBacktest.signals : [],
    historicalAccuracy: causalBacktest ? causalBacktest.accuracy : computeSRAccuracyStats([]),
    validationSummary: causalBacktest?.validationSummary ?? breakoutRetest.validationSummary,
    calibration: causalBacktest?.calibration ?? breakoutRetest.calibration,
    generatedAt: Date.now(),
  };
}
