import { areCorrelatedInstruments } from '../../analysis/sr-signals/edge-filters.ts';
import { isStrictAPlusSRSetup } from '../../analysis/sr-signals/history.ts';
import { formatSRSetupKindLabel } from '../../analysis/sr-signals/scoring.ts';
import type {
  AlertNotification,
  InstrumentSymbol,
  SignalDirection,
  SmartAlertConfig,
  SmartTradeSetupAlert,
  Timeframe,
} from '../../shared/types/index.ts';
import { DEFAULT_SMART_ALERT_CONFIG, TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type { PlatformSqliteStore } from '../../storage/platform-db.ts';

const CROSS_TF_LOCK_WINDOW_MS = 60 * 60 * 1000;
const CORRELATED_PAIR_LOCK_WINDOW_MS = 30 * 60 * 1000;

function getSetupRefTimeMs(setup: SmartTradeSetupAlert): number {
  return setup.retestTime ?? setup.triggeredAt ?? setup.breakoutTime ?? setup.detectedAt;
}

export function getSmartSetupQualityScore(setup: SmartTradeSetupAlert): number {
  const tfSec = TIMEFRAME_SECONDS[setup.timeframe] ?? 900;
  const tfTieBreak = tfSec >= 3600 ? 3 : tfSec >= 900 ? 2 : 1;
  const rrBonus =
    typeof setup.netRiskRewardRatio === 'number' && Number.isFinite(setup.netRiskRewardRatio)
      ? Math.min(8, setup.netRiskRewardRatio * 2.5)
      : Math.min(6, setup.riskRewardRatio * 2);
  return (
    (isStrictAPlusSRSetup(setup) ? 200 : 0) +
    setup.confluenceScore +
    rrBonus +
    (setup.hasTrendlineConfluence ? 4 : 0) +
    tfTieBreak
  );
}

export function isCrossTimeframeDuplicateSetup(
  a: SmartTradeSetupAlert,
  b: SmartTradeSetupAlert
): boolean {
  if (a.symbol !== b.symbol || a.direction !== b.direction || a.timeframe === b.timeframe) {
    return false;
  }
  if (a.stage !== 'RETEST_CONFIRMED' || b.stage !== 'RETEST_CONFIRMED') {
    return false;
  }
  if (Math.abs(getSetupRefTimeMs(a) - getSetupRefTimeMs(b)) > CROSS_TF_LOCK_WINDOW_MS) {
    return false;
  }
  const zonesOverlap =
    Math.min(a.entryZone.upper, b.entryZone.upper) >=
    Math.max(a.entryZone.lower, b.entryZone.lower);
  if (zonesOverlap) return true;

  const riskA = Math.abs(a.entryPrice - a.stopLoss);
  const riskB = Math.abs(b.entryPrice - b.stopLoss);
  const tol = Math.max(
    a.entryPrice * 0.0045,
    b.entryPrice * 0.0045,
    riskA * 0.9,
    riskB * 0.9
  );
  return Math.abs(a.entryPrice - b.entryPrice) <= tol;
}

export function isCorrelatedPeerDuplicateSetup(
  a: SmartTradeSetupAlert,
  b: SmartTradeSetupAlert
): boolean {
  if (a.direction !== b.direction || !areCorrelatedInstruments(a.symbol, b.symbol)) {
    return false;
  }
  if (a.stage !== 'RETEST_CONFIRMED' || b.stage !== 'RETEST_CONFIRMED') {
    return false;
  }
  return Math.abs(getSetupRefTimeMs(a) - getSetupRefTimeMs(b)) <= CORRELATED_PAIR_LOCK_WINDOW_MS;
}

export function isSetupMissedByPriceMove(
  setup: SmartTradeSetupAlert,
  price: number,
  nowMs = Date.now()
): boolean {
  if (setup.stage !== 'RETEST_CONFIRMED' || setup.status !== 'TRIGGERED') {
    return false;
  }
  if (!Number.isFinite(price) || price <= 0) return false;

  const isBuy = setup.direction === 'BUY';
  const ezLower = Math.min(setup.entryZone.lower, setup.entryZone.upper);
  const ezUpper = Math.max(setup.entryZone.lower, setup.entryZone.upper);
  const distFromZone =
    price > ezUpper ? price - ezUpper : price < ezLower ? ezLower - price : 0;

  if (distFromZone <= 0) return false;

  const risk = Math.max(setup.entryPrice * 0.0005, Math.abs(setup.entryPrice - setup.stopLoss));
  const tp1Dist = Math.abs(setup.tp1 - setup.entryPrice);
  const zoneWidth = ezUpper - ezLower;
  const movedInFavor = isBuy ? price > ezUpper : price < ezLower;

  if (
    movedInFavor &&
    distFromZone > Math.max(risk * 0.65, tp1Dist * 0.45, setup.entryPrice * 0.0012)
  ) {
    return true;
  }

  const tfMs = (TIMEFRAME_SECONDS[setup.timeframe] ?? 900) * 1000;
  const elapsedMs = Math.max(0, nowMs - getSetupRefTimeMs(setup));
  if (
    movedInFavor &&
    elapsedMs >= tfMs * 3 &&
    distFromZone > Math.max(risk * 0.35, zoneWidth * 0.8, setup.entryPrice * 0.0006)
  ) {
    return true;
  }

  return false;
}

export interface SmartAlertSyncResult {
  newlyTriggeredNotifications: Array<{
    setup: SmartTradeSetupAlert;
    legacyNotification: AlertNotification;
  }>;
  changed: boolean;
  suppressedConflicts?: string[];
}

export class SmartAlertManager {
  private alertsByDedupeKey = new Map<string, SmartTradeSetupAlert>();
  private config: SmartAlertConfig;
  private store?: PlatformSqliteStore;

  constructor(store?: PlatformSqliteStore) {
    this.store = store;
    const savedConfig = store?.loadSmartAlertConfig();
    this.config = this.mergeConfig(DEFAULT_SMART_ALERT_CONFIG, savedConfig);
    if (store) {
      for (const item of store.getSmartAlerts(250)) {
        this.alertsByDedupeKey.set(item.dedupeKey, item);
      }
      this.expireStaleOnLoad();
    }
  }

  private getBreakoutWaitWindowMs(timeframe: Timeframe): number {
    const expiryMs = Math.max(15, this.config.setupExpiryMinutes) * 60 * 1000;
    const tfMs = (TIMEFRAME_SECONDS[timeframe] ?? 900) * 1000;
    if (tfMs < 15 * 60 * 1000) {
      return Math.min(expiryMs, Math.max(45 * 60 * 1000, tfMs * 18));
    }
    return Math.max(expiryMs, tfMs * 18);
  }

  private getApproachExpiryMs(timeframe: Timeframe): number {
    const expiryMs = Math.max(15, this.config.setupExpiryMinutes) * 60 * 1000;
    const tfMs = (TIMEFRAME_SECONDS[timeframe] ?? 900) * 1000;
    return Math.max(expiryMs, tfMs * 4);
  }

  private getRetestExpiryMs(timeframe: Timeframe): number {
    const expiryMs = Math.max(15, this.config.setupExpiryMinutes) * 60 * 1000;
    const tfMs = (TIMEFRAME_SECONDS[timeframe] ?? 900) * 1000;
    return Math.max(expiryMs, tfMs * 6);
  }

  private expireStaleOnLoad(nowMs = Date.now()): void {
    for (const [key, item] of this.alertsByDedupeKey.entries()) {
      if (item.status === 'EXPIRED') continue;
      if (item.stage === 'APPROACH' && nowMs - item.detectedAt > this.getApproachExpiryMs(item.timeframe)) {
        const updated: SmartTradeSetupAlert = {
          ...item,
          status: 'EXPIRED',
          updatedAt: nowMs,
          expiredAt: nowMs,
          expiryReason: 'Approach alert expired without breakout',
        };
        this.alertsByDedupeKey.set(key, updated);
        this.store?.upsertSmartAlert(updated);
      } else if (item.stage === 'BREAKOUT_CONFIRMED') {
        const waitMs = this.getBreakoutWaitWindowMs(item.timeframe);
        const refMs = item.breakoutTime ?? item.detectedAt;
        if (nowMs - refMs > waitMs) {
          const updated: SmartTradeSetupAlert = {
            ...item,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Breakout retest window expired without pullback entry',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
        }
      } else if (item.stage === 'RETEST_CONFIRMED' && item.status === 'TRIGGERED') {
        const refMs = getSetupRefTimeMs(item);
        const failedStrict = this.config.strictAPlusMode !== false && !isStrictAPlusSRSetup(item);
        const agedOut = nowMs - refMs > this.getRetestExpiryMs(item.timeframe);
        if (failedStrict || agedOut) {
          const updated: SmartTradeSetupAlert = {
            ...item,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: failedStrict
              ? 'Filtered by Strict A+ Accuracy Mode'
              : 'Trade entry window expired',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
        }
      }
    }
  }

  private mergeConfig(
    base: SmartAlertConfig,
    patch?: Partial<SmartAlertConfig> | null
  ): SmartAlertConfig {
    if (!patch) {
      return {
        ...base,
        notifyStages: { ...base.notifyStages },
      };
    }
    return {
      ...base,
      ...patch,
      notifyStages: {
        ...base.notifyStages,
        ...(patch.notifyStages ?? {}),
      },
    };
  }

  public getConfig(): SmartAlertConfig {
    return {
      ...this.config,
      notifyStages: { ...this.config.notifyStages },
    };
  }

  public updateConfig(patch: Partial<SmartAlertConfig>): SmartAlertConfig {
    this.config = this.mergeConfig(this.config, patch);
    this.store?.saveSmartAlertConfig(this.config);
    return this.getConfig();
  }

  public resetConfig(): SmartAlertConfig {
    this.config = this.mergeConfig(DEFAULT_SMART_ALERT_CONFIG);
    this.store?.saveSmartAlertConfig(this.config);
    return this.getConfig();
  }

  public getAlerts(filters?: {
    status?: 'ACTIVE' | 'TRIGGERED' | 'EXPIRED';
    symbol?: InstrumentSymbol;
    timeframe?: Timeframe;
  }): SmartTradeSetupAlert[] {
    let list = Array.from(this.alertsByDedupeKey.values());
    if (filters?.status) {
      list = list.filter((a) => a.status === filters.status);
    }
    if (filters?.symbol) {
      list = list.filter((a) => a.symbol === filters.symbol);
    }
    if (filters?.timeframe) {
      list = list.filter((a) => a.timeframe === filters.timeframe);
    }
    return list.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  public expireAlert(id: string, reason = 'Manually expired'): SmartTradeSetupAlert | null {
    for (const [key, item] of this.alertsByDedupeKey.entries()) {
      if (item.id === id) {
        const updated: SmartTradeSetupAlert = {
          ...item,
          status: 'EXPIRED',
          expiredAt: Date.now(),
          updatedAt: Date.now(),
          expiryReason: reason,
        };
        this.alertsByDedupeKey.set(key, updated);
        this.store?.upsertSmartAlert(updated);
        return updated;
      }
    }
    return null;
  }

  public clearAlerts(scope: 'expired' | 'all' = 'expired'): void {
    if (scope === 'all') {
      this.alertsByDedupeKey.clear();
      this.store?.clearSmartAlerts('all');
      return;
    }
    for (const [key, item] of this.alertsByDedupeKey.entries()) {
      if (item.status === 'EXPIRED') {
        this.alertsByDedupeKey.delete(key);
      }
    }
    this.store?.clearSmartAlerts('expired');
  }

  /**
   * Reconciles freshly evaluated setups for a (symbol, timeframe) against stored alerts:
   * - Deduplicates via `dedupeKey`.
   * - Transitions earlier `APPROACH` alerts on the same `sourceId` to `EXPIRED` once `BREAKOUT_CONFIRMED` fires.
   * - Transitions earlier `BREAKOUT_CONFIRMED` pending alerts on the same `sourceId` when `RETEST_CONFIRMED` fires.
   * - Monitors real-time price updates to expire setups hitting SL, TP2, or TTL cleanly.
   */
  public syncEvaluatedSetups(params: {
    symbol: InstrumentSymbol;
    timeframe: Timeframe;
    setups: SmartTradeSetupAlert[];
    currentPrice?: number;
    nowMs?: number;
    activeExternalSignals?: Array<{
      symbol: InstrumentSymbol;
      direction: SignalDirection;
      state: string;
      source?: string;
    }>;
  }): SmartAlertSyncResult {
    const {
      symbol,
      timeframe,
      setups,
      currentPrice,
      nowMs = Date.now(),
      activeExternalSignals = [],
    } = params;
    if (!this.config.enabled) {
      return { newlyTriggeredNotifications: [], changed: false };
    }

    const LIVE_EXTERNAL_STATES = new Set(['CONFIRMED', 'ACTIVE', 'PARTIAL', 'TP1_HIT', 'TP2_HIT']);
    const liveExternalForSymbol = activeExternalSignals.filter(
      (s) => s.symbol === symbol && LIVE_EXTERNAL_STATES.has(s.state)
    );
    const suppressedConflicts: string[] = [];

    const notifications: SmartAlertSyncResult['newlyTriggeredNotifications'] = [];
    let changed = false;

    const isNearEntry = (a: SmartTradeSetupAlert, b: SmartTradeSetupAlert) =>
      Math.abs(a.entryPrice - b.entryPrice) <=
      Math.max(a.entryPrice * 0.008, b.entryPrice * 0.008, Math.abs(b.entryPrice - b.stopLoss) * 1.5);

    // Group incoming setups for quicker reconciliation
    const incomingBreakoutOrRetest = setups.filter(
      (s) => (s.stage === 'BREAKOUT_CONFIRMED' || s.stage === 'RETEST_CONFIRMED') && s.status !== 'EXPIRED'
    );
    const incomingRetests = setups.filter(
      (s) => s.stage === 'RETEST_CONFIRMED' && s.status !== 'EXPIRED'
    );
    const incomingApproachesByDir = new Map<string, SmartTradeSetupAlert>();
    for (const s of setups) {
      if (s.stage === 'APPROACH' && s.status !== 'EXPIRED' && !incomingApproachesByDir.has(s.direction)) {
        incomingApproachesByDir.set(s.direction, s);
      }
    }

    // Check existing setups for this (symbol, timeframe) for lifecycle progression / SL-TP / TTL expiry
    for (const [key, existing] of this.alertsByDedupeKey.entries()) {
      if (existing.symbol !== symbol || existing.timeframe !== timeframe) continue;
      if (existing.status === 'EXPIRED') continue;

      if (existing.stage === 'APPROACH') {
        const supersededByBreakout = incomingBreakoutOrRetest.some(
          (s) =>
            s.direction === existing.direction &&
            (s.sourceId === existing.sourceId || isNearEntry(existing, s))
        );
        if (supersededByBreakout) {
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Superseded by confirmed breakout',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }

        const newerApproach = incomingApproachesByDir.get(existing.direction);
        if (newerApproach && newerApproach.dedupeKey !== existing.dedupeKey) {
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Replaced by closer approach level',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }
      }

      if (existing.stage === 'BREAKOUT_CONFIRMED' && existing.retestOutcome === 'pending') {
        const progressedToRetest = incomingRetests.some(
          (s) =>
            s.direction === existing.direction &&
            (s.sourceId === existing.sourceId || isNearEntry(existing, s))
        );
        if (progressedToRetest) {
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            retestOutcome: 'confirmed',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Progressed to Retest Confirmed entry',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }

        const waitMs = this.getBreakoutWaitWindowMs(existing.timeframe);
        const breakoutRefMs = existing.breakoutTime ?? existing.detectedAt;
        if (nowMs - breakoutRefMs > waitMs) {
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Breakout retest window expired without pullback entry',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }

        const supersededByNewerBreakout = incomingBreakoutOrRetest.some(
          (s) =>
            s.stage === 'BREAKOUT_CONFIRMED' &&
            s.direction === existing.direction &&
            s.dedupeKey !== existing.dedupeKey &&
            !isNearEntry(existing, s) &&
            (s.breakoutTime ?? s.detectedAt) > breakoutRefMs
        );
        if (supersededByNewerBreakout) {
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Superseded by newer breakout level',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }
      }

      // Check real-time price against SL / TP2 / Missed (Price Moved)
      if (typeof currentPrice === 'number' && Number.isFinite(currentPrice) && currentPrice > 0) {
        const isMonitoredStage =
          existing.stage === 'RETEST_CONFIRMED' || existing.stage === 'BREAKOUT_CONFIRMED';
        const hitSl =
          isMonitoredStage &&
          (existing.direction === 'BUY'
            ? currentPrice <= existing.stopLoss
            : currentPrice >= existing.stopLoss);
        const hitTp2 =
          isMonitoredStage &&
          (existing.direction === 'BUY'
            ? currentPrice >= existing.tp2
            : currentPrice <= existing.tp2);
        const missedMove = !hitSl && !hitTp2 && isSetupMissedByPriceMove(existing, currentPrice, nowMs);
        if (hitSl || hitTp2 || missedMove) {
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            confirmationStatusLabel: missedMove
              ? 'Missed (Price Moved)'
              : existing.confirmationStatusLabel,
            retestOutcome:
              existing.stage === 'BREAKOUT_CONFIRMED' && hitSl ? 'failed' : existing.retestOutcome,
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason:
              existing.stage === 'BREAKOUT_CONFIRMED'
                ? hitTp2
                  ? 'Breakout reached TP2 without pullback retest'
                  : 'Breakout invalidated below stop-loss'
                : hitTp2
                  ? 'TP2 target reached'
                  : hitSl
                    ? 'Stop-loss hit'
                    : 'Missed (Price Moved)',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }
      }

      if (
        this.config.strictAPlusMode !== false &&
        (existing.levelStrength !== 'Strong' ||
          existing.levelTier === 'B' ||
          existing.levelTier === 'C')
      ) {
        const updated: SmartTradeSetupAlert = {
          ...existing,
          status: 'EXPIRED',
          updatedAt: nowMs,
          expiredAt: nowMs,
          expiryReason: 'Filtered by Strict A+ Accuracy Mode (S/A levels only)',
        };
        this.alertsByDedupeKey.set(key, updated);
        this.store?.upsertSmartAlert(updated);
        changed = true;
        continue;
      }

      if (existing.stage === 'RETEST_CONFIRMED' && existing.status === 'TRIGGERED') {
        const failedStrict = this.config.strictAPlusMode !== false && !isStrictAPlusSRSetup(existing);
        const agedOut = nowMs - getSetupRefTimeMs(existing) > this.getRetestExpiryMs(existing.timeframe);
        const stillActiveInFreshEval = incomingRetests.some(
          (s) =>
            s.dedupeKey === existing.dedupeKey ||
            (s.direction === existing.direction &&
              (s.sourceId === existing.sourceId || isNearEntry(existing, s)))
        );
        const opposingIncomingTriggered = incomingRetests.find(
          (s) =>
            s.direction !== existing.direction &&
            getSmartSetupQualityScore(s) >= getSmartSetupQualityScore(existing)
        );
        const ezLower = Math.min(existing.entryZone.lower, existing.entryZone.upper);
        const ezUpper = Math.max(existing.entryZone.lower, existing.entryZone.upper);
        const priceInsideEntryZone =
          typeof currentPrice === 'number' &&
          Number.isFinite(currentPrice) &&
          currentPrice >= ezLower &&
          currentPrice <= ezUpper;
        const staleDropped =
          !stillActiveInFreshEval &&
          (!priceInsideEntryZone ||
            nowMs - getSetupRefTimeMs(existing) >
              (TIMEFRAME_SECONDS[existing.timeframe] ?? 900) * 1000);

        if (failedStrict || agedOut || Boolean(opposingIncomingTriggered) || staleDropped) {
          const reason = failedStrict
            ? 'Filtered by Strict A+ Accuracy Mode'
            : agedOut
              ? 'Trade entry window expired'
              : opposingIncomingTriggered
                ? `Superseded by opposing ${opposingIncomingTriggered.direction} setup`
                : 'Setup invalidated or replaced in fresh bar evaluation';
          const updated: SmartTradeSetupAlert = {
            ...existing,
            status: 'EXPIRED',
            confirmationStatusLabel: staleDropped && !priceInsideEntryZone
              ? 'Missed (Price Moved)'
              : existing.confirmationStatusLabel,
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: reason,
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }
      }

      if (nowMs - existing.detectedAt > this.getApproachExpiryMs(existing.timeframe) && existing.stage === 'APPROACH') {
        const updated: SmartTradeSetupAlert = {
          ...existing,
          status: 'EXPIRED',
          updatedAt: nowMs,
          expiredAt: nowMs,
          expiryReason: 'Approach alert expired without breakout',
        };
        this.alertsByDedupeKey.set(key, updated);
        this.store?.upsertSmartAlert(updated);
        changed = true;
      }
    }

    // Reconcile incoming setups (deduplicate by dedupeKey, cross-source proximity, cross-direction arbitration, cross-timeframe lock, and A+ accuracy mode)
    for (const incoming of setups) {
      if (this.config.strictAPlusMode !== false) {
        if (
          incoming.levelStrength !== 'Strong' ||
          incoming.levelTier === 'B' ||
          incoming.levelTier === 'C'
        ) {
          continue;
        }
        if (
          incoming.stage === 'RETEST_CONFIRMED' &&
          incoming.status === 'TRIGGERED' &&
          !isStrictAPlusSRSetup(incoming)
        ) {
          continue;
        }
      }
      if (
        typeof currentPrice === 'number' &&
        Number.isFinite(currentPrice) &&
        currentPrice > 0 &&
        isSetupMissedByPriceMove(incoming, currentPrice, nowMs)
      ) {
        continue;
      }

      // Cross-engine arbitration against active live SignalEngine / Strategy Basket signals
      if (
        incoming.stage === 'RETEST_CONFIRMED' &&
        incoming.status === 'TRIGGERED'
      ) {
        const opposingExternal = liveExternalForSymbol.find(
          (ext) => ext.direction !== incoming.direction
        );
        if (opposingExternal) {
          suppressedConflicts.push(
            `CONFLICTING_ACTIVE_SIGNAL: ${incoming.symbol} ${incoming.timeframe} ${incoming.direction} Smart S&R setup blocked by active ${opposingExternal.direction} signal (${opposingExternal.state})`
          );
          continue;
        }
      }

      // Cross-direction & Cross-timeframe arbitration on active/triggered setups
      let blockedByOpposingOrCrossTf = false;
      if (incoming.status !== 'EXPIRED') {
        const stageRank = (s: SmartTradeSetupAlert) =>
          s.stage === 'RETEST_CONFIRMED' ? 3 : s.stage === 'BREAKOUT_CONFIRMED' ? 2 : 1;

        for (const [k, candidate] of this.alertsByDedupeKey.entries()) {
          if (candidate.status === 'EXPIRED') continue;
          if (candidate.symbol !== incoming.symbol) continue;

          // Same timeframe opposing direction -> only one active direction on (symbol, timeframe)
          if (candidate.timeframe === incoming.timeframe && candidate.direction !== incoming.direction) {
            const incomingWins =
              stageRank(incoming) > stageRank(candidate) ||
              (stageRank(incoming) === stageRank(candidate) &&
                getSmartSetupQualityScore(incoming) > getSmartSetupQualityScore(candidate));
            if (incomingWins) {
              const superseded: SmartTradeSetupAlert = {
                ...candidate,
                status: 'EXPIRED',
                updatedAt: nowMs,
                expiredAt: nowMs,
                expiryReason: `Arbitrated out by higher-conviction ${incoming.direction} setup`,
              };
              this.alertsByDedupeKey.set(k, superseded);
              this.store?.upsertSmartAlert(superseded);
              changed = true;
            } else {
              blockedByOpposingOrCrossTf = true;
              break;
            }
            continue;
          }

          // Symmetric cross-timeframe opposing TRIGGERED guard
          if (
            candidate.timeframe !== incoming.timeframe &&
            candidate.direction !== incoming.direction &&
            candidate.stage === 'RETEST_CONFIRMED' &&
            candidate.status === 'TRIGGERED' &&
            incoming.stage === 'RETEST_CONFIRMED' &&
            incoming.status === 'TRIGGERED' &&
            Math.abs(getSetupRefTimeMs(candidate) - getSetupRefTimeMs(incoming)) <= CROSS_TF_LOCK_WINDOW_MS &&
            incoming.marketContextState !== 'TRANSITIONING'
          ) {
            const candidateTfSec = TIMEFRAME_SECONDS[candidate.timeframe] ?? 0;
            const incomingTfSec = TIMEFRAME_SECONDS[incoming.timeframe] ?? 0;
            const candidateScore = getSmartSetupQualityScore(candidate) + (candidateTfSec > incomingTfSec ? 12 : 0);
            const incomingScore = getSmartSetupQualityScore(incoming) + (incomingTfSec > candidateTfSec ? 12 : 0);
            if (incomingScore > candidateScore) {
              const superseded: SmartTradeSetupAlert = {
                ...candidate,
                status: 'EXPIRED',
                updatedAt: nowMs,
                expiredAt: nowMs,
                expiryReason: `Cross-TF opposing signal arbitrated out by higher-conviction ${incoming.timeframe} ${incoming.direction} setup`,
              };
              this.alertsByDedupeKey.set(k, superseded);
              this.store?.upsertSmartAlert(superseded);
              changed = true;
              continue;
            } else {
              suppressedConflicts.push(
                `CONFLICTING_CROSS_TF_SIGNAL: ${incoming.symbol} ${incoming.timeframe} ${incoming.direction} blocked by opposing ${candidate.timeframe} ${candidate.direction}`
              );
              blockedByOpposingOrCrossTf = true;
              break;
            }
          }
        }
      }
      if (blockedByOpposingOrCrossTf) {
        continue;
      }

      let existingKey = incoming.dedupeKey;
      let existing = this.alertsByDedupeKey.get(incoming.dedupeKey);

      // Cross-Timeframe & Correlated-Pair Duplicate Lock (60m cross-TF, 30m correlated pair)
      let blockedByBetterCrossTf = false;
      if (!existing && incoming.status !== 'EXPIRED' && incoming.stage === 'RETEST_CONFIRMED') {
        for (const [k, candidate] of this.alertsByDedupeKey.entries()) {
          if (candidate.status === 'EXPIRED') continue;
          const isCrossTf = isCrossTimeframeDuplicateSetup(candidate, incoming);
          const isCorrPeer = !isCrossTf && isCorrelatedPeerDuplicateSetup(candidate, incoming);
          if (!isCrossTf && !isCorrPeer) continue;
          if (getSmartSetupQualityScore(incoming) > getSmartSetupQualityScore(candidate)) {
            const superseded: SmartTradeSetupAlert = {
              ...candidate,
              status: 'EXPIRED',
              updatedAt: nowMs,
              expiredAt: nowMs,
              expiryReason: isCorrPeer
                ? `Replaced by higher-quality ${incoming.symbol} ${incoming.timeframe} correlated setup`
                : `Replaced by higher-quality ${incoming.timeframe} signal on same level`,
            };
            this.alertsByDedupeKey.set(k, superseded);
            this.store?.upsertSmartAlert(superseded);
            changed = true;
          } else {
            blockedByBetterCrossTf = true;
            break;
          }
        }
      }
      if (blockedByBetterCrossTf) {
        continue;
      }

      if (!existing && incoming.status !== 'EXPIRED') {
        for (const [k, candidate] of this.alertsByDedupeKey.entries()) {
          if (
            candidate.symbol === incoming.symbol &&
            candidate.timeframe === incoming.timeframe &&
            candidate.status !== 'EXPIRED' &&
            candidate.direction === incoming.direction &&
            (candidate.stage === incoming.stage || isNearEntry(candidate, incoming))
          ) {
            if (isNearEntry(candidate, incoming)) {
              existingKey = k;
              existing = candidate;
              break;
            }
            // Different zone in same direction: expire weaker/older active watch if incoming is stronger/newer
            if (incoming.confluenceScore >= candidate.confluenceScore) {
              const superseded: SmartTradeSetupAlert = {
                ...candidate,
                status: 'EXPIRED',
                updatedAt: nowMs,
                expiredAt: nowMs,
                expiryReason: 'Replaced by stronger setup in same direction',
              };
              this.alertsByDedupeKey.set(k, superseded);
              this.store?.upsertSmartAlert(superseded);
              changed = true;
            }
          }
        }
      }

      if (!existing) {
        this.alertsByDedupeKey.set(incoming.dedupeKey, incoming);
        this.store?.upsertSmartAlert(incoming);
        changed = true;

        if (incoming.status !== 'EXPIRED' && this.config.notifyStages[incoming.stage]) {
          notifications.push({
            setup: incoming,
            legacyNotification: this.toLegacyNotification(incoming),
          });
        }
      } else {
        // Never revive a manually or structurally expired alert of same dedupeKey
        const nextStatus = existing.status === 'EXPIRED' ? 'EXPIRED' : incoming.status;
        const nextExpiredAt = existing.expiredAt ?? incoming.expiredAt;
        const nextExpiryReason = existing.expiryReason ?? incoming.expiryReason;
        const materiallyChanged =
          existing.status !== nextStatus ||
          existing.retestOutcome !== incoming.retestOutcome ||
          existing.confluenceScore !== incoming.confluenceScore;

        const merged: SmartTradeSetupAlert = {
          ...incoming,
          id: existing.id,
          dedupeKey: existing.dedupeKey,
          status: nextStatus,
          detectedAt: existing.detectedAt,
          triggeredAt: existing.triggeredAt ?? incoming.triggeredAt,
          expiredAt: nextExpiredAt,
          expiryReason: nextExpiryReason,
        };
        this.alertsByDedupeKey.set(existingKey, merged);
        if (materiallyChanged) {
          this.store?.upsertSmartAlert(merged);
          changed = true;
        }
      }
    }

    // Bound memory cache to 250 newest items
    if (this.alertsByDedupeKey.size > 250) {
      const sorted = Array.from(this.alertsByDedupeKey.values()).sort(
        (a, b) => b.updatedAt - a.updatedAt
      );
      this.alertsByDedupeKey.clear();
      for (const item of sorted.slice(0, 250)) {
        this.alertsByDedupeKey.set(item.dedupeKey, item);
      }
    }

    return {
      newlyTriggeredNotifications: notifications,
      changed,
      ...(suppressedConflicts.length > 0 ? { suppressedConflicts } : {}),
    };
  }

  public evaluateLivePriceUpdate(params: {
    symbol: InstrumentSymbol;
    price: number;
    nowMs?: number;
  }): boolean {
    const { symbol, price, nowMs = Date.now() } = params;
    if (!Number.isFinite(price) || price <= 0) return false;
    let changed = false;

    for (const [key, item] of this.alertsByDedupeKey.entries()) {
      if (item.symbol !== symbol || item.status === 'EXPIRED') continue;
      if (item.stage === 'BREAKOUT_CONFIRMED') {
        const waitMs = this.getBreakoutWaitWindowMs(item.timeframe);
        if (nowMs - (item.breakoutTime ?? item.detectedAt) > waitMs) {
          const updated: SmartTradeSetupAlert = {
            ...item,
            status: 'EXPIRED',
            updatedAt: nowMs,
            expiredAt: nowMs,
            expiryReason: 'Breakout retest window expired without pullback entry',
          };
          this.alertsByDedupeKey.set(key, updated);
          this.store?.upsertSmartAlert(updated);
          changed = true;
          continue;
        }
      }
      if (item.stage !== 'RETEST_CONFIRMED' && item.stage !== 'BREAKOUT_CONFIRMED') continue;
      const hitSl = item.direction === 'BUY' ? price <= item.stopLoss : price >= item.stopLoss;
      const hitTp2 = item.direction === 'BUY' ? price >= item.tp2 : price <= item.tp2;
      const missedMove = !hitSl && !hitTp2 && isSetupMissedByPriceMove(item, price, nowMs);
      if (hitSl || hitTp2 || missedMove) {
        const updated: SmartTradeSetupAlert = {
          ...item,
          status: 'EXPIRED',
          confirmationStatusLabel: missedMove
            ? 'Missed (Price Moved)'
            : item.confirmationStatusLabel,
          retestOutcome:
            item.stage === 'BREAKOUT_CONFIRMED' && hitSl ? 'failed' : item.retestOutcome,
          updatedAt: nowMs,
          expiredAt: nowMs,
          expiryReason:
            item.stage === 'BREAKOUT_CONFIRMED'
              ? hitTp2
                ? 'Breakout reached TP2 on live tick without retest'
                : 'Breakout invalidated below stop-loss on live tick'
              : hitTp2
                ? 'TP2 target reached on live tick'
                : hitSl
                  ? 'Stop-loss reached on live tick'
                  : 'Missed (Price Moved)',
        };
        this.alertsByDedupeKey.set(key, updated);
        this.store?.upsertSmartAlert(updated);
        changed = true;
      }
    }
    return changed;
  }

  private toLegacyNotification(setup: SmartTradeSetupAlert): AlertNotification {
    const kindLabel = formatSRSetupKindLabel(setup.setupKind);
    const stageLabel =
      setup.stage === 'RETEST_CONFIRMED'
        ? `${setup.direction} READY (${kindLabel})`
        : setup.stage === 'BREAKOUT_CONFIRMED'
          ? `${setup.direction === 'BUY' ? 'BULLISH BREAKOUT' : 'BEARISH BREAKDOWN'} · Wait for Retest`
          : setup.direction === 'BUY'
            ? `APPROACHING SUPPORT · ${setup.sourceLabel}`
            : `APPROACHING RESISTANCE · ${setup.sourceLabel}`;
    const rrDisplay =
      typeof setup.netRiskRewardRatio === 'number' && Number.isFinite(setup.netRiskRewardRatio)
        ? `1:${setup.riskRewardRatio} gross / 1:${setup.netRiskRewardRatio} net`
        : `1:${setup.riskRewardRatio}`;
    return {
      id: `smartnotif:${setup.id}`,
      type:
        setup.sourceType === 'trendline'
          ? 'trendline_breakout'
          : setup.direction === 'BUY'
            ? 'approaching_support'
            : 'touching_resistance',
      symbol: setup.symbol,
      timeframe: setup.timeframe,
      title: `${setup.symbol} ${setup.timeframe} ${stageLabel}`,
      message: `${setup.confirmationStatusLabel} | Entry ${setup.entryPrice} | SL ${setup.stopLoss} | TP1 ${setup.tp1} (${rrDisplay})`,
      direction: setup.direction === 'BUY' ? 'bullish' : 'bearish',
      price: setup.entryPrice,
      objectId: setup.sourceId,
      timestamp: setup.updatedAt,
    };
  }
}
