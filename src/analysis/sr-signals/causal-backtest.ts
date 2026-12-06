import { TIMEFRAME_SECONDS, DEFAULT_SMART_ALERT_CONFIG, DEFAULT_TECHNICAL_SETTINGS } from '../../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  BreakoutRetestMarker,
  Candle,
  InstrumentSymbol,
  SRAccuracyStats,
  SRCalibrationSummary,
  SRConfluenceSource,
  SRRejectedSetup,
  SRSignalHistoryRecord,
  SRSignalSetupKind,
  SRSplitValidationReport,
  SRZoneFreshness,
  SRZoneTier,
  SignalDirection,
  SmartAlertConfig,
  SmartAlertTimeframeConfig,
  SmartTradeSetupAlert,
  TechnicalSettings,
  Timeframe,
} from '../../shared/types/index.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstCandles,
  isStrictAPlusSRSetup,
} from './history.ts';
import {
  computeCausalRegimeSeriesSafe,
  computeCausalStructureTrendSeries,
  computeNetRiskReward,
  isCostRatioAcceptable,
  isRegimeCompatibleForSR,
} from './edge-filters.ts';
import {
  classifyHtfAlignment,
  classifyTradingSessionBucket,
  computeOrthogonalSRScoreBreakdown,
  formatSRSetupKindLabel,
  resolveBounceRejectionKind,
} from './scoring.ts';
import {
  attachFdrToBreakdownRows,
  computeSRCalibrationSummary,
  validateCausalSRSplits,
} from './validation.ts';

export interface CausalSRBacktestInput {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  candles: Candle[];
  dailyCandles?: Candle[];
  mtfCandles?: Array<{ timeframe: Timeframe; candles: Candle[] }>;
  settings?: TechnicalSettings;
  config?: SmartAlertConfig;
  aPlusOnly?: boolean;
  maxRecords?: number;
}

export interface CausalSRBacktestResult {
  signals: SRSignalHistoryRecord[];
  strictAPlusSignals: SRSignalHistoryRecord[];
  markers: BreakoutRetestMarker[];
  rejectedSetups?: SRRejectedSetup[];
  accuracy: SRAccuracyStats;
  strictAPlusAccuracy: SRAccuracyStats;
  validationSummary?: SRSplitValidationReport;
  calibration?: SRCalibrationSummary;
  barsEvaluated: number;
  warmupBars: number;
}

interface RawCausalCandidate {
  price: number;
  upper?: number;
  lower?: number;
  time: number;
  timeframe: Timeframe;
  source: SRConfluenceSource;
  originFamily?: string;
  label: string;
  weight: number;
}

interface PrecomputedCausalSwing {
  price: number;
  candleTime: number;
  confirmTime: number;
  kind: 'high' | 'low';
  scope: 'external' | 'internal';
}

function roundPrice(value: number, referencePrice: number): number {
  if (!Number.isFinite(value)) return referencePrice;
  const abs = Math.abs(referencePrice);
  const decimals = abs >= 1000 ? 2 : abs >= 10 ? 2 : 4;
  return Number(value.toFixed(decimals));
}

function getUtcDayKey(epochSec: number): string {
  return new Date(epochSec * 1000).toISOString().slice(0, 10);
}

function getUtcWeekStartSec(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  const diffToMon = (d.getUTCDay() + 6) % 7;
  return Math.floor(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - diffToMon) / 1000
  );
}

function getUtcMonthStartSec(epochSec: number): number {
  const d = new Date(epochSec * 1000);
  return Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000);
}

/**
 * Strictly causal swing detector:
 * A swing at index `i` is confirmed at `i + confirmRight` checking ONLY
 * `[i - left .. i - 1]` and `[i + 1 .. i + confirmRight]`, so future bars
 * after `i + confirmRight` can never retroactively alter or erase the swing.
 */
function precomputeCausalSwings(
  candles: Candle[],
  leftExt: number,
  confirmRight: number
): PrecomputedCausalSwing[] {
  const out: PrecomputedCausalSwing[] = [];
  if (candles.length < leftExt + confirmRight + 2) return out;

  const scan = (left: number, right: number, scope: 'external' | 'internal') => {
    for (let i = left; i < candles.length - right; i++) {
      const cand = candles[i];
      let isHigh = true;
      let isLow = true;
      for (let j = i - left; j < i; j++) {
        if (candles[j].high >= cand.high) isHigh = false;
        if (candles[j].low <= cand.low) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (!isHigh && !isLow) continue;
      for (let j = i + 1; j <= i + right; j++) {
        if (candles[j].high > cand.high) isHigh = false;
        if (candles[j].low < cand.low) isLow = false;
        if (!isHigh && !isLow) break;
      }
      if (!isHigh && !isLow) continue;
      const confirmTime = candles[i + right].time;
      if (isHigh) {
        out.push({
          price: cand.high,
          candleTime: cand.time,
          confirmTime,
          kind: 'high',
          scope,
        });
      }
      if (isLow) {
        out.push({
          price: cand.low,
          candleTime: cand.time,
          confirmTime,
          kind: 'low',
          scope,
        });
      }
    }
  };

  scan(leftExt, confirmRight, 'external');
  const intLeft = Math.max(2, Math.floor(leftExt / 2));
  if (intLeft < leftExt) {
    scan(intLeft, Math.max(1, Math.min(confirmRight, intLeft)), 'internal');
  }
  return out.sort((a, b) => a.confirmTime - b.confirmTime);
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

function getAdaptiveCausalLanes(
  tf: Timeframe,
  customCfg?: SmartAlertTimeframeConfig
): Timeframe[] {
  if (customCfg) {
    const customList = [
      customCfg.setupTf,
      customCfg.htfBias,
      customCfg.htfMajor,
      customCfg.confirmTf,
      customCfg.refineTf,
    ].filter((x): x is Timeframe => Boolean(x));
    if (customList.length >= 2) {
      return Array.from(new Set([tf, ...customList]));
    }
  }
  if (tf === '1m' || tf === '3m' || tf === '5m') return ['1m', '5m', '15m', '1H', '4H'];
  if (tf === '15m' || tf === '30m' || tf === '1H' || tf === '2H') return ['15m', '1H', '4H', '1D'];
  if (tf === '4H' || tf === '6H' || tf === '12H' || tf === '1D') return ['1H', '4H', '1D', '1W'];
  return ['4H', '1D', '1W', '1M'];
}

function laneWeight(tf: Timeframe): number {
  if (tf === '1M') return 3.5;
  if (tf === '1W') return 3;
  if (tf === '1D') return 2.5;
  if (tf === '4H') return 2;
  if (tf === '1H') return 1.25;
  return 0.75;
}

function htfSourceForTf(tf: Timeframe): SRConfluenceSource | null {
  if (tf === '1H') return 'HTF 1H';
  if (tf === '4H') return 'HTF 4H';
  if (tf === '1D') return 'HTF 1D';
  if (tf === '1W') return 'HTF 1W';
  if (tf === '1M') return 'HTF 1M';
  return null;
}

function roundStepForInstrument(
  symbol: InstrumentSymbol,
  price: number,
  timeframe: Timeframe
): number {
  const isScalp = timeframe === '1m' || timeframe === '3m' || timeframe === '5m';
  const isIntraday = timeframe === '15m' || timeframe === '30m' || timeframe === '1H' || timeframe === '2H';
  switch (symbol) {
    case 'XAUUSD':
      if (isScalp) return price > 2000 ? 10 : 5;
      if (isIntraday) return price > 2000 ? 25 : 20;
      return 50;
    case 'XAGUSD':
      if (isScalp) return 0.5;
      if (isIntraday) return 1;
      return 2;
    case 'BTCUSDT':
      if (isScalp) return price > 50000 ? 500 : 250;
      if (isIntraday) return price > 50000 ? 1000 : 500;
      return price > 50000 ? 2500 : 1000;
    case 'ETHUSDT':
      if (isScalp) return price > 2000 ? 25 : 20;
      if (isIntraday) return price > 2000 ? 50 : 25;
      return price > 2000 ? 100 : 50;
    default:
      return Math.max(1, Number((price * (isScalp ? 0.005 : 0.01)).toPrecision(1)));
  }
}

function computeCausalProfileSlice(
  windowCandles: Candle[],
  binCount = 32
): { poc: number; vah: number; val: number; hvnLevels: number[] } {
  if (windowCandles.length === 0) return { poc: 0, vah: 0, val: 0, hvnLevels: [] };
  let minLow = Infinity;
  let maxHigh = -Infinity;
  for (const c of windowCandles) {
    if (c.low < minLow) minLow = c.low;
    if (c.high > maxHigh) maxHigh = c.high;
  }
  if (!Number.isFinite(minLow) || !Number.isFinite(maxHigh) || maxHigh <= minLow) {
    const p = windowCandles[windowCandles.length - 1]?.close ?? 0;
    return { poc: p, vah: p, val: p, hvnLevels: [] };
  }
  const step = (maxHigh - minLow) / binCount;
  const vols = new Float64Array(binCount);
  let totalVol = 0;

  for (const c of windowCandles) {
    const rawVol = c.volume > 0 ? c.volume : Math.max(1, (c.high - c.low) * 100);
    const bodyLow = Math.min(c.open, c.close);
    const bodyHigh = Math.max(c.open, c.close);
    const bStart = Math.max(0, Math.min(binCount - 1, Math.floor((bodyLow - minLow) / step)));
    const bEnd = Math.max(0, Math.min(binCount - 1, Math.floor((bodyHigh - minLow) / step)));
    const wStart = Math.max(0, Math.min(binCount - 1, Math.floor((c.low - minLow) / step)));
    const wEnd = Math.max(0, Math.min(binCount - 1, Math.floor((c.high - minLow) / step)));
    const bodySlice = (rawVol * 0.7) / Math.max(1, bEnd - bStart + 1);
    const wickSlice = (rawVol * 0.3) / Math.max(1, wEnd - wStart + 1);
    for (let b = wStart; b <= wEnd; b++) vols[b] += wickSlice;
    for (let b = bStart; b <= bEnd; b++) vols[b] += bodySlice;
    totalVol += rawVol;
  }

  let pocIdx = 0;
  for (let i = 1; i < binCount; i++) {
    if (vols[i] > vols[pocIdx]) pocIdx = i;
  }
  const targetArea = totalVol * 0.7;
  let area = vols[pocIdx];
  let lo = pocIdx;
  let hi = pocIdx;
  while (area < targetArea && (lo > 0 || hi < binCount - 1)) {
    const pv = lo > 0 ? vols[lo - 1] : -1;
    const nv = hi < binCount - 1 ? vols[hi + 1] : -1;
    if (nv >= pv && hi < binCount - 1) {
      hi++;
      area += vols[hi];
    } else if (lo > 0) {
      lo--;
      area += vols[lo];
    } else {
      break;
    }
  }

  const avgBin = totalVol / binCount;
  const hvnLevels: number[] = [];
  for (let i = 1; i < binCount - 1; i++) {
    if (i === pocIdx) continue;
    if (vols[i] >= avgBin * 1.35 && vols[i] >= vols[i - 1] && vols[i] >= vols[i + 1]) {
      hvnLevels.push(minLow + (i + 0.5) * step);
    }
  }

  return {
    poc: minLow + (pocIdx + 0.5) * step,
    vah: minLow + (hi + 1) * step,
    val: minLow + lo * step,
    hvnLevels,
  };
}

interface CompletedDaySummary {
  dayKey: string;
  startSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  poc: number;
  vah: number;
  val: number;
}

function buildCausalSRZonesAtBar(params: {
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  closedCandles: Candle[];
  barIdx: number;
  atr: number;
  activeSwings: PrecomputedCausalSwing[];
  htfSwings: Array<{ timeframe: Timeframe; tfSec: number; swings: PrecomputedCausalSwing[] }>;
  completedDays: CompletedDaySummary[];
  currentDayOpen: number | null;
  currentDayOpenTime: number | null;
  currentWeekOpen: number | null;
  currentWeekOpenTime: number | null;
}): AdvancedSRZone[] {
  const {
    symbol,
    timeframe,
    closedCandles,
    barIdx,
    atr,
    activeSwings,
    htfSwings,
    completedDays,
    currentDayOpen,
    currentDayOpenTime,
    currentWeekOpen,
    currentWeekOpenTime,
  } = params;

  const currentBar = closedCandles[barIdx];
  const currentPrice = currentBar.close;
  const currentTime = currentBar.time;
  const safePrice = Math.max(1e-8, currentPrice);
  const safeAtr = Math.max(safePrice * 0.0005, atr);
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;
  const firstTime = closedCandles[0].time;

  const candidates: RawCausalCandidate[] = [];

  // 1. Causal confirmed active-TF swings up to currentTime
  for (let i = activeSwings.length - 1; i >= 0; i--) {
    const sw = activeSwings[i];
    if (sw.confirmTime > currentTime) continue;
    candidates.push({
      price: sw.price,
      time: sw.candleTime,
      timeframe,
      source: 'LTF Swing',
      originFamily: 'swing',
      label: sw.scope === 'external' ? 'Major Swing' : 'Swing',
      weight: sw.scope === 'external' ? 24 : 13,
    });
    if (candidates.length >= 36) break;
  }

  // 2. Causal confirmed HTF swings whose confirming candle closed <= currentTime + barSec
  for (const htf of htfSwings) {
    if (htf.timeframe === timeframe) continue;
    const htfSource = htfSourceForTf(htf.timeframe) ?? 'LTF Swing';
    const w =
      htf.timeframe === '1D'
        ? 34
        : htf.timeframe === '4H'
          ? 28
          : htf.timeframe === '1H'
            ? 23
            : 15;
    let added = 0;
    for (let i = htf.swings.length - 1; i >= 0; i--) {
      const sw = htf.swings[i];
      if (sw.confirmTime + htf.tfSec > currentTime + barSec) continue;
      candidates.push({
        price: sw.price,
        time: Math.max(firstTime, sw.candleTime),
        timeframe: htf.timeframe,
        source: htfSource,
        originFamily: 'swing',
        label: `${htf.timeframe} ${sw.scope === 'external' ? 'Major Swing' : 'Swing'}`,
        weight: sw.scope === 'external' ? w : Math.round(w * 0.65),
      });
      added++;
      if (added >= 16) break;
    }
  }

  // Classify volume quality strictly over causal trailing window
  const vpLookback = barSec <= 300 ? 360 : 200;
  const vpStartIdx = Math.max(0, barIdx - vpLookback + 1);
  const vpWindow = closedCandles.slice(vpStartIdx, barIdx + 1);
  const vpStartTime = closedCandles[vpStartIdx].time;
  const realVolCount = vpWindow.filter((b) => Number.isFinite(b.volume) && b.volume > 0).length;
  const realVolRatio = vpWindow.length > 0 ? realVolCount / vpWindow.length : 0;
  const causalVolQuality: 'real_exchange' | 'tick_estimated' | 'synthetic_range' =
    realVolRatio < 0.25
      ? 'synthetic_range'
      : (symbol === 'BTCUSDT' || symbol === 'ETHUSDT') && realVolRatio >= 0.75
        ? 'real_exchange'
        : 'tick_estimated';
  const causalVpScale = causalVolQuality === 'real_exchange' ? 1 : causalVolQuality === 'tick_estimated' ? 0.35 : 0;

  // 3. Causal Completed Daily / Weekly / Monthly Anchors & Pivots (strictly BEFORE current UTC day)
  if (completedDays.length >= 1) {
    const prevDay = completedDays[completedDays.length - 1];
    candidates.push(
      { price: prevDay.high, time: prevDay.startSec, timeframe: '1D', source: 'PDH/PDL', originFamily: 'anchor:pdh', label: 'PDH', weight: 28 },
      { price: prevDay.low, time: prevDay.startSec, timeframe: '1D', source: 'PDH/PDL', originFamily: 'anchor:pdl', label: 'PDL', weight: 28 }
    );
    const pp = (prevDay.high + prevDay.low + prevDay.close) / 3;
    candidates.push(
      { price: pp, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', originFamily: 'pivot:pp', label: 'Daily Pivot', weight: 20 },
      { price: 2 * pp - prevDay.low, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', originFamily: 'pivot:r1', label: 'Pivot R1', weight: 18 },
      { price: 2 * pp - prevDay.high, time: prevDay.startSec, timeframe: '1D', source: 'Pivot', originFamily: 'pivot:s1', label: 'Pivot S1', weight: 18 }
    );

    if (causalVpScale > 0 && prevDay.poc > 0) {
      candidates.push(
        { price: prevDay.poc, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', originFamily: 'prior_period_poc', label: 'Prior Day POC', weight: Math.round(24 * causalVpScale) },
        { price: prevDay.vah, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', originFamily: 'prior_period_vah', label: 'Prior Day VAH', weight: Math.round(18 * causalVpScale) },
        { price: prevDay.val, time: prevDay.startSec, timeframe: '1D', source: 'Prior Day VA', originFamily: 'prior_period_val', label: 'Prior Day VAL', weight: Math.round(18 * causalVpScale) }
      );
    }

    // Causal Naked POCs: completed prior days whose POC was NEVER touched in subsequent bars up to barIdx
    if (causalVpScale > 0) {
      let npocCount = 0;
      for (let d = completedDays.length - 2; d >= 0 && npocCount < 3; d--) {
        const candDay = completedDays[d];
        if (!(candDay.poc > 0)) continue;
        const nextDayStart = completedDays[d + 1].startSec;
        let touched = false;
        for (let k = barIdx; k >= 0; k--) {
          const b = closedCandles[k];
          if (b.time < nextDayStart) break;
          if (b.low <= candDay.poc && b.high >= candDay.poc) {
            touched = true;
            break;
          }
        }
        if (!touched) {
          candidates.push({
            price: candDay.poc,
            time: candDay.startSec,
            timeframe: '1D',
            source: 'Naked POC',
            originFamily: 'prior_period_poc',
            label: 'Naked POC (nPOC)',
            weight: Math.round(30 * causalVpScale),
          });
          npocCount++;
        }
      }
    }

    const thisWeekStart = getUtcWeekStartSec(currentTime);
    const prevWeekStart = thisWeekStart - 7 * 86400;
    const prevWeekDays = completedDays.filter(
      (d) => d.startSec >= prevWeekStart && d.startSec < thisWeekStart
    );
    if (prevWeekDays.length > 0) {
      const pwh = Math.max(...prevWeekDays.map((d) => d.high));
      const pwl = Math.min(...prevWeekDays.map((d) => d.low));
      candidates.push(
        { price: pwh, time: prevWeekStart, timeframe: '1W', source: 'PWH/PWL', originFamily: 'anchor:pwh', label: 'PWH', weight: 32 },
        { price: pwl, time: prevWeekStart, timeframe: '1W', source: 'PWH/PWL', originFamily: 'anchor:pwl', label: 'PWL', weight: 32 }
      );
    }

    const thisMonthStart = getUtcMonthStartSec(currentTime);
    const dObj = new Date(currentTime * 1000);
    const prevMonthStart = Math.floor(Date.UTC(dObj.getUTCFullYear(), dObj.getUTCMonth() - 1, 1) / 1000);
    const prevMonthDays = completedDays.filter(
      (d) => d.startSec >= prevMonthStart && d.startSec < thisMonthStart
    );
    if (prevMonthDays.length > 0) {
      const pmh = Math.max(...prevMonthDays.map((d) => d.high));
      const pml = Math.min(...prevMonthDays.map((d) => d.low));
      candidates.push(
        { price: pmh, time: prevMonthStart, timeframe: '1M', source: 'PMH/PML', originFamily: 'anchor:pmh', label: 'PMH', weight: 34 },
        { price: pml, time: prevMonthStart, timeframe: '1M', source: 'PMH/PML', originFamily: 'anchor:pml', label: 'PML', weight: 34 }
      );
    }
  }

  if (currentDayOpen !== null && currentDayOpenTime !== null) {
    candidates.push({
      price: currentDayOpen,
      time: Math.max(firstTime, currentDayOpenTime),
      timeframe: '1D',
      source: 'Daily/Weekly Open',
      originFamily: 'anchor:daily_open',
      label: 'Daily Open',
      weight: 19,
    });
  }
  if (currentWeekOpen !== null && currentWeekOpenTime !== null) {
    candidates.push({
      price: currentWeekOpen,
      time: Math.max(firstTime, currentWeekOpenTime),
      timeframe: '1W',
      source: 'Daily/Weekly Open',
      originFamily: 'anchor:weekly_open',
      label: 'Weekly Open',
      weight: 21,
    });
  }

  // 4. Causal Rolling Volume Profile strictly up to barIdx (omitted on synthetic/zero volume)
  if (causalVpScale > 0) {
    const vp = computeCausalProfileSlice(vpWindow, 36);
    if (vp.poc > 0) {
      candidates.push({
        price: vp.poc,
        time: vpStartTime,
        timeframe,
        source: 'Volume POC',
        originFamily: 'volume_poc',
        label: 'Volume POC',
        weight: Math.round(28 * causalVpScale),
      });
    }
    for (const hvn of vp.hvnLevels) {
      candidates.push({
        price: hvn,
        time: vpStartTime,
        timeframe,
        source: 'High-Vol Node',
        originFamily: 'hvn',
        label: 'High-Vol Node',
        weight: Math.round(18 * causalVpScale),
      });
    }
  }

  // 5. Causal Round Numbers near currentPrice
  const stepSize = roundStepForInstrument(symbol, currentPrice, timeframe);
  const rnBase = Math.floor(currentPrice / stepSize) * stepSize;
  const rnPrices: number[] = [];
  for (let m = -2; m <= 3; m++) {
    const p = rnBase + m * stepSize;
    if (p > 0) rnPrices.push(p);
  }

  // Canonical origin deduplication BEFORE clustering
  const originPriceStep = Math.max(1e-6, safeAtr * 0.08);
  const canonicalByOrigin = new Map<string, RawCausalCandidate>();
  for (const cand of candidates) {
    const family = cand.originFamily ?? cand.source;
    const timeBucket = Math.floor(cand.time / Math.max(60, barSec));
    const priceBucket = Math.round(cand.price / originPriceStep);
    const key = `${family}:${cand.timeframe}:${timeBucket}:${priceBucket}`;
    const existing = canonicalByOrigin.get(key);
    if (!existing || cand.weight > existing.weight) {
      canonicalByOrigin.set(key, cand);
    }
  }
  const deduplicatedCandidates = Array.from(canonicalByOrigin.values());

  // Cluster candidates cleanly without look-ahead
  const clusterRadius = Math.max(safePrice * 0.001, safeAtr * 0.55);
  const sorted = [...deduplicatedCandidates].sort((a, b) => b.weight - a.weight || a.price - b.price);
  const clusters: Array<{ seedPrice: number; items: RawCausalCandidate[] }> = [];
  for (const cand of sorted) {
    let best: { seedPrice: number; items: RawCausalCandidate[] } | null = null;
    let bestDist = Infinity;
    for (const cl of clusters) {
      const d = Math.abs(cand.price - cl.seedPrice);
      if (d <= clusterRadius && d < bestDist) {
        bestDist = d;
        best = cl;
      }
    }
    if (best) best.items.push(cand);
    else clusters.push({ seedPrice: cand.price, items: [cand] });
  }

  const maxZoneThickness = Math.max(safePrice * 0.0045, safeAtr * 0.95);
  const halfZoneMin = Math.max(safePrice * 0.0005, safeAtr * 0.18);
  const zones: AdvancedSRZone[] = [];

  const traceStartIdx = Math.max(0, barIdx - 180);

  for (const cl of clusters) {
    const group = cl.items;
    const totalWeight = group.reduce((s, c) => s + c.weight, 0);
    const uniqueSources = Array.from(new Set(group.map((g) => g.source)));
    const uniqueTfs = Array.from(new Set(group.map((g) => g.timeframe)));
    if (group.length === 1 && totalWeight < 20) continue;

    const midpoint = group.reduce((s, g) => s + g.price * g.weight, 0) / Math.max(1, totalWeight);
    let lower = Math.min(...group.map((g) => g.lower ?? g.price), midpoint - halfZoneMin);
    let upper = Math.max(...group.map((g) => g.upper ?? g.price), midpoint + halfZoneMin);
    if (upper - lower > maxZoneThickness) {
      lower = midpoint - maxZoneThickness / 2;
      upper = midpoint + maxZoneThickness / 2;
    }

    const firstDetection = Math.min(...group.map((g) => g.time));
    let touches = 0;
    let rejections = 0;
    let breakouts = 0;
    let sweeps = 0;
    let postFlipRetests = 0;
    let flippedAtTime: number | null = null;
    let consecutiveOutside = 0;

    let origIdx = traceStartIdx;
    while (origIdx < barIdx && closedCandles[origIdx].time < firstDetection) origIdx++;
    const originalKind: 'support' | 'resistance' =
      (closedCandles[origIdx]?.close ?? currentPrice) >= midpoint ? 'support' : 'resistance';
    let rollingRole: 'support' | 'resistance' = originalKind;

    for (let k = origIdx; k <= barIdx; k++) {
      const c = closedCandles[k];
      const rng = Math.max(1e-8, c.high - c.low);
      const bodyRatio = Math.abs(c.close - c.open) / rng;
      const overlaps = c.low <= upper && c.high >= lower;
      if (overlaps) {
        touches++;
        if (rollingRole === 'support') {
          if (c.low < lower - safeAtr * 0.05 && c.close > lower) {
            sweeps++;
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper) {
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower - safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1)) {
            breakouts++;
            rollingRole = 'resistance';
            flippedAtTime = c.time;
            consecutiveOutside = 0;
          } else if (c.close < lower) {
            consecutiveOutside++;
          } else {
            consecutiveOutside = 0;
          }
        } else {
          if (c.high > upper + safeAtr * 0.05 && c.close < upper) {
            sweeps++;
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close < lower) {
            rejections++;
            consecutiveOutside = 0;
            if (flippedAtTime !== null) postFlipRetests++;
          } else if (c.close > upper + safeAtr * 0.22 && (bodyRatio >= 0.3 || consecutiveOutside >= 1)) {
            breakouts++;
            rollingRole = 'support';
            flippedAtTime = c.time;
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
          rollingRole = 'resistance';
          flippedAtTime = c.time;
          consecutiveOutside = 0;
        } else if (rollingRole === 'resistance' && c.close > upper + safeAtr * 0.22 && c.open <= upper) {
          breakouts++;
          rollingRole = 'support';
          flippedAtTime = c.time;
          consecutiveOutside = 0;
        }
      }
    }

    const kind: 'support' | 'resistance' = currentPrice >= midpoint ? 'support' : 'resistance';
    const isFlip = flippedAtTime !== null && kind === rollingRole && kind !== originalKind;
    const flipDirection = isFlip ? (originalKind === 'support' ? 'S_TO_R' : 'R_TO_S') : null;
    const holdRatePercent =
      rejections + breakouts > 0 ? Math.round((rejections / (rejections + breakouts)) * 100) : 100;
    const isRepeatedlyBroken =
      (breakouts >= 4 && rejections === 0) ||
      (breakouts >= 3 && holdRatePercent < 35 && (!isFlip || postFlipRetests === 0));
    if (isRepeatedlyBroken) continue;

    const volumeBacked =
      causalVolQuality === 'real_exchange' &&
      (uniqueSources.includes('Volume POC') ||
        uniqueSources.includes('High-Vol Node') ||
        uniqueSources.includes('Naked POC') ||
        uniqueSources.includes('Prior Day VA'));
    if (rnPrices.some((rp) => rp >= lower && rp <= upper) && !uniqueSources.includes('Round Number')) {
      uniqueSources.push('Round Number');
    }

    const freshness: SRZoneFreshness =
      touches === 0 ? 'Fresh' : touches === 1 ? '1st Retest' : touches <= 3 ? 'Tested' : 'Exhausted';
    const freshnessBonus =
      freshness === 'Fresh' ? 6 : freshness === '1st Retest' ? 5 : freshness === 'Exhausted' ? -10 : 1;

    const rawStrength =
      Math.min(28, totalWeight * 0.28) +
      Math.min(18, uniqueSources.length * 4.5) +
      Math.min(14, Math.max(0, uniqueTfs.length - 1) * 7) +
      Math.min(12, rejections * 4) +
      Math.min(10, sweeps * 5) +
      freshnessBonus +
      (isFlip && postFlipRetests > 0 ? 8 : isFlip ? 4 : 0) +
      (volumeBacked ? 6 : 0) -
      Math.max(0, breakouts - 1) * 7 -
      (rejections + breakouts >= 2 && holdRatePercent < 50 ? 10 : 0);

    const strengthScore = Math.max(20, Math.min(100, Math.round(rawStrength)));
    const tier: SRZoneTier =
      strengthScore >= 82 ? 'S' : strengthScore >= 68 ? 'A' : strengthScore >= 52 ? 'B' : 'C';
    const zoneRole: 'major' | 'minor' =
      tier === 'S' || tier === 'A' || uniqueTfs.length >= 2 || uniqueSources.length >= 3
        ? 'major'
        : 'minor';

    const distAbs =
      currentPrice > upper ? currentPrice - upper : currentPrice < lower ? lower - currentPrice : 0;
    const leadCandidate = group.find((g) => g.source !== 'LTF Swing') ?? group[0];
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
      proximal: kind === 'support' ? upper : lower,
      distal: kind === 'support' ? lower : upper,
      invalidationPrice: kind === 'support' ? lower - safeAtr * 0.25 : upper + safeAtr * 0.25,
      strengthScore,
      tier,
      freshness,
      avgReactionAtr: 0,
      holdRatePercent,
      lastReactionType: isFlip ? 'Flip Retest' : rejections > 0 ? 'Pin Rejection' : 'Untested',
      volumeBacked,
      volumeQuality: causalVolQuality,
      mtfCount: uniqueTfs.length,
      timeframes: uniqueTfs,
      confluenceSources: uniqueSources,
      touches,
      rejections,
      breakouts,
      sweeps,
      touchTimes: [],
      rejectionTimes: [],
      breakoutTimes: [],
      sweepTimes: [],
      firstDetection,
      lastTest: null,
      distancePercent: Number(((distAbs / safePrice) * 100).toFixed(3)),
      distanceAtr: Number((distAbs / safeAtr).toFixed(2)),
      status: isFlip ? 'Flip Confirmed' : 'Active',
    });
  }

  zones.sort(
    (a, b) =>
      (b.isFlip ? 1 : 0) - (a.isFlip ? 1 : 0) ||
      b.strengthScore - a.strengthScore ||
      a.distanceAtr - b.distanceAtr
  );

  const separated: AdvancedSRZone[] = [];
  const minAnyDist = Math.max(safePrice * 0.0015, safeAtr * 0.85);
  const minSameKindDist = Math.max(safePrice * 0.0022, safeAtr * 1.15);
  const minEdgeGap = Math.max(safePrice * 0.0003, safeAtr * 0.12);
  for (const z of zones) {
    const tooClose = separated.some((kept) => {
      const intervalsOverlap = !(z.lower > kept.upper + minEdgeGap || z.upper < kept.lower - minEdgeGap);
      if (intervalsOverlap) return true;
      const dist = Math.abs(kept.midpoint - z.midpoint);
      if (dist < minAnyDist) return true;
      if (kept.kind === z.kind && !kept.isFlip && !z.isFlip && dist < minSameKindDist) return true;
      return false;
    });
    if (!tooClose) separated.push(z);
  }

  const scoreRank = (z: AdvancedSRZone) =>
    z.strengthScore + (z.isFlip ? 10 : 0) + (z.distanceAtr <= 4 ? 8 : 0) - Math.min(18, z.distanceAtr * 1.2);
  const sups = separated.filter((z) => z.kind === 'support').sort((a, b) => scoreRank(b) - scoreRank(a)).slice(0, 7);
  const ress = separated.filter((z) => z.kind === 'resistance').sort((a, b) => scoreRank(b) - scoreRank(a)).slice(0, 7);
  const seen = new Set<string>();
  const out: AdvancedSRZone[] = [];
  for (const z of [...sups, ...ress]) {
    if (!seen.has(z.id)) {
      seen.add(z.id);
      out.push(z);
    }
  }
  return out.sort((a, b) => b.midpoint - a.midpoint);
}

function getCandleConviction(bar: Candle, direction: SignalDirection) {
  const isBuy = direction === 'BUY';
  const range = Math.max(1e-8, bar.high - bar.low);
  const bodyRatio = Math.abs(bar.close - bar.open) / range;
  const closeLocation = isBuy ? (bar.close - bar.low) / range : (bar.high - bar.close) / range;
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const rejRatio = (isBuy ? lowerWick : upperWick) / range;
  const isPinWithStrongClose =
    closeLocation >= 0.58 &&
    ((rejRatio >= 0.45 && closeLocation >= 0.65) || (rejRatio >= 0.36 && bodyRatio >= 0.16));
  const hasStrongConviction = closeLocation >= 0.58 && (bodyRatio >= 0.32 || isPinWithStrongClose);
  return { bodyRatio, closeLocation, hasStrongConviction };
}

function findCausalPaPattern(
  candles: Candle[],
  barIdx: number,
  direction: SignalDirection
): { label: string; scoreBoost: number } | null {
  const bar = candles[barIdx];
  if (!bar) return null;
  const range = Math.max(1e-8, bar.high - bar.low);
  const body = Math.abs(bar.close - bar.open);
  const bodyRatio = body / range;
  const upperWick = bar.high - Math.max(bar.open, bar.close);
  const lowerWick = Math.min(bar.open, bar.close) - bar.low;
  const prev = barIdx > 0 ? candles[barIdx - 1] : null;

  if (direction === 'BUY') {
    if (prev && prev.close < prev.open && bar.close > bar.open && bar.close >= prev.open && bar.open <= prev.close) {
      return { label: 'Bullish Engulfing Close', scoreBoost: 7 };
    }
    if (lowerWick / range >= 0.42 && bar.close >= bar.open - range * 0.1) {
      return { label: 'Bullish Pin Rejection', scoreBoost: 6 };
    }
    if (bar.close > bar.open && bodyRatio >= 0.65) {
      return { label: 'Bullish Displacement', scoreBoost: 5 };
    }
  } else {
    if (prev && prev.close > prev.open && bar.close < bar.open && bar.close <= prev.open && bar.open >= prev.close) {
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

function isLowEfficiencyChop(candles: Candle[], idx: number, volRatio: number | null): boolean {
  if (idx < 15) return false;
  const start = idx - 15;
  const netMove = Math.abs(candles[idx - 1].close - candles[start].close);
  let pathSum = 0;
  for (let k = start + 1; k <= idx - 1; k++) {
    pathSum += Math.abs(candles[k].close - candles[k - 1].close);
  }
  if (pathSum <= 1e-8) return false;
  return netMove / pathSum < 0.14 && volRatio !== null && volRatio < 1.05;
}

function computeCausalTargets(params: {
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
    ? Math.min(boundaryLow, retestWickExtreme) - safeAtr * 0.45
    : Math.max(boundaryHigh, retestWickExtreme) + safeAtr * 0.45;
  const risk = Math.max(safeAtr * 0.48, isBuy ? entryPrice - rawSl : rawSl - entryPrice);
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

  const distFromProximal = isBuy ? Math.max(0, entryPrice - boundaryHigh) : Math.max(0, boundaryLow - entryPrice);
  const isOverextended = distFromProximal > safeAtr * 1.9 || risk > safeAtr * 2.9;

  const nearestOpposingWall = zones
    .filter((z) =>
      isBuy
        ? z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower > entryPrice + safeAtr * 0.25
        : z.status !== 'Invalidated' && z.kind === 'support' && z.upper < entryPrice - safeAtr * 0.25
    )
    .sort((a, b) => (isBuy ? a.lower - b.lower : b.upper - a.upper))[0];

  const wallEdge = nearestOpposingWall ? (isBuy ? nearestOpposingWall.lower : nearestOpposingWall.upper) : null;
  const rawWallClearRR = wallEdge !== null ? Math.abs(wallEdge - entryPrice) / risk : null;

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
    tp1 = structuralTp1 ? (isBuy ? Math.min(structuralTp1, tp1Cap) : Math.max(structuralTp1, tp1Cap)) : minTp1;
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
    tp1 = structuralTp1 ? (isBuy ? Math.min(structuralTp1, tp1Cap) : Math.max(structuralTp1, tp1Cap)) : minTp1;
  }

  const rawRr1 = Math.abs(tp1 - entryPrice) / risk;
  const tp2CapRR = Math.max(3.5, rawRr1 + 0.75);
  const tp2Cap = isBuy ? entryPrice + risk * tp2CapRR : entryPrice - risk * tp2CapRR;
  const minTp2Raw = isBuy
    ? Math.max(tp1 + risk * 0.75, entryPrice + risk * Math.max(rawRr1 * 1.5, 2.2))
    : Math.min(tp1 - risk * 0.75, entryPrice - risk * Math.max(rawRr1 * 1.5, 2.2));
  const minTp2 = isBuy ? Math.min(minTp2Raw, tp2Cap) : Math.max(minTp2Raw, tp2Cap);

  const structuralTp2 = candidateTargets.find((p) => (isBuy ? p >= minTp2 : p <= minTp2));
  const tp2 = structuralTp2 ? (isBuy ? Math.min(structuralTp2, tp2Cap) : Math.max(structuralTp2, tp2Cap)) : minTp2;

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

  const obstructEdge = obstructingZone ? (isBuy ? obstructingZone.lower : obstructingZone.upper) : null;
  const clearRoomRR = obstructEdge !== null ? Number((Math.abs(obstructEdge - entryPrice) / risk).toFixed(2)) : null;

  return {
    entryZone: { lower: roundPrice(ezLower, referencePrice), upper: roundPrice(ezUpper, referencePrice) },
    entryPrice: roundPrice(entryPrice, referencePrice),
    stopLoss: roundPrice(stopLoss, referencePrice),
    tp1: roundPrice(tp1, referencePrice),
    tp2: roundPrice(tp2, referencePrice),
    riskRewardRatio: rr1,
    tp2RiskReward: rr2,
    clearRoomRR,
    obstructionWarning:
      obstructingZone && obstructEdge !== null && clearRoomRR !== null
        ? `${obstructingZone.label} (${obstructingZone.tier}-Tier) sits at ${roundPrice(obstructEdge, referencePrice)} (${clearRoomRR}:1 clear before TP1)`
        : null,
    blockedBeforeTp1,
    isOverextended,
  };
}

/**
 * 100% Strictly Causal Walk-Forward S&R-Only Backtest.
 * - Uses ONLY Support & Resistance zones (no trendlines, no future candles, no end-of-chart labels).
 * - At every bar `t`, zones, swings, anchors, volume profile, ATR, and MTF trend are computed strictly from bars `<= t`.
 * - Every confirmed BUY/SELL signal is graded forward against bars `[t+1 ..]` using conservative SL-first grading.
 */
export function runCausalSRBacktest(input: CausalSRBacktestInput): CausalSRBacktestResult {
  const {
    symbol,
    timeframe,
    candles,
    dailyCandles = [],
    mtfCandles = [],
    settings = DEFAULT_TECHNICAL_SETTINGS,
    maxRecords = 120,
  } = input;

  const config: SmartAlertConfig = {
    ...DEFAULT_SMART_ALERT_CONFIG,
    ...(input.config ?? {}),
    notifyStages: {
      ...DEFAULT_SMART_ALERT_CONFIG.notifyStages,
      ...(input.config?.notifyStages ?? {}),
    },
  };

  const closedCandles = candles.filter((c) => c.isClosed);
  if (closedCandles.length < 80) {
    const empty = computeSRAccuracyStats([]);
    return {
      signals: [],
      strictAPlusSignals: [],
      markers: [],
      accuracy: empty,
      strictAPlusAccuracy: empty,
      barsEvaluated: 0,
      warmupBars: closedCandles.length,
    };
  }

  // Fixed warmup index so prefix truncation never shifts bar evaluation boundaries
  const warmupBars = 70;
  const lastClosedIdx = closedCandles.length - 1;
  const barSec = TIMEFRAME_SECONDS[timeframe] ?? 900;

  const atrSeries = computeCausalAtrSeries(closedCandles, 14);
  const leftExt = Math.max(2, settings.swingSensitivity);
  const confirmRight = Math.max(1, settings.pivotConfirmationCandles);
  const activeSwings = precomputeCausalSwings(closedCandles, leftExt, confirmRight);
  const activeTrendSeries = computeCausalStructureTrendSeries(closedCandles, activeSwings);
  const regimeSeries = computeCausalRegimeSeriesSafe(closedCandles);

  const minNetRR = config.minNetRiskReward ?? 1.25;
  const laneTfs = getAdaptiveCausalLanes(timeframe, config.timeframes);
  const htfPrepared = mtfCandles
    .map((entry) => {
      const closed = entry.candles.filter((c) => c.isClosed);
      const swings = precomputeCausalSwings(closed, leftExt, confirmRight);
      return {
        timeframe: entry.timeframe,
        tfSec: TIMEFRAME_SECONDS[entry.timeframe] ?? 900,
        candles: closed,
        trendSeries: computeCausalStructureTrendSeries(closed, swings),
        swings,
      };
    })
    .filter((h) => h.candles.length >= 20);

  // Precompute UTC day summaries from dailyCandles or closedCandles (used ONLY once a day is strictly completed)
  const dayBuckets = new Map<string, Candle[]>();
  const sourceForDays = dailyCandles.length >= 5 ? dailyCandles.filter((c) => c.isClosed) : closedCandles;
  const usingDailyFeed = dailyCandles.length >= 5;
  for (const c of sourceForDays) {
    const dk = getUtcDayKey(c.time);
    const arr = dayBuckets.get(dk) ?? [];
    arr.push(c);
    dayBuckets.set(dk, arr);
  }
  const allDaySummaries: CompletedDaySummary[] = [];
  for (const dk of Array.from(dayBuckets.keys()).sort()) {
    const bars = dayBuckets.get(dk)!;
    const prof = usingDailyFeed
      ? { poc: (bars[0].high + bars[0].low + bars[0].close) / 3, vah: bars[0].high, val: bars[0].low }
      : computeCausalProfileSlice(bars, 24);
    allDaySummaries.push({
      dayKey: dk,
      startSec: bars[0].time,
      open: bars[0].open,
      high: Math.max(...bars.map((b) => b.high)),
      low: Math.min(...bars.map((b) => b.low)),
      close: bars[bars.length - 1].close,
      poc: prof.poc,
      vah: prof.vah,
      val: prof.val,
    });
  }

  // Track active breakouts & cooldowns keyed by stable zone ID
  const activeBreakouts = new Map<
    string,
    {
      idx: number;
      direction: SignalDirection;
      boundary: number;
      zoneLower: number;
      zoneUpper: number;
      zoneMidpoint: number;
      volumeRatio: number | null;
      bodyRatio: number;
      paLabel: string;
    }
  >();
  const lastBounceIdxByZone = new Map<string, number>();
  const zoneDirSlCooldownUntilIdx = new Map<string, number>();
  const openTradesForCausalCooldown: Array<{ zoneDirKey: string; record: SRSignalHistoryRecord }> = [];

  const getCausalMtfConsensus = (barIdx: number, barTime: number): 'bullish' | 'bearish' | 'consolidation' => {
    let bull = 0;
    let bear = 0;
    let availableLanes = 0;
    let h1Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
    let h4Trend: 'bullish' | 'bearish' | 'consolidation' | null = null;
    for (const laneTf of laneTfs) {
      if (laneTf === timeframe) {
        availableLanes++;
        const tr = activeTrendSeries[barIdx];
        const w = laneWeight(laneTf);
        if (tr === 'bullish') bull += w;
        else if (tr === 'bearish') bear += w;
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
      if (best >= 24) {
        availableLanes++;
        const tr = prep.trendSeries[best];
        const w = laneWeight(laneTf);
        if (tr === 'bullish') bull += w;
        else if (tr === 'bearish') bear += w;
        if (timeframe === '5m' || timeframe === '15m') {
          if (laneTf === '1H' && tr !== 'consolidation') h1Trend = tr;
          if (laneTf === '4H' && tr !== 'consolidation') h4Trend = tr;
        }
      }
    }
    if (availableLanes === 0) return activeTrendSeries[barIdx];
    const rawConsensus: 'bullish' | 'bearish' | 'consolidation' =
      bull >= bear + 1.5
        ? 'bullish'
        : bear >= bull + 1.5
          ? 'bearish'
          : bull > bear
            ? 'bullish'
            : bear > bull
              ? 'bearish'
              : activeTrendSeries[barIdx];
    if ((timeframe === '5m' || timeframe === '15m') && h1Trend && h4Trend && h1Trend !== h4Trend) {
      return 'consolidation';
    }
    const htfAnchorTrend = h4Trend ?? h1Trend;
    // Prevent short-term 5m/15m whipsaw bounces from overriding a clear opposing 1H/4H anchor
    if ((timeframe === '5m' || timeframe === '15m') && htfAnchorTrend && rawConsensus !== htfAnchorTrend) {
      return 'consolidation';
    }
    return rawConsensus;
  };

  let cachedZones: AdvancedSRZone[] = [];
  let lastZoneRebuildIdx = -100;
  let lastZoneDayKey = '';
  let currentDayOpen: number | null = null;
  let currentDayOpenTime: number | null = null;
  let currentWeekOpen: number | null = null;
  let currentWeekOpenTime: number | null = null;
  let lastWeekStart = -1;
  let seenSwingPtr = 0;
  while (seenSwingPtr < activeSwings.length && activeSwings[seenSwingPtr].confirmTime <= closedCandles[warmupBars - 1].time) {
    seenSwingPtr++;
  }

  const emittedCandidates: Array<{ setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }> = [];
  const contextMarkers: BreakoutRetestMarker[] = [];
  const rejectedSetups: SRRejectedSetup[] = [];
  const tfMs = barSec * 1000;

  const hasCausalCorridor = (barZones: AdvancedSRZone[], price: number, atrVal: number): boolean => {
    const sup = barZones
      .filter((z) => z.status !== 'Invalidated' && z.kind === 'support' && z.upper <= price + atrVal * 0.5)
      .sort((a, b) => b.upper - a.upper)[0];
    const res = barZones
      .filter((z) => z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower >= price - atrVal * 0.5)
      .sort((a, b) => a.lower - b.lower)[0];
    if (!sup || !res) return false;
    const widthAtr = (res.lower - sup.upper) / Math.max(1e-8, atrVal);
    return widthAtr >= 1.6 && widthAtr <= 6.5;
  };

  for (let i = warmupBars; i <= lastClosedIdx; i++) {
    const c = closedCandles[i];
    const prev = closedCandles[i - 1];
    const safeAtr = atrSeries[i];

    // Causally advance open tracked trades at bar `i` so a stopped-out zone enters cooldown strictly after SL occurs
    for (let tIdx = openTradesForCausalCooldown.length - 1; tIdx >= 0; tIdx--) {
      const ot = openTradesForCausalCooldown[tIdx];
      const graded = gradeSRSignalAgainstCandles(ot.record, [c], 'candle_replay');
      ot.record = graded.record;
      if (ot.record.outcome === 'SL_HIT') {
        zoneDirSlCooldownUntilIdx.set(ot.zoneDirKey, i + 24);
        openTradesForCausalCooldown.splice(tIdx, 1);
      } else if (
        ot.record.outcome === 'TP2_HIT' ||
        ot.record.outcome === 'BE_AFTER_TP1' ||
        ot.record.outcome === 'EXPIRED'
      ) {
        openTradesForCausalCooldown.splice(tIdx, 1);
      }
    }

    const dayKey = getUtcDayKey(c.time);
    const weekStart = getUtcWeekStartSec(c.time);

    if (dayKey !== lastZoneDayKey) {
      currentDayOpen = c.open;
      currentDayOpenTime = c.time;
    }
    if (weekStart !== lastWeekStart) {
      currentWeekOpen = c.open;
      currentWeekOpenTime = c.time;
      lastWeekStart = weekStart;
    }

    let newSwingConfirmed = false;
    while (seenSwingPtr < activeSwings.length && activeSwings[seenSwingPtr].confirmTime <= c.time) {
      seenSwingPtr++;
      newSwingConfirmed = true;
    }

    if (i - lastZoneRebuildIdx >= 4 || dayKey !== lastZoneDayKey || newSwingConfirmed) {
      const completedDays = allDaySummaries.filter((d) => d.dayKey < dayKey);
      cachedZones = buildCausalSRZonesAtBar({
        symbol,
        timeframe,
        closedCandles,
        barIdx: i,
        atr: safeAtr,
        activeSwings,
        htfSwings: htfPrepared.map((h) => ({ timeframe: h.timeframe, tfSec: h.tfSec, swings: h.swings })),
        completedDays,
        currentDayOpen,
        currentDayOpenTime,
        currentWeekOpen,
        currentWeekOpenTime,
      });
      lastZoneRebuildIdx = i;
      lastZoneDayKey = dayKey;
    }

    const zones = cachedZones;
    if (zones.length === 0) continue;

    const barRegimeFeat = regimeSeries.length > i ? regimeSeries[i] : null;
    const barTrend = getCausalMtfConsensus(i, c.time);
    const retestTol = safeAtr * config.retestToleranceAtr;
    const breakoutBuffer = safeAtr * config.breakoutCloseBufferAtr;

    const range = Math.max(1e-8, c.high - c.low);
    const body = Math.abs(c.close - c.open);
    const bodyRatio = body / range;

    let volSum = 0;
    let volCount = 0;
    for (let k = Math.max(0, i - 20); k < i; k++) {
      if (closedCandles[k].volume > 0) {
        volSum += closedCandles[k].volume;
        volCount++;
      }
    }
    const avgVol = volCount >= 5 ? volSum / volCount : 0;
    const volRatio = avgVol > 0 && c.volume > 0 ? Number((c.volume / avgVol).toFixed(2)) : null;

    if (isLowEfficiencyChop(closedCandles, i, volRatio)) {
      for (const [zk, bo] of activeBreakouts.entries()) {
        if (i - bo.idx > config.retestMaxBars) activeBreakouts.delete(zk);
      }
      continue;
    }

    const zoneIdsWithSignalThisBar = new Set<string>();

    // 1. Evaluate existing pending breakouts for retest confirmation or failure
    for (const [zId, bo] of Array.from(activeBreakouts.entries())) {
      if (i - bo.idx > config.retestMaxBars) {
        activeBreakouts.delete(zId);
        continue;
      }
      const matchedZone = zones.find((z) => z.id === zId) ?? zones.find((z) => Math.abs(z.midpoint - bo.zoneMidpoint) <= safeAtr * 0.6);
      const zoneTier: SRZoneTier = matchedZone?.tier ?? 'A';
      const levelStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';
      const isBuy = bo.direction === 'BUY';
      const failedRetest = isBuy
        ? c.close < bo.zoneLower - breakoutBuffer
        : c.close > bo.zoneUpper + breakoutBuffer;

      if (failedRetest) {
        contextMarkers.push({
          id: `${symbol}:${timeframe}:mk:retfail:${zId}:${c.time}`,
          symbol,
          timeframe,
          kind: 'retest_failed',
          direction: bo.direction,
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          stage: 'BREAKOUT_CONFIRMED',
          retestOutcome: 'failed',
          time: c.time,
          price: roundPrice(c.close, c.close),
          levelPrice: roundPrice(bo.boundary, c.close),
          volumeRatio: volRatio,
          bodyRatio: Number(bodyRatio.toFixed(2)),
          paConfirmation: 'Failed to hold broken level',
          mtfTrend: barTrend,
          structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          confluenceScore: 35,
          detail: `${matchedZone?.label ?? 'Causal S&R Zone'} ${bo.direction} retest failed`,
        });

        // Signal Type 5: FAILED BREAKOUT TRAP (`failed_breakout`)
        const trapDir: SignalDirection = isBuy ? 'SELL' : 'BUY';
        const trapConviction = getCandleConviction(c, trapDir);
        const trapPa = findCausalPaPattern(closedCandles, i, trapDir);
        const trapZoneDirKey = `${zId}:${trapDir}`;
        const trapSlCooldown = zoneDirSlCooldownUntilIdx.get(trapZoneDirKey) ?? -1;
        const trapHtfAlign = classifyHtfAlignment(trapDir, barTrend);
        if (
          i - bo.idx <= 5 &&
          i >= trapSlCooldown &&
          !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === trapZoneDirKey) &&
          (config.includeWeakLevels || levelStrength === 'Strong') &&
          trapConviction.hasStrongConviction &&
          trapConviction.closeLocation >= 0.62 &&
          bodyRatio >= 0.36 &&
          (!config.requireMtfAlignment || trapHtfAlign === 'Aligned' || trapHtfAlign === 'Neutral' || levelStrength === 'Strong')
        ) {
          const trapTargets = computeCausalTargets({
            direction: trapDir,
            entryPrice: c.close,
            boundaryLow: bo.zoneLower,
            boundaryHigh: bo.zoneUpper,
            retestWickExtreme: trapDir === 'BUY' ? Math.min(c.low, closedCandles[bo.idx].low) : Math.max(c.high, closedCandles[bo.idx].high),
            atr: safeAtr,
            zones,
            minRiskReward: config.minRiskReward,
            referencePrice: c.close,
          });
          const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
          const trapCost = isCostRatioAcceptable(
            symbol,
            timeframe,
            trapTargets.entryPrice,
            trapTargets.stopLoss,
            trapTargets.tp1,
            minNetRR,
            spreadScale
          );
          const trapRegimeOk =
            !barRegimeFeat ||
            i < 35 ||
            isRegimeCompatibleForSR({
              regime: barRegimeFeat.regime,
              setupKind: 'failed_breakout',
              timeframe,
              adx: barRegimeFeat.adx,
              efficiencyRatio: barRegimeFeat.efficiencyRatio,
            }).allowed;

          if (!trapTargets.isOverextended && !trapTargets.blockedBeforeTp1 && trapCost.ok && trapRegimeOk) {
            const trapNet = computeNetRiskReward({
              entryPrice: trapTargets.entryPrice,
              stopLoss: trapTargets.stopLoss,
              tp1: trapTargets.tp1,
              tp2: trapTargets.tp2,
              costR: trapCost.costR,
            });
            const trapBreakdown = computeOrthogonalSRScoreBreakdown({
              zoneStrengthScore: matchedZone?.strengthScore ?? 75,
              zoneTier,
              zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
              zoneFreshness: matchedZone?.freshness ?? 'Tested',
              mtfCount: matchedZone?.mtfCount ?? 1,
              htfAlignment: trapHtfAlign,
              structureAligned: true,
              hasConfirmedBosOrChoch: true,
              isChochOrMssReversal: true,
              hasPaConfirmation: true,
              paScoreBoost: trapPa?.scoreBoost ?? 6,
              isSweepReclaim: true,
              bodyRatio,
              closeLocation: trapConviction.closeLocation,
              volumeRatio: volRatio,
              volumeBacked: matchedZone?.volumeBacked,
              regime: barRegimeFeat?.regime,
              setupKind: 'failed_breakout',
              estimatedCostR: trapCost.costR,
              netRiskRewardRatio: trapNet.netRR1,
              clearRoomRR: trapTargets.clearRoomRR,
            });
            const paText = `${trapDir === 'BUY' ? 'Bear Trap Reversal' : 'Bull Trap Reversal'}${trapPa ? ` · ${trapPa.label}` : ''}`;
            const trapSetup: SmartTradeSetupAlert = {
              id: `${symbol}:${timeframe}:causal:${zId}:${trapDir}:FAILED_BO:${c.time}`,
              dedupeKey: `${symbol}:${timeframe}:${zId}:${trapDir}:RETEST_CONFIRMED:failed_bo:${c.time}`,
              symbol,
              timeframe,
              direction: trapDir,
              stage: 'RETEST_CONFIRMED',
              status: 'TRIGGERED',
              setupKind: 'failed_breakout',
              retestOutcome: 'confirmed',
              sourceType: 'sr_zone',
              sourceId: zId,
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              levelStrength,
              levelTier: zoneTier,
              zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
              zoneFreshness: matchedZone?.freshness,
              htfAlignment: trapHtfAlign,
              sessionName: classifyTradingSessionBucket(c.time),
              entryZone: trapTargets.entryZone,
              entryPrice: trapTargets.entryPrice,
              stopLoss: trapTargets.stopLoss,
              tp1: trapTargets.tp1,
              tp2: trapTargets.tp2,
              riskRewardRatio: trapTargets.riskRewardRatio,
              tp2RiskReward: trapTargets.tp2RiskReward,
              netRiskRewardRatio: trapNet.netRR1,
              netTp2RiskReward: trapNet.netRR2,
              confluenceScore: trapBreakdown.netTotal,
              scoreBreakdown: trapBreakdown,
              confirmationStatusLabel: `${trapDir} Failed Breakout Trap Reversal`,
              confirmationDetails: [`Causal ${zoneTier}-Tier Trap`, `PA: ${paText}`, `Net R:R 1:${trapNet.netRR1.toFixed(2)}`],
              obstructionWarning: trapTargets.obstructionWarning,
              marketStructureContext: `${barTrend.toUpperCase()} (Trap Reversal)`,
              mtfTrend: barTrend,
              paPattern: paText,
              volumeRatio: volRatio,
              hasTrendlineConfluence: false,
              marketRegime: barRegimeFeat?.regime,
              estimatedCostR: trapCost.costR,
              breakoutTime: closedCandles[bo.idx].time * 1000,
              retestTime: c.time * 1000,
              detectedAt: closedCandles[bo.idx].time * 1000,
              updatedAt: c.time * 1000,
              triggeredAt: c.time * 1000,
              expiredAt: null,
            };
            const trapMarker: BreakoutRetestMarker = {
              id: `${symbol}:${timeframe}:mk:trap:${zId}:${c.time}`,
              symbol,
              timeframe,
              kind: 'bounce_confirmed',
              direction: trapDir,
              sourceType: 'sr_zone',
              sourceId: zId,
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              levelStrength,
              stage: 'RETEST_CONFIRMED',
              retestOutcome: 'confirmed',
              time: c.time,
              price: roundPrice(trapDir === 'BUY' ? c.low : c.high, c.close),
              levelPrice: roundPrice(bo.boundary, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: paText,
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Trap Reversal)`,
              confluenceScore: trapBreakdown.netTotal,
              detail: `${matchedZone?.label ?? 'Causal S&R Zone'} ${trapDir} failed breakout reversal`,
            };
            emittedCandidates.push({ setup: trapSetup, entryIdx: i, marker: trapMarker });
            openTradesForCausalCooldown.push({
              zoneDirKey: trapZoneDirKey,
              record: buildSRSignalRecordFromSetup(trapSetup, 'candle_replay'),
            });
            zoneIdsWithSignalThisBar.add(zId);
          } else {
            rejectedSetups.push({
              id: `crej:trap:${zId}:${c.time}`,
              symbol,
              timeframe,
              direction: trapDir,
              setupKind: 'failed_breakout',
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              time: c.time,
              price: trapTargets.entryPrice,
              score: 0,
              reason: trapCost.reason ?? 'Blocked/Regime rejected failed breakout trap',
              category: !trapCost.ok ? (trapCost.costR > trapCost.maxCostR ? 'cost' : 'rr') : 'regime',
            });
          }
        }

        activeBreakouts.delete(zId);
        continue;
      }

      const zoneDirKey = `${zId}:${bo.direction}`;
      const slCooldown = zoneDirSlCooldownUntilIdx.get(zoneDirKey) ?? -1;
      if (i < slCooldown) continue;
      if (openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === zoneDirKey)) continue;

      const touchedRetestZone = isBuy
        ? c.low <= bo.zoneUpper + retestTol && c.low >= bo.zoneLower - retestTol * 0.8
        : c.high >= bo.zoneLower - retestTol && c.high <= bo.zoneUpper + retestTol * 0.8;

      if (!touchedRetestZone) continue;

      const paMatch = findCausalPaPattern(closedCandles, i, bo.direction);
      const conviction = getCandleConviction(c, bo.direction);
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
        ? c.close > bo.zoneUpper + safeAtr * 0.04 && strictBodyOrPin
        : c.close < bo.zoneLower - safeAtr * 0.04 && strictBodyOrPin;
      const retestVolOk =
        volRatio === null ||
        volRatio >= 0.85 ||
        (rejWickRatio >= 0.42 && conviction.closeLocation >= 0.68);
      const paOk =
        !config.requirePaConfirmationOnRetest ||
        Boolean(paMatch) ||
        wickConfirm;

      const mtfMatch = (isBuy && barTrend === 'bullish') || (!isBuy && barTrend === 'bearish');
      if (
        directionalClose &&
        conviction.hasStrongConviction &&
        retestVolOk &&
        paOk &&
        (config.includeWeakLevels || levelStrength === 'Strong') &&
        (!config.requireMtfAlignment || mtfMatch)
      ) {
        const targets = computeCausalTargets({
          direction: bo.direction,
          entryPrice: c.close,
          boundaryLow: bo.zoneLower,
          boundaryHigh: bo.zoneUpper,
          retestWickExtreme: isBuy ? c.low : c.high,
          atr: safeAtr,
          zones,
          minRiskReward: config.minRiskReward,
          referencePrice: c.close,
        });

        activeBreakouts.delete(zId);
        if (targets.isOverextended || targets.blockedBeforeTp1) {
          rejectedSetups.push({
            id: `crej:br:${zId}:${c.time}`,
            symbol,
            timeframe,
            direction: bo.direction,
            setupKind: 'breakout_retest',
            sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: targets.isOverextended ? 'Overextended retest candle' : 'Blocked before TP1',
            category: targets.blockedBeforeTp1 ? 'rr' : 'confirmation',
          });
          continue;
        }
        const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
        const costCheck = isCostRatioAcceptable(
          symbol,
          timeframe,
          targets.entryPrice,
          targets.stopLoss,
          targets.tp1,
          minNetRR,
          spreadScale
        );
        if (!costCheck.ok) {
          rejectedSetups.push({
            id: `crej:brcost:${zId}:${c.time}`,
            symbol,
            timeframe,
            direction: bo.direction,
            setupKind: 'breakout_retest',
            sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: costCheck.reason ?? 'Execution cost/net RR rejected',
            category: costCheck.costR > costCheck.maxCostR ? 'cost' : 'rr',
          });
          continue;
        }
        if (barRegimeFeat && i >= 35) {
          const regCheck = isRegimeCompatibleForSR({
            regime: barRegimeFeat.regime,
            setupKind: 'breakout_retest',
            timeframe,
            adx: barRegimeFeat.adx,
            efficiencyRatio: barRegimeFeat.efficiencyRatio,
          });
          if (!regCheck.allowed) {
            rejectedSetups.push({
              id: `crej:brreg:${zId}:${c.time}`,
              symbol,
              timeframe,
              direction: bo.direction,
              setupKind: 'breakout_retest',
              sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
              time: c.time,
              price: targets.entryPrice,
              score: 0,
              reason: regCheck.reason ?? 'Regime mismatch',
              category: 'regime',
            });
            continue;
          }
        }

        const netCalc = computeNetRiskReward({
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          costR: costCheck.costR,
        });
        const htfAlign = classifyHtfAlignment(bo.direction, barTrend);
        const breakdown = computeOrthogonalSRScoreBreakdown({
          zoneStrengthScore: matchedZone?.strengthScore ?? 75,
          zoneTier,
          zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
          zoneFreshness: matchedZone?.freshness ?? 'Tested',
          mtfCount: matchedZone?.mtfCount ?? 1,
          htfAlignment: htfAlign,
          structureAligned: mtfMatch,
          hasConfirmedBosOrChoch: mtfMatch,
          hasPaConfirmation: true,
          paScoreBoost: paMatch?.scoreBoost ?? 5,
          bodyRatio,
          closeLocation: conviction.closeLocation,
          volumeRatio: volRatio ?? bo.volumeRatio,
          volumeBacked: matchedZone?.volumeBacked,
          regime: barRegimeFeat?.regime,
          setupKind: 'breakout_retest',
          estimatedCostR: costCheck.costR,
          netRiskRewardRatio: netCalc.netRR1,
          clearRoomRR: targets.clearRoomRR,
        });

        const paText = paMatch?.label ?? (wickConfirm ? 'Wick Rejection Retest' : 'Directional Hold Close');
        const boTimeSec = closedCandles[bo.idx].time;
        const setup: SmartTradeSetupAlert = {
          id: `${symbol}:${timeframe}:causal:${zId}:${bo.direction}:RETEST_CONFIRMED:${c.time}`,
          dedupeKey: `${symbol}:${timeframe}:${zId}:${bo.direction}:RETEST_CONFIRMED:${boTimeSec}`,
          symbol,
          timeframe,
          direction: bo.direction,
          stage: 'RETEST_CONFIRMED',
          status: 'TRIGGERED',
          setupKind: 'breakout_retest',
          retestOutcome: 'confirmed',
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          levelTier: zoneTier,
          zoneRole: matchedZone?.zoneRole ?? (levelStrength === 'Strong' ? 'major' : 'minor'),
          zoneFreshness: matchedZone?.freshness,
          htfAlignment: htfAlign,
          sessionName: classifyTradingSessionBucket(c.time),
          entryZone: targets.entryZone,
          entryPrice: targets.entryPrice,
          stopLoss: targets.stopLoss,
          tp1: targets.tp1,
          tp2: targets.tp2,
          riskRewardRatio: targets.riskRewardRatio,
          tp2RiskReward: targets.tp2RiskReward,
          netRiskRewardRatio: netCalc.netRR1,
          netTp2RiskReward: netCalc.netRR2,
          confluenceScore: breakdown.netTotal,
          scoreBreakdown: breakdown,
          confirmationStatusLabel: `${bo.direction} Breakout & Retest Confirmed`,
          confirmationDetails: [`Causal ${zoneTier}-Tier S&R`, `PA: ${paText}`, `Net R:R 1:${netCalc.netRR1.toFixed(2)}`],
          obstructionWarning: targets.obstructionWarning,
          marketStructureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          mtfTrend: barTrend,
          paPattern: paText,
          volumeRatio: volRatio ?? bo.volumeRatio,
          hasTrendlineConfluence: false,
          marketRegime: barRegimeFeat?.regime,
          estimatedCostR: costCheck.costR,
          breakoutTime: boTimeSec * 1000,
          retestTime: c.time * 1000,
          detectedAt: boTimeSec * 1000,
          updatedAt: c.time * 1000,
          triggeredAt: c.time * 1000,
          expiredAt: null,
        };
        const retestMarker: BreakoutRetestMarker = {
          id: `${symbol}:${timeframe}:mk:retok:${zId}:${c.time}`,
          symbol,
          timeframe,
          kind: 'retest_confirmed',
          direction: bo.direction,
          sourceType: 'sr_zone',
          sourceId: zId,
          sourceLabel: matchedZone?.label ?? 'Causal S&R Zone',
          levelStrength,
          stage: 'RETEST_CONFIRMED',
          retestOutcome: 'confirmed',
          time: c.time,
          price: roundPrice(isBuy ? c.low : c.high, c.close),
          levelPrice: roundPrice(bo.boundary, c.close),
          volumeRatio: volRatio ?? bo.volumeRatio,
          bodyRatio: Number(bodyRatio.toFixed(2)),
          paConfirmation: paText,
          mtfTrend: barTrend,
          structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
          confluenceScore: breakdown.netTotal,
          detail: `${matchedZone?.label ?? 'Causal S&R Zone'} ${bo.direction} retest confirmed (${paText})`,
        };
        emittedCandidates.push({ setup, entryIdx: i, marker: retestMarker });
        openTradesForCausalCooldown.push({
          zoneDirKey,
          record: buildSRSignalRecordFromSetup(setup, 'candle_replay'),
        });
        zoneIdsWithSignalThisBar.add(zId);
      }
    }

    // 2. Scan S&R zones for new Breakouts (`confirmed_breakout` + pending pullback) OR All Bounce/Reversal Kinds
    for (const zone of zones) {
      if (zoneIdsWithSignalThisBar.has(zone.id)) continue;

      if (!activeBreakouts.has(zone.id)) {
        const piercedAbove = c.high > zone.upper + safeAtr * 0.08 && prev.close <= zone.upper + safeAtr * 0.12;
        if (piercedAbove) {
          const upperWick = c.high - Math.max(c.open, c.close);
          const buyCloseLoc = (c.close - c.low) / range;
          const closedDecisivelyAbove =
            c.close > zone.upper + breakoutBuffer &&
            c.close > c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            buyCloseLoc >= 0.58;
          const volPass =
            volRatio === null ||
            volRatio >= config.breakoutVolumeMultiplier ||
            (c.close - zone.upper >= breakoutBuffer * 1.75 && bodyRatio >= 0.56);

          if (closedDecisivelyAbove && volPass && upperWick / range < 0.45) {
            const paMatch = findCausalPaPattern(closedCandles, i, 'BUY');
            const boLabel = paMatch?.label ?? 'Decisive Bullish Close';
            const zoneTier: SRZoneTier = zone.tier;
            const zoneStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';
            const boZoneDirKey = `${zone.id}:BUY`;
            const distBeyondAtr = (c.close - zone.upper) / Math.max(1e-8, safeAtr);

            // Signal Type 3: Explosive `confirmed_breakout` BUY
            if (
              bodyRatio >= 0.68 &&
              buyCloseLoc >= 0.72 &&
              distBeyondAtr <= 1.25 &&
              barTrend === 'bullish' &&
              (volRatio === null ? bodyRatio >= 0.76 : volRatio >= 1.45) &&
              (config.includeWeakLevels || zoneStrength === 'Strong') &&
              i >= (zoneDirSlCooldownUntilIdx.get(boZoneDirKey) ?? -1) &&
              !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === boZoneDirKey)
            ) {
              const boTargets = computeCausalTargets({
                direction: 'BUY',
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: Math.min(c.low, zone.lower),
                atr: safeAtr,
                zones,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
              const boCost = isCostRatioAcceptable(
                symbol,
                timeframe,
                boTargets.entryPrice,
                boTargets.stopLoss,
                boTargets.tp1,
                minNetRR,
                spreadScale
              );
              const boRegOk =
                !barRegimeFeat ||
                i < 35 ||
                isRegimeCompatibleForSR({
                  regime: barRegimeFeat.regime,
                  setupKind: 'confirmed_breakout',
                  timeframe,
                  adx: barRegimeFeat.adx,
                  efficiencyRatio: barRegimeFeat.efficiencyRatio,
                }).allowed;
              if (!boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boCost.ok && boRegOk) {
                const netBo = computeNetRiskReward({
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  costR: boCost.costR,
                });
                const boBreakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: 'Aligned',
                  structureAligned: true,
                  hasConfirmedBosOrChoch: true,
                  hasPaConfirmation: true,
                  paScoreBoost: paMatch?.scoreBoost ?? 6,
                  bodyRatio,
                  closeLocation: buyCloseLoc,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: barRegimeFeat?.regime,
                  setupKind: 'confirmed_breakout',
                  estimatedCostR: boCost.costR,
                  netRiskRewardRatio: netBo.netRR1,
                  clearRoomRR: boTargets.clearRoomRR,
                });
                const confBoSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:causal:${zone.id}:BUY:CONF_BO:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:BUY:RETEST_CONFIRMED:cbo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: 'BUY',
                  stage: 'RETEST_CONFIRMED',
                  status: 'TRIGGERED',
                  setupKind: 'confirmed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  levelTier: zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: 'Aligned',
                  sessionName: classifyTradingSessionBucket(c.time),
                  entryZone: boTargets.entryZone,
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  riskRewardRatio: boTargets.riskRewardRatio,
                  tp2RiskReward: boTargets.tp2RiskReward,
                  netRiskRewardRatio: netBo.netRR1,
                  netTp2RiskReward: netBo.netRR2,
                  confluenceScore: boBreakdown.netTotal,
                  scoreBreakdown: boBreakdown,
                  confirmationStatusLabel: 'BUY Confirmed Breakout',
                  confirmationDetails: [`${zoneTier}-Tier ${zone.label} broken cleanly`, `Net R:R 1:${netBo.netRR1.toFixed(2)}`],
                  obstructionWarning: boTargets.obstructionWarning,
                  marketStructureContext: `${barTrend.toUpperCase()} (Confirmed Breakout)`,
                  mtfTrend: barTrend,
                  paPattern: boLabel,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: false,
                  marketRegime: barRegimeFeat?.regime,
                  estimatedCostR: boCost.costR,
                  breakoutTime: c.time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: c.time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: null,
                };
                const boConfMarker: BreakoutRetestMarker = {
                  id: `${symbol}:${timeframe}:mk:bo:${zone.id}:${c.time}`,
                  symbol,
                  timeframe,
                  kind: 'breakout_confirmed',
                  direction: 'BUY',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  stage: 'RETEST_CONFIRMED',
                  retestOutcome: 'confirmed',
                  time: c.time,
                  price: roundPrice(c.close, c.close),
                  levelPrice: roundPrice(zone.upper, c.close),
                  volumeRatio: volRatio,
                  bodyRatio: Number(bodyRatio.toFixed(2)),
                  paConfirmation: boLabel,
                  mtfTrend: barTrend,
                  structureContext: `${barTrend.toUpperCase()} (Confirmed Breakout)`,
                  confluenceScore: boBreakdown.netTotal,
                  detail: `Confirmed bullish breakout above ${zone.label} (${boLabel})`,
                };
                emittedCandidates.push({ setup: confBoSetup, entryIdx: i, marker: boConfMarker });
                openTradesForCausalCooldown.push({
                  zoneDirKey: boZoneDirKey,
                  record: buildSRSignalRecordFromSetup(confBoSetup, 'candle_replay'),
                });
                zoneIdsWithSignalThisBar.add(zone.id);
              }
            }

            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: 'BUY',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zoneStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'pending',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(zone.upper, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: boLabel,
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
              confluenceScore: Math.min(92, 52 + (zoneStrength === 'Strong' ? 14 : 6)),
              detail: `Confirmed bullish breakout above ${zone.label} (${boLabel})`,
            });
            activeBreakouts.set(zone.id, {
              idx: i,
              direction: 'BUY',
              boundary: zone.upper,
              zoneLower: zone.lower,
              zoneUpper: zone.upper,
              zoneMidpoint: zone.midpoint,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: boLabel,
            });
            continue;
          } else {
            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'SELL',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak',
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.high, c.close),
              levelPrice: roundPrice(zone.upper, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
              confluenceScore: 45,
              detail: `Filtered false upside breakout / sweep above ${zone.label}`,
            });
          }
        }

        const piercedBelow = c.low < zone.lower - safeAtr * 0.08 && prev.close >= zone.lower - safeAtr * 0.12;
        if (piercedBelow) {
          const lowerWick = Math.min(c.open, c.close) - c.low;
          const sellCloseLoc = (c.high - c.close) / range;
          const closedDecisivelyBelow =
            c.close < zone.lower - breakoutBuffer &&
            c.close < c.open &&
            bodyRatio >= config.breakoutMinBodyRatio &&
            sellCloseLoc >= 0.58;
          const volPass =
            volRatio === null ||
            volRatio >= config.breakoutVolumeMultiplier ||
            (zone.lower - c.close >= breakoutBuffer * 1.75 && bodyRatio >= 0.56);

          if (closedDecisivelyBelow && volPass && lowerWick / range < 0.45) {
            const paMatch = findCausalPaPattern(closedCandles, i, 'SELL');
            const boLabel = paMatch?.label ?? 'Decisive Bearish Close';
            const zoneTier: SRZoneTier = zone.tier;
            const zoneStrength: 'Strong' | 'Weak' = zoneTier === 'S' || zoneTier === 'A' ? 'Strong' : 'Weak';
            const boZoneDirKey = `${zone.id}:SELL`;
            const distBeyondAtr = (zone.lower - c.close) / Math.max(1e-8, safeAtr);

            if (
              bodyRatio >= 0.68 &&
              sellCloseLoc >= 0.72 &&
              distBeyondAtr <= 1.25 &&
              barTrend === 'bearish' &&
              (volRatio === null ? bodyRatio >= 0.76 : volRatio >= 1.45) &&
              (config.includeWeakLevels || zoneStrength === 'Strong') &&
              i >= (zoneDirSlCooldownUntilIdx.get(boZoneDirKey) ?? -1) &&
              !openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === boZoneDirKey)
            ) {
              const boTargets = computeCausalTargets({
                direction: 'SELL',
                entryPrice: c.close,
                boundaryLow: zone.lower,
                boundaryHigh: zone.upper,
                retestWickExtreme: Math.max(c.high, zone.upper),
                atr: safeAtr,
                zones,
                minRiskReward: config.minRiskReward,
                referencePrice: c.close,
              });
              const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
              const boCost = isCostRatioAcceptable(
                symbol,
                timeframe,
                boTargets.entryPrice,
                boTargets.stopLoss,
                boTargets.tp1,
                minNetRR,
                spreadScale
              );
              const boRegOk =
                !barRegimeFeat ||
                i < 35 ||
                isRegimeCompatibleForSR({
                  regime: barRegimeFeat.regime,
                  setupKind: 'confirmed_breakout',
                  timeframe,
                  adx: barRegimeFeat.adx,
                  efficiencyRatio: barRegimeFeat.efficiencyRatio,
                }).allowed;
              if (!boTargets.isOverextended && !boTargets.blockedBeforeTp1 && boCost.ok && boRegOk) {
                const netBo = computeNetRiskReward({
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  costR: boCost.costR,
                });
                const boBreakdown = computeOrthogonalSRScoreBreakdown({
                  zoneStrengthScore: zone.strengthScore,
                  zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  mtfCount: zone.mtfCount,
                  htfAlignment: 'Aligned',
                  structureAligned: true,
                  hasConfirmedBosOrChoch: true,
                  hasPaConfirmation: true,
                  paScoreBoost: paMatch?.scoreBoost ?? 6,
                  bodyRatio,
                  closeLocation: sellCloseLoc,
                  volumeRatio: volRatio,
                  volumeBacked: zone.volumeBacked,
                  regime: barRegimeFeat?.regime,
                  setupKind: 'confirmed_breakout',
                  estimatedCostR: boCost.costR,
                  netRiskRewardRatio: netBo.netRR1,
                  clearRoomRR: boTargets.clearRoomRR,
                });
                const confBoSetup: SmartTradeSetupAlert = {
                  id: `${symbol}:${timeframe}:causal:${zone.id}:SELL:CONF_BO:${c.time}`,
                  dedupeKey: `${symbol}:${timeframe}:${zone.id}:SELL:RETEST_CONFIRMED:cbo:${c.time}`,
                  symbol,
                  timeframe,
                  direction: 'SELL',
                  stage: 'RETEST_CONFIRMED',
                  status: 'TRIGGERED',
                  setupKind: 'confirmed_breakout',
                  retestOutcome: 'confirmed',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  levelTier: zoneTier,
                  zoneRole: zone.zoneRole,
                  zoneFreshness: zone.freshness,
                  htfAlignment: 'Aligned',
                  sessionName: classifyTradingSessionBucket(c.time),
                  entryZone: boTargets.entryZone,
                  entryPrice: boTargets.entryPrice,
                  stopLoss: boTargets.stopLoss,
                  tp1: boTargets.tp1,
                  tp2: boTargets.tp2,
                  riskRewardRatio: boTargets.riskRewardRatio,
                  tp2RiskReward: boTargets.tp2RiskReward,
                  netRiskRewardRatio: netBo.netRR1,
                  netTp2RiskReward: netBo.netRR2,
                  confluenceScore: boBreakdown.netTotal,
                  scoreBreakdown: boBreakdown,
                  confirmationStatusLabel: 'SELL Confirmed Breakdown',
                  confirmationDetails: [`${zoneTier}-Tier ${zone.label} broken cleanly`, `Net R:R 1:${netBo.netRR1.toFixed(2)}`],
                  obstructionWarning: boTargets.obstructionWarning,
                  marketStructureContext: `${barTrend.toUpperCase()} (Confirmed Breakdown)`,
                  mtfTrend: barTrend,
                  paPattern: boLabel,
                  volumeRatio: volRatio,
                  hasTrendlineConfluence: false,
                  marketRegime: barRegimeFeat?.regime,
                  estimatedCostR: boCost.costR,
                  breakoutTime: c.time * 1000,
                  retestTime: c.time * 1000,
                  detectedAt: c.time * 1000,
                  updatedAt: c.time * 1000,
                  triggeredAt: c.time * 1000,
                  expiredAt: null,
                };
                const boConfMarker: BreakoutRetestMarker = {
                  id: `${symbol}:${timeframe}:mk:bo:${zone.id}:SELL:${c.time}`,
                  symbol,
                  timeframe,
                  kind: 'breakout_confirmed',
                  direction: 'SELL',
                  sourceType: 'sr_zone',
                  sourceId: zone.id,
                  sourceLabel: zone.label,
                  levelStrength: zoneStrength,
                  stage: 'RETEST_CONFIRMED',
                  retestOutcome: 'confirmed',
                  time: c.time,
                  price: roundPrice(c.close, c.close),
                  levelPrice: roundPrice(zone.lower, c.close),
                  volumeRatio: volRatio,
                  bodyRatio: Number(bodyRatio.toFixed(2)),
                  paConfirmation: boLabel,
                  mtfTrend: barTrend,
                  structureContext: `${barTrend.toUpperCase()} (Confirmed Breakdown)`,
                  confluenceScore: boBreakdown.netTotal,
                  detail: `Confirmed bearish breakout below ${zone.label} (${boLabel})`,
                };
                emittedCandidates.push({ setup: confBoSetup, entryIdx: i, marker: boConfMarker });
                openTradesForCausalCooldown.push({
                  zoneDirKey: boZoneDirKey,
                  record: buildSRSignalRecordFromSetup(confBoSetup, 'candle_replay'),
                });
                zoneIdsWithSignalThisBar.add(zone.id);
              }
            }

            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:bo:${zone.id}:SELL:${c.time}`,
              symbol,
              timeframe,
              kind: 'breakout_confirmed',
              direction: 'SELL',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zoneStrength,
              stage: 'BREAKOUT_CONFIRMED',
              retestOutcome: 'pending',
              time: c.time,
              price: roundPrice(c.close, c.close),
              levelPrice: roundPrice(zone.lower, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: boLabel,
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
              confluenceScore: Math.min(92, 52 + (zoneStrength === 'Strong' ? 14 : 6)),
              detail: `Confirmed bearish breakout below ${zone.label} (${boLabel})`,
            });
            activeBreakouts.set(zone.id, {
              idx: i,
              direction: 'SELL',
              boundary: zone.lower,
              zoneLower: zone.lower,
              zoneUpper: zone.upper,
              zoneMidpoint: zone.midpoint,
              volumeRatio: volRatio,
              bodyRatio,
              paLabel: boLabel,
            });
            continue;
          } else {
            contextMarkers.push({
              id: `${symbol}:${timeframe}:mk:sweep:${zone.id}:${c.time}`,
              symbol,
              timeframe,
              kind: 'false_breakout_sweep',
              direction: 'BUY',
              sourceType: 'sr_zone',
              sourceId: zone.id,
              sourceLabel: zone.label,
              levelStrength: zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak',
              stage: 'APPROACH',
              time: c.time,
              price: roundPrice(c.low, c.close),
              levelPrice: roundPrice(zone.lower, c.close),
              volumeRatio: volRatio,
              bodyRatio: Number(bodyRatio.toFixed(2)),
              paConfirmation: 'Wick-Only Sweep Filtered',
              mtfTrend: barTrend,
              structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
              confluenceScore: 45,
              detail: `Filtered false downside breakout / sweep below ${zone.label}`,
            });
          }
        }
      }

      // Strong S/A S&R Bounce / Sweep / Flip / Trend Continuation / Range Rejection Check
      const levelStrength: 'Strong' | 'Weak' = zone.tier === 'S' || zone.tier === 'A' ? 'Strong' : 'Weak';
      if (levelStrength !== 'Strong') continue;
      const lastBounce = lastBounceIdxByZone.get(zone.id) ?? -100;
      if (i - lastBounce < 6) continue;

      const bounceDir: SignalDirection = zone.kind === 'support' ? 'BUY' : 'SELL';
      const bounceZoneDirKey = `${zone.id}:${bounceDir}`;
      const bounceSlCooldown = zoneDirSlCooldownUntilIdx.get(bounceZoneDirKey) ?? -1;
      if (i < bounceSlCooldown) continue;
      if (openTradesForCausalCooldown.some((ot) => ot.zoneDirKey === bounceZoneDirKey)) continue;

      const paMatch = findCausalPaPattern(closedCandles, i, bounceDir);
      const conviction = getCandleConviction(c, bounceDir);

      const isSweepReclaim =
        bounceDir === 'BUY'
          ? c.low < zone.lower && c.close > zone.upper && c.close > c.open
          : c.high > zone.upper && c.close < zone.lower && c.close < c.open;

      const touchedAndRejected =
        bounceDir === 'BUY'
          ? c.low <= zone.upper + retestTol * 0.4 &&
            c.low >= zone.lower - safeAtr * 1.1 &&
            c.close > c.open &&
            c.close > zone.upper &&
            conviction.hasStrongConviction &&
            (isSweepReclaim || Boolean(paMatch))
          : c.high >= zone.lower - retestTol * 0.4 &&
            c.high <= zone.upper + safeAtr * 1.1 &&
            c.close < c.open &&
            c.close < zone.lower &&
            conviction.hasStrongConviction &&
            (isSweepReclaim || Boolean(paMatch));

      if (!touchedAndRejected) continue;

      const htfAlign = classifyHtfAlignment(bounceDir, barTrend);
      const boundedCorridor = hasCausalCorridor(zones, c.close, safeAtr);
      const isRangeRegime =
        boundedCorridor &&
        (barRegimeFeat?.regime === 'Ranging' ||
          barRegimeFeat?.regime === 'Low Volatility' ||
          barTrend === 'consolidation');

      const specificSetupKind = resolveBounceRejectionKind({
        direction: bounceDir,
        zone,
        isSweepReclaim,
        isRangeRegime,
        htfAlignment: htfAlign,
        hasConfirmedBosOrChoch: htfAlign === 'Aligned',
        structureAligned: htfAlign === 'Aligned',
      });

      const mtfMatch = htfAlign === 'Aligned';
      const allowCounterReversal =
        specificSetupKind === 'liquidity_sweep_reversal' ||
        specificSetupKind === 'range_rejection';
      if (config.requireMtfAlignment && !mtfMatch && !(allowCounterReversal && (htfAlign === 'Neutral' || isSweepReclaim))) {
        continue;
      }

      const targets = computeCausalTargets({
        direction: bounceDir,
        entryPrice: c.close,
        boundaryLow: zone.lower,
        boundaryHigh: zone.upper,
        retestWickExtreme: bounceDir === 'BUY' ? c.low : c.high,
        atr: safeAtr,
        zones,
        minRiskReward: config.minRiskReward,
        referencePrice: c.close,
        capToOppositeWall: specificSetupKind === 'range_rejection',
      });
      if (targets.isOverextended || targets.blockedBeforeTp1) {
        rejectedSetups.push({
          id: `crej:bt:${zone.id}:${c.time}`,
          symbol,
          timeframe,
          direction: bounceDir,
          setupKind: specificSetupKind,
          sourceLabel: zone.label,
          time: c.time,
          price: targets.entryPrice,
          score: 0,
          reason: targets.isOverextended ? 'Overextended candle' : 'Blocked by opposing zone',
          category: targets.blockedBeforeTp1 ? 'rr' : 'confirmation',
        });
        continue;
      }
      const spreadScale = barRegimeFeat?.regime === 'High Volatility' ? 1.2 : 1.0;
      const bounceCostCheck = isCostRatioAcceptable(
        symbol,
        timeframe,
        targets.entryPrice,
        targets.stopLoss,
        targets.tp1,
        minNetRR,
        spreadScale
      );
      if (!bounceCostCheck.ok) {
        rejectedSetups.push({
          id: `crej:bcost:${zone.id}:${c.time}`,
          symbol,
          timeframe,
          direction: bounceDir,
          setupKind: specificSetupKind,
          sourceLabel: zone.label,
          time: c.time,
          price: targets.entryPrice,
          score: 0,
          reason: bounceCostCheck.reason ?? 'Cost/Net RR rejected',
          category: bounceCostCheck.costR > bounceCostCheck.maxCostR ? 'cost' : 'rr',
        });
        continue;
      }
      if (barRegimeFeat && i >= 35) {
        const regCheck = isRegimeCompatibleForSR({
          regime: barRegimeFeat.regime,
          setupKind: specificSetupKind,
          timeframe,
          adx: barRegimeFeat.adx,
          efficiencyRatio: barRegimeFeat.efficiencyRatio,
          hasBoundedRange: boundedCorridor,
        });
        if (!regCheck.allowed) {
          rejectedSetups.push({
            id: `crej:breg:${zone.id}:${c.time}`,
            symbol,
            timeframe,
            direction: bounceDir,
            setupKind: specificSetupKind,
            sourceLabel: zone.label,
            time: c.time,
            price: targets.entryPrice,
            score: 0,
            reason: regCheck.reason ?? 'Regime blocked',
            category: 'regime',
          });
          continue;
        }
      }

      lastBounceIdxByZone.set(zone.id, i);
      const netCalc = computeNetRiskReward({
        entryPrice: targets.entryPrice,
        stopLoss: targets.stopLoss,
        tp1: targets.tp1,
        tp2: targets.tp2,
        costR: bounceCostCheck.costR,
      });
      const breakdown = computeOrthogonalSRScoreBreakdown({
        zoneStrengthScore: zone.strengthScore,
        zoneTier: zone.tier,
        zoneRole: zone.zoneRole,
        zoneFreshness: zone.freshness,
        mtfCount: zone.mtfCount,
        htfAlignment: htfAlign,
        structureAligned: mtfMatch,
        hasConfirmedBosOrChoch: mtfMatch || isSweepReclaim,
        isChochOrMssReversal: isSweepReclaim,
        hasPaConfirmation: true,
        paScoreBoost: paMatch?.scoreBoost ?? 5,
        isSweepReclaim,
        bodyRatio,
        closeLocation: conviction.closeLocation,
        volumeRatio: volRatio,
        volumeBacked: zone.volumeBacked,
        regime: barRegimeFeat?.regime,
        setupKind: specificSetupKind,
        estimatedCostR: bounceCostCheck.costR,
        netRiskRewardRatio: netCalc.netRR1,
        clearRoomRR: targets.clearRoomRR,
      });

      const paText = isSweepReclaim
        ? `${bounceDir === 'BUY' ? 'Sweep & Reclaim' : 'Upside Sweep & Rejection'}${paMatch ? ` · ${paMatch.label}` : ''}`
        : paMatch?.label ?? `${bounceDir === 'BUY' ? 'Support' : 'Resistance'} Pin Rejection`;

      const setup: SmartTradeSetupAlert = {
        id: `${symbol}:${timeframe}:causal:${zone.id}:${bounceDir}:BOUNCE:${c.time}`,
        dedupeKey: `${symbol}:${timeframe}:${zone.id}:${bounceDir}:RETEST_CONFIRMED:bounce:${c.time}`,
        symbol,
        timeframe,
        direction: bounceDir,
        stage: 'RETEST_CONFIRMED',
        status: 'TRIGGERED',
        setupKind: specificSetupKind,
        retestOutcome: 'confirmed',
        sourceType: 'sr_zone',
        sourceId: zone.id,
        sourceLabel: zone.label,
        levelStrength,
        levelTier: zone.tier,
        zoneRole: zone.zoneRole,
        zoneFreshness: zone.freshness,
        htfAlignment: htfAlign,
        sessionName: classifyTradingSessionBucket(c.time),
        entryZone: targets.entryZone,
        entryPrice: targets.entryPrice,
        stopLoss: targets.stopLoss,
        tp1: targets.tp1,
        tp2: targets.tp2,
        riskRewardRatio: targets.riskRewardRatio,
        tp2RiskReward: targets.tp2RiskReward,
        netRiskRewardRatio: netCalc.netRR1,
        netTp2RiskReward: netCalc.netRR2,
        confluenceScore: breakdown.netTotal,
        scoreBreakdown: breakdown,
        confirmationStatusLabel: `${bounceDir} ${formatSRSetupKindLabel(specificSetupKind)}`,
        confirmationDetails: [`Causal ${zone.tier}-Tier ${zone.label}`, `Reaction: ${paText}`, `Net R:R 1:${netCalc.netRR1.toFixed(2)}`],
        obstructionWarning: targets.obstructionWarning,
        marketStructureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
        mtfTrend: barTrend,
        paPattern: paText,
        volumeRatio: volRatio,
        hasTrendlineConfluence: false,
        marketRegime: barRegimeFeat?.regime,
        estimatedCostR: bounceCostCheck.costR,
        breakoutTime: null,
        retestTime: c.time * 1000,
        detectedAt: c.time * 1000,
        updatedAt: c.time * 1000,
        triggeredAt: c.time * 1000,
        expiredAt: null,
      };
      const bounceMarker: BreakoutRetestMarker = {
        id: `${symbol}:${timeframe}:mk:bounce:${zone.id}:${c.time}`,
        symbol,
        timeframe,
        kind: 'bounce_confirmed',
        direction: bounceDir,
        sourceType: 'sr_zone',
        sourceId: zone.id,
        sourceLabel: zone.label,
        levelStrength,
        stage: 'RETEST_CONFIRMED',
        retestOutcome: 'confirmed',
        time: c.time,
        price: roundPrice(bounceDir === 'BUY' ? c.low : c.high, c.close),
        levelPrice: roundPrice(zone.midpoint, c.close),
        volumeRatio: volRatio,
        bodyRatio: Number(bodyRatio.toFixed(2)),
        paConfirmation: paText,
        mtfTrend: barTrend,
        structureContext: `${barTrend.toUpperCase()} (Causal S&R)`,
        confluenceScore: breakdown.netTotal,
        detail: `${zone.label} ${formatSRSetupKindLabel(specificSetupKind)} (${paText})`,
      };
      emittedCandidates.push({ setup, entryIdx: i, marker: bounceMarker });
      openTradesForCausalCooldown.push({
        zoneDirKey: bounceZoneDirKey,
        record: buildSRSignalRecordFromSetup(setup, 'candle_replay'),
      });
      zoneIdsWithSignalThisBar.add(zone.id);
    }
  }

  // Per-bar causal opposing-direction arbitration, then chronological ascending proximity dedup
  const causalBarPriority = (s: SmartTradeSetupAlert): number => {
    let score = s.scoreBreakdown?.netTotal ?? s.confluenceScore;
    if (
      (s.direction === 'BUY' && s.mtfTrend === 'bullish') ||
      (s.direction === 'SELL' && s.mtfTrend === 'bearish')
    ) {
      score += 55;
    }
    if (s.zoneRole === 'major') score += 10;
    if (s.levelTier === 'S') score += 18;
    else if (s.levelTier === 'A') score += 12;
    if (s.setupKind === 'breakout_retest' || s.setupKind === 'zone_flip') score += 8;
    return score + Math.min(18, (s.netRiskRewardRatio ?? s.riskRewardRatio) * 4.5);
  };
  const bestByBar = new Map<number, { setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }>();
  for (const cand of emittedCandidates) {
    const prevBarCand = bestByBar.get(cand.entryIdx);
    if (!prevBarCand) {
      bestByBar.set(cand.entryIdx, cand);
      continue;
    }
    if (prevBarCand.setup.direction !== cand.setup.direction) {
      if (causalBarPriority(cand.setup) > causalBarPriority(prevBarCand.setup)) {
        bestByBar.set(cand.entryIdx, cand);
      }
    } else if (cand.setup.confluenceScore > prevBarCand.setup.confluenceScore) {
      bestByBar.set(cand.entryIdx, cand);
    }
  }

  const deduped: Array<{ setup: SmartTradeSetupAlert; entryIdx: number; marker: BreakoutRetestMarker }> = [];
  const sorted = Array.from(bestByBar.values()).sort(
    (a, b) => a.entryIdx - b.entryIdx || b.setup.confluenceScore - a.setup.confluenceScore
  );
  for (const cand of sorted) {
    const risk = Math.abs(cand.setup.entryPrice - cand.setup.stopLoss);
    const tol = Math.max(cand.setup.entryPrice * 0.005, risk * 1.1);
    const dup = deduped.some(
      (kept) =>
        kept.setup.direction === cand.setup.direction &&
        Math.abs(kept.entryIdx - cand.entryIdx) <= 2 &&
        Math.abs(kept.setup.entryPrice - cand.setup.entryPrice) <= tol
    );
    if (!dup) deduped.push(cand);
  }

  // Strictly causal forward grading on ALL deduped signals BEFORE display truncation!
  const allGradedFull: SRSignalHistoryRecord[] = deduped
    .map((cand) => {
      const base = buildSRSignalRecordFromSetup(cand.setup, 'candle_replay');
      const forwardBars = closedCandles.slice(cand.entryIdx + 1);
      return gradeSRSignalAgainstCandles(base, forwardBars, 'candle_replay').record;
    })
    .sort((a, b) => b.entryTime - a.entryTime);

  const strictListFull = allGradedFull.filter((r) => {
    const matchingCand = deduped.find((d) => d.setup.dedupeKey === r.dedupeKey);
    return matchingCand ? isStrictAPlusSRSetup(matchingCand.setup) : false;
  });

  // Compute statistical validation & BH-FDR across full un-truncated signal set
  const accuracy = computeSRAccuracyStats(allGradedFull);
  const setupKindBuckets = new Map<string, SRSignalHistoryRecord[]>();
  const tierBuckets = new Map<string, SRSignalHistoryRecord[]>();
  for (const r of allGradedFull) {
    const sk = setupKindBuckets.get(r.setupKind) ?? [];
    sk.push(r);
    setupKindBuckets.set(r.setupKind, sk);
    const tk = tierBuckets.get(String(r.levelTier)) ?? [];
    tk.push(r);
    tierBuckets.set(String(r.levelTier), tk);
  }
  accuracy.bySetupKind = attachFdrToBreakdownRows(accuracy.bySetupKind, setupKindBuckets);
  accuracy.byTier = attachFdrToBreakdownRows(accuracy.byTier, tierBuckets);

  const strictAPlusAccuracy = computeSRAccuracyStats(strictListFull);
  const { validationSummary, preHoldoutRecords } = validateCausalSRSplits({
    records: allGradedFull,
    candles: closedCandles,
    warmupBars,
    purgeGapBars: 6,
  });
  const calibration = computeSRCalibrationSummary(preHoldoutRecords);

  const recentDeduped = deduped.slice(-maxRecords);
  const displaySignals = allGradedFull.slice(0, maxRecords);
  const displayStrict = strictListFull.slice(0, maxRecords);

  const markerPriority = (k: BreakoutRetestMarker['kind']) => {
    switch (k) {
      case 'retest_confirmed':
      case 'bounce_confirmed':
        return 6;
      case 'breakout_confirmed':
        return 5;
      case 'retest_failed':
        return 4;
      case 'false_breakout_sweep':
        return 3;
      default:
        return 1;
    }
  };
  const causalMarkersByBarDir = new Map<string, BreakoutRetestMarker>();
  for (const mk of [...contextMarkers, ...recentDeduped.map((d) => d.marker)]) {
    const key = `${mk.time}:${mk.direction}`;
    const prevMk = causalMarkersByBarDir.get(key);
    if (
      !prevMk ||
      markerPriority(mk.kind) > markerPriority(prevMk.kind) ||
      (markerPriority(mk.kind) === markerPriority(prevMk.kind) && mk.confluenceScore > prevMk.confluenceScore)
    ) {
      causalMarkersByBarDir.set(key, mk);
    }
  }
  const causalMarkers = Array.from(causalMarkersByBarDir.values())
    .sort((a, b) => a.time - b.time)
    .slice(-80);

  void tfMs;

  return {
    signals: displaySignals,
    strictAPlusSignals: displayStrict,
    markers: causalMarkers,
    rejectedSetups: rejectedSetups.slice(-40).reverse(),
    accuracy,
    strictAPlusAccuracy,
    validationSummary,
    calibration,
    barsEvaluated: Math.max(0, lastClosedIdx - warmupBars + 1),
    warmupBars,
  };
}
