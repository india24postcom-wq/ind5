import type { Server as SocketIOServer } from 'socket.io';
import { runDeterministicAnalysis } from '../analysis/engine.ts';
import { buildLiveMarketStrategyReport } from '../analysis/live-market-strategy.ts';
import { buildMultiTimeframeSummary } from '../analysis/multi-timeframe/index.ts';
import {
  buildAdvancedSRReport,
  getAdaptiveMtfLaneTimeframes,
} from '../analysis/support-resistance/advanced.ts';
import { isStrictAPlusSRSetup } from '../analysis/sr-signals/history.ts';
import { AuthService } from '../auth/service.ts';
import { runBasketPortfolioBacktest } from '../backtest/basket-engine.ts';
import {
  buildDefaultDiscoveryConfig,
  getTradingSessionForTimestamp,
  inspectDiscoveryCombinationDetail,
  runDiscoveryOptimizationScan,
} from '../backtest/discovery/engine.ts';
import { classifyMarketRegimesCausally } from '../backtest/discovery/regime.ts';
import {
  buildDefaultBacktestConfig,
  resolveDefaultHtfTimeframe,
  runMultiStrategyBacktestAsync,
} from '../backtest/engine.ts';
import { BacktestSqliteStore } from '../backtest/storage/sqlite.ts';
import {
  BACKTEST_STRATEGY_DEFINITIONS,
  evaluateStrategiesOnBar,
} from '../backtest/strategies/index.ts';
import { ExecutionGateway } from '../execution/gateway.ts';
import { TradeJournalService } from '../journal/service.ts';
import { evaluateMarketDataIntegrity } from '../market-data/integrity/index.ts';
import { MarketDataManager } from '../market-data/subscriptions/index.ts';
import { InMemoryAlertEngine } from '../monitoring/alerts/index.ts';
import {
  isSetupMissedByPriceMove,
  SmartAlertManager,
} from '../monitoring/alerts/smart-alerts.ts';
import { SRSignalHistoryManager } from '../monitoring/alerts/sr-signal-history.ts';
import {
  buildAppsScriptTemplateCode,
  SRGoogleSheetSyncService,
} from '../monitoring/sheets/sr-sheet-sync.ts';
import { InMemoryEventEngine } from '../monitoring/event-engine/index.ts';
import { LiveZoneMonitor } from '../monitoring/zone-monitor/index.ts';
import { CentralizedRiskEngine, type PersistedRiskState } from '../risk/engine.ts';
import {
  DEFAULT_RISK_SETTINGS,
  DEFAULT_SIGNAL_SETTINGS,
  DEFAULT_TECHNICAL_SETTINGS,
  INSTRUMENTS,
  TIMEFRAME_SECONDS,
  TIMEFRAMES,
} from '../shared/constants/index.ts';
import { deriveProductionAudit } from '../shared/production-audit.ts';
import type {
  AnalysisSnapshot,
  BacktestConfig,
  BacktestRunResult,
  BacktestStrategyDefinition,
  BacktestStrategyId,
  BasketBacktestConfig,
  BasketBacktestResult,
  Candle,
  CombinationDetailResult,
  DiscoveryScanConfig,
  DiscoveryScanProgress,
  DiscoveryScanRun,
  InstrumentSymbol,
  LiveConditionFilterMode,
  LiveQuote,
  LiveStrategyBasketConfig,
  LiveStrategyBasketSlot,
  LiveStrategyFilterCriteria,
  MultiTimeframeSummary,
  ProviderStatus,
  RiskAccountSnapshot,
  RiskSettings,
  SignalDeleteScope,
  SignalSettings,
  SmartAlertConfig,
  SmartTradeSetupAlert,
  TechnicalSettings,
  Timeframe,
  TradingSignal,
} from '../shared/types/index.ts';
import { SignalEngine, buildSnapshotsRecord } from '../signals/engine.ts';
import { SignalSqliteStore } from '../signals/storage/sqlite.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';
import { Mt5BridgeRuntime } from './mt5-bridge.ts';

function isValidSymbol(val: unknown): val is InstrumentSymbol {
  return val === 'XAUUSD' || val === 'XAGUSD' || val === 'BTCUSDT' || val === 'ETHUSDT';
}

function isValidTf(val: unknown): val is Timeframe {
  return typeof val === 'string' && val in TIMEFRAME_SECONDS;
}

const STRATEGY_DEF_MAP = new Map<BacktestStrategyId, BacktestStrategyDefinition>(
  BACKTEST_STRATEGY_DEFINITIONS.map((d) => [d.id, d])
);

export class TerminalRuntime {
  public readonly platformStore: PlatformSqliteStore;
  public readonly authService: AuthService;
  public readonly signalStore: SignalSqliteStore;
  public readonly backtestStore: BacktestSqliteStore;
  public readonly marketData: MarketDataManager;
  public readonly alertEngine: InMemoryAlertEngine;
  public readonly smartAlertManager: SmartAlertManager;
  public readonly srSignalHistoryManager: SRSignalHistoryManager;
  public readonly srSheetSync: SRGoogleSheetSyncService;
  public readonly eventEngine: InMemoryEventEngine;
  public readonly zoneMonitor: LiveZoneMonitor;
  public readonly signalEngine: SignalEngine;
  public readonly riskEngine: CentralizedRiskEngine;
  public readonly journalService: TradeJournalService;
  public readonly executionGateway: ExecutionGateway;
  public readonly mt5Bridge: Mt5BridgeRuntime;

  private io: SocketIOServer | null = null;
  private technicalSettings: TechnicalSettings = structuredClone(DEFAULT_TECHNICAL_SETTINGS);
  private readonly snapshotCache = new Map<string, AnalysisSnapshot>();
  private readonly srBacktestHistoryCache = new Map<string, { fetchedAt: number; candles: Candle[] }>();
  private readonly lastSmartAlertEvalAt = new Map<string, number>();
  private readonly dealingRangeLookbacks = new Map<string, number>();
  private liveStrategyBasket: LiveStrategyBasketConfig | null = null;
  private discoveryProgress: DiscoveryScanProgress = {
    jobId: '',
    status: 'idle',
    completedSteps: 0,
    totalSteps: 0,
    message: 'Ready to scan historical strategy performance',
    startedAt: null,
  };
  private discoveryInFlight: Promise<DiscoveryScanRun> | null = null;
  private unsubscribeMarket: (() => void) | null = null;
  private unsubscribeSRUpserts: (() => void) | null = null;
  private mt5StaleTimer: NodeJS.Timeout | null = null;
  private srBackgroundWarmupTimer: NodeJS.Timeout | null = null;
  private srBackgroundScanTimer: NodeJS.Timeout | null = null;
  private srBackgroundScanInFlight = false;
  private lastPaperBroadcastAt = 0;

  constructor(options?: {
    platformDbPath?: string;
    signalDbPath?: string;
    backtestDbPath?: string;
  }) {
    this.platformStore = new PlatformSqliteStore(options?.platformDbPath);
    this.authService = new AuthService(this.platformStore);
    this.signalStore = new SignalSqliteStore(options?.signalDbPath);
    this.backtestStore = new BacktestSqliteStore(options?.backtestDbPath);

    this.marketData = new MarketDataManager();
    this.alertEngine = new InMemoryAlertEngine();
    this.smartAlertManager = new SmartAlertManager(this.platformStore);
    this.srSignalHistoryManager = new SRSignalHistoryManager(this.platformStore);
    this.srSheetSync = new SRGoogleSheetSyncService(this.platformStore, () => {
      this.broadcastSRSheetStatus();
    });
    this.unsubscribeSRUpserts = this.srSignalHistoryManager.subscribeUpserts((rec) => {
      this.srSheetSync.enqueueRecord(rec);
    });
    this.eventEngine = new InMemoryEventEngine();
    this.zoneMonitor = new LiveZoneMonitor();
    this.signalEngine = new SignalEngine(this.signalStore);

    this.riskEngine = new CentralizedRiskEngine(DEFAULT_RISK_SETTINGS);
    this.journalService = new TradeJournalService(this.platformStore);
    this.executionGateway = new ExecutionGateway(this.riskEngine);
    this.mt5Bridge = new Mt5BridgeRuntime(this.platformStore);

    this.hydratePersistedState();
  }

  private hydratePersistedState(): void {
    const savedAlertRules = this.platformStore.loadAlertRules();
    const savedAlertHistory = this.platformStore.getAlertHistory(100);
    const savedAlertEnabled = this.platformStore.getAlertSystemEnabled();
    this.alertEngine.hydrate(savedAlertRules, savedAlertHistory, savedAlertEnabled);

    const savedSignalSettings = this.platformStore.loadSignalSettings();
    if (savedSignalSettings) {
      this.signalEngine.updateSettings(savedSignalSettings);
    }

    this.liveStrategyBasket = this.backtestStore.getLiveBasket();

    const savedRiskState = this.platformStore.loadRiskEngineState<PersistedRiskState>();
    this.riskEngine.hydrateState(savedRiskState);

    const orders = this.platformStore.getAllPaperOrders();
    const positions = this.platformStore.getAllPaperPositions();
    this.executionGateway.hydrate(orders, positions);
  }

  public attachSocketServer(io: SocketIOServer): void {
    this.io = io;
  }

  public async start(): Promise<void> {
    this.unsubscribeMarket = this.marketData.subscribe({
      onQuote: (quote) => this.handleQuoteUpdate(quote),
      onCandle: (symbol, timeframe, candles, _updated, closedPrev) => {
        void this.handleCandleUpdate(symbol, timeframe, candles, closedPrev);
      },
      onStatus: (status) => {
        this.io?.emit('provider:status', status);
      },
    });

    await this.marketData.startAll();

    this.mt5StaleTimer = setInterval(() => {
      if (this.mt5Bridge.markStaleIfNeeded()) {
        this.io?.emit('mt5:status', this.mt5Bridge.getStatus());
        this.io?.emit('mt5:execution', this.mt5Bridge.getOverview());
      }
    }, 5000);

    // 24/7 background Advanced S&R scanner for 5m, 15m, 1H (and configured Sheet timeframes)
    this.srSheetSync.setBackgroundScannerState(true);
    this.srBackgroundWarmupTimer = setTimeout(() => {
      void this.runBackgroundSRScan();
    }, 4000);
    this.srBackgroundScanTimer = setInterval(() => {
      void this.runBackgroundSRScan();
    }, 45_000);
  }

  public stop(): void {
    if (this.srBackgroundWarmupTimer) {
      clearTimeout(this.srBackgroundWarmupTimer);
      this.srBackgroundWarmupTimer = null;
    }
    if (this.srBackgroundScanTimer) {
      clearInterval(this.srBackgroundScanTimer);
      this.srBackgroundScanTimer = null;
    }
    this.srSheetSync.setBackgroundScannerState(false);
    if (this.mt5StaleTimer) {
      clearInterval(this.mt5StaleTimer);
      this.mt5StaleTimer = null;
    }
    this.unsubscribeSRUpserts?.();
    this.unsubscribeSRUpserts = null;
    this.unsubscribeMarket?.();
    this.unsubscribeMarket = null;
    this.marketData.stopAll();
    this.signalStore.close();
    this.backtestStore.close();
    this.platformStore.close();
  }

  public getTechnicalSettings(): TechnicalSettings {
    return structuredClone(this.technicalSettings);
  }

  public updateTechnicalSettings(partial: Partial<TechnicalSettings>): TechnicalSettings {
    this.technicalSettings = {
      ...this.technicalSettings,
      ...partial,
    };
    this.snapshotCache.clear();
    return this.getTechnicalSettings();
  }

  public setDealingRangeLookback(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    lookback?: number
  ): void {
    const key = `${symbol}:${timeframe}`;
    if (typeof lookback === 'number' && Number.isFinite(lookback) && lookback >= 10) {
      this.dealingRangeLookbacks.set(key, Math.min(500, Math.round(lookback)));
    } else {
      this.dealingRangeLookbacks.delete(key);
    }
    this.snapshotCache.delete(key);
  }

  private resolveHtfTrend(symbol: InstrumentSymbol): 'bullish' | 'bearish' | 'consolidation' {
    const h4 = this.snapshotCache.get(`${symbol}:4H`);
    if (h4) return h4.marketStructure.trend;
    const d1 = this.snapshotCache.get(`${symbol}:1D`);
    if (d1) return d1.marketStructure.trend;
    return 'consolidation';
  }

  public async getSnapshot(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    force = false
  ): Promise<AnalysisSnapshot> {
    const key = `${symbol}:${timeframe}`;
    if (!force) {
      const cached = this.snapshotCache.get(key);
      if (cached && cached.candles.length > 0) {
        return cached;
      }
    }

    const [candles, dailyCandles] = await Promise.all([
      this.marketData.ensureHistory(symbol, timeframe, force),
      timeframe === '1D'
        ? Promise.resolve<Candle[]>([])
        : this.marketData.ensureHistory(symbol, '1D', false).catch(() => []),
    ]);

    if (timeframe !== '4H' && timeframe !== '1D' && !this.snapshotCache.has(`${symbol}:4H`)) {
      const h4Candles = await this.marketData.ensureHistory(symbol, '4H', false).catch(() => []);
      if (h4Candles.length >= 20) {
        this.computeAndCacheSnapshot(symbol, '4H', h4Candles, dailyCandles);
      }
    }

    return this.computeAndCacheSnapshot(
      symbol,
      timeframe,
      candles,
      timeframe === '1D' ? candles : dailyCandles
    );
  }

  private computeAndCacheSnapshot(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    candles: Candle[],
    dailyCandles: Candle[]
  ): AnalysisSnapshot {
    const key = `${symbol}:${timeframe}`;
    const quote = this.marketData.getQuote(symbol);
    const providerStatus = this.marketData.getProviderStatus(symbol) ?? {
      symbol,
      assetClass: symbol.startsWith('XA') ? 'METALS' : 'CRYPTO',
      providerName: 'Market Feed',
      hasHistoricalCredentials: true,
      hasStreamingFeed: true,
      connectionStatus: 'CONNECTING',
      lastUpdateTime: null,
      feedDelaySeconds: 0,
    };

    const htfTrend = timeframe === '1D' ? 'consolidation' : this.resolveHtfTrend(symbol);
    const snap = runDeterministicAnalysis({
      symbol,
      timeframe,
      candles,
      dailyCandles,
      htfTrend,
      quote,
      providerStatus,
      settings: this.technicalSettings,
      dealingRangeLookback: this.dealingRangeLookbacks.get(key),
    });

    const livePrice = quote?.price ?? candles[candles.length - 1]?.close ?? 0;
    if (livePrice > 0) {
      const zoneRes = this.zoneMonitor.evaluate(snap, livePrice, this.technicalSettings);
      snap.zoneInteractions = zoneRes.allZoneInteractions;
      if (zoneRes.newlyTriggeredEvents.length > 0) {
        const added = this.eventEngine.pushEvents(zoneRes.newlyTriggeredEvents);
        if (added.length > 0) {
          this.io?.emit('monitor:events', added);
        }
      }
    }

    const derivedEvents = this.eventEngine.ingestSnapshotEvents(snap);
    if (derivedEvents.length > 0) {
      this.io?.emit('monitor:events', derivedEvents);
    }

    this.snapshotCache.set(key, snap);
    return snap;
  }

  public async getMtfSummary(symbol: InstrumentSymbol): Promise<MultiTimeframeSummary> {
    const coreTfs: Timeframe[] = ['5m', '15m', '1H', '4H', '1D'];
    await Promise.all(
      coreTfs.map(async (tf) => {
        if (!this.snapshotCache.has(`${symbol}:${tf}`)) {
          try {
            await this.getSnapshot(symbol, tf, false);
          } catch {
            // Leave unavailable if history cannot be loaded
          }
        }
      })
    );

    const dailyCandles = this.marketData.getCachedCandles(symbol, '1D');
    const byTf = new Map<Timeframe, AnalysisSnapshot | null>();
    for (const tf of TIMEFRAMES) {
      const cached = this.snapshotCache.get(`${symbol}:${tf}`);
      if (cached) {
        byTf.set(tf, cached);
      } else {
        const rawCandles = this.marketData.getCachedCandles(symbol, tf);
        if (rawCandles.length >= 15) {
          byTf.set(tf, this.computeAndCacheSnapshot(symbol, tf, rawCandles, dailyCandles));
        } else {
          byTf.set(tf, null);
        }
      }
    }
    return buildMultiTimeframeSummary(symbol, byTf);
  }

  public getRiskSnapshot(): RiskAccountSnapshot {
    const openPositions = this.executionGateway.getOpenPositions();
    const equity = this.riskEngine.getCurrentEquity();
    const totalOpenRiskUsd = openPositions.reduce((acc, p) => acc + p.riskAmountUsd, 0);
    const totalOpenRiskPct = equity > 0 ? (totalOpenRiskUsd / equity) * 100 : 0;
    return this.riskEngine.getAccountSnapshot(openPositions.length, totalOpenRiskPct);
  }

  public broadcastPaperState(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastPaperBroadcastAt < 1000) return;
    this.lastPaperBroadcastAt = now;
    this.io?.emit('paper:updated', {
      positions: this.executionGateway.getAllPositions(),
      orders: this.executionGateway.getOrders(),
      riskSnapshot: this.getRiskSnapshot(),
    });
  }

  public getOverview() {
    return {
      quotes: this.marketData.getAllQuotes(),
      providers: this.marketData.getAllProviderStatuses(),
      settings: this.getTechnicalSettings(),
      alertsEnabled: this.alertEngine.isEnabled(),
      alertRules: this.alertEngine.getRules(),
      alertHistory: this.alertEngine.getHistory(80),
      zoneAlerts: this.alertEngine.getZoneAlerts(),
      smartAlerts: this.smartAlertManager.getAlerts(),
      smartAlertConfig: this.smartAlertManager.getConfig(),
      srSignalHistory: this.srSignalHistoryManager.getHistory(),
      srSignalAccuracy: this.srSignalHistoryManager.getAccuracyStats(),
      srSheetStatus: this.srSheetSync.getStatus(),
      events: this.eventEngine.getEvents(undefined, 80),
      signals: this.signalEngine.getSignals(),
      signalDiagnostics: this.signalEngine.getDiagnostics(),
      signalPerformance: this.signalEngine.getPerformance(),
      signalSettings: this.signalEngine.getSettings(),
      signalNotifications: this.signalEngine.getNotifications(120),
      liveStrategyBasket: this.liveStrategyBasket,
      journalEntries: this.journalService.getAllEntries(),
      paperPositions: this.executionGateway.getAllPositions(),
      paperOrders: this.executionGateway.getOrders(),
      riskSnapshot: this.getRiskSnapshot(),
      mt5Status: this.mt5Bridge.getStatus(),
      mt5Execution: this.mt5Bridge.getOverview(),
    };
  }

  private handleQuoteUpdate(quote: LiveQuote): void {
    this.io?.emit('market:quote', quote);

    const symbol = quote.symbol;
    const price = quote.price;
    if (!Number.isFinite(price) || price <= 0) return;

    // 1. Signal lifecycle update
    const sigLifecycle = this.signalEngine.processLiveQuote(quote);
    this.emitSignalChanges(sigLifecycle.updatedSignals, sigLifecycle.notifications, false);

    // 2. Paper execution & journal sync
    const paperRes = this.executionGateway.processPriceUpdate(symbol, {
      price,
      bid: quote.bid,
      ask: quote.ask,
    });
    if (paperRes.updatedPositions.length > 0 || paperRes.closedPositions.length > 0) {
      for (const pos of paperRes.updatedPositions) {
        this.platformStore.upsertPaperPosition(pos);
        const je = this.journalService.syncPositionToJournal(pos);
        if (je) {
          this.io?.emit('journal:updated', je);
        }
      }
      if (paperRes.closedPositions.length > 0) {
        this.platformStore.saveRiskEngineState(this.riskEngine.exportState());
      }
      this.broadcastPaperState(paperRes.closedPositions.length > 0);
    }

    // 3. MT5 managed trade evaluation
    const cached15m = this.snapshotCache.get(`${symbol}:15m`);
    const atr = cached15m?.atr ?? 0;
    const mt5Res = this.mt5Bridge.evaluatePriceUpdate(
      symbol,
      { price, bid: quote.bid, ask: quote.ask },
      atr
    );
    if (mt5Res.updatedTrades.length > 0 || mt5Res.createdCommands.length > 0) {
      this.io?.emit('mt5:execution', this.mt5Bridge.getOverview());
    }

    // 4. Zone monitor & alert checks on cached snapshots for this symbol
    for (const [key, snap] of this.snapshotCache.entries()) {
      if (!key.startsWith(`${symbol}:`)) continue;
      const zoneRes = this.zoneMonitor.evaluate(snap, price, this.technicalSettings);
      snap.zoneInteractions = zoneRes.allZoneInteractions;

      this.io?.to(`chart:${symbol}:${snap.timeframe}`).emit('monitor:zones', {
        symbol,
        timeframe: snap.timeframe,
        interactions: zoneRes.allZoneInteractions,
      });

      if (zoneRes.newlyTriggeredEvents.length > 0) {
        const added = this.eventEngine.pushEvents(zoneRes.newlyTriggeredEvents);
        if (added.length > 0) {
          this.io?.emit('monitor:events', added);
        }
      }

      if (this.alertEngine.isEnabled()) {
        const htfTrend = this.resolveHtfTrend(symbol);
        const htfAligned =
          htfTrend !== 'consolidation' && snap.marketStructure.trend === htfTrend;
        const firedAlerts = this.alertEngine.evaluate(
          { ...snap, quote },
          zoneRes.newlyTriggeredEvents,
          htfAligned
        );
        for (const alert of firedAlerts) {
          this.platformStore.saveAlertNotification(alert);
          this.io?.emit('alert:triggered', alert);
        }
      }
    }

    const zoneAlertsFired = this.alertEngine.evaluateZoneAlerts(symbol, price);
    if (zoneAlertsFired.length > 0) {
      for (const alert of zoneAlertsFired) {
        this.platformStore.saveAlertNotification(alert);
        this.io?.emit('alert:triggered', alert);
      }
      this.io?.emit('alert:zones', this.alertEngine.getZoneAlerts());
    }

    // 5. Smart 3-Stage Breakout, Retest & Trendline Alert checks (runs independently of chart overlay visibility)
    const slTpExpired = this.smartAlertManager.evaluateLivePriceUpdate({ symbol, price });
    if (slTpExpired) {
      this.broadcastSmartAlertsState();
    }
    // Saved Live Ledger grades strictly on closed candle bars (processCandleBar below) to avoid intrabar tick wick artifacts.
    const now = Date.now();
    for (const [key, snap] of this.snapshotCache.entries()) {
      if (!key.startsWith(`${symbol}:`)) continue;
      if (
        snap.timeframe !== '1m' &&
        snap.timeframe !== '5m' &&
        snap.timeframe !== '15m' &&
        snap.timeframe !== '30m' &&
        snap.timeframe !== '1H' &&
        snap.timeframe !== '4H' &&
        snap.timeframe !== '1D'
      ) {
        continue;
      }
      const lastEval = this.lastSmartAlertEvalAt.get(key) ?? 0;
      if (now - lastEval >= 4000) {
        this.lastSmartAlertEvalAt.set(key, now);
        this.syncSmartAlertsFromSnapshot({ ...snap, quote }, price);
      }
    }
  }

  private async handleCandleUpdate(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    candles: Candle[],
    closedPrev: Candle | null
  ): Promise<void> {
    const latest = candles[candles.length - 1];
    if (latest) {
      this.io?.to(`chart:${symbol}:${timeframe}`).emit('market:candle', {
        symbol,
        timeframe,
        candle: latest,
      });
    }

    const dailyCandles =
      timeframe === '1D' ? candles : this.marketData.getCachedCandles(symbol, '1D');
    const snap = this.computeAndCacheSnapshot(symbol, timeframe, candles, dailyCandles);

    this.io?.to(`chart:${symbol}:${timeframe}`).emit('analysis:snapshot', snap);

    if (latest) {
      const sigRes = this.signalEngine.processCandleUpdate(
        symbol,
        latest,
        this.marketData.getQuote(symbol),
        this.marketData.getProviderStatus(symbol)
      );
      this.emitSignalChanges(sigRes.updatedSignals, sigRes.notifications, false);
    }

    if (closedPrev) {
      if (this.srSignalHistoryManager.processCandleBar(symbol, timeframe, closedPrev)) {
        this.broadcastSRSignalHistory();
      }
      this.syncSmartAlertsFromSnapshot(snap, this.marketData.getQuote(symbol)?.price);
      await this.evaluateOnClosedCandle(symbol, timeframe, closedPrev);
    }
  }

  private async evaluateOnClosedCandle(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    closedBar: Candle
  ): Promise<void> {
    const sigSettings = this.signalEngine.getSettings();
    if (!sigSettings.enabled) return;

    // 1. Evaluate armed Live Strategy Basket slots matching (symbol, timeframe)
    const basket = this.liveStrategyBasket;
    if (basket && basket.enabled) {
      const slots = this.getBasketSlots(basket).filter(
        (slot) => slot.symbol === symbol && slot.timeframe === timeframe
      );
      for (const slot of slots) {
        await this.evaluateBasketSlot(slot, closedBar, basket);
      }
    }

    // 2. Evaluate standard SignalEngine if allowed
    if (
      sigSettings.allowDefaultSignals &&
      timeframe === sigSettings.timeframes.entryTf
    ) {
      await this.evaluateSignalsForSymbol(symbol);
    }
  }

  private getBasketSlots(basket: LiveStrategyBasketConfig): LiveStrategyBasketSlot[] {
    if (Array.isArray(basket.assignments) && basket.assignments.length > 0) {
      return basket.assignments;
    }
    if (basket.strategies.length > 0) {
      return [
        {
          symbol: basket.symbol,
          timeframe: basket.timeframe,
          htfTimeframe: basket.htfTimeframe,
          strategies: basket.strategies,
          sourceRunId: basket.sourceRunId,
        },
      ];
    }
    return [];
  }

  private async evaluateBasketSlot(
    slot: LiveStrategyBasketSlot,
    closedBar: Candle,
    basket: LiveStrategyBasketConfig
  ): Promise<void> {
    if (slot.strategies.length === 0) return;

    const execSnap = await this.getSnapshot(slot.symbol, slot.timeframe, false).catch(() => null);
    if (!execSnap || execSnap.candles.length < 40) return;

    const htfSnap = await this.getSnapshot(slot.symbol, slot.htfTimeframe, false).catch(() => null);
    const quote = this.marketData.getQuote(slot.symbol);
    const providerStatus = this.marketData.getProviderStatus(slot.symbol);

    // Optional regime/session safety filters from discovery basket metadata
    const session = getTradingSessionForTimestamp(closedBar.time);
    if (
      basket.filters?.avoidWeakSessions &&
      Array.isArray(slot.avoidSessions) &&
      slot.avoidSessions.includes(session)
    ) {
      return;
    }

    const regimes = classifyMarketRegimesCausally(execSnap.candles);
    const currentRegime = regimes[regimes.length - 1]?.regime;
    if (
      basket.filters?.avoidPoorRegimes &&
      currentRegime &&
      Array.isArray(slot.poorRegimes) &&
      slot.poorRegimes.includes(currentRegime)
    ) {
      return;
    }

    const enabledIds = new Set<BacktestStrategyId>(slot.strategies.map((s) => s.id));
    const btConfig = buildDefaultBacktestConfig({
      symbol: slot.symbol,
      timeframe: slot.timeframe,
      htfTimeframe: slot.htfTimeframe,
      minRiskReward: basket.minRiskReward,
      strategyIds: Array.from(enabledIds),
    });

    const candidates = evaluateStrategiesOnBar(
      enabledIds,
      execSnap,
      htfSnap,
      closedBar,
      btConfig
    );

    const mappedCandidates = candidates
      .map((cand) => {
        const def = STRATEGY_DEF_MAP.get(cand.strategyId);
        if (!def) return null;
        return {
          strategy: { id: def.id, name: def.name, category: def.category },
          candidate: cand,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    const snapshots = buildSnapshotsRecord([
      [slot.timeframe, execSnap],
      [slot.htfTimeframe, htfSnap],
    ]);

    const res = this.signalEngine.evaluateBasketCandidates({
      symbol: slot.symbol,
      entryTimeframe: slot.timeframe,
      setupTimeframe: slot.htfTimeframe,
      closedCandleTime: closedBar.time,
      atrBuffer: execSnap.atr,
      snapshots,
      quote,
      providerStatus,
      maxConcurrentPositions: basket.maxConcurrentPositions,
      minRiskReward: basket.minRiskReward,
      requireHtfAlignment: basket.filters?.requireHtfAlignment,
      marketRegime: currentRegime,
      activeSmartSetups: this.smartAlertManager.getAlerts({
        symbol: slot.symbol,
        status: 'TRIGGERED',
      }),
      candidates: mappedCandidates,
    });

    if (res.emittedSignals.length > 0) {
      basket.lastEvaluatedAt = Date.now();
      basket.lastClosedBarTime = closedBar.time;
      basket.emittedSignalCount = (basket.emittedSignalCount || 0) + res.emittedSignals.length;
      basket.lastStatusNote = `Emitted ${res.emittedSignals.length} basket signal(s) on ${slot.symbol} ${slot.timeframe}`;
      this.backtestStore.saveLiveBasket(basket);
      this.io?.emit('signal:basket', basket);

      this.emitSignalChanges(res.emittedSignals, res.notifications, true);
      this.maybeAutoExecuteSignals(res.emittedSignals);
    } else if (res.blockedReason || (res.conflictReasons && res.conflictReasons.length > 0)) {
      basket.lastEvaluatedAt = Date.now();
      basket.lastClosedBarTime = closedBar.time;
      basket.lastStatusNote = res.blockedReason ?? res.conflictReasons![0];
      this.backtestStore.saveLiveBasket(basket);
      this.io?.emit('signal:basket', basket);
    }
  }

  public async evaluateSignalsForSymbol(targetSymbol?: InstrumentSymbol) {
    const sigSettings = this.signalEngine.getSettings();
    const symbols = targetSymbol ? [targetSymbol] : INSTRUMENTS.map((i) => i.symbol);

    const reqTfs: Timeframe[] = Array.from(
      new Set<Timeframe>([
        sigSettings.timeframes.majorDirectionTf,
        sigSettings.timeframes.primaryBiasTf,
        sigSettings.timeframes.secondaryConfirmTf,
        sigSettings.timeframes.setupTf,
        sigSettings.timeframes.entryTf,
        sigSettings.timeframes.refinementTf,
      ])
    );

    const allEmitted: TradingSignal[] = [];

    for (const sym of symbols) {
      const pairs: Array<[Timeframe, AnalysisSnapshot | null]> = [];
      for (const tf of reqTfs) {
        try {
          const snap = await this.getSnapshot(sym, tf, false);
          pairs.push([tf, snap]);
        } catch {
          pairs.push([tf, null]);
        }
      }
      const snapshots = buildSnapshotsRecord(pairs);

      if (!sigSettings.allowDefaultSignals) {
        const hasArmed = Boolean(
          this.liveStrategyBasket?.enabled &&
            this.getBasketSlots(this.liveStrategyBasket).some((s) => s.symbol === sym)
        );
        this.signalEngine.recordStrategyOnlyDiagnostic(
          sym,
          sigSettings.timeframes.entryTf,
          snapshots,
          hasArmed
        );
        continue;
      }

      const res = this.signalEngine.evaluate({
        symbol: sym,
        snapshots,
        quote: this.marketData.getQuote(sym),
        providerStatus: this.marketData.getProviderStatus(sym),
        settings: sigSettings,
        activeSmartSetups: this.smartAlertManager.getAlerts({
          symbol: sym,
          status: 'TRIGGERED',
        }),
      });

      if (res.emittedSignals.length > 0 || res.notifications.length > 0) {
        this.emitSignalChanges(res.emittedSignals, res.notifications, true);
        allEmitted.push(...res.emittedSignals);
      }
    }

    this.io?.emit('signal:diagnostics', this.signalEngine.getDiagnostics());
    this.io?.emit('signal:performance', this.signalEngine.getPerformance());

    if (allEmitted.length > 0) {
      this.maybeAutoExecuteSignals(allEmitted);
    }

    return {
      signals: this.signalEngine.getSignals(),
      diagnostics: this.signalEngine.getDiagnostics(),
      performance: this.signalEngine.getPerformance(),
    };
  }

  private emitSignalChanges(
    signals: TradingSignal[],
    notifications: ReturnType<SignalEngine['getNotifications']>,
    emitPerf: boolean
  ): void {
    for (const s of signals) {
      this.io?.emit('signal:updated', s);
    }
    for (const n of notifications) {
      this.io?.emit('signal:notification', n);
    }
    if (emitPerf && signals.length > 0) {
      this.io?.emit('signal:performance', this.signalEngine.getPerformance());
      this.io?.emit('signal:diagnostics', this.signalEngine.getDiagnostics());
    }
  }

  private maybeAutoExecuteSignals(signals: TradingSignal[]): void {
    const riskSettings = this.riskEngine.getSettings();
    const mt5Settings = this.mt5Bridge.getSettings();
    const mt5Status = this.mt5Bridge.getStatus();

    for (const sig of signals) {
      const quote = this.marketData.getQuote(sig.symbol);
      const price = quote?.price && quote.price > 0 ? quote.price : sig.entryPrice;

      if (
        riskSettings.autoExecuteConfirmedSignals &&
        (sig.state === 'CONFIRMED' || sig.state === 'ACTIVE') &&
        !this.executionGateway.hasExecutedSignal(sig.id)
      ) {
        this.executePaperSignal(sig, price);
      }

      if (
        mt5Settings.enabled &&
        mt5Settings.autoExecuteSignals &&
        mt5Status.connected &&
        !this.mt5Bridge.hasActiveOrExecutedSignal(sig.id)
      ) {
        const res = this.mt5Bridge.executeSignal(sig, price, true);
        if (res.success) {
          this.io?.emit('mt5:execution', this.mt5Bridge.getOverview());
        }
      }
    }
  }

  public executePaperSignal(signal: TradingSignal, price: number) {
    const res = this.executionGateway.executeSignal(signal, price, 'PAPER');
    if (!res.success || !res.order || !res.position) {
      return res;
    }

    this.platformStore.upsertPaperOrder(res.order);
    this.platformStore.upsertPaperPosition(res.position);
    this.platformStore.saveRiskEngineState(this.riskEngine.exportState());

    const journalEntry = this.journalService.createEntryFromPosition(signal, res.position);
    this.io?.emit('journal:updated', journalEntry);
    this.broadcastPaperState(true);

    return {
      ...res,
      journalEntry,
    };
  }

  public executeSmartSetupPaper(params: { setupId?: string; setup?: SmartTradeSetupAlert }) {
    const managerMatch =
      (params.setupId
        ? this.smartAlertManager.getAlerts().find((a) => a.id === params.setupId)
        : undefined) ??
      (params.setup?.dedupeKey
        ? this.smartAlertManager.getAlerts().find((a) => a.dedupeKey === params.setup?.dedupeKey)
        : undefined);
    const matched = managerMatch ?? params.setup;
    if (!matched) {
      return { success: false as const, rejectionReason: 'Smart setup not found' };
    }
    if (!isValidSymbol(matched.symbol) || !isValidTf(matched.timeframe)) {
      return { success: false as const, rejectionReason: 'Invalid setup instrument or timeframe' };
    }
    if (matched.direction !== 'BUY' && matched.direction !== 'SELL') {
      return { success: false as const, rejectionReason: 'Invalid setup direction' };
    }
    if (matched.stage !== 'RETEST_CONFIRMED') {
      return {
        success: false as const,
        rejectionReason: 'Only confirmed RETEST_CONFIRMED setups can be paper traded (watches are excluded)',
      };
    }
    if (matched.status !== 'TRIGGERED' || matched.expiredAt !== null) {
      return {
        success: false as const,
        rejectionReason: `Setup is ${matched.status} and cannot be paper traded`,
      };
    }
    if (matched.retestOutcome !== 'confirmed') {
      return {
        success: false as const,
        rejectionReason: 'Setup retest outcome is not confirmed',
      };
    }
    if (
      this.smartAlertManager.getConfig().strictAPlusMode !== false &&
      !isStrictAPlusSRSetup(matched)
    ) {
      return {
        success: false as const,
        rejectionReason:
          'Setup does not meet Strict A+ Mode criteria (Strong S/A tier, MTF aligned, PA confirmed, R:R >= 1.5)',
      };
    }

    const quote = this.marketData.getQuote(matched.symbol);
    const currentPrice = quote?.price && quote.price > 0 ? quote.price : matched.entryPrice;
    if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
      return { success: false as const, rejectionReason: 'Market price unavailable' };
    }
    if (isSetupMissedByPriceMove(matched, currentPrice)) {
      return {
        success: false as const,
        rejectionReason: 'Setup missed: price already moved away from entry zone',
      };
    }

    const isBuy = matched.direction === 'BUY';
    const riskAbs = Math.max(1e-6, Math.abs(currentPrice - matched.stopLoss));
    const tp1RR = Number((Math.abs(matched.tp1 - currentPrice) / riskAbs).toFixed(2));
    const tp2RR = Number((Math.abs(matched.tp2 - currentPrice) / riskAbs).toFixed(2));
    const tp3Price = isBuy ? matched.tp2 + riskAbs : Math.max(1e-6, matched.tp2 - riskAbs);
    const tp3RR = Number((Math.abs(tp3Price - currentPrice) / riskAbs).toFixed(2));
    const now = Date.now();
    const snap = this.snapshotCache.get(`${matched.symbol}:${matched.timeframe}`);

    const syntheticSignal: TradingSignal = {
      id: `smart_paper:${matched.dedupeKey || matched.id}`,
      symbol: matched.symbol,
      entryTimeframe: matched.timeframe,
      setupTimeframe: matched.timeframe,
      direction: matched.direction,
      state: 'CONFIRMED',
      provisional: false,
      score: matched.confluenceScore,
      classification:
        matched.confluenceScore >= 85
          ? 'Excellent'
          : matched.confluenceScore >= 72
            ? 'Strong'
            : 'Moderate',
      scoreBreakdown: {
        htfAlignment: {
          score: 15,
          maxScore: 20,
          met: true,
          detail: `MTF ${matched.mtfTrend}`,
        },
        liquiditySweep: {
          score: matched.setupKind === 'bounce_reversal' ? 15 : 8,
          maxScore: 15,
          met: matched.setupKind === 'bounce_reversal',
          detail: matched.paPattern ?? 'S&R liquidity reaction',
        },
        structureConfirmation: {
          score: 18,
          maxScore: 20,
          met: true,
          detail: matched.confirmationStatusLabel,
        },
        obFvgConfluence: {
          score: 12,
          maxScore: 15,
          met: true,
          detail: matched.sourceLabel,
        },
        premiumDiscount: {
          score: 10,
          maxScore: 10,
          met: true,
          detail: 'Key zone alignment',
        },
        volumeMomentum: {
          score: matched.volumeRatio && matched.volumeRatio >= 1.1 ? 12 : 8,
          maxScore: 10,
          met: !matched.volumeRatio || matched.volumeRatio >= 1.0,
          detail: matched.volumeRatio ? `${matched.volumeRatio}x avg volume` : 'Price action confirmed',
        },
        riskRewardQuality: {
          score: tp1RR >= 2 ? 12 : 8,
          maxScore: 10,
          met: tp1RR >= 1.5,
          detail: `1:${tp1RR} R:R`,
        },
        totalScore: matched.confluenceScore,
        classification:
          matched.confluenceScore >= 85
            ? 'Excellent'
            : matched.confluenceScore >= 72
              ? 'Strong'
              : 'Moderate',
      },
      htfBias: {
        d1: matched.mtfTrend,
        h4: matched.mtfTrend,
        h1: matched.mtfTrend,
        m15: matched.mtfTrend,
        m5: matched.mtfTrend,
      },
      entryPrice: currentPrice,
      entryZone: matched.entryZone,
      stopLoss: matched.stopLoss,
      invalidationLevel: matched.stopLoss,
      atrBuffer: snap?.atr ?? riskAbs * 0.25,
      takeProfits: [
        {
          level: 1,
          price: matched.tp1,
          riskReward: tp1RR,
          sourceLabel: 'S&R TP1',
          hit: false,
          hitTime: null,
        },
        {
          level: 2,
          price: matched.tp2,
          riskReward: tp2RR,
          sourceLabel: 'S&R TP2',
          hit: false,
          hitTime: null,
        },
        {
          level: 3,
          price: tp3Price,
          riskReward: tp3RR,
          sourceLabel: 'Runner TP3',
          hit: false,
          hitTime: null,
        },
      ],
      primaryRR: tp1RR,
      maxRR: tp3RR,
      confluenceReasons: matched.confirmationDetails,
      generationSummary: matched.confirmationStatusLabel,
      timeframeSummary: `${matched.timeframe} S&R Setup`,
      source: 'institutional_engine',
      strategyName: `S&R ${matched.setupKind === 'bounce_reversal' ? 'Bounce / Reclaim' : 'Breakout & Retest'}`,
      strategyVersion: '2.0',
      marketRegime: matched.marketStructureContext,
      createdAt: now,
      confirmedAt: matched.triggeredAt ?? now,
      activatedAt: now,
      closedAt: null,
      candleTime: Math.floor(now / 1000),
      realizedR: null,
      highestFavorableR: 0,
      maxAdverseR: 0,
      timeline: [
        {
          state: 'CONFIRMED',
          timestamp: now,
          price: currentPrice,
          note: matched.confirmationStatusLabel,
        },
      ],
    };

    return this.executePaperSignal(syntheticSignal, currentPrice);
  }

  public closePaperPositionManually(positionId: string) {
    const existing = this.executionGateway
      .getAllPositions()
      .find((p) => p.id === positionId);
    if (!existing) {
      return { success: false as const, error: 'Paper position not found' };
    }
    const quote = this.marketData.getQuote(existing.symbol);
    const isBuy = existing.direction === 'BUY';
    const price =
      (isBuy ? quote?.bid : quote?.ask) ?? quote?.price ?? existing.currentPrice;

    const closed = this.executionGateway.closePositionManually(positionId, price);
    if (!closed) {
      return { success: false as const, error: 'Unable to close paper position' };
    }

    this.platformStore.upsertPaperPosition(closed);
    this.platformStore.saveRiskEngineState(this.riskEngine.exportState());
    const journalEntry = this.journalService.syncPositionToJournal(closed);
    if (journalEntry) {
      this.io?.emit('journal:updated', journalEntry);
    }
    this.broadcastPaperState(true);

    return {
      success: true as const,
      position: closed,
      journalEntry,
    };
  }

  public resetPaperAccount(startingEquity?: number) {
    this.executionGateway.clearPaperState();
    this.platformStore.clearPaperOrdersAndPositions();
    this.riskEngine.resetAccount(startingEquity);
    this.platformStore.saveRiskEngineState(this.riskEngine.exportState());
    this.broadcastPaperState(true);
    return {
      positions: this.executionGateway.getAllPositions(),
      orders: this.executionGateway.getOrders(),
      riskSnapshot: this.getRiskSnapshot(),
    };
  }

  public updateRiskSettings(partial: Partial<RiskSettings>): RiskAccountSnapshot {
    this.riskEngine.updateSettings(partial);
    this.platformStore.saveRiskEngineState(this.riskEngine.exportState());
    this.broadcastPaperState(true);
    return this.getRiskSnapshot();
  }

  public setKillSwitch(engage: boolean, reason: string): RiskAccountSnapshot {
    if (engage) {
      this.riskEngine.engageKillSwitch(reason);
    } else {
      this.riskEngine.disengageKillSwitch();
    }
    this.platformStore.saveRiskEngineState(this.riskEngine.exportState());
    this.broadcastPaperState(true);
    return this.getRiskSnapshot();
  }

  public getLiveStrategyBasket(): LiveStrategyBasketConfig | null {
    return this.liveStrategyBasket;
  }

  public updateLiveStrategyBasket(input: {
    enabled?: boolean;
    symbol: InstrumentSymbol;
    timeframe: Timeframe;
    htfTimeframe?: Timeframe;
    strategyIds: BacktestStrategyId[];
    assignments?: LiveStrategyBasketSlot[];
    filters?: LiveStrategyFilterCriteria;
    selectionLabel?: string;
    maxConcurrentPositions?: number;
    minRiskReward?: number;
    sourceRunId?: string;
    mode?: 'replace' | 'merge';
  }): LiveStrategyBasketConfig {
    const incomingIds = Array.isArray(input.strategyIds) ? input.strategyIds : [];
    const incomingRefs = incomingIds
      .map((id) => STRATEGY_DEF_MAP.get(id))
      .filter((d): d is BacktestStrategyDefinition => Boolean(d))
      .map((d) => ({ id: d.id, name: d.name, category: d.category }));

    const htfTf = input.htfTimeframe ?? resolveDefaultHtfTimeframe(input.timeframe);

    let finalAssignments: LiveStrategyBasketSlot[] = Array.isArray(input.assignments)
      ? input.assignments
      : [
          {
            symbol: input.symbol,
            timeframe: input.timeframe,
            htfTimeframe: htfTf,
            strategies: incomingRefs,
            sourceRunId: input.sourceRunId,
          },
        ];

    if (input.mode === 'merge' && this.liveStrategyBasket) {
      const slotMap = new Map<string, LiveStrategyBasketSlot>();
      for (const existingSlot of this.getBasketSlots(this.liveStrategyBasket)) {
        slotMap.set(`${existingSlot.symbol}__${existingSlot.timeframe}`, {
          ...existingSlot,
          strategies: [...existingSlot.strategies],
        });
      }
      for (const nextSlot of finalAssignments) {
        const key = `${nextSlot.symbol}__${nextSlot.timeframe}`;
        const prev = slotMap.get(key);
        if (!prev) {
          slotMap.set(key, { ...nextSlot, strategies: [...nextSlot.strategies] });
        } else {
          for (const st of nextSlot.strategies) {
            if (!prev.strategies.some((x) => x.id === st.id) && prev.strategies.length < 12) {
              prev.strategies.push(st);
            }
          }
        }
      }
      finalAssignments = Array.from(slotMap.values()).slice(0, 12);
    }

    const dedupedStratsMap = new Map<
      BacktestStrategyId,
      LiveStrategyBasketConfig['strategies'][number]
    >();
    for (const slot of finalAssignments) {
      for (const s of slot.strategies) {
        dedupedStratsMap.set(s.id, s);
      }
    }
    for (const ref of incomingRefs) {
      if (!dedupedStratsMap.has(ref.id)) {
        dedupedStratsMap.set(ref.id, ref);
      }
    }

    const nextBasket: LiveStrategyBasketConfig = {
      enabled: input.enabled !== false,
      symbol: finalAssignments[0]?.symbol ?? input.symbol,
      timeframe: finalAssignments[0]?.timeframe ?? input.timeframe,
      htfTimeframe: finalAssignments[0]?.htfTimeframe ?? htfTf,
      strategies: Array.from(dedupedStratsMap.values()),
      assignments: finalAssignments,
      filters: input.filters ?? this.liveStrategyBasket?.filters,
      selectionLabel: input.selectionLabel ?? this.liveStrategyBasket?.selectionLabel,
      maxConcurrentPositions: Math.max(
        1,
        Math.min(12, Math.round(input.maxConcurrentPositions ?? 4))
      ),
      minRiskReward: Math.max(1.0, Math.min(10, Number(input.minRiskReward ?? 1.5))),
      sourceRunId: input.sourceRunId ?? this.liveStrategyBasket?.sourceRunId,
      updatedAt: Date.now(),
      lastEvaluatedAt: this.liveStrategyBasket?.lastEvaluatedAt ?? null,
      lastClosedBarTime: this.liveStrategyBasket?.lastClosedBarTime ?? null,
      emittedSignalCount: this.liveStrategyBasket?.emittedSignalCount ?? 0,
      lastStatusNote: 'Armed and waiting for next closed candle',
    };

    this.liveStrategyBasket = nextBasket;
    this.backtestStore.saveLiveBasket(nextBasket);
    this.io?.emit('signal:basket', nextBasket);
    return nextBasket;
  }

  public removeBasketItem(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    strategyId?: BacktestStrategyId
  ): LiveStrategyBasketConfig | null {
    const current = this.liveStrategyBasket;
    if (!current) return null;

    const slots = this.getBasketSlots(current)
      .map((slot) => {
        if (slot.symbol !== symbol || slot.timeframe !== timeframe) return slot;
        if (!strategyId) return null;
        const remaining = slot.strategies.filter((s) => s.id !== strategyId);
        return remaining.length > 0 ? { ...slot, strategies: remaining } : null;
      })
      .filter((s): s is LiveStrategyBasketSlot => Boolean(s));

    if (slots.length === 0) {
      this.clearLiveStrategyBasket();
      return null;
    }

    return this.updateLiveStrategyBasket({
      enabled: current.enabled,
      symbol: slots[0].symbol,
      timeframe: slots[0].timeframe,
      htfTimeframe: slots[0].htfTimeframe,
      strategyIds: Array.from(new Set(slots.flatMap((s) => s.strategies.map((x) => x.id)))),
      assignments: slots,
      filters: current.filters,
      selectionLabel: `${slots.length} Slot(s) Armed`,
      maxConcurrentPositions: current.maxConcurrentPositions,
      minRiskReward: current.minRiskReward,
      sourceRunId: current.sourceRunId,
      mode: 'replace',
    });
  }

  public clearLiveStrategyBasket(): void {
    this.liveStrategyBasket = null;
    this.backtestStore.clearLiveBasket();
    this.io?.emit('signal:basket', null);
  }

  public async armBestStrategies(
    criteria: LiveStrategyFilterCriteria & { autoScanIfEmpty?: boolean }
  ): Promise<{
    ok: boolean;
    basket: LiveStrategyBasketConfig | null;
    matchedCombos: number;
    message: string;
  }> {
    let runs = this.backtestStore.getCachedDiscoveryRuns(5);
    let targetRun =
      criteria.runId && runs.find((r) => r.id === criteria.runId)
        ? runs.find((r) => r.id === criteria.runId)!
        : runs[0];

    if (!targetRun && criteria.autoScanIfEmpty) {
      targetRun = await this.runDiscoveryScanBlocking({
        symbols: criteria.symbols?.length ? criteria.symbols : ['XAUUSD', 'BTCUSDT'],
        timeframes: criteria.timeframes?.length ? criteria.timeframes : ['15m', '1H'],
        barsPerTimeframe: 600,
        strategyScope: 'core',
      });
    }

    if (!targetRun || targetRun.combinations.length === 0) {
      const fallbackDefs = BACKTEST_STRATEGY_DEFINITIONS.slice(0, 4);
      const leadSym = criteria.symbols?.[0] ?? 'BTCUSDT';
      const leadTf = criteria.timeframes?.[0] ?? '15m';
      const basket = this.updateLiveStrategyBasket({
        enabled: true,
        symbol: leadSym,
        timeframe: leadTf,
        htfTimeframe: resolveDefaultHtfTimeframe(leadTf),
        strategyIds: fallbackDefs.map((d) => d.id),
        filters: criteria,
        selectionLabel: 'Core Institutional SMC Suite (Fallback)',
        maxConcurrentPositions: criteria.maxConcurrentPositions ?? 3,
        minRiskReward: criteria.minRiskReward ?? 1.5,
        mode: 'replace',
      });
      return {
        ok: true,
        basket,
        matchedCombos: fallbackDefs.length,
        message: `Armed ${fallbackDefs.length} core strategies on ${leadSym} ${leadTf} (run a Discovery Scan for out-of-sample ranked combos).`,
      };
    }

    const readinessMode = criteria.readinessMode ?? 'INCLUDE_VERIFY_PAPER';
    const minWinRate = criteria.minWinRate ?? 0;
    const minPf = criteria.minProfitFactor ?? 0;
    const minExp = criteria.minExpectancyR ?? 0;
    const minOosScore = criteria.minOosScore ?? 0;
    const maxPerSlot = Math.max(1, Math.min(10, criteria.maxStrategiesPerSlot ?? 4));

    const matched = targetRun.combinations
      .map((combo) => ({ combo, audit: deriveProductionAudit(combo) }))
      .filter(({ combo, audit }) => {
        if (criteria.symbols?.length && !criteria.symbols.includes(combo.symbol)) return false;
        if (criteria.timeframes?.length && !criteria.timeframes.includes(combo.timeframe)) {
          return false;
        }
        if (criteria.categories?.length && !criteria.categories.includes(combo.strategy.category)) {
          return false;
        }
        if (readinessMode === 'PRODUCTION_READY_ONLY' && audit.readiness !== 'Production Ready') {
          return false;
        }
        if (
          readinessMode === 'INCLUDE_VERIFY_PAPER' &&
          audit.readiness !== 'Production Ready' &&
          audit.readiness !== 'Verify Paper'
        ) {
          return false;
        }
        if (readinessMode === 'VALIDATED_OR_PRELIM' && audit.readiness === 'Overfit / Decayed') {
          return false;
        }
        if (combo.oosMetrics.winRate < minWinRate) return false;
        if (minPf > 0 && (combo.oosMetrics.profitFactor ?? 0) < minPf) return false;
        if (combo.oosMetrics.expectancyR < minExp) return false;
        if (combo.oosScore < minOosScore) return false;
        return true;
      })
      .sort((a, b) => b.combo.oosScore - a.combo.oosScore);

    const pool = matched.length > 0 ? matched.map((m) => m.combo) : targetRun.combinations.slice(0, 6);
    const slotMap = new Map<string, LiveStrategyBasketSlot>();

    for (const c of pool) {
      const key = `${c.symbol}__${c.timeframe}`;
      const existing = slotMap.get(key);
      const ref = { id: c.strategy.id, name: c.strategy.name, category: c.strategy.category };
      if (!existing) {
        slotMap.set(key, {
          symbol: c.symbol,
          timeframe: c.timeframe,
          htfTimeframe: c.htfTimeframe,
          strategies: [ref],
          sourceRunId: targetRun.id,
          bestRegime: c.regime,
          poorRegimes: (c.poorRegimes ?? []).map((p) => p.regime),
          avoidSessions: c.avoidSessions,
          oosWinRate: c.oosMetrics.winRate,
          oosProfitFactor: c.oosMetrics.profitFactor,
          oosExpectancyR: c.oosMetrics.expectancyR,
          oosScore: c.oosScore,
        });
      } else if (
        !existing.strategies.some((s) => s.id === c.strategy.id) &&
        existing.strategies.length < maxPerSlot
      ) {
        existing.strategies.push(ref);
      }
    }

    const assignments = Array.from(slotMap.values()).slice(0, 12);
    const strategyIds = Array.from(
      new Set(assignments.flatMap((slot) => slot.strategies.map((s) => s.id)))
    );
    const lead = assignments[0];

    const basket = this.updateLiveStrategyBasket({
      enabled: true,
      symbol: lead.symbol,
      timeframe: lead.timeframe,
      htfTimeframe: lead.htfTimeframe,
      strategyIds,
      assignments,
      filters: criteria,
      selectionLabel: `Best ${strategyIds.length} Strategies across ${assignments.length} Asset/TF Slot(s)`,
      maxConcurrentPositions: criteria.maxConcurrentPositions ?? Math.min(6, Math.max(2, assignments.length)),
      minRiskReward: criteria.minRiskReward ?? targetRun.config.minRiskReward,
      sourceRunId: targetRun.id,
      mode: 'replace',
    });

    return {
      ok: true,
      basket,
      matchedCombos: pool.length,
      message: `Armed ${strategyIds.length} top strategies across ${assignments.length} Asset/TF slot(s) from Discovery run ${targetRun.id}.`,
    };
  }

  public async runBacktest(
    rawConfig: Partial<BacktestConfig> & { saveToArchive?: boolean }
  ): Promise<BacktestRunResult> {
    const config = buildDefaultBacktestConfig({
      ...rawConfig,
      symbol: isValidSymbol(rawConfig.symbol) ? rawConfig.symbol : 'BTCUSDT',
      timeframe: isValidTf(rawConfig.timeframe) ? rawConfig.timeframe : '15m',
      htfTimeframe: isValidTf(rawConfig.htfTimeframe) ? rawConfig.htfTimeframe : undefined,
    });

    const execSec = TIMEFRAME_SECONDS[config.timeframe];
    const htfSec = TIMEFRAME_SECONDS[config.htfTimeframe];
    const ratio = Math.max(1, Math.round(htfSec / Math.max(60, execSec)));
    const htfBars = Math.max(200, Math.min(10000, Math.ceil(config.bars / ratio) + 120));
    const dailyBars = Math.max(200, Math.min(4000, Math.ceil((config.bars * execSec) / 86400) + 90));

    const [execCandles, htfCandles, dailyCandles] = await Promise.all([
      this.marketData.fetchRawHistory(config.symbol, config.timeframe, config.bars),
      this.marketData.fetchRawHistory(config.symbol, config.htfTimeframe, htfBars),
      this.marketData.fetchRawHistory(config.symbol, '1D', dailyBars).catch(() => []),
    ]);

    const providerName =
      this.marketData.getProviderStatus(config.symbol)?.providerName ?? 'Historical Provider';

    const result = await runMultiStrategyBacktestAsync({
      config,
      execCandles,
      htfCandles,
      dailyCandles,
      providerName,
      technicalSettings: this.technicalSettings,
    });

    if (rawConfig.saveToArchive !== false) {
      this.backtestStore.saveRun(result);
    }
    return result;
  }

  public async runBasketBacktest(
    rawConfig: Partial<BasketBacktestConfig> & { strategyIds?: BacktestStrategyId[] }
  ): Promise<BasketBacktestResult> {
    const symbol: InstrumentSymbol = isValidSymbol(rawConfig.symbol) ? rawConfig.symbol : 'BTCUSDT';
    const timeframe: Timeframe = isValidTf(rawConfig.timeframe) ? rawConfig.timeframe : '15m';
    const htfTimeframe: Timeframe = isValidTf(rawConfig.htfTimeframe)
      ? rawConfig.htfTimeframe
      : resolveDefaultHtfTimeframe(timeframe);
    const bars = Math.max(120, Math.min(20000, Math.round(rawConfig.bars ?? 500)));

    const strategyIds =
      Array.isArray(rawConfig.strategyIds) && rawConfig.strategyIds.length > 0
        ? rawConfig.strategyIds
        : BACKTEST_STRATEGY_DEFINITIONS.slice(0, 4).map((d) => d.id);

    const execSec = TIMEFRAME_SECONDS[timeframe];
    const htfSec = TIMEFRAME_SECONDS[htfTimeframe];
    const ratio = Math.max(1, Math.round(htfSec / Math.max(60, execSec)));
    const htfBars = Math.max(200, Math.min(10000, Math.ceil(bars / ratio) + 120));
    const dailyBars = Math.max(200, Math.min(4000, Math.ceil((bars * execSec) / 86400) + 90));

    const [execCandles, htfCandles, dailyCandles] = await Promise.all([
      this.marketData.fetchRawHistory(symbol, timeframe, bars),
      this.marketData.fetchRawHistory(symbol, htfTimeframe, htfBars),
      this.marketData.fetchRawHistory(symbol, '1D', dailyBars).catch(() => []),
    ]);

    const providerName =
      this.marketData.getProviderStatus(symbol)?.providerName ?? 'Historical Provider';

    return runBasketPortfolioBacktest({
      config: {
        ...rawConfig,
        symbol,
        timeframe,
        htfTimeframe,
        bars,
        strategyIds,
      },
      execCandles,
      htfCandles,
      dailyCandles,
      providerName,
      technicalSettings: this.technicalSettings,
    });
  }

  public getDiscoveryProgress(): DiscoveryScanProgress {
    return { ...this.discoveryProgress };
  }

  public startDiscoveryScan(rawConfig: Partial<DiscoveryScanConfig>): DiscoveryScanProgress {
    if (this.discoveryInFlight && this.discoveryProgress.status === 'running') {
      return this.getDiscoveryProgress();
    }

    const startedAt = Date.now();
    const jobId = `disc_${startedAt}`;
    this.discoveryProgress = {
      jobId,
      status: 'running',
      completedSteps: 0,
      totalSteps: 1,
      message: 'Initializing Strategy Discovery Scanner...',
      startedAt,
    };
    this.io?.emit('discovery:progress', this.discoveryProgress);

    this.discoveryInFlight = this.runDiscoveryScanBlocking(rawConfig, jobId)
      .then((run) => {
        this.discoveryProgress = {
          jobId,
          status: 'completed',
          completedSteps: this.discoveryProgress.totalSteps || 1,
          totalSteps: this.discoveryProgress.totalSteps || 1,
          message: `Completed scan (${run.combinations.length} combinations ranked)`,
          startedAt,
          runId: run.id,
        };
        this.io?.emit('discovery:progress', this.discoveryProgress);
        return run;
      })
      .catch((err) => {
        this.discoveryProgress = {
          jobId,
          status: 'failed',
          completedSteps: this.discoveryProgress.completedSteps,
          totalSteps: this.discoveryProgress.totalSteps,
          message: err instanceof Error ? err.message : 'Discovery scan failed',
          startedAt,
          error: err instanceof Error ? err.message : 'Discovery scan failed',
        };
        this.io?.emit('discovery:progress', this.discoveryProgress);
        throw err;
      })
      .finally(() => {
        this.discoveryInFlight = null;
      });

    void this.discoveryInFlight.catch(() => {
      // Error surfaced via discoveryProgress state and Socket.IO event
    });

    return this.getDiscoveryProgress();
  }

  private async runDiscoveryScanBlocking(
    rawConfig: Partial<DiscoveryScanConfig>,
    jobId = `disc_${Date.now()}`
  ): Promise<DiscoveryScanRun> {
    const config = buildDefaultDiscoveryConfig(rawConfig);
    const run = await runDiscoveryOptimizationScan({
      config,
      technicalSettings: this.technicalSettings,
      fetchHistory: async (sym, tf, bars) => {
        const candles = await this.marketData.fetchRawHistory(sym, tf, bars);
        const provider =
          this.marketData.getProviderStatus(sym)?.providerName ?? 'Historical Provider';
        return { candles, provider };
      },
      onProgress: (p) => {
        this.discoveryProgress = {
          jobId,
          status: 'running',
          completedSteps: p.completedSteps,
          totalSteps: p.totalSteps,
          currentSymbol: p.currentSymbol,
          currentTimeframe: p.currentTimeframe,
          message: p.message,
          startedAt: this.discoveryProgress.startedAt ?? Date.now(),
        };
        this.io?.emit('discovery:progress', this.discoveryProgress);
      },
    });
    this.backtestStore.saveDiscoveryRun(run);
    return run;
  }

  public async inspectDiscoveryCombo(
    runId: string,
    comboKey: string
  ): Promise<CombinationDetailResult | null> {
    const run = this.backtestStore.getDiscoveryRunById(runId);
    if (!run) return null;
    const combo =
      run.combinations.find((c) => c.comboKey === comboKey) ?? run.combinations[0];
    if (!combo) return null;

    return inspectDiscoveryCombinationDetail({
      combination: combo,
      config: run.config,
      technicalSettings: this.technicalSettings,
      fetchHistory: async (sym, tf, bars) => {
        const candles = await this.marketData.fetchRawHistory(sym, tf, bars);
        const provider =
          this.marketData.getProviderStatus(sym)?.providerName ?? 'Historical Provider';
        return { candles, provider };
      },
    });
  }

  public async getLiveMarketStrategyReport(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    conditionFilter: LiveConditionFilterMode = 'all',
    maxRecommendations = 50
  ) {
    const htfTf = resolveDefaultHtfTimeframe(timeframe);
    const [snapshot, htfSnapshot, mtfSummary] = await Promise.all([
      this.getSnapshot(symbol, timeframe, false),
      this.getSnapshot(symbol, htfTf, false).catch(() => null),
      this.getMtfSummary(symbol).catch(() => null),
    ]);

    return buildLiveMarketStrategyReport({
      snapshot,
      htfSnapshot,
      mtfSummary,
      quote: this.marketData.getQuote(symbol),
      discoveryRuns: this.backtestStore.getCachedDiscoveryRuns(10),
      backtestRuns: this.backtestStore.getCachedBacktestRuns(25),
      conditionFilter,
      maxRecommendations,
    });
  }

  private getCausalBacktestDepthForTf(timeframe: Timeframe): number {
    if (
      timeframe === '1m' ||
      timeframe === '3m' ||
      timeframe === '5m' ||
      timeframe === '15m' ||
      timeframe === '30m' ||
      timeframe === '1H' ||
      timeframe === '2H'
    ) {
      return 1500;
    }
    if (timeframe === '4H' || timeframe === '6H' || timeframe === '12H') {
      return 900;
    }
    return 500;
  }

  private async fetchCachedSRBacktestHistory(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    depth: number,
    force = false
  ): Promise<Candle[]> {
    const cacheKey = `${symbol}:${timeframe}:${depth}`;
    const now = Date.now();
    const cached = this.srBacktestHistoryCache.get(cacheKey);
    if (!force && cached && now - cached.fetchedAt < 120_000 && cached.candles.length > 0) {
      return cached.candles;
    }
    try {
      const candles = await this.marketData.fetchRawHistory(symbol, timeframe, depth);
      if (candles.length > 0) {
        this.srBacktestHistoryCache.set(cacheKey, { fetchedAt: now, candles });
        return candles;
      }
    } catch {
      // Fallback safely to cached snapshot candles when network/feed is unavailable
    }
    return cached?.candles ?? this.marketData.getCachedCandles(symbol, timeframe);
  }

  public async getAdvancedSRReport(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    force = false,
    includeCausalBacktest = true
  ) {
    const mtfList: Timeframe[] = getAdaptiveMtfLaneTimeframes(timeframe);
    const uniqueTfs = Array.from(new Set<Timeframe>([timeframe, ...mtfList]));

    const backtestDepth = this.getCausalBacktestDepthForTf(timeframe);
    const [snaps, dailyCandles, backtestCandles, backtestMtfCandles, backtestDailyCandles] =
      await Promise.all([
        Promise.all(
          uniqueTfs.map(async (tf) => ({
            timeframe: tf,
            snapshot: await this.getSnapshot(symbol, tf, force && tf === timeframe).catch(() => null),
          }))
        ),
        timeframe === '1D'
          ? Promise.resolve<Candle[]>([])
          : this.marketData.ensureHistory(symbol, '1D', false).catch(() => []),
        includeCausalBacktest
          ? this.fetchCachedSRBacktestHistory(symbol, timeframe, backtestDepth, force)
          : Promise.resolve<Candle[] | undefined>(undefined),
        includeCausalBacktest
          ? Promise.all(
              mtfList
                .filter((tf) => tf !== timeframe)
                .map(async (tf) => ({
                  timeframe: tf,
                  candles: await this.fetchCachedSRBacktestHistory(
                    symbol,
                    tf,
                    tf === '1D' || tf === '1W' || tf === '1M'
                      ? 365
                      : tf === '4H'
                        ? 700
                        : 1000,
                    false
                  ),
                }))
            )
          : Promise.resolve<Array<{ timeframe: Timeframe; candles: Candle[] }> | undefined>(undefined),
        includeCausalBacktest && timeframe !== '1D'
          ? this.fetchCachedSRBacktestHistory(symbol, '1D', 365, false)
          : Promise.resolve<Candle[] | undefined>(undefined),
      ]);

    const activeSnapshot =
      snaps.find((s) => s.timeframe === timeframe)?.snapshot ??
      (await this.getSnapshot(symbol, timeframe, force));

    const report = buildAdvancedSRReport({
      activeSnapshot,
      mtfSnapshots: snaps.filter((s) => mtfList.includes(s.timeframe)),
      dailyCandles,
      backtestCandles,
      backtestDailyCandles,
      backtestMtfCandles: backtestMtfCandles?.filter((m) => m.candles.length > 0),
      smartAlertConfig: this.smartAlertManager.getConfig(),
      includeCausalBacktest,
    });

    this.lastSmartAlertEvalAt.set(`${symbol}:${timeframe}`, Date.now());
    this.reconcileSmartSetups(
      symbol,
      timeframe,
      report.smartSetups,
      report.currentPrice,
      report.candles
    );
    return report;
  }

  public broadcastSmartAlertsState(): void {
    this.io?.emit('smart_alerts:state', {
      alerts: this.smartAlertManager.getAlerts(),
      config: this.smartAlertManager.getConfig(),
    });
  }

  public broadcastSRSignalHistory(): void {
    this.io?.emit('sr_signals:state', {
      records: this.srSignalHistoryManager.getHistory(),
      stats: this.srSignalHistoryManager.getAccuracyStats(),
    });
  }

  public broadcastSRSheetStatus(): void {
    this.io?.emit('sr_sheets:status', this.srSheetSync.getStatus());
  }

  public getSRSheetState() {
    return {
      config: this.srSheetSync.getPublicConfig(),
      status: this.srSheetSync.getStatus(),
      appsScriptCode: buildAppsScriptTemplateCode(),
    };
  }

  public getReadyToTradeDedupeKeys(): Set<string> {
    return new Set(
      this.smartAlertManager
        .getAlerts({ status: 'TRIGGERED' })
        .filter((a) => a.stage === 'RETEST_CONFIRMED')
        .map((a) => a.dedupeKey)
    );
  }

  public async runBackgroundSRScan(): Promise<void> {
    if (this.srBackgroundScanInFlight) return;
    this.srBackgroundScanInFlight = true;
    try {
      const monitoredTfs = this.srSheetSync.getMonitoredTimeframes();
      // Scan 4H alongside configured Sheet timeframes (5m, 15m, 1H) so 4H alerts & Live Ledger stay synced 24/7
      const backgroundScanTfs = Array.from(new Set<Timeframe>([...monitoredTfs, '4H']));
      for (const inst of INSTRUMENTS) {
        for (const htf of ['1D', '4H'] as const) {
          if (!this.snapshotCache.has(`${inst.symbol}:${htf}`)) {
            await this.getSnapshot(inst.symbol, htf, false).catch(() => null);
          }
        }
        for (const tf of backgroundScanTfs) {
          try {
            await this.getAdvancedSRReport(inst.symbol, tf, false, false);
          } catch {
            // Skip transient market feed error on individual instrument/timeframe
          }
        }
      }
      this.srSheetSync.setBackgroundScannerState(true, Date.now());
      await this.srSheetSync.processRetryQueue(
        this.srSignalHistoryManager.getHistory(),
        this.getReadyToTradeDedupeKeys()
      );
      this.broadcastSRSheetStatus();
    } finally {
      this.srBackgroundScanInFlight = false;
    }
  }

  private reconcileSmartSetups(
    symbol: InstrumentSymbol,
    timeframe: Timeframe,
    setups: ReturnType<typeof buildAdvancedSRReport>['smartSetups'],
    currentPrice?: number,
    candles?: Candle[]
  ): void {
    const strictAPlus = this.smartAlertManager.getConfig().strictAPlusMode !== false;
    const filteredSetups = strictAPlus
      ? setups.filter((s) => {
          if (s.status !== 'EXPIRED' && (s.levelStrength !== 'Strong' || s.levelTier === 'B' || s.levelTier === 'C')) {
            return false;
          }
          if (s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED') {
            return isStrictAPlusSRSetup(s);
          }
          return true;
        })
      : setups;
    const res = this.smartAlertManager.syncEvaluatedSetups({
      symbol,
      timeframe,
      setups: filteredSetups,
      currentPrice,
      activeExternalSignals: this.signalEngine.getActiveSignals(symbol),
    });
    const activeReadyKeys = this.getReadyToTradeDedupeKeys();
    const recordableSetups = filteredSetups.filter(
      (s) => s.stage !== 'RETEST_CONFIRMED' || s.status !== 'TRIGGERED' || activeReadyKeys.has(s.dedupeKey)
    );
    const histChanged = this.srSignalHistoryManager.recordConfirmedSetups({
      setups: recordableSetups,
      candles,
    });
    for (const item of res.newlyTriggeredNotifications) {
      this.io?.emit('smart_alert:triggered', item.setup);
      if (this.alertEngine.isEnabled()) {
        this.platformStore.saveAlertNotification(item.legacyNotification);
        this.io?.emit('alert:triggered', item.legacyNotification);
      }
    }
    if (res.changed) {
      this.broadcastSmartAlertsState();
    }
    if (histChanged) {
      this.broadcastSRSignalHistory();
    }
  }

  private syncSmartAlertsFromSnapshot(
    activeSnapshot: AnalysisSnapshot,
    currentPrice?: number
  ): void {
    if (!this.smartAlertManager.getConfig().enabled) return;

    // Keep live unclosed bar price synced with latest tick without altering closed-bar structure
    let patchedActive = activeSnapshot;
    if (
      typeof currentPrice === 'number' &&
      Number.isFinite(currentPrice) &&
      currentPrice > 0 &&
      activeSnapshot.candles.length > 0 &&
      !activeSnapshot.candles[activeSnapshot.candles.length - 1].isClosed
    ) {
      const updatedCandles = activeSnapshot.candles.slice();
      const tail = updatedCandles[updatedCandles.length - 1];
      updatedCandles[updatedCandles.length - 1] = {
        ...tail,
        close: currentPrice,
        high: Math.max(tail.high, currentPrice),
        low: Math.min(tail.low, currentPrice),
      };
      patchedActive = { ...activeSnapshot, candles: updatedCandles };
    }

    const dailyCandles =
      patchedActive.timeframe === '1D'
        ? patchedActive.candles
        : this.marketData.getCachedCandles(patchedActive.symbol, '1D');

    const mtfList: Timeframe[] = getAdaptiveMtfLaneTimeframes(patchedActive.timeframe);
    const mtfSnapshots = mtfList.map((tf) => {
      if (tf === patchedActive.timeframe) {
        return { timeframe: tf, snapshot: patchedActive };
      }
      let snap = this.snapshotCache.get(`${patchedActive.symbol}:${tf}`) ?? null;
      if (!snap) {
        const cached = this.marketData.getCachedCandles(patchedActive.symbol, tf);
        if (cached.length >= 15) {
          snap = this.computeAndCacheSnapshot(patchedActive.symbol, tf, cached, dailyCandles);
        }
      }
      return { timeframe: tf, snapshot: snap };
    });
    const report = buildAdvancedSRReport({
      activeSnapshot: patchedActive,
      mtfSnapshots,
      smartAlertConfig: this.smartAlertManager.getConfig(),
      includeCausalBacktest: false,
    });
    this.reconcileSmartSetups(
      patchedActive.symbol,
      patchedActive.timeframe,
      report.smartSetups,
      currentPrice ?? report.currentPrice,
      report.candles
    );
  }

  public async evaluateSmartAlertsForSymbol(symbol: InstrumentSymbol, timeframe: Timeframe) {
    const report = await this.getAdvancedSRReport(symbol, timeframe, false);
    return {
      alerts: this.smartAlertManager.getAlerts(),
      config: this.smartAlertManager.getConfig(),
      evaluatedSetups: report.smartSetups.length,
    };
  }

  public updateSmartAlertConfig(patch: Partial<SmartAlertConfig>) {
    const updated = this.smartAlertManager.updateConfig(patch);
    this.broadcastSmartAlertsState();
    return updated;
  }

  public resetSmartAlertConfig() {
    const reset = this.smartAlertManager.resetConfig();
    this.broadcastSmartAlertsState();
    return reset;
  }

  public async getMarketIntegrityReport(symbol: InstrumentSymbol, timeframe: Timeframe) {
    const candles = await this.marketData.ensureHistory(symbol, timeframe, false);
    const quote = this.marketData.getQuote(symbol);
    const providerStatus = this.marketData.getProviderStatus(symbol);
    if (!providerStatus) {
      return { ok: false, error: 'Provider status unavailable' };
    }
    return evaluateMarketDataIntegrity(
      symbol,
      timeframe,
      candles,
      quote,
      providerStatus,
      this.signalEngine.getSettings()
    );
  }

  public deleteSignalAndEmit(signalId: string) {
    const deleted = this.signalEngine.deleteSignal(signalId);
    if (deleted) {
      this.io?.emit('signal:deleted', { deletedIds: [signalId] });
      this.io?.emit('signal:diagnostics', this.signalEngine.getDiagnostics());
      this.io?.emit('signal:performance', this.signalEngine.getPerformance());
    }
    return {
      deleted,
      signals: this.signalEngine.getSignals(),
      diagnostics: this.signalEngine.getDiagnostics(),
      performance: this.signalEngine.getPerformance(),
      notifications: this.signalEngine.getNotifications(120),
    };
  }

  public deleteSignalsBulkAndEmit(ids: string[]) {
    const deletedIds = this.signalEngine.deleteSignals(ids);
    if (deletedIds.length > 0) {
      this.io?.emit('signal:deleted', { deletedIds });
      this.io?.emit('signal:diagnostics', this.signalEngine.getDiagnostics());
      this.io?.emit('signal:performance', this.signalEngine.getPerformance());
    }
    return {
      deletedIds,
      signals: this.signalEngine.getSignals(),
      diagnostics: this.signalEngine.getDiagnostics(),
      performance: this.signalEngine.getPerformance(),
      notifications: this.signalEngine.getNotifications(120),
    };
  }

  public clearSignalsAndEmit(scope: SignalDeleteScope) {
    const deletedIds = this.signalEngine.clearSignals(scope);
    if (deletedIds.length > 0) {
      this.io?.emit('signal:deleted', { deletedIds, scope });
      this.io?.emit('signal:diagnostics', this.signalEngine.getDiagnostics());
      this.io?.emit('signal:performance', this.signalEngine.getPerformance());
    }
    return {
      deletedIds,
      signals: this.signalEngine.getSignals(),
      diagnostics: this.signalEngine.getDiagnostics(),
      performance: this.signalEngine.getPerformance(),
      notifications: this.signalEngine.getNotifications(120),
    };
  }

  public updateSignalSettingsAndPersist(partial: Partial<SignalSettings>): SignalSettings {
    const updated = this.signalEngine.updateSettings(partial);
    this.platformStore.saveSignalSettings(updated);
    this.io?.emit('signal:settings', updated);
    return updated;
  }

  public getDefaultSignalSettings(): SignalSettings {
    return structuredClone(DEFAULT_SIGNAL_SETTINGS);
  }
}
