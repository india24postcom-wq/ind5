import type {
  Candle,
  InstrumentSymbol,
  SwingPoint,
  TechnicalSettings,
  Timeframe,
  Trendline,
} from '../../shared/types/index.ts';

/**
 * Institutional Bar-Index Trendline & Channel Engine.
 * Uses bar-index geometry (immune to weekend/session clock gaps), strict zero-body-cutting
 * envelope validation, spaced touch waves, bounce-magnitude scoring, and decisive
 * displacement breakout + retest detection.
 */
export function detectTrendlines(
  inputCandles: Candle[],
  swings: SwingPoint[],
  atr: number,
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  settings: TechnicalSettings
): Trendline[] {
  const candles = inputCandles.filter((c) => c.isClosed);
  if (candles.length < 30) return [];

  const safeAtr = Math.max(1e-8, atr);
  const tol = Math.max(1e-8, safeAtr * Math.max(0.18, settings.zoneTouchToleranceAtr));
  const lastIdx = candles.length - 1;
  const minPivotSep = 8;
  const confirmBars = Math.max(1, settings.pivotConfirmationCandles);
  const leftBars = Math.max(2, settings.swingSensitivity);
  const closedIdxByTime = new Map<number, number>();
  for (let i = 0; i < candles.length; i++) {
    closedIdxByTime.set(candles[i].time, i);
  }

  // Gather confirmed swings strictly mapped onto closed candle indices
  const buildCandidatePivots = (kind: 'low' | 'high'): SwingPoint[] => {
    const byIdx = new Map<number, SwingPoint>();
    for (const s of swings) {
      if (s.kind !== kind || s.confirmationStatus !== 'confirmed') continue;
      const mappedIdx = closedIdxByTime.get(s.candleTime) ?? s.candleIndex;
      if (mappedIdx < 0 || mappedIdx > lastIdx) continue;
      if (s.confirmationTime !== null && s.confirmationTime > candles[lastIdx].time) continue;
      if (s.scope === 'external' || lastIdx - mappedIdx <= 140) {
        byIdx.set(mappedIdx, { ...s, candleIndex: mappedIdx });
      }
    }

    // Ensure outer global extreme inside the lookback window obeys the same confirmation delay
    const minConfirmOffset = Math.max(confirmBars, leftBars);
    const lookbackStart = Math.max(0, candles.length - 220);
    const maxExtIdx = lastIdx - confirmBars;
    if (maxExtIdx > lookbackStart) {
      let extIdx = lookbackStart;
      for (let i = lookbackStart + 1; i <= maxExtIdx; i++) {
        if (kind === 'low' ? candles[i].low < candles[extIdx].low : candles[i].high > candles[extIdx].high) {
          extIdx = i;
        }
      }
      const hasRightConfirm = lastIdx - extIdx >= minConfirmOffset || (
        lastIdx - extIdx >= confirmBars &&
        Array.from({ length: confirmBars }, (_, k) => k + 1).every((off) =>
          kind === 'low'
            ? candles[extIdx + off].low >= candles[extIdx].low
            : candles[extIdx + off].high <= candles[extIdx].high
        )
      );
      if (!byIdx.has(extIdx) && hasRightConfirm && candles[extIdx]?.isClosed) {
        const confIdx = Math.min(lastIdx, extIdx + confirmBars);
        byIdx.set(extIdx, {
          id: `${symbol}:${timeframe}:ext:${kind}:${candles[extIdx].time}`,
          symbol,
          timeframe,
          kind,
          scope: 'external',
          structureLabel: kind === 'low' ? 'LL' : 'HH',
          price: kind === 'low' ? candles[extIdx].low : candles[extIdx].high,
          candleTime: candles[extIdx].time,
          candleIndex: extIdx,
          formationTime: candles[extIdx].time,
          confirmationTime: candles[confIdx].time,
          detectionTime: candles[confIdx].time,
          invalidationTime: null,
          confirmationStatus: 'confirmed',
        });
      }
    }

    return Array.from(byIdx.values())
      .sort((a, b) => a.candleIndex - b.candleIndex)
      .slice(-16);
  };

  const pivotLows = buildCandidatePivots('low');
  const pivotHighs = buildCandidatePivots('high');

  const evaluateLine = (
    p1: SwingPoint,
    p2: SwingPoint,
    kind: 'bullish_support' | 'bearish_resistance'
  ): Trendline | null => {
    const di = p2.candleIndex - p1.candleIndex;
    if (di < minPivotSep) return null;
    const dt = p2.candleTime - p1.candleTime;
    if (dt <= 0) return null;

    const slopePerBar = (p2.price - p1.price) / di;
    const slopePerSecond = (p2.price - p1.price) / dt;

    // Require meaningful directional slope (avoid flat horizontal lines duplicating S&R zones)
    if (kind === 'bullish_support' && slopePerBar <= safeAtr * 0.008) return null;
    if (kind === 'bearish_resistance' && slopePerBar >= -safeAtr * 0.008) return null;
    // Reject absurdly vertical 1-impulse spikes (> 1.8 ATR per bar)
    if (Math.abs(slopePerBar) > safeAtr * 1.8) return null;

    const projectAtIdx = (idx: number) => p1.price + slopePerBar * (idx - p1.candleIndex);

    // 1. Strict zero-body-cutting validation between p1 and p2
    for (let i = p1.candleIndex + 1; i < p2.candleIndex; i++) {
      const c = candles[i];
      const linePrice = projectAtIdx(i);
      const bodyLow = Math.min(c.open, c.close);
      const bodyHigh = Math.max(c.open, c.close);

      if (kind === 'bullish_support') {
        if (bodyLow < linePrice - tol * 0.25) return null;
        if (c.low < linePrice - tol * 0.7) return null;
      } else {
        if (bodyHigh > linePrice + tol * 0.25) return null;
        if (c.high > linePrice + tol * 0.7) return null;
      }
    }

    // 2. Trace spaced reaction touches & decisive displacement breakout STRICTLY after p2 is confirmed
    const p2ConfirmTime =
      p2.confirmationTime ?? candles[Math.min(lastIdx, p2.candleIndex + confirmBars)].time;
    const touchTimes: number[] = [p1.candleTime, p2.candleTime];
    const touchIndices: number[] = [p1.candleIndex, p2.candleIndex];
    const touchErrors: number[] = [0, 0];
    const reactionBouncesAtr: number[] = [];

    let breakoutIdx: number | null = null;
    let breakoutTime: number | null = null;
    let retestTime: number | null = null;
    let invalidatedAt: number | null = null;
    let consecutiveBeyond = 0;

    for (let i = p1.candleIndex + 1; i < candles.length; i++) {
      const c = candles[i];
      if (!c.isClosed) continue;
      const linePrice = projectAtIdx(i);
      const bodySize = Math.abs(c.close - c.open);

      if (!breakoutTime) {
        const isBeyond =
          kind === 'bullish_support'
            ? c.close < linePrice - tol * 0.55
            : c.close > linePrice + tol * 0.55;

        if (i > p2.candleIndex && c.time >= p2ConfirmTime && isBeyond) {
          consecutiveBeyond++;
          const strongBodyBreak =
            (kind === 'bullish_support'
              ? c.close < linePrice - tol * 0.75
              : c.close > linePrice + tol * 0.75) && bodySize >= safeAtr * 0.22;

          if (strongBodyBreak || consecutiveBeyond >= 2) {
            breakoutIdx = i;
            breakoutTime = c.time;
            continue;
          }
        } else {
          consecutiveBeyond = 0;
        }

        // Check clean spaced reaction touch (not during breakout)
        const dist =
          kind === 'bullish_support'
            ? Math.abs(c.low - linePrice)
            : Math.abs(c.high - linePrice);
        const bodyRespected =
          kind === 'bullish_support'
            ? Math.min(c.open, c.close) >= linePrice - tol * 0.35
            : Math.max(c.open, c.close) <= linePrice + tol * 0.35;

        const lastTouchedIdx = touchIndices[touchIndices.length - 1];
        if (
          i > p1.candleIndex + 3 &&
          i !== p2.candleIndex &&
          i - lastTouchedIdx >= 4 &&
          dist <= tol * 0.85 &&
          bodyRespected
        ) {
          touchIndices.push(i);
          touchTimes.push(c.time);
          touchErrors.push(dist / safeAtr);

          // Strictly causal reaction score using the touch candle itself + excursion since previous touch (zero future peek)
          const candleRange = Math.max(1e-8, c.high - c.low);
          const closePos =
            kind === 'bullish_support'
              ? (c.close - c.low) / candleRange
              : (c.high - c.close) / candleRange;
          const wickRejectAtr =
            kind === 'bullish_support'
              ? Math.max(0, Math.min(c.open, c.close) - c.low) / safeAtr
              : Math.max(0, c.high - Math.max(c.open, c.close)) / safeAtr;
          let priorExcursion = 0;
          for (let k = lastTouchedIdx + 1; k < i; k++) {
            const ex =
              kind === 'bullish_support'
                ? candles[k].high - projectAtIdx(k)
                : projectAtIdx(k) - candles[k].low;
            if (ex > priorExcursion) priorExcursion = ex;
          }
          const causalReaction = Math.min(3.5, closePos * 0.9 + wickRejectAtr * 1.1 + (priorExcursion / safeAtr) * 0.35);
          reactionBouncesAtr.push(causalReaction);
        }
      } else if (breakoutIdx !== null && i > breakoutIdx) {
        // Post-breakout retest & invalidation check
        if (!retestTime && c.low <= linePrice + tol && c.high >= linePrice - tol) {
          const rejectedBreakSide =
            kind === 'bullish_support' ? c.close < linePrice + tol * 0.25 : c.close > linePrice - tol * 0.25;
          if (rejectedBreakSide) retestTime = c.time;
        }
        if (kind === 'bullish_support' && c.close > linePrice + safeAtr * 1.35) {
          invalidatedAt = c.time;
          break;
        }
        if (kind === 'bearish_resistance' && c.close < linePrice - safeAtr * 1.35) {
          invalidatedAt = c.time;
          break;
        }
      }
    }

    const touches = touchTimes.length;
    const isConfirmed = touches >= settings.trendlineMinTouches;
    if (!isConfirmed && !settings.showProvisional) return null;

    if (breakoutIdx !== null && !retestTime && !invalidatedAt && lastIdx - breakoutIdx > 32) {
      invalidatedAt = candles[Math.min(lastIdx, breakoutIdx + 32)].time;
    }

    const status: Trendline['status'] = invalidatedAt
      ? 'invalidated'
      : retestTime
        ? 'retested'
        : breakoutTime
          ? 'broken'
          : isConfirmed
            ? 'confirmed'
            : 'provisional';

    const avgReactionAtr =
      reactionBouncesAtr.length > 0
        ? reactionBouncesAtr.reduce((s, v) => s + v, 0) / reactionBouncesAtr.length
        : 0.7;
    const avgErrAtr =
      touchErrors.reduce((s, v) => s + v, 0) / Math.max(1, touchErrors.length);
    const recencyBonus = Math.max(0, 18 - (lastIdx - touchIndices[touchIndices.length - 1]) * 0.14);
    const spanBonus = Math.min(24, (touchIndices[touchIndices.length - 1] - p1.candleIndex) * 0.25);
    const activeBonus = status === 'confirmed' ? 18 : status === 'retested' ? 10 : status === 'broken' ? 4 : 0;

    const qualityScore = Math.round(
      Math.max(
        20,
        Math.min(
          100,
          touches * 18 + avgReactionAtr * 10 + spanBonus + recencyBonus + activeBonus - avgErrAtr * 15
        )
      )
    );

    return {
      id: `${symbol}:${timeframe}:tl:${kind}:${p1.candleTime}:${p2.candleTime}`,
      symbol,
      timeframe,
      kind,
      p1Time: p1.candleTime,
      p1Price: p1.price,
      p2Time: p2.candleTime,
      p2Price: p2.price,
      p1Index: p1.candleIndex,
      p2Index: p2.candleIndex,
      slopePerBar,
      qualityScore,
      anchorType: 'wick',
      slopePerSecond,
      touches,
      touchTimes,
      status,
      breakoutTime,
      retestTime,
      currentProjectedPrice: projectAtIdx(lastIdx),
      formationTime: p1.candleTime,
      confirmationTime: isConfirmed ? p2.confirmationTime : null,
      detectionTime: p2.detectionTime,
      invalidationTime: invalidatedAt,
      confirmationStatus:
        status === 'invalidated'
          ? 'invalidated'
          : status === 'provisional'
            ? 'provisional'
            : 'confirmed',
    };
  };

  const selectDistinctLines = (candidates: Trendline[]): Trendline[] => {
    const sorted = candidates
      .filter((tl) => tl.status !== 'invalidated')
      .sort(
        (a, b) =>
          (b.status === 'confirmed' ? 1 : 0) - (a.status === 'confirmed' ? 1 : 0) ||
          (b.qualityScore ?? 0) - (a.qualityScore ?? 0) ||
          b.touches - a.touches ||
          b.p2Time - a.p2Time
      );

    const kept: Trendline[] = [];
    for (const tl of sorted) {
      const duplicate = kept.some(
        (k) =>
          Math.abs(k.currentProjectedPrice - tl.currentProjectedPrice) < safeAtr * 0.85 &&
          Math.abs((k.p1Index ?? 0) - (tl.p1Index ?? 0)) < 12
      );
      if (!duplicate) kept.push(tl);
      if (kept.length >= 2) break;
    }
    return kept;
  };

  const bullRaw: Trendline[] = [];
  for (let i = 0; i < pivotLows.length; i++) {
    for (let j = i + 1; j < pivotLows.length; j++) {
      const tl = evaluateLine(pivotLows[i], pivotLows[j], 'bullish_support');
      if (tl) bullRaw.push(tl);
    }
  }

  const bearRaw: Trendline[] = [];
  for (let i = 0; i < pivotHighs.length; i++) {
    for (let j = i + 1; j < pivotHighs.length; j++) {
      const tl = evaluateLine(pivotHighs[i], pivotHighs[j], 'bearish_resistance');
      if (tl) bearRaw.push(tl);
    }
  }

  const bestBull = selectDistinctLines(bullRaw);
  const bestBear = selectDistinctLines(bearRaw);

  // Attach parallel channel offset onto the primary line when slopes match cleanly (no duplicate line clutter)
  if (bestBull.length > 0 && bestBear.length > 0) {
    const b = bestBull[0];
    const r = bestBear[0];
    const bSlope = b.slopePerBar ?? 0;
    const rSlope = r.slopePerBar ?? 0;
    const relSlopeDiff =
      Math.abs(bSlope - rSlope) / Math.max(1e-12, Math.abs(bSlope) + Math.abs(rSlope));
    if (relSlopeDiff < 0.3) {
      b.channelOffset = r.currentProjectedPrice - b.currentProjectedPrice;
    }
  }

  return [...bestBull, ...bestBear];
}
