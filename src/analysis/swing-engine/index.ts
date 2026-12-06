import type {
  Candle,
  InstrumentSymbol,
  SwingPoint,
  TechnicalSettings,
  Timeframe,
} from '../../shared/types/index.ts';

/**
 * Computes Wilder-smoothed or simple ATR series and latest ATR value.
 */
export function computeATR(candles: Candle[], period = 14): number {
  if (candles.length < 2) {
    return candles[0] ? Math.max(1e-8, candles[0].high - candles[0].low) : 1;
  }
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const prevClose = candles[i - 1].close;
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose)
    );
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  const avg = slice.reduce((a, b) => a + b, 0) / Math.max(1, slice.length);
  return Math.max(1e-8, avg);
}

export function computeAverageVolume(candles: Candle[], period = 20): number {
  if (candles.length === 0) return 0;
  const slice = candles.slice(-period);
  return slice.reduce((acc, c) => acc + c.volume, 0) / slice.length;
}

/**
 * Non-repainting swing high/low detector.
 * Evaluates strictly over closed candles and checks a fixed right confirmation window
 * of `pivotConfirmationCandles` bars so confirmed swings never repaint when later bars arrive.
 */
export function detectSwingPoints(
  candles: Candle[],
  symbol: InstrumentSymbol,
  timeframe: Timeframe,
  settings: TechnicalSettings
): SwingPoint[] {
  const closedCandles: Array<{ candle: Candle; originalIndex: number }> = [];
  for (let i = 0; i < candles.length; i++) {
    if (candles[i].isClosed) {
      closedCandles.push({ candle: candles[i], originalIndex: i });
    }
  }
  if (closedCandles.length === 0) return [];

  const left = Math.max(2, settings.swingSensitivity);
  const rightConfirm = Math.max(1, settings.pivotConfirmationCandles);
  const internalLeft = Math.max(2, Math.floor(left / 2));

  const swings: SwingPoint[] = [];

  const scan = (lookbackLeft: number, scope: 'external' | 'internal') => {
    for (let i = lookbackLeft; i < closedCandles.length; i++) {
      const candidate = closedCandles[i].candle;
      const origIndex = closedCandles[i].originalIndex;
      const closedRightBars = Math.max(0, closedCandles.length - 1 - i);
      const isConfirmed = closedRightBars >= rightConfirm;
      if (!isConfirmed && !settings.showProvisional) continue;

      const rightWindow = isConfirmed ? rightConfirm : closedRightBars;
      if (rightWindow < 1) continue;

      let isHigh = true;
      let isLow = true;

      for (let j = i - lookbackLeft; j < i; j++) {
        if (closedCandles[j].candle.high >= candidate.high) isHigh = false;
        if (closedCandles[j].candle.low <= candidate.low) isLow = false;
      }

      for (let j = i + 1; j <= i + rightWindow; j++) {
        if (closedCandles[j].candle.high > candidate.high) isHigh = false;
        if (closedCandles[j].candle.low < candidate.low) isLow = false;
      }

      if (!isHigh && !isLow) continue;

      const confirmationCandleIdx = Math.min(closedCandles.length - 1, i + rightConfirm);
      const confirmationTime = isConfirmed ? closedCandles[confirmationCandleIdx].candle.time : null;
      const detectionTime = confirmationTime ?? closedCandles[closedCandles.length - 1].candle.time;

      if (isHigh) {
        swings.push({
          id: `${symbol}:${timeframe}:swing:${scope}:high:${candidate.time}`,
          symbol,
          timeframe,
          kind: 'high',
          structureLabel: 'SH',
          scope,
          price: candidate.high,
          candleTime: candidate.time,
          candleIndex: origIndex,
          formationTime: candidate.time,
          confirmationTime,
          detectionTime,
          invalidationTime: null,
          confirmationStatus: isConfirmed ? 'confirmed' : 'provisional',
        });
      }

      if (isLow) {
        swings.push({
          id: `${symbol}:${timeframe}:swing:${scope}:low:${candidate.time}`,
          symbol,
          timeframe,
          kind: 'low',
          structureLabel: 'SL',
          scope,
          price: candidate.low,
          candleTime: candidate.time,
          candleIndex: origIndex,
          formationTime: candidate.time,
          confirmationTime,
          detectionTime,
          invalidationTime: null,
          confirmationStatus: isConfirmed ? 'confirmed' : 'provisional',
        });
      }
    }
  };

  scan(left, 'external');
  if (internalLeft < left) {
    scan(internalLeft, 'internal');
  }

  return swings.sort((a, b) => a.candleIndex - b.candleIndex);
}
