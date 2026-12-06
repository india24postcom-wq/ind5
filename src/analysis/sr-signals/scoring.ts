import type {
  AdvancedSRZone,
  MarketRegimeType,
  SRHtfAlignment,
  SRScoreBreakdown,
  SRSessionBucket,
  SRSignalSetupKind,
  SignalDirection,
} from '../../shared/types/index.ts';

export const SR_SETUP_KIND_LABELS: Record<SRSignalSetupKind | 'approach_watch', string> = {
  support_rejection_buy: 'Support Rejection BUY',
  resistance_rejection_sell: 'Resistance Rejection SELL',
  confirmed_breakout: 'Confirmed Breakout',
  breakout_retest: 'Breakout & Retest',
  failed_breakout: 'Failed Breakout Trap',
  liquidity_sweep_reversal: 'Liquidity Sweep Reversal',
  zone_flip: 'S/R Zone Flip',
  trend_continuation: 'Trend Continuation',
  range_rejection: 'Range Boundary Rejection',
  bounce_reversal: 'Zone Bounce / Sweep',
  trendline_retest: 'Trendline Retest',
  approach_watch: 'Approach Watch',
};

export function formatSRSetupKindLabel(kind?: SRSignalSetupKind | 'approach_watch'): string {
  if (!kind) return 'Breakout & Retest';
  return SR_SETUP_KIND_LABELS[kind] ?? kind;
}

export function isReversalOrRejectionKind(kind?: SRSignalSetupKind | 'approach_watch'): boolean {
  return (
    kind === 'support_rejection_buy' ||
    kind === 'resistance_rejection_sell' ||
    kind === 'failed_breakout' ||
    kind === 'liquidity_sweep_reversal' ||
    kind === 'range_rejection' ||
    kind === 'bounce_reversal'
  );
}

export function classifyTradingSessionBucket(epochSec: number): SRSessionBucket {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return 'Off-Hours';
  const hour = new Date(epochSec * 1000).getUTCHours();
  if (hour >= 0 && hour < 7) return 'Asian';
  if (hour >= 7 && hour < 12) return 'London';
  if (hour >= 12 && hour < 20) return 'New York';
  return 'Off-Hours';
}

export function classifyHtfAlignment(
  direction: SignalDirection,
  mtfTrend: 'bullish' | 'bearish' | 'consolidation'
): SRHtfAlignment {
  if (mtfTrend === 'consolidation') return 'Neutral';
  if (
    (direction === 'BUY' && mtfTrend === 'bullish') ||
    (direction === 'SELL' && mtfTrend === 'bearish')
  ) {
    return 'Aligned';
  }
  return 'Counter';
}

export interface OrthogonalScoreInput {
  zoneStrengthScore?: number;
  zoneTier?: 'S' | 'A' | 'B' | 'C' | 'TL';
  zoneRole?: 'major' | 'minor';
  zoneFreshness?: 'Fresh' | '1st Retest' | 'Tested' | 'Exhausted';
  mtfCount?: number;
  htfAlignment: SRHtfAlignment;
  structureAligned: boolean;
  hasConfirmedBosOrChoch: boolean;
  isChochOrMssReversal?: boolean;
  hasTrendlineConfluence?: boolean;
  hasPaConfirmation: boolean;
  paScoreBoost?: number;
  isSweepReclaim?: boolean;
  bodyRatio: number;
  closeLocation: number;
  volumeRatio: number | null;
  volumeBacked?: boolean;
  regime?: MarketRegimeType;
  setupKind: SRSignalSetupKind;
  estimatedCostR: number;
  netRiskRewardRatio: number;
  clearRoomRR?: number | null;
  provisionalTier?: boolean;
}

/**
 * Orthogonal, non-double-counted quality scoring model (0..99).
 * Separates structural zone quality, HTF alignment, BOS/CHoCH structure,
 * candle displacement/rejection, volume/liquidity, regime/freshness fit,
 * and subtracts realistic cost & obstruction penalties.
 */
export function computeOrthogonalSRScoreBreakdown(
  input: OrthogonalScoreInput
): SRScoreBreakdown {
  const notes: string[] = [];

  // 1. Zone Quality (0..22)
  const baseTierScore =
    input.zoneTier === 'S'
      ? 18
      : input.zoneTier === 'A'
        ? 14
        : input.zoneTier === 'B'
          ? 9
          : input.zoneTier === 'TL'
            ? 11
            : 5;
  const strengthNudge =
    typeof input.zoneStrengthScore === 'number'
      ? Math.min(2, Math.max(0, Math.round((input.zoneStrengthScore - 60) / 15)))
      : 0;
  const roleNudge = input.zoneRole === 'major' ? 2 : 0;
  const zoneQuality = Math.max(4, Math.min(22, baseTierScore + strengthNudge + roleNudge));
  notes.push(`Zone ${input.zoneTier ?? 'A'} (${input.zoneRole ?? 'major'}): ${zoneQuality}/22`);

  // 2. HTF Confluence (0..20)
  const mtfCount = Math.max(1, input.mtfCount ?? 1);
  let htfConfluence = 0;
  if (input.htfAlignment === 'Aligned') {
    htfConfluence = Math.min(20, 14 + Math.min(6, (mtfCount - 1) * 3));
    notes.push(`HTF Aligned (${mtfCount} TFs): ${htfConfluence}/20`);
  } else if (input.htfAlignment === 'Neutral') {
    htfConfluence = input.setupKind === 'range_rejection' ? 12 : 8;
    notes.push(`HTF Neutral: ${htfConfluence}/20`);
  } else {
    // Counter-HTF requires genuine reversal structure (sweep / CHoCH / failed breakout)
    htfConfluence =
      input.isChochOrMssReversal ||
      input.setupKind === 'failed_breakout' ||
      input.setupKind === 'liquidity_sweep_reversal'
        ? 5
        : 1;
    notes.push(`HTF Counter: ${htfConfluence}/20`);
  }

  // 3. Structure Alignment (0..18)
  let structureAlignment = 0;
  if (input.structureAligned) structureAlignment += 8;
  if (input.hasConfirmedBosOrChoch) structureAlignment += input.isChochOrMssReversal ? 8 : 6;
  if (input.hasTrendlineConfluence) structureAlignment += 4;
  structureAlignment = Math.min(18, structureAlignment);

  // 4. Reaction & Displacement (0..18)
  let reactionDisplacement = 0;
  if (input.hasPaConfirmation) {
    reactionDisplacement += Math.min(9, 5 + Math.round((input.paScoreBoost ?? 5) * 0.5));
  }
  if (input.closeLocation >= 0.7) reactionDisplacement += 5;
  else if (input.closeLocation >= 0.58) reactionDisplacement += 3;
  if (input.bodyRatio >= 0.5) reactionDisplacement += 4;
  else if (input.bodyRatio >= 0.32) reactionDisplacement += 2;
  if (input.isSweepReclaim) reactionDisplacement += 3;
  reactionDisplacement = Math.min(18, reactionDisplacement);

  // 5. Volume & Liquidity (0..12)
  let volumeLiquidity = 0;
  if (input.volumeRatio !== null && Number.isFinite(input.volumeRatio)) {
    if (input.volumeRatio >= 1.6) volumeLiquidity += 7;
    else if (input.volumeRatio >= 1.2) volumeLiquidity += 5;
    else if (input.volumeRatio >= 0.9) volumeLiquidity += 3;
  } else {
    volumeLiquidity += 2; // FX/CFD feed without exchange volume
  }
  if (input.volumeBacked) volumeLiquidity += 3;
  if (input.isSweepReclaim || input.setupKind === 'liquidity_sweep_reversal') {
    volumeLiquidity += 3;
  }
  volumeLiquidity = Math.min(12, volumeLiquidity);

  // 6. Regime & Zone Freshness Context (0..10)
  let regimeContext = 0;
  if (input.zoneFreshness === 'Fresh') regimeContext += 5;
  else if (input.zoneFreshness === '1st Retest') regimeContext += 4;
  else if (input.zoneFreshness === 'Tested') regimeContext += 2;
  else if (input.zoneFreshness === 'Exhausted') regimeContext -= 2;

  if (input.regime) {
    const trendSetup =
      input.setupKind === 'breakout_retest' ||
      input.setupKind === 'confirmed_breakout' ||
      input.setupKind === 'trend_continuation' ||
      input.setupKind === 'zone_flip';
    const rangeSetup =
      input.setupKind === 'range_rejection' ||
      input.setupKind === 'failed_breakout';
    if (trendSetup && (input.regime === 'Trending' || input.regime === 'High Volatility')) {
      regimeContext += 5;
    } else if (rangeSetup && (input.regime === 'Ranging' || input.regime === 'Low Volatility')) {
      regimeContext += 5;
    } else if (
      (input.setupKind === 'liquidity_sweep_reversal' ||
        input.setupKind === 'support_rejection_buy' ||
        input.setupKind === 'resistance_rejection_sell') &&
      (input.regime === 'Trending' || input.regime === 'Transitional' || input.regime === 'High Volatility')
    ) {
      regimeContext += 4;
    } else {
      regimeContext += 2;
    }
  } else {
    regimeContext += 3;
  }
  regimeContext = Math.max(0, Math.min(10, regimeContext));

  // 7. Execution Cost & Structural Obstruction Penalty
  let costPenalty = Math.min(16, Math.max(0, Math.round(input.estimatedCostR * 28)));
  if (input.netRiskRewardRatio >= 2.0) {
    // Healthy net R:R cushions modest spread cost
    costPenalty = Math.max(0, costPenalty - 2);
  } else if (input.netRiskRewardRatio < 1.25) {
    costPenalty += 4;
  }
  if (typeof input.clearRoomRR === 'number' && input.clearRoomRR < 1.35) {
    costPenalty += 4;
    notes.push(`Tight clear room (${input.clearRoomRR.toFixed(2)}:1)`);
  }
  if (costPenalty > 0) {
    notes.push(`Cost/Room Penalty: -${costPenalty} (${input.estimatedCostR.toFixed(2)}R cost)`);
  }

  const rawSum =
    zoneQuality +
    htfConfluence +
    structureAlignment +
    reactionDisplacement +
    volumeLiquidity +
    regimeContext;
  const netTotal = Math.max(25, Math.min(99, Math.round(rawSum - costPenalty)));

  return {
    zoneQuality,
    htfConfluence,
    structureAlignment,
    reactionDisplacement,
    volumeLiquidity,
    regimeContext,
    costPenalty,
    netTotal,
    provisionalTier: input.provisionalTier ?? true,
    notes,
  };
}

export function resolveBounceRejectionKind(params: {
  direction: SignalDirection;
  zone: AdvancedSRZone;
  isSweepReclaim: boolean;
  isRangeRegime: boolean;
  htfAlignment: SRHtfAlignment;
  hasConfirmedBosOrChoch: boolean;
  structureAligned: boolean;
}): SRSignalSetupKind {
  const {
    direction,
    zone,
    isSweepReclaim,
    isRangeRegime,
    htfAlignment,
    hasConfirmedBosOrChoch,
    structureAligned,
  } = params;

  if (isSweepReclaim) {
    return 'liquidity_sweep_reversal';
  }
  if (zone.isFlip && zone.flippedAtTime !== null) {
    return 'zone_flip';
  }
  if (isRangeRegime) {
    return 'range_rejection';
  }
  if (
    htfAlignment === 'Aligned' &&
    structureAligned &&
    hasConfirmedBosOrChoch &&
    (zone.freshness === '1st Retest' || zone.freshness === 'Tested')
  ) {
    return 'trend_continuation';
  }
  return direction === 'BUY' ? 'support_rejection_buy' : 'resistance_rejection_sell';
}
