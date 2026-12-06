import { areCorrelatedInstruments } from '../../analysis/sr-signals/edge-filters.ts';
import {
  buildSRSignalRecordFromSetup,
  computeSRAccuracyStats,
  gradeSRSignalAgainstBar,
  gradeSRSignalAgainstCandles,
  gradeSRSignalAgainstLivePrice,
  isResolvedSignalOutcome,
  isStrictAPlusSRRecord,
} from '../../analysis/sr-signals/history.ts';
import { TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  Candle,
  InstrumentSymbol,
  SRAccuracyStats,
  SRSignalHistoryRecord,
  SRSignalOutcome,
  SRSignalSetupKind,
  SmartTradeSetupAlert,
  Timeframe,
} from '../../shared/types/index.ts';
import type { PlatformSqliteStore } from '../../storage/platform-db.ts';

export interface SRSignalHistoryFilter {
  symbol?: InstrumentSymbol;
  timeframe?: Timeframe;
  outcome?: SRSignalOutcome;
  setupKind?: SRSignalSetupKind;
  aPlusOnly?: boolean;
  limit?: number;
}

const CROSS_TF_HISTORY_LOCK_MS = 60 * 60 * 1000;
const CORRELATED_PAIR_HISTORY_LOCK_MS = 30 * 60 * 1000;

function isNearDuplicateSRRecord(a: SRSignalHistoryRecord, b: SRSignalHistoryRecord): boolean {
  if (a.direction !== b.direction) {
    return false;
  }
  if (areCorrelatedInstruments(a.symbol, b.symbol)) {
    if (a.outcomeSource === 'candle_replay' || b.outcomeSource === 'candle_replay') {
      return false;
    }
    return Math.abs(a.entryTime - b.entryTime) <= CORRELATED_PAIR_HISTORY_LOCK_MS;
  }
  if (a.symbol !== b.symbol) {
    return false;
  }
  const riskA = Math.abs(a.entryPrice - a.stopLoss);
  const riskB = Math.abs(b.entryPrice - b.stopLoss);
  if (a.timeframe === b.timeframe) {
    const tfMs = (TIMEFRAME_SECONDS[a.timeframe] ?? 900) * 1000;
    if (Math.abs(a.entryTime - b.entryTime) > tfMs * 2) {
      return false;
    }
    const priceTol = Math.max(
      a.entryPrice * 0.004,
      b.entryPrice * 0.004,
      riskA * 0.85,
      riskB * 0.85
    );
    return Math.abs(a.entryPrice - b.entryPrice) <= priceTol;
  }

  // Cross-timeframe duplicate lock (60m window across 5m/15m/1H on the same price level)
  if (a.outcomeSource === 'candle_replay' || b.outcomeSource === 'candle_replay') {
    return false;
  }
  if (Math.abs(a.entryTime - b.entryTime) > CROSS_TF_HISTORY_LOCK_MS) {
    return false;
  }
  const zonesOverlap =
    Math.min(a.entryZone.upper, b.entryZone.upper) >=
    Math.max(a.entryZone.lower, b.entryZone.lower);
  if (zonesOverlap) return true;
  const crossTol = Math.max(
    a.entryPrice * 0.0045,
    b.entryPrice * 0.0045,
    riskA * 0.9,
    riskB * 0.9
  );
  return Math.abs(a.entryPrice - b.entryPrice) <= crossTol;
}

function srRecordPriority(rec: SRSignalHistoryRecord): number {
  const outcomeScore = isResolvedSignalOutcome(rec.outcome)
    ? 300
    : rec.outcome === 'TP1_HIT'
      ? 200
      : 100;
  const strictBonus = isStrictAPlusSRRecord(rec) ? 70 : rec.isAPlus ? 40 : 0;
  const tfSec = TIMEFRAME_SECONDS[rec.timeframe] ?? 900;
  const tfTieBreak = tfSec >= 3600 ? 0.3 : tfSec >= 900 ? 0.2 : 0.1;
  return outcomeScore + strictBonus + rec.confluenceScore * 0.1 + tfTieBreak;
}

/**
 * Maintains the permanent, non-repainting ledger of confirmed Stage 3 S&R/PA signals
 * independently of `smart_alerts` expiry/clearing, grading outcomes on closed candles
 * and live quotes.
 */
export class SRSignalHistoryManager {
  private readonly store: PlatformSqliteStore;
  private readonly recordsByDedupeKey = new Map<string, SRSignalHistoryRecord>();
  private readonly upsertListeners = new Set<(record: SRSignalHistoryRecord) => void>();

  constructor(store: PlatformSqliteStore) {
    this.store = store;
    const saved = this.store.getSRSignalHistory(1000);
    for (const rec of saved) {
      this.recordsByDedupeKey.set(rec.dedupeKey, rec);
    }
    this.deduplicateStoredRecords();
  }

  public subscribeUpserts(listener: (record: SRSignalHistoryRecord) => void): () => void {
    this.upsertListeners.add(listener);
    return () => {
      this.upsertListeners.delete(listener);
    };
  }

  private notifyUpsert(record: SRSignalHistoryRecord): void {
    for (const listener of this.upsertListeners) {
      try {
        listener(record);
      } catch {
        // Isolate subscriber errors from signal grading
      }
    }
  }

  private deduplicateStoredRecords(): void {
    const sorted = Array.from(this.recordsByDedupeKey.values()).sort(
      (a, b) =>
        srRecordPriority(b) - srRecordPriority(a) ||
        b.entryTime - a.entryTime ||
        b.updatedAt - a.updatedAt
    );
    const kept: SRSignalHistoryRecord[] = [];
    const redundantKeys: string[] = [];

    for (const rec of sorted) {
      const dup = kept.some((existing) => isNearDuplicateSRRecord(existing, rec));
      if (dup) {
        redundantKeys.push(rec.dedupeKey);
        this.recordsByDedupeKey.delete(rec.dedupeKey);
      } else {
        kept.push(rec);
      }
    }

    if (redundantKeys.length > 0) {
      this.store.deleteSRSignalHistoryByDedupeKeys(redundantKeys);
    }
  }

  private findNearDuplicateKey(candidate: SRSignalHistoryRecord): string | null {
    for (const [key, existing] of this.recordsByDedupeKey.entries()) {
      if (isNearDuplicateSRRecord(existing, candidate)) {
        return key;
      }
    }
    return null;
  }

  public getHistory(filter?: SRSignalHistoryFilter): SRSignalHistoryRecord[] {
    let list = Array.from(this.recordsByDedupeKey.values()).sort(
      (a, b) => b.entryTime - a.entryTime || b.updatedAt - a.updatedAt
    );
    if (filter?.symbol) {
      list = list.filter((r) => r.symbol === filter.symbol);
    }
    if (filter?.timeframe) {
      list = list.filter((r) => r.timeframe === filter.timeframe);
    }
    if (filter?.outcome) {
      list = list.filter((r) => r.outcome === filter.outcome);
    }
    if (filter?.setupKind) {
      list = list.filter((r) => r.setupKind === filter.setupKind);
    }
    if (filter?.aPlusOnly) {
      list = list.filter((r) => r.isAPlus);
    }
    if (typeof filter?.limit === 'number' && filter.limit > 0) {
      list = list.slice(0, filter.limit);
    }
    return list;
  }

  public getAccuracyStats(filter?: SRSignalHistoryFilter): SRAccuracyStats {
    const filtered = this.getHistory({ ...filter, limit: undefined });
    return computeSRAccuracyStats(filtered);
  }

  /**
   * Captures every confirmed Stage 3 setup (`RETEST_CONFIRMED` / `bounce_reversal`)
   * once and grades it against any closed candles since entry.
   * Never records Stage 1 APPROACH or Stage 2 BREAKOUT_CONFIRMED watches.
   */
  public recordConfirmedSetups(params: {
    setups: SmartTradeSetupAlert[];
    candles?: Candle[];
    historicalSignals?: SRSignalHistoryRecord[];
    seedReplay?: boolean;
  }): boolean {
    const { setups, candles = [], historicalSignals = [], seedReplay = false } = params;
    let changed = false;

    const tryInsertRecord = (rec: SRSignalHistoryRecord): boolean => {
      if (this.recordsByDedupeKey.has(rec.dedupeKey)) return false;
      const nearKey = this.findNearDuplicateKey(rec);
      if (nearKey) {
        const existing = this.recordsByDedupeKey.get(nearKey)!;
        if (
          existing.outcome === 'OPEN' &&
          (existing.timeframe !== rec.timeframe || existing.symbol !== rec.symbol) &&
          srRecordPriority(rec) > srRecordPriority(existing)
        ) {
          this.recordsByDedupeKey.delete(nearKey);
          this.store.deleteSRSignalHistoryByDedupeKeys([nearKey]);
          this.recordsByDedupeKey.set(rec.dedupeKey, rec);
          this.store.upsertSRSignalHistory(rec);
          this.notifyUpsert(rec);
          return true;
        }
        // If still OPEN on the exact same bar/entry price and the new candidate has A+ quality, upgrade quality tags only
        if (
          existing.outcome === 'OPEN' &&
          !existing.isAPlus &&
          rec.isAPlus &&
          Math.abs(existing.entryPrice - rec.entryPrice) <= Math.max(1e-8, existing.entryPrice * 0.0005)
        ) {
          const upgraded: SRSignalHistoryRecord = {
            ...existing,
            isAPlus: true,
            confluenceScore: Math.max(existing.confluenceScore, rec.confluenceScore),
            updatedAt: Math.max(existing.updatedAt, rec.updatedAt),
          };
          this.recordsByDedupeKey.set(nearKey, upgraded);
          this.store.upsertSRSignalHistory(upgraded);
          this.notifyUpsert(upgraded);
          return true;
        }
        return false;
      }
      this.recordsByDedupeKey.set(rec.dedupeKey, rec);
      this.store.upsertSRSignalHistory(rec);
      this.notifyUpsert(rec);
      return true;
    };

    const closedCandles = candles.filter((c) => c.isClosed);
    const latestClosedMs =
      closedCandles.length > 0 ? closedCandles[closedCandles.length - 1].time * 1000 : null;

    for (const setup of setups) {
      if (setup.stage !== 'RETEST_CONFIRMED') continue;
      if (setup.status !== 'TRIGGERED') continue;
      if (setup.retestOutcome !== 'confirmed') continue;
      if (this.recordsByDedupeKey.has(setup.dedupeKey)) continue;

      if (!seedReplay && latestClosedMs !== null) {
        const tfMs = (TIMEFRAME_SECONDS[setup.timeframe] ?? 900) * 1000;
        const setupEntryMs = setup.retestTime ?? setup.triggeredAt ?? setup.detectedAt;
        if (latestClosedMs - setupEntryMs > tfMs * 2) {
          continue;
        }
      }

      let rec = buildSRSignalRecordFromSetup(setup, closedCandles.length > 0 ? 'live_candle' : 'pending');
      if (closedCandles.length > 0) {
        const graded = gradeSRSignalAgainstCandles(
          rec,
          closedCandles,
          'live_candle'
        );
        rec = graded.record;
      }
      if (tryInsertRecord(rec)) {
        changed = true;
      }
    }

    // Only seed chart-replay setups if explicitly requested; live runtime keeps forward Live Ledger strictly separated
    if (seedReplay) {
      for (const hist of historicalSignals) {
        if (tryInsertRecord(hist)) {
          changed = true;
        }
      }
    }

    if (this.recordsByDedupeKey.size > 1000) {
      const sorted = this.getHistory();
      this.recordsByDedupeKey.clear();
      for (const rec of sorted.slice(0, 1000)) {
        this.recordsByDedupeKey.set(rec.dedupeKey, rec);
      }
    }

    return changed;
  }

  public processCandleBar(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    closedBar: Candle
  ): boolean {
    if (!closedBar.isClosed) return false;
    let changed = false;

    for (const [key, rec] of this.recordsByDedupeKey.entries()) {
      if (rec.symbol !== symbol || rec.timeframe !== timeframe) continue;
      if (isResolvedSignalOutcome(rec.outcome)) continue;

      const step = gradeSRSignalAgainstBar(rec, closedBar, 'live_candle');
      if (step.changed) {
        this.recordsByDedupeKey.set(key, step.record);
        this.store.upsertSRSignalHistory(step.record);
        this.notifyUpsert(step.record);
        changed = true;
      }
    }

    return changed;
  }

  public processLiveQuote(symbol: InstrumentSymbol, price: number, nowMs = Date.now()): boolean {
    if (!Number.isFinite(price) || price <= 0) return false;
    let changed = false;

    for (const [key, rec] of this.recordsByDedupeKey.entries()) {
      if (rec.symbol !== symbol) continue;
      if (isResolvedSignalOutcome(rec.outcome)) continue;

      const step = gradeSRSignalAgainstLivePrice(rec, price, nowMs);
      if (step.changed) {
        this.recordsByDedupeKey.set(key, step.record);
        this.store.upsertSRSignalHistory(step.record);
        this.notifyUpsert(step.record);
        changed = true;
      }
    }

    return changed;
  }

  public clearHistory(scope: 'closed' | 'all' = 'all'): void {
    this.store.clearSRSignalHistory(scope);
    if (scope === 'all') {
      this.recordsByDedupeKey.clear();
      return;
    }
    for (const [key, rec] of this.recordsByDedupeKey.entries()) {
      if (isResolvedSignalOutcome(rec.outcome)) {
        this.recordsByDedupeKey.delete(key);
      }
    }
  }
}
