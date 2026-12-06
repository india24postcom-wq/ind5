import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildAppsScriptTemplateCode,
  DEFAULT_SR_SHEET_TIMEFRAMES,
  SRGoogleSheetSyncService,
  validateGoogleAppsScriptWebhookUrl,
} from '../monitoring/sheets/sr-sheet-sync.ts';
import type { SRSignalHistoryRecord } from '../shared/types/index.ts';
import { PlatformSqliteStore } from '../storage/platform-db.ts';

function makeRecord(overrides: Partial<SRSignalHistoryRecord> = {}): SRSignalHistoryRecord {
  return {
    id: 'sig-1',
    dedupeKey: 'XAUUSD:15m:SELL:bounce:pdh-1:1733270400',
    symbol: 'XAUUSD',
    timeframe: '15m',
    direction: 'SELL',
    setupKind: 'bounce_reversal',
    sourceType: 'sr_zone',
    sourceId: 'pdh-1',
    sourceLabel: 'PDH',
    levelStrength: 'Strong',
    levelTier: 'S',
    entryPrice: 3724.5,
    entryZone: { lower: 3723.5, upper: 3726.0 },
    stopLoss: 3735.0,
    tp1: 3703.5,
    tp2: 3692.0,
    riskRewardRatio: 2.0,
    tp2RiskReward: 3.1,
    confluenceScore: 92,
    mtfAligned: true,
    mtfTrend: 'bearish',
    paPattern: 'Bearish Engulfing',
    clearToTp1: true,
    isAPlus: true,
    entryTime: 1733270400000,
    detectedAt: 1733270400000,
    updatedAt: 1733270400000,
    outcome: 'OPEN',
    tp1Hit: false,
    tp1HitAt: null,
    tp2HitAt: null,
    slHitAt: null,
    exitTime: null,
    exitPrice: null,
    realizedR: null,
    maxFavorableR: 0,
    maxAdverseR: 0,
    barsToOutcome: null,
    outcomeSource: 'live_candle',
    statusLabel: 'Active Trade',
    ...overrides,
  };
}

describe('SRGoogleSheetSyncService', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function createTempStore(): PlatformSqliteStore {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbt-sr-sheet-'));
    tempDirs.push(dir);
    return new PlatformSqliteStore(path.join(dir, 'platform.sqlite'));
  }

  it('validates Google Apps Script Web App URLs strictly against SSRF', () => {
    expect(
      validateGoogleAppsScriptWebhookUrl('https://script.google.com/macros/s/AKfycb123/exec').valid
    ).toBe(true);
    expect(validateGoogleAppsScriptWebhookUrl('http://script.google.com/macros/s/abc/exec').valid).toBe(
      false
    );
    expect(validateGoogleAppsScriptWebhookUrl('https://127.0.0.1/macros/s/abc/exec').valid).toBe(
      false
    );
    expect(validateGoogleAppsScriptWebhookUrl('https://evil.com/macros/s/abc/exec').valid).toBe(
      false
    );
    expect(validateGoogleAppsScriptWebhookUrl('https://script.google.com/home').valid).toBe(false);
  });

  it('defaults to 5m, 15m, 1H timeframes and generates valid Apps Script code', () => {
    const store = createTempStore();
    const service = new SRGoogleSheetSyncService(store);
    const cfg = service.getPublicConfig();

    expect(cfg.timeframes).toEqual(DEFAULT_SR_SHEET_TIMEFRAMES);
    expect(cfg.timeframes).toEqual(['5m', '15m', '1H']);
    expect(buildAppsScriptTemplateCode()).toContain('function doPost(e)');
    expect(buildAppsScriptTemplateCode()).toContain('Signal ID');
  });

  it('syncs matching 5m/15m/1H signals, skips duplicates, and pushes outcome updates', async () => {
    const store = createTempStore();
    const service = new SRGoogleSheetSyncService(store);
    const webhookUrl = 'https://script.google.com/macros/s/AKfycbTestDeploy/exec';

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { rows?: unknown[] };
      return new Response(
        JSON.stringify({
          ok: true,
          inserted: body.rows?.length ?? 0,
          updated: 0,
          totalRows: 1,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const saved = service.updateConfig({
      enabled: true,
      webhookUrl,
      timeframes: ['5m', '15m', '1H'],
    });
    expect(saved.ok).toBe(true);

    const open15m = makeRecord({ timeframe: '15m', outcome: 'OPEN' });
    const offTf1m = makeRecord({
      id: 'sig-1m',
      dedupeKey: 'XAUUSD:1m:BUY:bounce:pdl:1733270400',
      timeframe: '1m',
      direction: 'BUY',
    });

    const firstSync = await service.syncNow([open15m, offTf1m]);
    expect(firstSync.ok).toBe(true);
    expect(firstSync.syncedCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Repeating identical record does not duplicate webhook POST
    const dupSync = await service.syncNow([open15m, offTf1m]);
    expect(dupSync.ok).toBe(true);
    expect(dupSync.syncedCount).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Outcome change triggers an update POST for the same Signal ID
    const tp1Hit = makeRecord({
      timeframe: '15m',
      outcome: 'TP1_HIT',
      tp1Hit: true,
      tp1HitAt: 1733271300000,
      exitPrice: 3703.5,
      realizedR: 2.0,
      updatedAt: 1733271300000,
      statusLabel: 'TP1 Reached',
    });
    const updateSync = await service.syncNow([tp1Hit]);
    expect(updateSync.ok).toBe(true);
    expect(updateSync.syncedCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(service.getStatus().totalSyncedCount).toBe(1);
  });

  it('never inserts old closed, expired, or non-READY-TO-TRADE signals as new rows', async () => {
    const store = createTempStore();
    const service = new SRGoogleSheetSyncService(store);
    const webhookUrl = 'https://script.google.com/macros/s/AKfycbReadyOnly/exec';

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { rows?: unknown[] };
      return new Response(
        JSON.stringify({
          ok: true,
          inserted: body.rows?.length ?? 0,
          updated: 0,
          totalRows: body.rows?.length ?? 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    service.updateConfig({
      enabled: true,
      webhookUrl,
      timeframes: ['5m', '15m', '1H'],
    });

    const oldClosed = makeRecord({
      id: 'sig-old-sl',
      dedupeKey: 'BTCUSDT:1H:old:SELL:RETEST_CONFIRMED:100',
      timeframe: '1H',
      outcome: 'SL_HIT',
      slHitAt: 1733000000000,
    });
    const staleOpenNotReady = makeRecord({
      id: 'sig-stale-open',
      dedupeKey: 'BTCUSDT:1H:stale:SELL:RETEST_CONFIRMED:200',
      timeframe: '1H',
      outcome: 'OPEN',
    });
    const activeReady = makeRecord({
      id: 'sig-active-ready',
      dedupeKey: 'XAUUSD:5m:fresh:BUY:RETEST_CONFIRMED:300',
      symbol: 'XAUUSD',
      timeframe: '5m',
      direction: 'BUY',
      outcome: 'OPEN',
    });

    // enqueueRecord ignores closed/non-OPEN signals immediately
    service.enqueueRecord(oldClosed);
    await new Promise((r) => setTimeout(r, 20));
    expect(fetchMock).toHaveBeenCalledTimes(0);

    // syncNow with readyToTradeKeys only inserts activeReady, skipping oldClosed and staleOpenNotReady
    const readyKeys = new Set<string>([activeReady.dedupeKey]);
    const res = await service.syncNow([oldClosed, staleOpenNotReady, activeReady], readyKeys);
    expect(res.ok).toBe(true);
    expect(res.syncedCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      rows: Array<{ signalId: string }>;
    };
    expect(sentBody.rows.map((r) => r.signalId)).toEqual([activeReady.dedupeKey]);
  });

  it('enforces strict A+ quality and cross-timeframe duplicate lock across 5m and 15m', async () => {
    const store = createTempStore();
    const service = new SRGoogleSheetSyncService(store);
    const webhookUrl = 'https://script.google.com/macros/s/AKfycbCrossTfLock/exec';

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { rows?: unknown[] };
      return new Response(
        JSON.stringify({
          ok: true,
          inserted: body.rows?.length ?? 0,
          updated: 0,
          totalRows: body.rows?.length ?? 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    service.updateConfig({
      enabled: true,
      webhookUrl,
      timeframes: ['5m', '15m', '1H'],
    });

    const lowRrRecord = makeRecord({
      id: 'sig-low-rr',
      dedupeKey: 'BTCUSDT:5m:z1:SELL:RETEST_CONFIRMED:100',
      symbol: 'BTCUSDT',
      timeframe: '5m',
      direction: 'SELL',
      riskRewardRatio: 1.3, // below strict A+ 1.5 minimum
      entryPrice: 90000,
      entryZone: { lower: 89950, upper: 90050 },
      stopLoss: 90200,
      tp1: 89740,
      tp2: 89500,
      entryTime: 1733270400000,
    });

    const sig5m = makeRecord({
      id: 'sig-5m-high',
      dedupeKey: 'ETHUSDT:5m:z2:BUY:RETEST_CONFIRMED:200',
      symbol: 'ETHUSDT',
      timeframe: '5m',
      direction: 'BUY',
      confluenceScore: 82,
      riskRewardRatio: 1.8,
      entryPrice: 3500,
      entryZone: { lower: 3495, upper: 3505 },
      stopLoss: 3485,
      tp1: 3527,
      tp2: 3545,
      entryTime: 1733270400000,
    });

    const sig15mPeer = makeRecord({
      id: 'sig-15m-better',
      dedupeKey: 'ETHUSDT:15m:z2:BUY:RETEST_CONFIRMED:201',
      symbol: 'ETHUSDT',
      timeframe: '15m',
      direction: 'BUY',
      confluenceScore: 90,
      riskRewardRatio: 2.1,
      entryPrice: 3501,
      entryZone: { lower: 3496, upper: 3506 },
      stopLoss: 3486,
      tp1: 3532,
      tp2: 3550,
      entryTime: 1733270700000, // 5 minutes later, same price level
    });

    const sig4hExcluded = makeRecord({
      id: 'sig-4h-excluded',
      dedupeKey: 'XAUUSD:4H:z9:SELL:RETEST_CONFIRMED:250',
      symbol: 'XAUUSD',
      timeframe: '4H',
      direction: 'SELL',
      confluenceScore: 95,
      riskRewardRatio: 2.2,
      entryTime: 1733271000000,
    });

    const readyKeys = new Set([
      lowRrRecord.dedupeKey,
      sig5m.dedupeKey,
      sig15mPeer.dedupeKey,
      sig4hExcluded.dedupeKey,
    ]);
    const res = await service.syncNow([lowRrRecord, sig5m, sig15mPeer, sig4hExcluded], readyKeys);
    expect(res.ok).toBe(true);
    expect(res.syncedCount).toBe(1);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      rows: Array<{ signalId: string }>;
    };
    // lowRrRecord skipped (<1.5 R:R), 4H excluded by 5m/15m/1H Sheet filter, and only higher-quality 15m peer syncs
    expect(sentBody.rows.map((r) => r.signalId)).toEqual([sig15mPeer.dedupeKey]);
  });

  it('enforces 60-minute cross-TF lock (15m vs 1H) and 30-minute correlated-pair lock (BTCUSDT vs ETHUSDT)', async () => {
    const store = createTempStore();
    const service = new SRGoogleSheetSyncService(store);
    const webhookUrl = 'https://script.google.com/macros/s/AKfycbLock60Corr/exec';

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { rows?: unknown[] };
      return new Response(
        JSON.stringify({
          ok: true,
          inserted: body.rows?.length ?? 0,
          updated: 0,
          totalRows: body.rows?.length ?? 0,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    service.updateConfig({
      enabled: true,
      webhookUrl,
      timeframes: ['5m', '15m', '1H'],
    });

    const t0 = 1733270400000;
    const btc1H = makeRecord({
      id: 'sig-btc-1h',
      dedupeKey: 'BTCUSDT:1H:z1:BUY:RETEST_CONFIRMED:500',
      symbol: 'BTCUSDT',
      timeframe: '1H',
      direction: 'BUY',
      confluenceScore: 91,
      riskRewardRatio: 2.0,
      entryPrice: 90000,
      entryZone: { lower: 89900, upper: 90100 },
      stopLoss: 89400,
      tp1: 91200,
      tp2: 92400,
      entryTime: t0,
    });
    // 50 minutes later on 15m at same level -> locked out by 60m cross-TF window
    const btc15m50MinLater = makeRecord({
      id: 'sig-btc-15m',
      dedupeKey: 'BTCUSDT:15m:z1:BUY:RETEST_CONFIRMED:501',
      symbol: 'BTCUSDT',
      timeframe: '15m',
      direction: 'BUY',
      confluenceScore: 84,
      riskRewardRatio: 1.8,
      entryPrice: 90010,
      entryZone: { lower: 89910, upper: 90110 },
      stopLoss: 89410,
      tp1: 91090,
      tp2: 92100,
      entryTime: t0 + 50 * 60_000,
    });
    // 15 minutes later on correlated ETHUSDT same BUY direction -> suppressed by 30m correlated lock
    const eth15mCorr = makeRecord({
      id: 'sig-eth-corr',
      dedupeKey: 'ETHUSDT:15m:z2:BUY:RETEST_CONFIRMED:502',
      symbol: 'ETHUSDT',
      timeframe: '15m',
      direction: 'BUY',
      confluenceScore: 83,
      riskRewardRatio: 1.9,
      entryPrice: 3500,
      entryZone: { lower: 3490, upper: 3510 },
      stopLoss: 3470,
      tp1: 3557,
      tp2: 3600,
      entryTime: t0 + 15 * 60_000,
    });

    const readyKeys = new Set([btc1H.dedupeKey, btc15m50MinLater.dedupeKey, eth15mCorr.dedupeKey]);
    const res = await service.syncNow([btc1H, btc15m50MinLater, eth15mCorr], readyKeys);
    expect(res.ok).toBe(true);
    expect(res.syncedCount).toBe(1);
    const sentBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body ?? '{}')) as {
      rows: Array<{ signalId: string }>;
    };
    expect(sentBody.rows.map((r) => r.signalId)).toEqual([btc1H.dedupeKey]);
  });
});
