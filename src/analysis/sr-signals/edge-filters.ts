import { classifyMarketRegimesCausally, type CausalRegimeBarFeature } from '../../backtest/discovery/regime.ts';
import { getContractSpec } from '../../shared/constants/index.ts';
import type {
  Candle,
  InstrumentSymbol,
  MarketRegimeType,
  SRSignalSetupKind,
  Timeframe,
} from '../../shared/types/index.ts';

export interface CausalStructureSwing {
  price: number;
  candleTime: number;
  confirmTime: number;
  kind: 'high' | 'low';
  scope: 'external' | 'internal';
}

export function computeEstimatedRoundTripBps(
  symbol: InstrumentSymbol,
  volatilitySpreadScale = 1.0
): number {
  const spec = getContractSpec(symbol);
  if (!spec) return 14;
  const volMult = Math.max(1.0, Math.min(1.6, volatilitySpreadScale));
  return Number(
    (
      spec.defaultSpreadBps * volMult +
      spec.slippageBps * 2 * volMult +
      spec.commissionBps * 2
    ).toFixed(2)
  );
}

export function computeSetupCostR(
  symbol: InstrumentSymbol,
  entryPrice: number,
  stopLoss: number,
  volatilitySpreadScale = 1.0
): number {
  const risk = Math.abs(entryPrice - stopLoss);
  if (
    !(risk > 0) ||
    !(entryPrice > 0) ||
    !Number.isFinite(entryPrice) ||
    !Number.isFinite(risk)
  ) {
    return 0;
  }
  const bps = computeEstimatedRoundTripBps(symbol, volatilitySpreadScale);
  const costPrice = entryPrice * (bps / 10_000);
  return Number((costPrice / risk).toFixed(3));
}

export function computeNetRiskReward(params: {
  entryPrice: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  costR: number;
}): {
  grossRR1: number;
  grossRR2: number;
  netRR1: number;
  netRR2: number;
} {
  const risk = Math.max(1e-8, Math.abs(params.entryPrice - params.stopLoss));
  const grossRR1 = Number((Math.abs(params.tp1 - params.entryPrice) / risk).toFixed(2));
  const grossRR2 = Number((Math.abs(params.tp2 - params.entryPrice) / risk).toFixed(2));
  const netRR1 = Number((grossRR1 - params.costR).toFixed(2));
  const netRR2 = Number((grossRR2 - params.costR).toFixed(2));
  return { grossRR1, grossRR2, netRR1, netRR2 };
}

/**
 * Maximum acceptable execution cost in R-multiples before micro-stop fee bleed makes edge unviable.
 * Note: Intraday 5m/15m/1H BTC/ETH structural ATR stops naturally incur ~0.20R-0.42R round-trip
 * fees at 13.5 bps; net viability is enforced jointly with `minNetRiskReward` (>= 1.25R net).
 */
export function getMaxAllowedCostR(timeframe: Timeframe): number {
  if (
    timeframe === '4H' ||
    timeframe === '6H' ||
    timeframe === '12H' ||
    timeframe === '1D' ||
    timeframe === '1W' ||
    timeframe === '1M'
  ) {
    return 0.28;
  }
  if (timeframe === '1H' || timeframe === '2H' || timeframe === '30m') {
    return 0.44;
  }
  return 0.48;
}

export function isCostRatioAcceptable(
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  entryPrice: number,
  stopLoss: number,
  tp1?: number,
  minNetRiskReward = 1.15,
  volatilitySpreadScale = 1.0
): {
  ok: boolean;
  costR: number;
  maxCostR: number;
  netRR1?: number;
  reason?: string;
} {
  const costR = computeSetupCostR(symbol, entryPrice, stopLoss, volatilitySpreadScale);
  const maxCostR = getMaxAllowedCostR(timeframe);
  if (costR > maxCostR) {
    return {
      ok: false,
      costR,
      maxCostR,
      reason: `Execution cost ${costR.toFixed(2)}R exceeds ${maxCostR.toFixed(2)}R micro-stop ceiling`,
    };
  }
  if (typeof tp1 === 'number' && Number.isFinite(tp1)) {
    const risk = Math.max(1e-8, Math.abs(entryPrice - stopLoss));
    const grossRR1 = Math.abs(tp1 - entryPrice) / risk;
    const netRR1 = Number((grossRR1 - costR).toFixed(2));
    if (netRR1 < minNetRiskReward) {
      return {
        ok: false,
        costR,
        maxCostR,
        netRR1,
        reason: `Net R:R ${netRR1.toFixed(2)} after ${costR.toFixed(2)}R cost is below ${minNetRiskReward.toFixed(2)} minimum`,
      };
    }
    return { ok: true, costR, maxCostR, netRR1 };
  }
  return { ok: true, costR, maxCostR };
}

export function isRegimeCompatibleForSR(params: {
  regime: MarketRegimeType;
  setupKind: SRSignalSetupKind;
  timeframe: Timeframe;
  adx?: number;
  efficiencyRatio?: number;
  hasBoundedRange?: boolean;
}): { allowed: boolean; reason?: string } {
  const {
    regime,
    setupKind,
    timeframe,
    adx = 20,
    efficiencyRatio = 0.25,
    hasBoundedRange = true,
  } = params;

  const isIntraday =
    timeframe === '1m' ||
    timeframe === '3m' ||
    timeframe === '5m' ||
    timeframe === '15m' ||
    timeframe === '30m' ||
    timeframe === '1H' ||
    timeframe === '2H';

  // Range-bound rejection is designed for Ranging / Low-Vol bounded corridors
  if (setupKind === 'range_rejection') {
    if (regime === 'Ranging' || regime === 'Low Volatility' || regime === 'Transitional') {
      if (!hasBoundedRange) {
        return {
          allowed: false,
          reason: 'Filtered: Range rejection requires bounded S&R corridor',
        };
      }
      return { allowed: true };
    }
    if (regime === 'Trending' && adx >= 30 && efficiencyRatio >= 0.4) {
      return {
        allowed: false,
        reason: 'Filtered: Strong trending impulse — range fade blocked',
      };
    }
    return { allowed: true };
  }

  // Failed breakouts & liquidity sweep reversals thrive on stop-hunts and range traps
  if (setupKind === 'failed_breakout' || setupKind === 'liquidity_sweep_reversal') {
    if (regime === 'Low Volatility' && isIntraday && adx < 14 && efficiencyRatio < 0.16) {
      return {
        allowed: false,
        reason: 'Filtered: Dead low-volatility compression',
      };
    }
    return { allowed: true };
  }

  // Legacy 'bounce_reversal' preserved strict behavior in Ranging (regression compatibility)
  if (regime === 'Ranging') {
    return {
      allowed: false,
      reason: `Filtered: ${setupKind} blocked in Ranging low-ADX regime`,
    };
  }

  if (regime === 'Low Volatility' && isIntraday) {
    return {
      allowed: false,
      reason: 'Filtered: Low Volatility intraday compression',
    };
  }

  const isBreakoutOrTrendFamily =
    setupKind === 'breakout_retest' ||
    setupKind === 'confirmed_breakout' ||
    setupKind === 'trend_continuation' ||
    setupKind === 'zone_flip';

  if (isBreakoutOrTrendFamily && isIntraday) {
    if (regime === 'Trending' && (adx < 21 || efficiencyRatio < 0.24)) {
      return {
        allowed: false,
        reason: `Filtered: Weak trending chop (ADX ${adx.toFixed(1)}, ER ${efficiencyRatio.toFixed(2)}) for ${setupKind}`,
      };
    }
  }

  return { allowed: true };
}

export function computeCausalRegimeSeriesSafe(candles: Candle[]): CausalRegimeBarFeature[] {
  if (candles.length === 0) return [];
  return classifyMarketRegimesCausally(candles);
}

/**
 * Computes strictly causal per-bar trend aligned with live `buildMarketStructureState` + `detectBosChoch`
 * (combining causal external swing sequence + confirmed BOS/MSS structure breaks + EMA slope tie-break).
 */
export function computeCausalStructureTrendSeries(
  candles: Candle[],
  swings: CausalStructureSwing[]
): Array<'bullish' | 'bearish' | 'consolidation'> {
  const n = candles.length;
  const out = new Array<'bullish' | 'bearish' | 'consolidation'>(n).fill('consolidation');
  if (n < 20) return out;

  const externalSwings = swings
    .filter((s) => s.scope === 'external')
    .sort((a, b) => a.confirmTime - b.confirmTime);

  const k20 = 2 / 21;
  const k50 = 2 / 51;
  let ema20 = candles[0].close;
  let ema50 = candles[0].close;

  let swingIdx = 0;
  let activeHigh: CausalStructureSwing | null = null;
  let activeLow: CausalStructureSwing | null = null;
  let prevHigh: number | null = null;
  let prevLow: number | null = null;
  let lastHighLabel: 'HH' | 'LH' | null = null;
  let lastLowLabel: 'HL' | 'LL' | null = null;
  let latestExtBreakDir: 'bullish' | 'bearish' | null = null;

  for (let i = 0; i < n; i++) {
    const c = candles[i];
    if (i > 0) {
      ema20 = c.close * k20 + ema20 * (1 - k20);
      ema50 = c.close * k50 + ema50 * (1 - k50);
    }

    while (swingIdx < externalSwings.length && externalSwings[swingIdx].confirmTime <= c.time) {
      const s = externalSwings[swingIdx];
      if (s.kind === 'high') {
        if (prevHigh !== null) {
          lastHighLabel = s.price > prevHigh ? 'HH' : 'LH';
        }
        prevHigh = s.price;
        activeHigh = s;
      } else {
        if (prevLow !== null) {
          lastLowLabel = s.price > prevLow ? 'HL' : 'LL';
        }
        prevLow = s.price;
        activeLow = s;
      }
      swingIdx++;
    }

    if (activeHigh && c.close > activeHigh.price) {
      latestExtBreakDir = 'bullish';
      activeHigh = null;
    }
    if (activeLow && c.close < activeLow.price) {
      latestExtBreakDir = 'bearish';
      activeLow = null;
    }

    if (i < 18) continue;

    let swingTrend: 'bullish' | 'bearish' | 'consolidation' = 'consolidation';
    if (lastHighLabel === 'HH' && lastLowLabel === 'HL') swingTrend = 'bullish';
    else if (lastHighLabel === 'LH' && lastLowLabel === 'LL') swingTrend = 'bearish';
    else if (lastHighLabel === 'HH' && prevLow !== null) swingTrend = 'bullish';
    else if (lastLowLabel === 'LL' && prevHigh !== null) swingTrend = 'bearish';

    const structureTrend = latestExtBreakDir ?? swingTrend;
    const slopeRef = candles[Math.max(0, i - 10)].close;
    const emaTrend: 'bullish' | 'bearish' | 'consolidation' =
      c.close > ema20 && ema20 > ema50 && c.close > slopeRef
        ? 'bullish'
        : c.close < ema20 && ema20 < ema50 && c.close < slopeRef
          ? 'bearish'
          : 'consolidation';

    if (structureTrend !== 'consolidation') {
      out[i] = structureTrend;
    } else {
      out[i] = emaTrend;
    }
  }

  return out;
}

const CORRELATED_SYMBOL_PEERS: Record<InstrumentSymbol, InstrumentSymbol[]> = {
  BTCUSDT: ['ETHUSDT'],
  ETHUSDT: ['BTCUSDT'],
  XAUUSD: ['XAGUSD'],
  XAGUSD: ['XAUUSD'],
};

export function areCorrelatedInstruments(a: InstrumentSymbol, b: InstrumentSymbol): boolean {
  if (a === b) return false;
  return CORRELATED_SYMBOL_PEERS[a]?.includes(b) ?? false;
}
