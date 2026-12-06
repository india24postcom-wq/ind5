import crypto from 'node:crypto';
import { getContractSpec, INSTRUMENT_CONTRACT_SPECS } from '../shared/constants/index.ts';
import type {
  InstrumentSymbol,
  MT5BridgeStatus,
  MT5ExecutionOverview,
  MT5ExecutionSettings,
  MT5ManagedTrade,
  MT5OpenPosition,
  MT5TradeCommand,
  TradingSignal,
} from '../shared/types/index.ts';
import { MT5DemoTradeManager } from '../execution/mt5-trade-bridge.ts';
import type { PlatformSqliteStore } from '../storage/platform-db.ts';

const STALE_THRESHOLD_MS = 20_000;

export function normalizeMt5Symbol(raw: string): InstrumentSymbol | null {
  const clean = raw.trim().toUpperCase();
  for (const sym of Object.keys(INSTRUMENT_CONTRACT_SPECS) as InstrumentSymbol[]) {
    const spec = INSTRUMENT_CONTRACT_SPECS[sym];
    const aliases = spec.defaultBrokerAliases.map((a) => a.toUpperCase());
    if (clean === sym || aliases.includes(clean) || clean.startsWith(sym)) {
      return sym;
    }
  }
  if (clean.includes('XAU') || clean.includes('GOLD')) return 'XAUUSD';
  if (clean.includes('XAG') || clean.includes('SILVER')) return 'XAGUSD';
  if (clean.includes('BTC')) return 'BTCUSDT';
  if (clean.includes('ETH')) return 'ETHUSDT';
  return null;
}

export class Mt5BridgeRuntime {
  private readonly store: PlatformSqliteStore;
  private readonly manager = new MT5DemoTradeManager();
  private readonly ticksMap = new Map<string, MT5BridgeStatus['syncedTicks'][number]>();
  private status: MT5BridgeStatus;
  private lastSnapshotSaveAt = 0;

  constructor(store: PlatformSqliteStore) {
    this.store = store;

    const savedSettings = store.loadMt5ExecutionSettings();
    const savedCommands = store.getMt5TradeCommands(120);
    const savedTrades = store.getAllMt5ManagedTrades();
    this.manager.hydrate(savedSettings, savedCommands, savedTrades);

    const savedSnap = store.loadMt5BridgeSnapshot();
    const requiresApiToken = Boolean(process.env.TERMINAL_API_TOKEN?.trim());
    if (savedSnap) {
      this.status = {
        ...savedSnap,
        connected: false,
        statusLabel: savedSnap.lastHeartbeat > 0 ? 'STALE' : 'DISCONNECTED',
        paperMode: true,
        requiresApiToken,
        openPositions: Array.isArray(savedSnap.openPositions) ? savedSnap.openPositions : [],
        syncedTicks: Array.isArray(savedSnap.syncedTicks) ? savedSnap.syncedTicks : [],
      };
    } else {
      this.status = {
        connected: false,
        statusLabel: 'DISCONNECTED',
        latencyMs: 0,
        lastHeartbeat: 0,
        lastTickAt: null,
        messagesReceived: 0,
        paperMode: true,
        requiresApiToken,
        openPositions: [],
        syncedTicks: [],
        lastError: null,
      };
    }

    for (const tick of this.status.syncedTicks) {
      if (tick?.rawSymbol) {
        this.ticksMap.set(tick.rawSymbol, tick);
      }
    }
  }

  public getStatus(): MT5BridgeStatus {
    return {
      ...this.status,
      requiresApiToken: Boolean(process.env.TERMINAL_API_TOKEN?.trim()),
      openPositions: [...this.status.openPositions],
      syncedTicks: [...this.status.syncedTicks],
    };
  }

  public getSettings(): MT5ExecutionSettings {
    return this.manager.getSettings();
  }

  public updateSettings(patch: Partial<MT5ExecutionSettings>): MT5ExecutionSettings {
    const updated = this.manager.updateSettings(patch);
    this.store.saveMt5ExecutionSettings(updated);
    return updated;
  }

  public getOverview(): MT5ExecutionOverview {
    return {
      settings: this.manager.getSettings(),
      managedTrades: this.manager.getManagedTrades(),
      commands: this.manager.getCommands(120),
      mt5Status: this.getStatus(),
    };
  }

  public hasActiveOrExecutedSignal(signalId: string): boolean {
    return this.manager.hasActiveOrExecutedSignal(signalId);
  }

  public markStaleIfNeeded(now = Date.now()): boolean {
    if (
      this.status.connected &&
      this.status.lastHeartbeat > 0 &&
      now - this.status.lastHeartbeat > STALE_THRESHOLD_MS
    ) {
      this.status = {
        ...this.status,
        connected: false,
        statusLabel: 'STALE',
      };
      this.store.saveMt5BridgeSnapshot(this.status);
      return true;
    }
    return false;
  }

  public executeSignal(
    signal: TradingSignal,
    currentPrice: number,
    isAuto = false
  ): {
    success: boolean;
    trade?: MT5ManagedTrade;
    command?: MT5TradeCommand;
    rejectionReason?: string;
  } {
    const res = this.manager.dispatchSignalTrade({
      signal,
      mt5Status: this.getStatus(),
      currentPrice,
      isAuto,
    });

    if (res.success && res.trade && res.command) {
      this.store.upsertMt5ManagedTrade(res.trade);
      this.store.upsertMt5TradeCommand(res.command);
      this.store.logAudit({
        id: `audit:${Date.now()}:${crypto.randomBytes(2).toString('hex')}`,
        category: 'MT5_EXECUTION',
        action: isAuto ? 'MT5_SIGNAL_AUTO_QUEUED' : 'MT5_SIGNAL_MANUAL_QUEUED',
        actor: isAuto ? 'MT5AutoTrader' : 'TerminalOperator',
        details: `Queued ${res.command.side} ${res.command.brokerSymbol} (${res.command.volume ?? 0} lot) for signal ${signal.id}`,
        severity: 'info',
        timestamp: Date.now(),
      });
    }
    return res;
  }

  public evaluatePriceUpdate(
    symbol: InstrumentSymbol,
    priceInfo: { price: number; bid?: number; ask?: number },
    atr = 0,
    now = Date.now()
  ): {
    updatedTrades: MT5ManagedTrade[];
    createdCommands: MT5TradeCommand[];
  } {
    if (!this.manager.getSettings().enabled) {
      return { updatedTrades: [], createdCommands: [] };
    }
    const res = this.manager.evaluatePriceUpdate(symbol, priceInfo, atr, now);
    for (const tr of res.updatedTrades) {
      this.store.upsertMt5ManagedTrade(tr);
    }
    for (const cmd of res.createdCommands) {
      this.store.upsertMt5TradeCommand(cmd);
      this.store.logAudit({
        id: `audit:${now}:${crypto.randomBytes(2).toString('hex')}`,
        category: 'MT5_MANAGEMENT',
        action: `MT5_${cmd.type}`,
        actor: 'MT5TradeManager',
        details: `${cmd.symbol} (#${cmd.mt5Ticket ?? ''}): ${cmd.reason}`,
        severity: 'info',
        timestamp: now,
      });
    }
    return res;
  }

  public handleIngest(payload: Record<string, unknown>): {
    status: MT5BridgeStatus;
    shouldBroadcastStatus: boolean;
    execUpdated: boolean;
    commands: MT5TradeCommand[];
  } {
    const now = Date.now();
    const msgType = typeof payload.type === 'string' ? payload.type : 'heartbeat';

    this.status.lastHeartbeat = now;
    this.status.connected = true;
    this.status.statusLabel = 'CONNECTED';
    this.status.messagesReceived = (this.status.messagesReceived || 0) + 1;
    this.status.paperMode = true;
    this.status.requiresApiToken = Boolean(process.env.TERMINAL_API_TOKEN?.trim());
    this.status.lastError = null;

    if (typeof payload.terminalVersion === 'string' && payload.terminalVersion.trim()) {
      this.status.terminalVersion = payload.terminalVersion.trim();
    }
    if (typeof payload.login === 'number' && Number.isFinite(payload.login) && payload.login > 0) {
      this.status.accountNumber = Math.round(payload.login);
    }
    if (typeof payload.company === 'string' && payload.company.trim()) {
      this.status.broker = payload.company.trim();
    } else if (typeof payload.broker === 'string' && payload.broker.trim()) {
      this.status.broker = payload.broker.trim();
    }
    if (typeof payload.server === 'string' && payload.server.trim()) {
      this.status.server = payload.server.trim();
    }
    if (typeof payload.tradeMode === 'string') {
      const tm = payload.tradeMode.trim().toUpperCase();
      this.status.tradeMode =
        tm === 'DEMO' || tm === 'CONTEST' || tm === 'REAL' ? tm : 'UNKNOWN';
    }
    if (typeof payload.currency === 'string' && payload.currency.trim()) {
      this.status.currency = payload.currency.trim();
    }
    if (typeof payload.leverage === 'number' && Number.isFinite(payload.leverage)) {
      this.status.leverage = payload.leverage;
    }
    if (typeof payload.balance === 'number' && Number.isFinite(payload.balance)) {
      this.status.balance = payload.balance;
    }
    if (typeof payload.equity === 'number' && Number.isFinite(payload.equity)) {
      this.status.equity = payload.equity;
    }
    if (typeof payload.margin === 'number' && Number.isFinite(payload.margin)) {
      this.status.margin = payload.margin;
    }
    if (typeof payload.freeMargin === 'number' && Number.isFinite(payload.freeMargin)) {
      this.status.freeMargin = payload.freeMargin;
    }

    let execUpdated = false;

    if (msgType === 'tick' && typeof payload.symbol === 'string') {
      const rawSymbol = payload.symbol;
      const bid = typeof payload.bid === 'number' && Number.isFinite(payload.bid) ? payload.bid : 0;
      const ask = typeof payload.ask === 'number' && Number.isFinite(payload.ask) ? payload.ask : 0;
      const defaultLast = bid && ask ? (bid + ask) / 2 : bid || ask;
      const last =
        typeof payload.last === 'number' && Number.isFinite(payload.last)
          ? payload.last
          : defaultLast;
      const tickTime =
        typeof payload.time === 'number' && Number.isFinite(payload.time)
          ? Math.round(payload.time)
          : now;

      if (Math.abs(now - tickTime) < 60_000) {
        this.status.latencyMs = Math.max(0, now - tickTime);
      }
      this.status.lastTickAt = now;

      const normSym = normalizeMt5Symbol(rawSymbol);
      this.ticksMap.set(rawSymbol, {
        rawSymbol,
        normalizedSymbol: normSym,
        bid,
        ask,
        last,
        time: tickTime,
        receivedAt: now,
      });
      this.status.syncedTicks = Array.from(this.ticksMap.values());

      if (normSym && last > 0) {
        const evalRes = this.evaluatePriceUpdate(normSym, { price: last, bid, ask }, 0, now);
        if (evalRes.updatedTrades.length > 0 || evalRes.createdCommands.length > 0) {
          execUpdated = true;
        }
      }
    }

    if (msgType === 'positions' && Array.isArray(payload.positions)) {
      const parsed: MT5OpenPosition[] = [];
      for (const row of payload.positions) {
        if (!row || typeof row !== 'object') continue;
        const r = row as Record<string, unknown>;
        parsed.push({
          ticket: String(r.ticket ?? ''),
          symbol: String(r.symbol ?? ''),
          type: r.type === 'SELL' ? 'SELL' : 'BUY',
          volume: Number(r.volume ?? 0),
          openPrice: Number(r.openPrice ?? 0),
          currentPrice: Number(r.currentPrice ?? 0),
          sl: Number(r.sl ?? 0),
          tp: Number(r.tp ?? 0),
          profit: Number(r.profit ?? 0),
          magic: typeof r.magic === 'number' ? r.magic : undefined,
          comment: typeof r.comment === 'string' ? r.comment : undefined,
        });
      }
      this.status.openPositions = parsed;
      const reconciled = this.manager.reconcileBrokerPositions(parsed, now);
      if (reconciled.length > 0) {
        for (const tr of reconciled) {
          this.store.upsertMt5ManagedTrade(tr);
        }
        execUpdated = true;
      }
    }

    if (msgType === 'command_ack' && typeof payload.commandId === 'string') {
      const ackRes = this.manager.processCommandAck(
        {
          commandId: payload.commandId,
          success: Boolean(payload.success),
          ticket:
            payload.ticket !== undefined && payload.ticket !== null
              ? String(payload.ticket)
              : undefined,
          executedPrice:
            typeof payload.executedPrice === 'number' ? payload.executedPrice : undefined,
          executedVolume:
            typeof payload.executedVolume === 'number' ? payload.executedVolume : undefined,
          retcode: typeof payload.retcode === 'number' ? payload.retcode : undefined,
          errorMessage:
            typeof payload.errorMessage === 'string' ? payload.errorMessage : undefined,
        },
        now
      );
      if (ackRes.command) {
        this.store.upsertMt5TradeCommand(ackRes.command);
        this.store.logAudit({
          id: `audit:${now}:${crypto.randomBytes(2).toString('hex')}`,
          category: 'MT5_EXECUTION',
          action: ackRes.command.status === 'EXECUTED' ? 'MT5_CMD_EXECUTED' : 'MT5_CMD_FAILED',
          actor: 'MT5BridgeEA',
          details: `${ackRes.command.type} ${ackRes.command.brokerSymbol}: ${ackRes.command.status} ${ackRes.command.errorMessage ?? ''}`.trim(),
          severity: ackRes.command.status === 'FAILED' ? 'warning' : 'info',
          timestamp: now,
        });
      }
      if (ackRes.trade) {
        this.store.upsertMt5ManagedTrade(ackRes.trade);
      }
      execUpdated = true;
    }

    const collected = this.manager.collectPendingCommands(now);
    for (const cmd of [...collected.commandsToSend, ...collected.expiredCommands]) {
      this.store.upsertMt5TradeCommand(cmd);
    }
    for (const tr of collected.updatedTrades) {
      this.store.upsertMt5ManagedTrade(tr);
    }
    if (collected.commandsToSend.length > 0 || collected.expiredCommands.length > 0) {
      execUpdated = true;
    }

    const shouldBroadcastStatus = msgType !== 'tick' || now - this.lastSnapshotSaveAt >= 1000;
    const statusSnapshot = this.getStatus();
    if (shouldBroadcastStatus) {
      this.lastSnapshotSaveAt = now;
      this.store.saveMt5BridgeSnapshot(statusSnapshot);
    }

    return {
      status: statusSnapshot,
      shouldBroadcastStatus,
      execUpdated,
      commands: collected.commandsToSend,
    };
  }

  public moveTradeToBreakevenManual(tradeId: string) {
    const res = this.manager.moveTradeToBreakevenManual(tradeId);
    if (res.success && res.trade) {
      this.store.upsertMt5ManagedTrade(res.trade);
    }
    if (res.success && res.command) {
      this.store.upsertMt5TradeCommand(res.command);
    }
    return res;
  }

  public trailTradeToTp1Manual(tradeId: string) {
    const res = this.manager.trailTradeToTp1Manual(tradeId);
    if (res.success && res.trade) {
      this.store.upsertMt5ManagedTrade(res.trade);
    }
    if (res.success && res.command) {
      this.store.upsertMt5TradeCommand(res.command);
    }
    return res;
  }

  public closeTradeManual(tradeId: string) {
    const res = this.manager.closeTradeManual(tradeId);
    if (res.success && res.trade) {
      this.store.upsertMt5ManagedTrade(res.trade);
    }
    if (res.success && res.command) {
      this.store.upsertMt5TradeCommand(res.command);
    }
    return res;
  }

  public closeAllTrades() {
    const res = this.manager.closeAllTrades();
    for (const tr of res.closedTrades) {
      this.store.upsertMt5ManagedTrade(tr);
    }
    for (const cmd of res.createdCommands) {
      this.store.upsertMt5TradeCommand(cmd);
    }
    return res;
  }

  public cancelPendingCommand(commandId: string): MT5TradeCommand | null {
    const cmd = this.manager.cancelPendingCommand(commandId);
    if (cmd) {
      this.store.upsertMt5TradeCommand(cmd);
      const trade = this.manager.getManagedTrades().find((t) => t.id === cmd.managedTradeId);
      if (trade) {
        this.store.upsertMt5ManagedTrade(trade);
      }
    }
    return cmd;
  }

  public static buildNormalizedSpec(symbol: InstrumentSymbol) {
    return getContractSpec(symbol);
  }
}
