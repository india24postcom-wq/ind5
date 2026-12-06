import crypto from 'node:crypto';
import { formatSRSetupKindLabel } from '../../analysis/sr-signals/scoring.ts';
import { areCorrelatedInstruments } from '../../analysis/sr-signals/edge-filters.ts';
import { isStrictAPlusSRRecord } from '../../analysis/sr-signals/history.ts';
import { getInstrumentMeta, INSTRUMENTS, TIMEFRAME_SECONDS } from '../../shared/constants/index.ts';
import type {
  InstrumentSymbol,
  SRSheetSyncConfig,
  SRSheetSyncPublicConfig,
  SRSheetSyncStateEntry,
  SRSheetSyncStatus,
  SRSignalHistoryRecord,
  Timeframe,
} from '../../shared/types/index.ts';
import { isValidInstrument, isValidTimeframe } from '../../shared/validators/index.ts';
import type { PlatformSqliteStore } from '../../storage/platform-db.ts';

const CROSS_TF_SHEET_LOCK_MS = 60 * 60 * 1000;
const CORRELATED_PAIR_SHEET_LOCK_MS = 30 * 60 * 1000;

export const DEFAULT_SR_SHEET_TIMEFRAMES: Timeframe[] = ['5m', '15m', '1H'];
export const DEFAULT_SR_SHEET_SYMBOLS: InstrumentSymbol[] = INSTRUMENTS.map((i) => i.symbol);

export const DEFAULT_SR_SHEET_SYNC_CONFIG: SRSheetSyncConfig = {
  enabled: false,
  webhookUrl: '',
  secretToken: '',
  timeframes: [...DEFAULT_SR_SHEET_TIMEFRAMES],
  symbols: [...DEFAULT_SR_SHEET_SYMBOLS],
  sheetTabName: 'SR Signals',
  includeOutcomeUpdates: true,
  updatedAt: 0,
};

export interface WebhookValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

export function validateGoogleAppsScriptWebhookUrl(rawUrl: string): WebhookValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { valid: false, normalized: '', error: 'Webhook URL is required.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, normalized: '', error: 'Enter a valid HTTPS URL.' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, normalized: '', error: 'Webhook URL must start with https://.' };
  }
  const host = parsed.hostname.toLowerCase();
  const isGoogleScriptHost =
    host === 'script.google.com' || host === 'script.googleusercontent.com';
  if (!isGoogleScriptHost) {
    return {
      valid: false,
      normalized: '',
      error: 'URL must be a Google Apps Script Web App URL (https://script.google.com/macros/s/.../exec).',
    };
  }
  if (!parsed.pathname.startsWith('/macros/')) {
    return {
      valid: false,
      normalized: '',
      error: 'URL path must point to an Apps Script Web App deployment (/macros/s/.../exec).',
    };
  }
  return { valid: true, normalized: parsed.toString() };
}

export function buildAppsScriptTemplateCode(): string {
  return `// 1. Open a new Google Sheet (https://sheets.new)
// 2. Click Extensions -> Apps Script, delete everything, and paste this script
// 3. Optional: put your own secret password inside SECRET_TOKEN (must match the app)
// 4. Click Deploy -> New deployment -> Web app
//    - Execute as: Me
//    - Who has access: Anyone
// 5. Copy the Web App URL (ends with /exec) and paste it into Advanced S&R -> Google Sheet Sync

const SECRET_TOKEN = '';
const DEFAULT_SHEET_NAME = 'SR Signals';

const HEADERS = [
  'Signal ID',
  'Entry Time (UTC)',
  'Symbol',
  'Timeframe',
  'Direction',
  'Setup Type',
  'Level / Source',
  'Level Strength',
  'Tier',
  'Quality',
  'Score',
  'Entry Price',
  'Entry Zone',
  'Stop Loss',
  'TP1',
  'TP2',
  'R:R (TP1 / TP2)',
  'Outcome Status',
  'Exit Price',
  'Realized R',
  'Exit Time (UTC)',
  'MTF Trend',
  'PA Pattern',
  'Notes',
  'Last Updated (UTC)'
];

function doGet() {
  return jsonOutput({ ok: true, service: 'GOLD BTC TERMINAL SR Sheet Receiver' });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const rawBody = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const payload = JSON.parse(rawBody);

    if (SECRET_TOKEN && String(payload.token || '') !== SECRET_TOKEN) {
      return jsonOutput({ ok: false, error: 'Invalid secret token.' });
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tabName = String(payload.sheetName || DEFAULT_SHEET_NAME).trim().slice(0, 50) || DEFAULT_SHEET_NAME;
    const sheet = getOrCreateSignalSheet_(ss, tabName);

    if (payload.mode === 'ping') {
      return jsonOutput({
        ok: true,
        mode: 'ping',
        sheetName: sheet.getName(),
        totalRows: Math.max(0, sheet.getLastRow() - 1)
      });
    }

    const rows = Array.isArray(payload.rows) ? payload.rows : [];
    if (rows.length === 0) {
      return jsonOutput({ ok: true, inserted: 0, updated: 0, totalRows: Math.max(0, sheet.getLastRow() - 1) });
    }

    const lastRow = sheet.getLastRow();
    const idToRow = {};
    if (lastRow > 1) {
      const existingIds = sheet.getRange(2, 1, lastRow - 1, 1).getValues();
      for (let i = 0; i < existingIds.length; i++) {
        const idVal = String(existingIds[i][0] || '').trim();
        if (idVal) idToRow[idVal] = i + 2;
      }
    }

    let inserted = 0;
    let updated = 0;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const signalId = String(r.signalId || '').trim();
      if (!signalId) continue;

      const rowValues = [
        signalId,
        r.entryTimeUtc || '',
        r.symbol || '',
        r.timeframe || '',
        r.direction || '',
        r.setupType || '',
        r.sourceLabel || '',
        r.levelStrength || '',
        r.levelTier || '',
        r.quality || '',
        Number(r.score || 0),
        Number(r.entryPrice || 0),
        r.entryZone || '',
        Number(r.stopLoss || 0),
        Number(r.tp1 || 0),
        Number(r.tp2 || 0),
        r.rrText || '',
        r.outcome || 'OPEN',
        r.exitPrice !== null && r.exitPrice !== undefined && r.exitPrice !== '' ? Number(r.exitPrice) : '',
        r.realizedR !== null && r.realizedR !== undefined && r.realizedR !== '' ? Number(r.realizedR) : '',
        r.exitTimeUtc || '',
        r.mtfTrend || '',
        r.paPattern || '',
        r.notes || '',
        r.updatedAtUtc || ''
      ];

      const existingRowNum = idToRow[signalId];
      if (existingRowNum) {
        sheet.getRange(existingRowNum, 1, 1, HEADERS.length).setValues([rowValues]);
        styleOutcomeCell_(sheet.getRange(existingRowNum, 18), String(r.outcome || 'OPEN'));
        updated++;
      } else {
        const targetRow = sheet.getLastRow() + 1;
        sheet.getRange(targetRow, 1, 1, HEADERS.length).setValues([rowValues]);
        styleDirectionCell_(sheet.getRange(targetRow, 5), String(r.direction || ''));
        styleOutcomeCell_(sheet.getRange(targetRow, 18), String(r.outcome || 'OPEN'));
        idToRow[signalId] = targetRow;
        inserted++;
      }
    }

    return jsonOutput({
      ok: true,
      inserted: inserted,
      updated: updated,
      totalRows: Math.max(0, sheet.getLastRow() - 1)
    });
  } catch (err) {
    return jsonOutput({ ok: false, error: err && err.message ? err.message : String(err) });
  } finally {
    lock.releaseLock();
  }
}

function getOrCreateSignalSheet_(ss, tabName) {
  let sheet = ss.getSheetByName(tabName);
  if (!sheet) {
    sheet = ss.insertSheet(tabName);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]);
    const headerRange = sheet.getRange(1, 1, 1, HEADERS.length);
    headerRange.setBackground('#0B0E14');
    headerRange.setFontColor('#E6EDF3');
    headerRange.setFontWeight('bold');
    sheet.setFrozenRows(1);
    sheet.autoResizeColumns(1, HEADERS.length);
  }
  return sheet;
}

function styleDirectionCell_(cell, direction) {
  if (direction === 'BUY') {
    cell.setBackground('#DCFCE7').setFontColor('#166534').setFontWeight('bold');
  } else if (direction === 'SELL') {
    cell.setBackground('#FEE2E2').setFontColor('#991B1B').setFontWeight('bold');
  }
}

function styleOutcomeCell_(cell, outcome) {
  if (outcome === 'TP1_HIT' || outcome === 'TP2_HIT') {
    cell.setBackground('#DCFCE7').setFontColor('#166534').setFontWeight('bold');
  } else if (outcome === 'SL_HIT') {
    cell.setBackground('#FEE2E2').setFontColor('#991B1B').setFontWeight('bold');
  } else if (outcome === 'BE_AFTER_TP1') {
    cell.setBackground('#E0F2FE').setFontColor('#075985').setFontWeight('bold');
  } else if (outcome === 'EXPIRED') {
    cell.setBackground('#F3F4F6').setFontColor('#4B5563');
  } else {
    cell.setBackground('#FEF3C7').setFontColor('#92400E').setFontWeight('bold');
  }
}

function jsonOutput(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
`;
}

export interface SheetWebhookRowPayload {
  signalId: string;
  entryTimeUtc: string;
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  direction: string;
  setupType: string;
  sourceLabel: string;
  levelStrength: string;
  levelTier: string;
  quality: string;
  score: number;
  entryPrice: number;
  entryZone: string;
  stopLoss: number;
  tp1: number;
  tp2: number;
  rrText: string;
  outcome: string;
  exitPrice: number | null;
  realizedR: number | null;
  exitTimeUtc: string;
  mtfTrend: string;
  paPattern: string;
  notes: string;
  updatedAtUtc: string;
}

function formatUtcIso(ms: number | null | undefined): string {
  if (!ms || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function formatPrice(symbol: InstrumentSymbol, val: number): number {
  const precision = getInstrumentMeta(symbol).pricePrecision;
  return Number(val.toFixed(precision));
}

export function buildSheetRowPayload(rec: SRSignalHistoryRecord): SheetWebhookRowPayload {
  const precision = getInstrumentMeta(rec.symbol).pricePrecision;
  const setupType = formatSRSetupKindLabel(rec.setupKind);

  return {
    signalId: rec.dedupeKey,
    entryTimeUtc: formatUtcIso(rec.entryTime),
    symbol: rec.symbol,
    timeframe: rec.timeframe,
    direction: rec.direction,
    setupType,
    sourceLabel: rec.sourceLabel,
    levelStrength: rec.levelStrength,
    levelTier: String(rec.levelTier),
    quality: rec.isAPlus ? 'A+' : 'Standard',
    score: rec.confluenceScore,
    entryPrice: formatPrice(rec.symbol, rec.entryPrice),
    entryZone: `${rec.entryZone.lower.toFixed(precision)} - ${rec.entryZone.upper.toFixed(precision)}`,
    stopLoss: formatPrice(rec.symbol, rec.stopLoss),
    tp1: formatPrice(rec.symbol, rec.tp1),
    tp2: formatPrice(rec.symbol, rec.tp2),
    rrText: `1:${rec.riskRewardRatio.toFixed(2)} / ${rec.tp2RiskReward.toFixed(2)}`,
    outcome: rec.outcome,
    exitPrice: rec.exitPrice !== null && Number.isFinite(rec.exitPrice) ? formatPrice(rec.symbol, rec.exitPrice) : null,
    realizedR: rec.realizedR !== null && Number.isFinite(rec.realizedR) ? Number(rec.realizedR.toFixed(2)) : null,
    exitTimeUtc: formatUtcIso(rec.exitTime),
    mtfTrend: `${rec.mtfTrend}${rec.mtfAligned ? ' (Aligned)' : ''}`,
    paPattern: rec.paPattern ?? '',
    notes: rec.statusLabel,
    updatedAtUtc: formatUtcIso(rec.updatedAt),
  };
}

function computeRecordHash(rec: SRSignalHistoryRecord): string {
  const fingerprint = JSON.stringify({
    dedupeKey: rec.dedupeKey,
    outcome: rec.outcome,
    tp1Hit: rec.tp1Hit,
    tp1HitAt: rec.tp1HitAt,
    tp2HitAt: rec.tp2HitAt,
    slHitAt: rec.slHitAt,
    exitPrice: rec.exitPrice,
    realizedR: rec.realizedR,
    isAPlus: rec.isAPlus,
    confluenceScore: rec.confluenceScore,
    statusLabel: rec.statusLabel,
  });
  return crypto.createHash('sha1').update(fingerprint).digest('hex');
}

export class SRGoogleSheetSyncService {
  private readonly store: PlatformSqliteStore;
  private config: SRSheetSyncConfig;
  private readonly syncStates = new Map<string, SRSheetSyncStateEntry>();
  private readonly pendingRecords = new Map<string, SRSignalHistoryRecord>();
  private flushInFlight: Promise<void> | null = null;
  private lastSyncAt: number | null = null;
  private lastSyncOk: boolean | null = null;
  private lastError: string | null = null;
  private lastSignalSynced: string | null = null;
  private backgroundScannerActive = false;
  private lastBackgroundScanAt: number | null = null;
  private onStatusChange?: (status: SRSheetSyncStatus) => void;

  constructor(store: PlatformSqliteStore, onStatusChange?: (status: SRSheetSyncStatus) => void) {
    this.store = store;
    this.onStatusChange = onStatusChange;
    this.config = this.normalizeConfig(this.store.loadSRSheetSyncConfig() ?? {});

    for (const st of this.store.getAllSRSheetSyncStates()) {
      this.syncStates.set(st.dedupeKey, st);
      if (st.updatedAt && (!this.lastSyncAt || st.updatedAt > this.lastSyncAt) && st.status === 'SYNCED') {
        this.lastSyncAt = st.updatedAt;
        this.lastSyncOk = true;
      }
    }
  }

  public setStatusListener(listener: (status: SRSheetSyncStatus) => void): void {
    this.onStatusChange = listener;
  }

  public setBackgroundScannerState(active: boolean, scanAt?: number): void {
    this.backgroundScannerActive = active;
    if (scanAt) {
      this.lastBackgroundScanAt = scanAt;
    }
  }

  private normalizeConfig(raw: Partial<SRSheetSyncConfig>): SRSheetSyncConfig {
    const validTfs = Array.isArray(raw.timeframes)
      ? Array.from(new Set(raw.timeframes.filter((tf): tf is Timeframe => isValidTimeframe(tf))))
      : [];
    const validSymbols = Array.isArray(raw.symbols)
      ? Array.from(
          new Set(
            raw.symbols.filter((sym): sym is InstrumentSymbol =>
              typeof sym === 'string' && isValidInstrument(sym)
            )
          )
        )
      : [];
    const webhookRaw = typeof raw.webhookUrl === 'string' ? raw.webhookUrl.trim() : '';
    const tabNameRaw =
      typeof raw.sheetTabName === 'string' ? raw.sheetTabName.trim().slice(0, 50) : '';

    return {
      enabled: Boolean(raw.enabled),
      webhookUrl: webhookRaw,
      secretToken: typeof raw.secretToken === 'string' ? raw.secretToken.trim() : '',
      timeframes: validTfs.length > 0 ? validTfs : [...DEFAULT_SR_SHEET_TIMEFRAMES],
      symbols: validSymbols.length > 0 ? validSymbols : [...DEFAULT_SR_SHEET_SYMBOLS],
      sheetTabName: tabNameRaw || 'SR Signals',
      includeOutcomeUpdates:
        typeof raw.includeOutcomeUpdates === 'boolean' ? raw.includeOutcomeUpdates : true,
      updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    };
  }

  public getPublicConfig(): SRSheetSyncPublicConfig {
    return {
      enabled: this.config.enabled,
      webhookUrl: this.config.webhookUrl,
      hasSecretToken: this.config.secretToken.length > 0,
      timeframes: [...this.config.timeframes],
      symbols: [...this.config.symbols],
      sheetTabName: this.config.sheetTabName,
      includeOutcomeUpdates: this.config.includeOutcomeUpdates,
      updatedAt: this.config.updatedAt,
    };
  }

  public getMonitoredTimeframes(): Timeframe[] {
    return Array.from(new Set<Timeframe>([...DEFAULT_SR_SHEET_TIMEFRAMES, ...this.config.timeframes]));
  }

  public getStatus(): SRSheetSyncStatus {
    let totalSyncedCount = 0;
    let pendingCount = 0;
    let failedCount = 0;

    for (const st of this.syncStates.values()) {
      if (st.status === 'SYNCED') totalSyncedCount++;
      else if (st.status === 'FAILED') failedCount++;
      else pendingCount++;
    }

    return {
      configured: validateGoogleAppsScriptWebhookUrl(this.config.webhookUrl).valid,
      enabled: this.config.enabled,
      timeframes: [...this.config.timeframes],
      symbols: [...this.config.symbols],
      sheetTabName: this.config.sheetTabName,
      includeOutcomeUpdates: this.config.includeOutcomeUpdates,
      pendingCount,
      failedCount,
      totalSyncedCount,
      lastSyncAt: this.lastSyncAt,
      lastSyncOk: this.lastSyncOk,
      lastError: this.lastError,
      lastSignalSynced: this.lastSignalSynced,
      backgroundScannerActive: this.backgroundScannerActive,
      lastBackgroundScanAt: this.lastBackgroundScanAt,
    };
  }

  public updateConfig(patch: {
    enabled?: unknown;
    webhookUrl?: unknown;
    secretToken?: unknown;
    clearSecretToken?: unknown;
    timeframes?: unknown;
    symbols?: unknown;
    sheetTabName?: unknown;
    includeOutcomeUpdates?: unknown;
  }): { ok: boolean; error?: string; config: SRSheetSyncPublicConfig; status: SRSheetSyncStatus } {
    const nextUrl =
      typeof patch.webhookUrl === 'string' ? patch.webhookUrl.trim() : this.config.webhookUrl;
    const nextEnabled =
      typeof patch.enabled === 'boolean' ? patch.enabled : this.config.enabled;

    if (nextUrl.length > 0) {
      const urlCheck = validateGoogleAppsScriptWebhookUrl(nextUrl);
      if (!urlCheck.valid) {
        return {
          ok: false,
          error: urlCheck.error ?? 'Invalid Google Apps Script Web App URL.',
          config: this.getPublicConfig(),
          status: this.getStatus(),
        };
      }
    } else if (nextEnabled) {
      return {
        ok: false,
        error: 'Enter your Google Apps Script Web App URL before enabling 24/7 sync.',
        config: this.getPublicConfig(),
        status: this.getStatus(),
      };
    }

    let nextSecret = this.config.secretToken;
    if (patch.clearSecretToken === true) {
      nextSecret = '';
    } else if (typeof patch.secretToken === 'string' && patch.secretToken.trim().length > 0) {
      nextSecret = patch.secretToken.trim();
    }

    const nextConfig = this.normalizeConfig({
      enabled: nextEnabled,
      webhookUrl: nextUrl,
      secretToken: nextSecret,
      timeframes: Array.isArray(patch.timeframes)
        ? (patch.timeframes as Timeframe[])
        : this.config.timeframes,
      symbols: Array.isArray(patch.symbols)
        ? (patch.symbols as InstrumentSymbol[])
        : this.config.symbols,
      sheetTabName:
        typeof patch.sheetTabName === 'string' ? patch.sheetTabName : this.config.sheetTabName,
      includeOutcomeUpdates:
        typeof patch.includeOutcomeUpdates === 'boolean'
          ? patch.includeOutcomeUpdates
          : this.config.includeOutcomeUpdates,
      updatedAt: Date.now(),
    });

    this.config = nextConfig;
    this.store.saveSRSheetSyncConfig(nextConfig);
    this.lastError = null;
    this.emitStatus();

    return {
      ok: true,
      config: this.getPublicConfig(),
      status: this.getStatus(),
    };
  }

  public matchesFilter(rec: SRSignalHistoryRecord): boolean {
    if (!this.config.timeframes.includes(rec.timeframe)) return false;
    if (!this.config.symbols.includes(rec.symbol)) return false;
    return true;
  }

  private hasCrossTimeframeSyncedPeer(
    rec: SRSignalHistoryRecord,
    allHistoryRecords?: SRSignalHistoryRecord[]
  ): boolean {
    if (!allHistoryRecords) return false;
    const risk = Math.abs(rec.entryPrice - rec.stopLoss);
    for (const other of allHistoryRecords) {
      if (other.dedupeKey === rec.dedupeKey) continue;
      if (other.direction !== rec.direction) continue;
      const otherState = this.syncStates.get(other.dedupeKey);
      if (!otherState?.lastSyncedHash) continue;

      if (areCorrelatedInstruments(other.symbol, rec.symbol)) {
        if (Math.abs(other.entryTime - rec.entryTime) <= CORRELATED_PAIR_SHEET_LOCK_MS) {
          return true;
        }
        continue;
      }

      if (other.symbol !== rec.symbol || other.timeframe === rec.timeframe) continue;
      if (Math.abs(other.entryTime - rec.entryTime) > CROSS_TF_SHEET_LOCK_MS) continue;
      const otherRisk = Math.abs(other.entryPrice - other.stopLoss);
      const tol = Math.max(
        rec.entryPrice * 0.0045,
        other.entryPrice * 0.0045,
        risk * 0.9,
        otherRisk * 0.9
      );
      if (Math.abs(rec.entryPrice - other.entryPrice) <= tol) {
        return true;
      }
    }
    return false;
  }

  public enqueueRecord(rec: SRSignalHistoryRecord): void {
    if (!this.config.enabled) return;
    if (!validateGoogleAppsScriptWebhookUrl(this.config.webhookUrl).valid) return;
    if (!this.matchesFilter(rec)) return;

    const existing = this.syncStates.get(rec.dedupeKey);
    if (existing?.lastSyncedHash && !this.config.includeOutcomeUpdates) {
      return;
    }

    // Never insert a brand-new row into Google Sheets unless it is currently OPEN (READY TO TRADE) and meets strict A+ quality
    if (!existing?.lastSyncedHash && (rec.outcome !== 'OPEN' || !isStrictAPlusSRRecord(rec))) {
      return;
    }

    const hash = computeRecordHash(rec);
    if (existing?.status === 'SYNCED' && existing.lastSyncedHash === hash) {
      return;
    }

    const pendingEntry: SRSheetSyncStateEntry = {
      dedupeKey: rec.dedupeKey,
      lastSyncedHash: existing?.lastSyncedHash ?? null,
      status: 'PENDING',
      retryCount: existing?.retryCount ?? 0,
      lastError: null,
      nextRetryAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.syncStates.set(rec.dedupeKey, pendingEntry);
    this.store.upsertSRSheetSyncState(pendingEntry);
    this.pendingRecords.set(rec.dedupeKey, rec);
    this.emitStatus();

    void this.flushPending();
  }

  private canSyncRecord(
    rec: SRSignalHistoryRecord,
    existing: SRSheetSyncStateEntry | undefined,
    readyToTradeKeys?: Set<string>,
    allHistoryRecords?: SRSignalHistoryRecord[]
  ): boolean {
    if (!this.matchesFilter(rec)) return false;
    if (existing?.lastSyncedHash) {
      return this.config.includeOutcomeUpdates;
    }
    if (rec.outcome !== 'OPEN') return false;
    if (!isStrictAPlusSRRecord(rec)) return false;
    if (readyToTradeKeys && !readyToTradeKeys.has(rec.dedupeKey)) return false;
    if (this.hasCrossTimeframeSyncedPeer(rec, allHistoryRecords)) return false;
    return true;
  }

  public async processRetryQueue(
    allHistoryRecords: SRSignalHistoryRecord[],
    readyToTradeKeys?: Set<string>
  ): Promise<void> {
    if (!this.config.enabled) return;
    if (!validateGoogleAppsScriptWebhookUrl(this.config.webhookUrl).valid) return;

    const now = Date.now();
    for (const rec of allHistoryRecords) {
      const st = this.syncStates.get(rec.dedupeKey);
      if (!st) continue;
      if (!this.canSyncRecord(rec, st, readyToTradeKeys, allHistoryRecords)) continue;
      if (st.status === 'PENDING' || st.status === 'FAILED') {
        if (!st.nextRetryAt || st.nextRetryAt <= now) {
          this.pendingRecords.set(rec.dedupeKey, rec);
        }
      }
    }

    if (this.pendingRecords.size > 0) {
      await this.flushPending();
    }
  }

  private async flushPending(): Promise<void> {
    if (this.flushInFlight) return this.flushInFlight;
    this.flushInFlight = (async () => {
      try {
        while (this.pendingRecords.size > 0) {
          if (!this.config.enabled) break;
          const urlCheck = validateGoogleAppsScriptWebhookUrl(this.config.webhookUrl);
          if (!urlCheck.valid) break;

          const batchEntries = Array.from(this.pendingRecords.entries()).slice(0, 20);
          for (const [k] of batchEntries) {
            this.pendingRecords.delete(k);
          }
          const records = batchEntries.map(([, rec]) => rec);
          const result = await this.postToWebhook(urlCheck.normalized, {
            token: this.config.secretToken || undefined,
            sheetName: this.config.sheetTabName,
            mode: 'upsert',
            rows: records.map(buildSheetRowPayload),
          });

          const now = Date.now();
          if (result.ok) {
            for (const rec of records) {
              const entry: SRSheetSyncStateEntry = {
                dedupeKey: rec.dedupeKey,
                lastSyncedHash: computeRecordHash(rec),
                status: 'SYNCED',
                retryCount: 0,
                lastError: null,
                nextRetryAt: null,
                updatedAt: now,
              };
              this.syncStates.set(rec.dedupeKey, entry);
              this.store.upsertSRSheetSyncState(entry);
            }
            const latest = records[0];
            this.lastSyncAt = now;
            this.lastSyncOk = true;
            this.lastError = null;
            this.lastSignalSynced = latest
              ? `${latest.symbol} ${latest.timeframe} ${latest.direction} · ${latest.outcome}`
              : this.lastSignalSynced;
          } else {
            const errMsg = result.error || 'Webhook delivery failed';
            for (const rec of records) {
              const prev = this.syncStates.get(rec.dedupeKey);
              const nextRetryCount = (prev?.retryCount ?? 0) + 1;
              const backoffMs = Math.min(300_000, 15_000 * Math.pow(2, Math.min(4, nextRetryCount - 1)));
              const entry: SRSheetSyncStateEntry = {
                dedupeKey: rec.dedupeKey,
                lastSyncedHash: prev?.lastSyncedHash ?? null,
                status: 'FAILED',
                retryCount: nextRetryCount,
                lastError: errMsg,
                nextRetryAt: now + backoffMs,
                updatedAt: now,
              };
              this.syncStates.set(rec.dedupeKey, entry);
              this.store.upsertSRSheetSyncState(entry);
            }
            this.lastSyncAt = now;
            this.lastSyncOk = false;
            this.lastError = errMsg;
            this.emitStatus();
            break;
          }
          this.emitStatus();
        }
      } finally {
        this.flushInFlight = null;
      }
    })();
    return this.flushInFlight;
  }

  public async testConnection(overrideUrl?: string, overrideSecret?: string, overrideTab?: string): Promise<{
    ok: boolean;
    message: string;
    sheetName?: string;
    totalRows?: number;
  }> {
    const candidateUrl = typeof overrideUrl === 'string' ? overrideUrl.trim() : this.config.webhookUrl;
    const urlCheck = validateGoogleAppsScriptWebhookUrl(candidateUrl);
    if (!urlCheck.valid) {
      return { ok: false, message: urlCheck.error ?? 'Invalid webhook URL.' };
    }
    const token =
      typeof overrideSecret === 'string' && overrideSecret.trim().length > 0
        ? overrideSecret.trim()
        : this.config.secretToken;
    const sheetName =
      typeof overrideTab === 'string' && overrideTab.trim().length > 0
        ? overrideTab.trim().slice(0, 50)
        : this.config.sheetTabName;

    const res = await this.postToWebhook(urlCheck.normalized, {
      token: token || undefined,
      sheetName,
      mode: 'ping',
    });

    const now = Date.now();
    this.lastSyncAt = now;
    this.lastSyncOk = res.ok;
    this.lastError = res.ok ? null : res.error ?? 'Connection failed';
    this.emitStatus();

    if (!res.ok) {
      return { ok: false, message: res.error ?? 'Failed to reach Google Sheet webhook.' };
    }
    return {
      ok: true,
      message: `Connected to Google Sheet tab "${res.sheetName ?? sheetName}" (${res.totalRows ?? 0} signal row(s) currently saved).`,
      sheetName: res.sheetName ?? sheetName,
      totalRows: res.totalRows,
    };
  }

  public async syncNow(
    allHistoryRecords: SRSignalHistoryRecord[],
    readyToTradeKeys?: Set<string>
  ): Promise<{
    ok: boolean;
    message: string;
    inserted: number;
    updated: number;
    syncedCount: number;
  }> {
    const urlCheck = validateGoogleAppsScriptWebhookUrl(this.config.webhookUrl);
    if (!urlCheck.valid) {
      return {
        ok: false,
        message: urlCheck.error ?? 'Configure a valid Google Apps Script Web App URL first.',
        inserted: 0,
        updated: 0,
        syncedCount: 0,
      };
    }

    const candidates = allHistoryRecords
      .filter((r) => this.matchesFilter(r))
      .sort((a, b) => a.entryTime - b.entryTime)
      .slice(-100);

    const sheetQualityScore = (r: SRSignalHistoryRecord): number => {
      const tfSec = TIMEFRAME_SECONDS[r.timeframe] ?? 900;
      const tfBonus = tfSec >= 3600 ? 3 : tfSec >= 900 ? 2 : 1;
      return r.confluenceScore * 10 + (r.riskRewardRatio >= 1.5 ? 5 : 0) + tfBonus;
    };

    // Deduplicate cross-timeframe peers preferring highest quality / higher timeframe first
    const eligible = candidates
      .filter((rec) => {
        const st = this.syncStates.get(rec.dedupeKey);
        if (!this.canSyncRecord(rec, st, readyToTradeKeys, allHistoryRecords)) return false;
        const hash = computeRecordHash(rec);
        return !st || st.status !== 'SYNCED' || st.lastSyncedHash !== hash;
      })
      .sort((a, b) => {
        const aSynced = Boolean(this.syncStates.get(a.dedupeKey)?.lastSyncedHash);
        const bSynced = Boolean(this.syncStates.get(b.dedupeKey)?.lastSyncedHash);
        if (aSynced !== bSynced) return aSynced ? -1 : 1;
        return sheetQualityScore(b) - sheetQualityScore(a) || b.entryTime - a.entryTime;
      });

    const acceptedCrossTf: SRSignalHistoryRecord[] = [];
    const toSync = eligible
      .filter((rec) => {
        const st = this.syncStates.get(rec.dedupeKey);
        if (!st?.lastSyncedHash) {
          const risk = Math.abs(rec.entryPrice - rec.stopLoss);
          const dupInBatch = acceptedCrossTf.some((kept) => {
            if (kept.direction !== rec.direction) return false;
            if (areCorrelatedInstruments(kept.symbol, rec.symbol)) {
              return Math.abs(kept.entryTime - rec.entryTime) <= CORRELATED_PAIR_SHEET_LOCK_MS;
            }
            if (kept.symbol !== rec.symbol || kept.timeframe === rec.timeframe) return false;
            if (Math.abs(kept.entryTime - rec.entryTime) > CROSS_TF_SHEET_LOCK_MS) return false;
            const keptRisk = Math.abs(kept.entryPrice - kept.stopLoss);
            const tol = Math.max(
              rec.entryPrice * 0.0045,
              kept.entryPrice * 0.0045,
              risk * 0.9,
              keptRisk * 0.9
            );
            return Math.abs(rec.entryPrice - kept.entryPrice) <= tol;
          });
          if (dupInBatch) return false;
          acceptedCrossTf.push(rec);
        }
        return true;
      })
      .sort((a, b) => a.entryTime - b.entryTime);

    if (toSync.length === 0) {
      return {
        ok: true,
        message: `No new READY TO TRADE signals pending for ${this.config.timeframes.join(', ')}.`,
        inserted: 0,
        updated: 0,
        syncedCount: 0,
      };
    }

    let insertedTotal = 0;
    let updatedTotal = 0;
    let syncedTotal = 0;

    for (let i = 0; i < toSync.length; i += 25) {
      const batch = toSync.slice(i, i + 25);
      const res = await this.postToWebhook(urlCheck.normalized, {
        token: this.config.secretToken || undefined,
        sheetName: this.config.sheetTabName,
        mode: 'upsert',
        rows: batch.map(buildSheetRowPayload),
      });

      const now = Date.now();
      if (!res.ok) {
        this.lastSyncAt = now;
        this.lastSyncOk = false;
        this.lastError = res.error ?? 'Failed syncing batch to Google Sheet';
        this.emitStatus();
        return {
          ok: false,
          message: this.lastError,
          inserted: insertedTotal,
          updated: updatedTotal,
          syncedCount: syncedTotal,
        };
      }

      insertedTotal += res.inserted ?? 0;
      updatedTotal += res.updated ?? 0;
      syncedTotal += batch.length;

      for (const rec of batch) {
        const entry: SRSheetSyncStateEntry = {
          dedupeKey: rec.dedupeKey,
          lastSyncedHash: computeRecordHash(rec),
          status: 'SYNCED',
          retryCount: 0,
          lastError: null,
          nextRetryAt: null,
          updatedAt: now,
        };
        this.syncStates.set(rec.dedupeKey, entry);
        this.store.upsertSRSheetSyncState(entry);
      }

      const lastRec = batch[batch.length - 1];
      this.lastSyncAt = now;
      this.lastSyncOk = true;
      this.lastError = null;
      if (lastRec) {
        this.lastSignalSynced = `${lastRec.symbol} ${lastRec.timeframe} ${lastRec.direction} · ${lastRec.outcome}`;
      }
      this.emitStatus();
    }

    return {
      ok: true,
      message: `Synced ${syncedTotal} signal(s) to "${this.config.sheetTabName}" (${insertedTotal} added, ${updatedTotal} updated).`,
      inserted: insertedTotal,
      updated: updatedTotal,
      syncedCount: syncedTotal,
    };
  }

  private async postToWebhook(
    url: string,
    payload: Record<string, unknown>
  ): Promise<{
    ok: boolean;
    error?: string;
    inserted?: number;
    updated?: number;
    sheetName?: string;
    totalRows?: number;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 14_000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        redirect: 'follow',
        signal: controller.signal,
      });

      const contentType = response.headers.get('content-type') || '';
      const rawText = await response.text();
      if (!response.ok) {
        return {
          ok: false,
          error: `Google Apps Script returned HTTP ${response.status}.`,
        };
      }

      if (
        contentType.includes('text/html') ||
        rawText.trim().startsWith('<!DOCTYPE') ||
        rawText.trim().startsWith('<html')
      ) {
        return {
          ok: false,
          error:
            'Google Apps Script returned a login page instead of JSON. In Apps Script Deploy -> Manage deployments, set "Who has access" to "Anyone".',
        };
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        return {
          ok: false,
          error: 'Google Apps Script returned an unexpected response. Verify the /exec Web App URL.',
        };
      }

      if (parsed.ok !== true) {
        return {
          ok: false,
          error:
            typeof parsed.error === 'string' && parsed.error
              ? parsed.error
              : 'Apps Script rejected the request.',
        };
      }

      return {
        ok: true,
        inserted: typeof parsed.inserted === 'number' ? parsed.inserted : 0,
        updated: typeof parsed.updated === 'number' ? parsed.updated : 0,
        sheetName: typeof parsed.sheetName === 'string' ? parsed.sheetName : undefined,
        totalRows: typeof parsed.totalRows === 'number' ? parsed.totalRows : undefined,
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { ok: false, error: 'Timed out waiting for Google Apps Script (14s).' };
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Network error calling Google Apps Script.',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }
}
