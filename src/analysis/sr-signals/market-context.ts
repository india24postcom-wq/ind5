import { TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  AdvancedSRZone,
  BreakoutRetestMarker,
  Candle,
  MarketStructureState,
  SignalDirection,
  SmartTradeSetupAlert,
  SRMarketContext,
  SRMarketContextState,
  SRRejectedSetup,
  Timeframe,
  Trendline,
} from '../../shared/types/index.ts';

function projectLineAtIndex(
  tl: Trendline,
  closedCandles: Candle[],
  idx: number,
  timeToIndex?: Map<number, number>
): { price: number; slopePerBar: number } {
  const p1Idx = timeToIndex?.get(tl.p1Time) ?? tl.p1Index ?? 0;
  const p2Idx = timeToIndex?.get(tl.p2Time) ?? tl.p2Index ?? Math.max(p1Idx + 1, idx);
  const di = Math.max(1, p2Idx - p1Idx);
  const slopePerBar =
    typeof tl.slopePerBar === 'number' && Number.isFinite(tl.slopePerBar)
      ? tl.slopePerBar
      : (tl.p2Price - tl.p1Price) / di;
  if (Number.isFinite(tl.slopePerBar) || tl.p1Index !== undefined) {
    return {
      price: tl.p1Price + slopePerBar * (idx - p1Idx),
      slopePerBar,
    };
  }
  const slopePerSec =
    tl.slopePerSecond !== undefined
      ? tl.slopePerSecond
      : (tl.p2Price - tl.p1Price) / Math.max(1, tl.p2Time - tl.p1Time);
  const barTime = closedCandles[idx]?.time ?? tl.p2Time;
  return {
    price: tl.p1Price + slopePerSec * (barTime - tl.p1Time),
    slopePerBar,
  };
}

export function detectContractingTrendlines(params: {
  trendlines: Trendline[];
  closedCandles: Candle[];
  atr: number;
  timeToIndex?: Map<number, number>;
}): SRMarketContext['contractingApex'] {
  const { trendlines, closedCandles, atr, timeToIndex } = params;
  if (trendlines.length < 2 || closedCandles.length === 0) return null;
  const safeAtr = Math.max(1e-8, atr);
  const lastIdx = closedCandles.length - 1;

  const bullLines = trendlines.filter(
    (tl) => tl.kind === 'bullish_support' && tl.status !== 'invalidated'
  );
  const bearLines = trendlines.filter(
    (tl) => tl.kind === 'bearish_resistance' && tl.status !== 'invalidated'
  );
  if (bullLines.length === 0 || bearLines.length === 0) return null;

  let best: SRMarketContext['contractingApex'] = null;
  for (const bull of bullLines) {
    const bullProj = projectLineAtIndex(bull, closedCandles, lastIdx, timeToIndex);
    if (bullProj.slopePerBar <= 0) continue;
    for (const bear of bearLines) {
      const bearProj = projectLineAtIndex(bear, closedCandles, lastIdx, timeToIndex);
      if (bearProj.slopePerBar >= 0) continue;

      const spread = bearProj.price - bullProj.price;
      const spreadAtr = spread / safeAtr;
      const convRate = bullProj.slopePerBar - bearProj.slopePerBar;
      if (convRate <= 1e-8) continue;

      const barsToApex = spread / convRate;
      const isContracting =
        spread >= -safeAtr * 0.6 &&
        spreadAtr <= 2.4 &&
        barsToApex >= -3 &&
        barsToApex <= 18;

      if (
        isContracting &&
        (!best || Math.abs(barsToApex) < Math.abs(best.barsToApex ?? Infinity))
      ) {
        best = {
          active: true,
          barsToApex: Number(barsToApex.toFixed(1)),
          spreadAtr: Number(spreadAtr.toFixed(2)),
          bullLinePrice: bullProj.price,
          bearLinePrice: bearProj.price,
        };
      }
    }
  }

  return best;
}

export function classifySRMarketContext(params: {
  timeframe: Timeframe;
  closedCandles: Candle[];
  atr: number;
  currentPrice: number;
  zones: AdvancedSRZone[];
  trendlines: Trendline[];
  marketStructure?: MarketStructureState;
  mtfConsensus: 'bullish' | 'bearish' | 'consolidation';
  regimeFeat?: { regime: string; adx: number; efficiencyRatio: number } | null;
  timeToIndex?: Map<number, number>;
}): SRMarketContext {
  const {
    timeframe,
    closedCandles,
    atr,
    currentPrice,
    zones,
    trendlines,
    marketStructure,
    mtfConsensus,
    regimeFeat,
    timeToIndex,
  } = params;
  const safeAtr = Math.max(1e-8, atr);
  const tfSec = TIMEFRAME_SECONDS[timeframe] ?? 900;
  const lastClosedTime = closedCandles[closedCandles.length - 1]?.time ?? 0;

  const contractingApex = detectContractingTrendlines({
    trendlines,
    closedCandles,
    atr: safeAtr,
    timeToIndex,
  });

  const confirmedBreaks = (marketStructure?.breaks ?? []).filter(
    (b) => b.confirmationStatus === 'confirmed'
  );
  const latestBreak =
    confirmedBreaks.length > 0 ? confirmedBreaks[confirmedBreaks.length - 1] : null;
  const isRecentBreak =
    Boolean(latestBreak) &&
    lastClosedTime > 0 &&
    lastClosedTime - (latestBreak?.breakTime ?? 0) <= tfSec * 10;

  const recentReversalBreak =
    isRecentBreak && latestBreak && (latestBreak.type === 'CHoCH' || latestBreak.type === 'MSS')
      ? {
          type: latestBreak.type,
          direction: latestBreak.direction,
          breakTime: latestBreak.breakTime,
        }
      : null;

  const nearestSup = zones
    .filter((z) => z.status !== 'Invalidated' && z.kind === 'support' && z.upper <= currentPrice + safeAtr * 0.5)
    .sort((a, b) => b.upper - a.upper)[0];
  const nearestRes = zones
    .filter((z) => z.status !== 'Invalidated' && z.kind === 'resistance' && z.lower >= currentPrice - safeAtr * 0.5)
    .sort((a, b) => a.lower - b.lower)[0];
  const corridorAtr =
    nearestSup && nearestRes ? (nearestRes.lower - nearestSup.upper) / safeAtr : null;

  const reasons: string[] = [];
  let state: SRMarketContextState;
  let bias: 'bullish' | 'bearish' | 'consolidation';

  if (contractingApex?.active) {
    state = 'CONTRACTING';
    bias = 'consolidation';
    reasons.push(
      `Ascending support & descending resistance converging (${contractingApex.spreadAtr} ATR apart, ~${contractingApex.barsToApex} bars to apex)`
    );
  } else if (
    recentReversalBreak &&
    (mtfConsensus === 'consolidation' || recentReversalBreak.direction !== mtfConsensus)
  ) {
    state = 'TRANSITIONING';
    bias = recentReversalBreak.direction;
    reasons.push(
      `Recent confirmed ${recentReversalBreak.direction.toUpperCase()} ${recentReversalBreak.type} during structural shift`
    );
  } else if (
    (regimeFeat && regimeFeat.adx < 19 && regimeFeat.efficiencyRatio < 0.27) ||
    (mtfConsensus === 'consolidation' && corridorAtr !== null && corridorAtr <= 3.6)
  ) {
    state = 'RANGING';
    bias = 'consolidation';
    reasons.push(
      corridorAtr !== null && corridorAtr <= 3.6
        ? `Bounded corridor (${corridorAtr.toFixed(1)} ATR between S&R)`
        : `Low directional efficiency (ADX ${regimeFeat?.adx.toFixed(1) ?? '—'})`
    );
  } else if (mtfConsensus === 'bullish') {
    state = 'BULLISH_TREND';
    bias = 'bullish';
    reasons.push('MTF & higher-timeframe structure aligned bullish');
  } else if (mtfConsensus === 'bearish') {
    state = 'BEARISH_TREND';
    bias = 'bearish';
    reasons.push('MTF & higher-timeframe structure aligned bearish');
  } else {
    state = 'TRANSITIONING';
    bias = marketStructure?.trend ?? 'consolidation';
    reasons.push('Mixed MTF bias — awaiting decisive breakout or aligned shift');
  }

  return {
    state,
    bias,
    contractingApex,
    recentBreak: latestBreak
      ? {
          type: latestBreak.type,
          direction: latestBreak.direction,
          breakTime: latestBreak.breakTime,
        }
      : null,
    adx: regimeFeat ? Number(regimeFeat.adx.toFixed(2)) : null,
    efficiencyRatio: regimeFeat ? Number(regimeFeat.efficiencyRatio.toFixed(3)) : null,
    reasons,
  };
}

export function computeArbitrationPriority(
  setup: SmartTradeSetupAlert,
  marketContext: SRMarketContext,
  mtfConsensus: 'bullish' | 'bearish' | 'consolidation'
): number {
  let score = setup.scoreBreakdown?.netTotal ?? setup.confluenceScore;
  if (
    (setup.direction === 'BUY' && mtfConsensus === 'bullish') ||
    (setup.direction === 'SELL' && mtfConsensus === 'bearish')
  ) {
    score += 55;
  }
  if (
    marketContext.state === 'TRANSITIONING' &&
    marketContext.recentBreak &&
    ((setup.direction === 'BUY' && marketContext.recentBreak.direction === 'bullish') ||
      (setup.direction === 'SELL' && marketContext.recentBreak.direction === 'bearish'))
  ) {
    score += 36;
  } else if (
    (setup.direction === 'BUY' && marketContext.bias === 'bullish') ||
    (setup.direction === 'SELL' && marketContext.bias === 'bearish')
  ) {
    score += 22;
  }

  if (setup.sourceType === 'confluence') score += 24;
  else if (setup.sourceType === 'sr_zone') score += 18;
  else score += 4;

  if (setup.zoneRole === 'major') score += 10;
  if (setup.levelTier === 'S') score += 18;
  else if (setup.levelTier === 'A') score += 12;
  else if (setup.levelTier === 'TL') score += 4;

  switch (setup.setupKind) {
    case 'breakout_retest':
    case 'zone_flip':
      score += 8;
      break;
    case 'liquidity_sweep_reversal':
    case 'failed_breakout':
      score += 7;
      break;
    case 'trend_continuation':
    case 'confirmed_breakout':
      score += 6;
      break;
    case 'range_rejection':
      score += marketContext.state === 'RANGING' ? 9 : 2;
      break;
    default:
      score += 4;
      break;
  }

  const effRR = setup.netRiskRewardRatio ?? setup.riskRewardRatio;
  score += Math.min(18, effRR * 4.5);
  return score;
}

export function arbitrateSRSetups(params: {
  setups: SmartTradeSetupAlert[];
  approachCandidates: Array<{
    setup: SmartTradeSetupAlert;
    marker: BreakoutRetestMarker;
    distAtr: number;
  }>;
  marketContext: SRMarketContext;
  mtfConsensus: 'bullish' | 'bearish' | 'consolidation';
  requireMtfAlignment: boolean;
  atr: number;
  nowMs: number;
}): {
  setups: SmartTradeSetupAlert[];
  approachCandidates: Array<{
    setup: SmartTradeSetupAlert;
    marker: BreakoutRetestMarker;
    distAtr: number;
  }>;
  rejectedSetups: SRRejectedSetup[];
} {
  const {
    setups,
    approachCandidates,
    marketContext,
    mtfConsensus,
    requireMtfAlignment,
    atr,
    nowMs,
  } = params;
  const safeAtr = Math.max(1e-8, atr);
  const rejectedSetups: SRRejectedSetup[] = [];

  const expireSetup = (
    s: SmartTradeSetupAlert,
    reason: string,
    category: SRRejectedSetup['category'] = 'arbitration'
  ): SmartTradeSetupAlert => {
    if (s.status !== 'EXPIRED') {
      rejectedSetups.push({
        id: `rej:${s.id}:${category}`,
        symbol: s.symbol,
        timeframe: s.timeframe,
        direction: s.direction,
        setupKind: s.setupKind ?? 'breakout_retest',
        sourceLabel: s.sourceLabel,
        time: Math.floor((s.retestTime ?? s.updatedAt ?? nowMs) / 1000),
        price: s.entryPrice,
        score: s.confluenceScore,
        reason,
        category,
      });
    }
    return {
      ...s,
      status: 'EXPIRED',
      retestOutcome: s.stage === 'RETEST_CONFIRMED' ? 'failed' : s.retestOutcome,
      confirmationStatusLabel: `Superseded (${reason})`,
      marketContextState: marketContext.state,
      expiredAt: s.expiredAt ?? nowMs,
      expiryReason: s.expiryReason ?? reason,
    };
  };

  // 1. Tag context & filter/expire traps inside CONTRACTING triangle apex or MTF-flipped stale triggers
  const preArbitrated: SmartTradeSetupAlert[] = setups.map((raw) => {
    const s: SmartTradeSetupAlert = {
      ...raw,
      marketContextState: marketContext.state,
    };
    if (s.status === 'EXPIRED') return s;

    const isCounterTrendReversal =
      s.setupKind === 'liquidity_sweep_reversal' ||
      s.setupKind === 'failed_breakout' ||
      s.setupKind === 'range_rejection';

    // Live MTF contradiction check for TRIGGERED RETEST_CONFIRMED setups
    if (
      s.stage === 'RETEST_CONFIRMED' &&
      s.status === 'TRIGGERED' &&
      requireMtfAlignment &&
      mtfConsensus !== 'consolidation'
    ) {
      const mtfOpposes =
        (s.direction === 'BUY' && mtfConsensus === 'bearish') ||
        (s.direction === 'SELL' && mtfConsensus === 'bullish');
      const legitCounterEvidence =
        (marketContext.state === 'TRANSITIONING' &&
          marketContext.recentBreak !== null &&
          ((s.direction === 'BUY' && marketContext.recentBreak.direction === 'bullish') ||
            (s.direction === 'SELL' && marketContext.recentBreak.direction === 'bearish')) &&
          s.levelStrength === 'Strong') ||
        (isCounterTrendReversal &&
          s.levelStrength === 'Strong' &&
          s.confluenceScore >= 78);

      if (mtfOpposes && !legitCounterEvidence) {
        return expireSetup(
          s,
          `Contradicts live MTF ${mtfConsensus.toUpperCase()} trend without strong CHoCH/Sweep reversal`,
          'mtf_conflict'
        );
      }
    }

    // Contracting triangle apex trap check
    if (marketContext.state === 'CONTRACTING' && marketContext.contractingApex?.active) {
      const apex = marketContext.contractingApex;
      const bullLine = apex.bullLinePrice;
      const bearLine = apex.bearLinePrice;
      if (bullLine !== null && bearLine !== null) {
        const lowBound = Math.min(bullLine, bearLine);
        const highBound = Math.max(bullLine, bearLine);
        const insideApex =
          s.entryPrice >= lowBound - safeAtr * 0.2 && s.entryPrice <= highBound + safeAtr * 0.2;
        if (s.sourceType === 'trendline' && s.stage === 'BREAKOUT_CONFIRMED' && insideApex) {
          return expireSetup(
            s,
            'Contracting apex breakout inside opposing boundary — wait for clear exit',
            'regime'
          );
        }
        if (s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED') {
          const trappedRoom =
            s.direction === 'BUY'
              ? s.sourceType === 'trendline' && s.entryPrice < bearLine + safeAtr * 0.05
              : s.sourceType === 'trendline' && s.entryPrice > bullLine - safeAtr * 0.05;
          const weakVolInsideApex =
            insideApex && s.volumeRatio !== null && s.volumeRatio < 1.1 && s.sourceType === 'trendline';
          if (trappedRoom || weakVolInsideApex) {
            return expireSetup(
              s,
              'Contracting apex overlap: wait for decisive breakout & outside retest',
              'regime'
            );
          }
        }
      }
    }

    return s;
  });

  // 2. Deterministic single-direction arbitration on active TRIGGERED RETEST_CONFIRMED setups
  //    Also check if two nearly-equal opposing setups cancel each other out -> NO TRADE!
  const triggered = preArbitrated.filter(
    (s) => s.status === 'TRIGGERED' && s.stage === 'RETEST_CONFIRMED'
  );
  let winningTriggered: SmartTradeSetupAlert | null = null;
  let opposingStalemate = false;
  if (triggered.length > 0) {
    const ranked = [...triggered].sort((a, b) => {
      const pa = computeArbitrationPriority(a, marketContext, mtfConsensus);
      const pb = computeArbitrationPriority(b, marketContext, mtfConsensus);
      return (
        pb - pa ||
        (b.retestTime ?? b.updatedAt) - (a.retestTime ?? a.updatedAt)
      );
    });
    const best = ranked[0];
    const bestScore = computeArbitrationPriority(best, marketContext, mtfConsensus);
    const bestOpp = ranked.find((r) => r.direction !== best.direction);
    if (bestOpp) {
      const oppScore = computeArbitrationPriority(bestOpp, marketContext, mtfConsensus);
      // If strong opposing active signals occur on the same symbol within 5 priority points & MTF is neutral -> NO TRADE
      if (Math.abs(bestScore - oppScore) < 5 && mtfConsensus === 'consolidation') {
        opposingStalemate = true;
      }
    }
    winningTriggered = opposingStalemate ? null : best;
  }

  const arbitratedSetups = preArbitrated.map((s) => {
    if (s.status === 'EXPIRED') return s;
    if (opposingStalemate && s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED') {
      return expireSetup(
        s,
        'Conflicting equal-strength BUY & SELL structures in neutral MTF -> NO TRADE',
        'arbitration'
      );
    }
    if (winningTriggered && s.direction !== winningTriggered.direction) {
      return expireSetup(
        s,
        `Arbitrated out by higher-conviction ${winningTriggered.direction} setup`,
        'arbitration'
      );
    }
    return s;
  });

  // Check if active BREAKOUT_CONFIRMED setups exist in both directions -> keep highest priority direction only
  const activeBreakouts = arbitratedSetups.filter(
    (s) => s.status === 'ACTIVE' && s.stage === 'BREAKOUT_CONFIRMED'
  );
  let finalSetups = arbitratedSetups;
  if (!winningTriggered && !opposingStalemate && activeBreakouts.length > 1) {
    const dirs = new Set(activeBreakouts.map((b) => b.direction));
    if (dirs.size > 1) {
      const topBo = [...activeBreakouts].sort(
        (a, b) =>
          computeArbitrationPriority(b, marketContext, mtfConsensus) -
          computeArbitrationPriority(a, marketContext, mtfConsensus)
      )[0];
      finalSetups = arbitratedSetups.map((s) =>
        s.status === 'ACTIVE' && s.direction !== topBo.direction
          ? expireSetup(
              s,
              `Opposing breakout superseded by ${topBo.direction} priority`,
              'arbitration'
            )
          : s
      );
    }
  }

  // 3. Filter APPROACH candidates so watches do not contradict triggered trades or fire inside contracting apexes
  const filteredApproaches = approachCandidates
    .map((cand) => ({
      ...cand,
      setup: { ...cand.setup, marketContextState: marketContext.state },
    }))
    .filter((cand) => {
      if (winningTriggered && cand.setup.direction !== winningTriggered.direction) {
        return false;
      }
      if (
        marketContext.state === 'CONTRACTING' &&
        (cand.setup.sourceType === 'trendline' || cand.setup.levelTier === 'TL')
      ) {
        return false;
      }
      return true;
    });

  return {
    setups: finalSetups,
    approachCandidates: filteredApproaches,
    rejectedSetups,
  };
}
