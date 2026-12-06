import {
  Activity,
  AlertTriangle,
  ArrowDownRight,
  ArrowUpRight,
  Bell,
  BellRing,
  CandlestickChart,
  CheckCircle2,
  Clock,
  Crosshair,
  Eye,
  Filter,
  HelpCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Target,
  Trash2,
  Volume2,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_SMART_ALERT_CONFIG, getContractSpec, getInstrumentMeta, INSTRUMENTS } from '../../shared/constants/index.ts';
import type {
  AdvancedSRReport,
  AdvancedSRZone,
  InstrumentSymbol,
  SRAccuracyBreakdownRow,
  SRAccuracyStats,
  SRSignalHistoryRecord,
  SRZoneFreshness,
  SRZoneTier,
  SmartAlertConfig,
  SmartAlertStatus,
  SmartTradeSetupAlert,
  Timeframe,
} from '../../shared/types/index.ts';
import {
  computeSRAccuracyStats,
  isMtfAlignedForSetup,
  isStrictAPlusSRRecord,
  isStrictAPlusSRSetup,
} from '../../analysis/sr-signals/history.ts';
import {
  formatSRSetupKindLabel,
  isReversalOrRejectionKind,
} from '../../analysis/sr-signals/scoring.ts';
import { isSetupMissedByPriceMove } from '../../monitoring/alerts/smart-alerts.ts';
import { apiFetch } from '../state/api-client.ts';
import { useTerminal } from '../state/terminal-context.tsx';
import {
  AdvancedSRChart,
  DEFAULT_SR_LAYERS,
  SR_DISPLAY_PRESETS,
} from './AdvancedSRChart.tsx';
import { GoogleSheetSyncPanel } from './GoogleSheetSyncPanel.tsx';
import type {
  FocusedGuideLine,
  FocusedSRSetup,
  SRLayerVisibility,
} from './sr-overlay-primitive.ts';

const SR_TIMEFRAMES: readonly Timeframe[] = ['1m', '5m', '15m', '30m', '1H', '4H', '1D'];
const SR_DISPLAY_STORAGE_KEY = 'gbt_sr_chart_display_v2';
const SR_VIEW_MODE_STORAGE_KEY = 'gbt_sr_view_mode_v1';
const SR_APLUS_STORAGE_KEY = 'gbt_sr_aplus_only_v1';

type SRViewMode = 'simple' | 'pro';

function loadStoredAPlusOnly(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.localStorage.getItem(SR_APLUS_STORAGE_KEY) !== 'false';
  } catch {
    return true;
  }
}

function loadStoredViewMode(): SRViewMode {
  if (typeof window === 'undefined') return 'simple';
  try {
    const raw = window.localStorage.getItem(SR_VIEW_MODE_STORAGE_KEY);
    return raw === 'pro' ? 'pro' : 'simple';
  } catch {
    return 'simple';
  }
}

function loadStoredSrLayers(initialViewMode: SRViewMode = 'simple'): SRLayerVisibility {
  const fallbackLayers =
    initialViewMode === 'pro' ? DEFAULT_SR_LAYERS : SR_DISPLAY_PRESETS[0].layers;
  if (typeof window === 'undefined') return { ...fallbackLayers };
  try {
    const raw = window.localStorage.getItem(SR_DISPLAY_STORAGE_KEY);
    if (!raw) return { ...fallbackLayers };
    const parsed = JSON.parse(raw) as Partial<SRLayerVisibility>;
    const next: SRLayerVisibility = { ...DEFAULT_SR_LAYERS };
    for (const key of Object.keys(DEFAULT_SR_LAYERS) as (keyof SRLayerVisibility)[]) {
      if (typeof parsed[key] === 'boolean') {
        next[key] = parsed[key] as boolean;
      }
    }
    return next;
  } catch {
    return { ...fallbackLayers };
  }
}

type MatrixTab =
  | 'all'
  | 'top_tier'
  | 'support'
  | 'resistance'
  | 'flips'
  | 'htf'
  | 'dynamic_vp'
  | 'fib_sessions'
  | 'pivots_round';

export function SupportResistancePage({
  onSwitchToChart,
}: {
  onSwitchToChart: (sym: InstrumentSymbol, tf: Timeframe) => void;
}) {
  const {
    symbol,
    timeframe,
    selectSymbol,
    selectTimeframe,
    quotes,
    snapshot,
    timezone,
    smartAlerts,
    smartAlertConfig,
    refreshSmartAlerts,
    updateSmartAlertConfig,
    resetSmartAlertConfig,
    evaluateSmartAlerts,
    expireSmartAlert,
    clearSmartAlerts,
    srSignalHistory,
    srSheetStatus,
    refreshSRSignalHistory,
    clearSRSignalHistory,
    zoneAlerts,
    refreshZoneAlerts,
    toggleZoneAlert,
    removeZoneAlert,
    executeSmartSetupPaper,
    riskSnapshot,
    soundEnabled,
    setSoundEnabled,
    browserAlertsEnabled,
    setBrowserAlertsEnabled,
  } = useTerminal();

  const [report, setReport] = useState<AdvancedSRReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<SRViewMode>(() => loadStoredViewMode());
  const [layers, setLayers] = useState<SRLayerVisibility>(() =>
    loadStoredSrLayers(loadStoredViewMode())
  );
  const [selectedZoneId, setSelectedZoneId] = useState<string | null>(null);
  const [focusedGuide, setFocusedGuide] = useState<FocusedGuideLine | null>(null);
  const [focusedSetup, setFocusedSetup] = useState<FocusedSRSetup | null>(null);
  const [focusNonce, setFocusNonce] = useState(0);
  const [focusSetupNonce, setFocusSetupNonce] = useState(0);
  const [matrixTab, setMatrixTab] = useState<MatrixTab>('all');
  const [zoneRoleFilter, setZoneRoleFilter] = useState<'all' | 'major' | 'minor'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [togglingAlertId, setTogglingAlertId] = useState<string | null>(null);
  const [alertTab, setAlertTab] = useState<SmartAlertStatus>('TRIGGERED');
  const userPickedAlertTabRef = useRef(false);
  const [alertsScopeAll, setAlertsScopeAll] = useState(false);
  const [aPlusOnly, setAPlusOnly] = useState<boolean>(() => loadStoredAPlusOnly());
  const [showWatchesAndPast, setShowWatchesAndPast] = useState(false);
  const [showRejectedSetups, setShowRejectedSetups] = useState(false);
  const [accuracyBreakdownTab, setAccuracyBreakdownTab] = useState<
    'overview' | 'regime' | 'session' | 'freshness' | 'markets'
  >('overview');
  const [historySourceTab, setHistorySourceTab] = useState<'chart_replay' | 'live_ledger'>('chart_replay');
  const [historyOutcomeFilter, setHistoryOutcomeFilter] = useState<'ALL' | 'WIN' | 'TP2' | 'LOSS' | 'EXPIRED' | 'OPEN'>('ALL');
  const [historyAllMarkets, setHistoryAllMarkets] = useState(false);
  const [showAlertConfig, setShowAlertConfig] = useState(false);
  const [scanningAlerts, setScanningAlerts] = useState(false);
  const [riskPercentChoice, setRiskPercentChoice] = useState<number>(
    () => riskSnapshot?.settings.riskPerTradePercent ?? 0.5
  );
  const [executingSetupId, setExecutingSetupId] = useState<string | null>(null);
  const [setupFeedback, setSetupFeedback] = useState<{
    id: string;
    ok: boolean;
    message: string;
  } | null>(null);
  const [alertUiNotice, setAlertUiNotice] = useState<string | null>(null);

  const fetchSeqRef = useRef(0);
  const lastSnapKeyRef = useRef('');
  const chartSectionRef = useRef<HTMLDivElement | null>(null);
  const prevSymbolTfRef = useRef<{ symbol: InstrumentSymbol; timeframe: Timeframe }>({
    symbol,
    timeframe,
  });

  useEffect(() => {
    void refreshZoneAlerts();
    void refreshSmartAlerts();
    void refreshSRSignalHistory();
  }, [refreshZoneAlerts, refreshSmartAlerts, refreshSRSignalHistory]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(SR_DISPLAY_STORAGE_KEY, JSON.stringify(layers));
    } catch {
      // ignore storage quota errors
    }
  }, [layers]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(SR_VIEW_MODE_STORAGE_KEY, viewMode);
    } catch {
      // ignore storage quota errors
    }
  }, [viewMode]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(SR_APLUS_STORAGE_KEY, String(aPlusOnly));
    } catch {
      // ignore storage quota errors
    }
  }, [aPlusOnly]);

  const fetchReport = useCallback(
    async (sym: InstrumentSymbol, tf: Timeframe, force = false, background = false) => {
      const seq = ++fetchSeqRef.current;
      if (!background) setLoading(true);
      else setRefreshing(true);

      try {
        const res = await apiFetch(
          `/api/sr-analysis/${encodeURIComponent(sym)}/${encodeURIComponent(tf)}${force ? '?refresh=true' : ''}`
        );
        if (!res.ok) {
          const errPayload = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(errPayload.error || `Failed to load S&R analysis (${res.status})`);
        }
        const data = (await res.json()) as AdvancedSRReport;
        if (seq !== fetchSeqRef.current) return;
        setReport(data);
        setErrorMsg(null);
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        setErrorMsg(err instanceof Error ? err.message : 'Unable to analyze Support & Resistance');
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    const prev = prevSymbolTfRef.current;
    const changedMarket = prev.symbol !== symbol || prev.timeframe !== timeframe;
    prevSymbolTfRef.current = { symbol, timeframe };
    setSelectedZoneId(null);
    setFocusedGuide(null);
    setFocusedSetup((current) => {
      if (!current) return null;
      if (current.symbol && current.symbol === symbol && current.timeframe === timeframe) {
        return current;
      }
      return changedMarket ? null : current;
    });
    setErrorMsg(null);
    void fetchReport(symbol, timeframe, false, false);
  }, [symbol, timeframe, fetchReport]);

  const snapAnalyzedAt = snapshot?.lastAnalyzedAt ?? 0;
  useEffect(() => {
    if (!snapshot) return;
    if (snapshot.symbol !== symbol || snapshot.timeframe !== timeframe) return;
    const key = `${snapshot.symbol}:${snapshot.timeframe}:${snapAnalyzedAt}`;
    if (lastSnapKeyRef.current === key) return;
    lastSnapKeyRef.current = key;
    void fetchReport(symbol, timeframe, false, true);
  }, [snapshot, symbol, timeframe, snapAnalyzedAt, fetchReport]);

  const handleToggleLayer = (key: keyof SRLayerVisibility) => {
    setLayers((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleSetLayer = (key: keyof SRLayerVisibility, value: boolean) => {
    setLayers((prev) => ({ ...prev, [key]: value }));
  };

  const handleSetAllLayers = (enabled: boolean) => {
    setLayers(() => {
      const next: SRLayerVisibility = { ...DEFAULT_SR_LAYERS };
      for (const k of Object.keys(DEFAULT_SR_LAYERS) as (keyof SRLayerVisibility)[]) {
        next[k] = enabled;
      }
      return next;
    });
  };

  const handleApplyPreset = (presetLayers: SRLayerVisibility) => {
    setLayers({ ...presetLayers });
  };

  const scrollToChart = useCallback(() => {
    if (typeof window === 'undefined') return;
    window.requestAnimationFrame(() => {
      chartSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }, []);

  const handleFocusZone = (zone: AdvancedSRZone) => {
    setSelectedZoneId(zone.id);
    setFocusNonce((n) => n + 1);
    scrollToChart();
  };

  const handleFocusGuide = (price: number | null | undefined, label: string, color?: string) => {
    if (price === null || price === undefined || !Number.isFinite(price) || price <= 0) return;
    setFocusedGuide((prev) =>
      prev && prev.label === label && Math.abs(prev.price - price) < 1e-8
        ? null
        : { price, label, color }
    );
  };

  const handleFocusSmartSetup = (setup: SmartTradeSetupAlert) => {
    const isTogglingOff = focusedSetup?.id === setup.id;
    if (!isTogglingOff) {
      if (setup.symbol !== symbol) selectSymbol(setup.symbol);
      if (setup.timeframe !== timeframe) selectTimeframe(setup.timeframe);
    }
    const entryMs = setup.retestTime ?? setup.triggeredAt ?? setup.breakoutTime ?? setup.detectedAt;
    const nextSetup: FocusedSRSetup = {
      id: setup.id,
      symbol: setup.symbol,
      timeframe: setup.timeframe,
      label: setup.sourceLabel,
      direction: setup.direction,
      entryTimeSec: Math.floor(entryMs / 1000),
      exitTimeSec: setup.expiredAt ? Math.floor(setup.expiredAt / 1000) : null,
      entryPrice: setup.entryPrice,
      entryZone: setup.entryZone,
      stopLoss: setup.stopLoss,
      tp1: setup.tp1,
      tp2: setup.tp2,
      riskRewardRatio: setup.riskRewardRatio,
      netRiskRewardRatio: setup.netRiskRewardRatio,
      estimatedCostR: setup.estimatedCostR,
      setupKindLabel: formatSRSetupKindLabel(setup.setupKind),
      outcomeLabel: setup.stage.replace(/_/g, ' '),
    };
    setFocusedSetup((prev) => (prev && prev.id === nextSetup.id ? null : nextSetup));
    setFocusSetupNonce((n) => n + 1);
    if (!isTogglingOff) scrollToChart();
  };

  const handleFocusHistoryRecord = (rec: SRSignalHistoryRecord) => {
    const isTogglingOff = focusedSetup?.id === rec.id;
    if (!isTogglingOff) {
      if (rec.symbol !== symbol) selectSymbol(rec.symbol);
      if (rec.timeframe !== timeframe) selectTimeframe(rec.timeframe);
    }
    const nextSetup: FocusedSRSetup = {
      id: rec.id,
      symbol: rec.symbol,
      timeframe: rec.timeframe,
      label: rec.sourceLabel,
      direction: rec.direction,
      entryTimeSec: Math.floor(rec.entryTime / 1000),
      exitTimeSec: rec.exitTime ? Math.floor(rec.exitTime / 1000) : null,
      entryPrice: rec.entryPrice,
      entryZone: rec.entryZone,
      stopLoss: rec.stopLoss,
      tp1: rec.tp1,
      tp2: rec.tp2,
      riskRewardRatio: rec.riskRewardRatio,
      netRiskRewardRatio: rec.netRiskRewardRatio,
      estimatedCostR: rec.estimatedCostR,
      setupKindLabel: formatSRSetupKindLabel(rec.setupKind),
      outcomeLabel: rec.outcome.replace(/_/g, ' '),
    };
    setFocusedSetup((prev) => (prev && prev.id === nextSetup.id ? null : nextSetup));
    setFocusSetupNonce((n) => n + 1);
    if (!isTogglingOff) scrollToChart();
  };

  const handleToggleZoneAlert = async (zone: AdvancedSRZone) => {
    setTogglingAlertId(zone.id);
    try {
      await toggleZoneAlert({
        symbol: zone.symbol,
        timeframe: zone.timeframe,
        zoneId: zone.id,
        label: zone.label,
        kind: zone.kind,
        upper: zone.upper,
        lower: zone.lower,
        midpoint: zone.midpoint,
      });
    } finally {
      setTogglingAlertId(null);
    }
  };

  const handleToggleBrowserAlerts = async () => {
    setAlertUiNotice(null);
    if (typeof Notification === 'undefined') {
      setAlertUiNotice('Browser notifications are unavailable in this browser.');
      return;
    }
    if (Notification.permission === 'granted') {
      setBrowserAlertsEnabled(!browserAlertsEnabled);
      return;
    }
    const perm = await Notification.requestPermission();
    setBrowserAlertsEnabled(perm === 'granted');
    if (perm !== 'granted') {
      setAlertUiNotice('Browser notification permission was denied.');
    }
  };

  const handleExecutePaperSetup = async (setup: SmartTradeSetupAlert) => {
    setExecutingSetupId(setup.id);
    setSetupFeedback(null);
    try {
      const res = await executeSmartSetupPaper(setup);
      setSetupFeedback({
        id: setup.id,
        ok: res.success,
        message: res.success
          ? 'Sent to Paper Trading.'
          : res.error || 'Risk engine rejected setup.',
      });
    } finally {
      setExecutingSetupId(null);
    }
  };

  const activeReport =
    report && report.symbol === symbol && report.timeframe === timeframe ? report : null;

  const isSimple = viewMode === 'simple';
  const liveQuote = quotes[symbol];
  const livePrice =
    liveQuote?.price && Number.isFinite(liveQuote.price)
      ? liveQuote.price
      : (activeReport?.currentPrice ?? 0);

  const liveRoom = useMemo(() => {
    if (!activeReport || !Number.isFinite(livePrice) || livePrice <= 0) {
      return {
        supportPct: activeReport?.roomToSupportPercent ?? null,
        resistancePct: activeReport?.roomToResistancePercent ?? null,
        rrRoom: activeReport?.rrRoomRatio ?? null,
      };
    }
    const sup = activeReport.nearestSupport;
    const res = activeReport.nearestResistance;
    const supportPct = sup
      ? Number(((Math.max(0, livePrice - sup.proximal) / livePrice) * 100).toFixed(2))
      : null;
    const resistancePct = res
      ? Number(((Math.max(0, res.proximal - livePrice) / livePrice) * 100).toFixed(2))
      : null;
    const rrRoom =
      sup && res && livePrice > sup.proximal && res.proximal > livePrice
        ? Number(((res.proximal - livePrice) / Math.max(1e-9, livePrice - sup.proximal)).toFixed(2))
        : activeReport.rrRoomRatio;
    return { supportPct, resistancePct, rrRoom };
  }, [activeReport, livePrice]);

  const liveChartCandles = useMemo(() => {
    if (!snapshot || snapshot.symbol !== symbol || snapshot.timeframe !== timeframe) return undefined;
    return snapshot.candles;
  }, [snapshot, symbol, timeframe]);

  const computeSetupSizing = useCallback(
    (setup: SmartTradeSetupAlert) => {
      const equity = riskSnapshot?.currentEquity ?? 10000;
      const riskUsd = equity * (riskPercentChoice / 100);
      const spec = getContractSpec(setup.symbol);
      const stopDist = Math.abs(setup.entryPrice - setup.stopLoss);
      const riskPerLot = stopDist > 0 ? (stopDist / spec.tickSize) * spec.tickValuePerLot : 0;
      const rawLots = riskPerLot > 0 ? riskUsd / riskPerLot : spec.minVolume;
      const clampedLots = Math.max(
        spec.minVolume,
        Math.min(spec.maxVolume, Math.round(rawLots / spec.volumeStep) * spec.volumeStep)
      );
      return {
        equity,
        riskUsd: Number(riskUsd.toFixed(2)),
        lots: Number(clampedLots.toFixed(4)),
        unitLabel: spec.assetClass === 'CRYPTO' ? 'units' : 'lots',
      };
    },
    [riskSnapshot, riskPercentChoice]
  );

  const precision = getInstrumentMeta(symbol).pricePrecision;
  const fmtPrice = (val: number | null | undefined) =>
    val === null || val === undefined || !Number.isFinite(val) ? '—' : val.toFixed(precision);

  const fmtTime = (sec: number | null) => {
    if (!sec) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      }).format(new Date(sec * 1000));
    } catch {
      return '—';
    }
  };

  const filteredZones = useMemo(() => {
    if (!activeReport) return [];
    const q = searchQuery.trim().toLowerCase();
    return activeReport.zones.filter((z) => {
      const effectiveRole = z.zoneRole ?? (z.tier === 'S' || z.tier === 'A' ? 'major' : 'minor');
      if (zoneRoleFilter !== 'all' && effectiveRole !== zoneRoleFilter) return false;
      if (matrixTab === 'top_tier' && z.tier !== 'S' && z.tier !== 'A') return false;
      if (matrixTab === 'support' && z.kind !== 'support') return false;
      if (matrixTab === 'resistance' && z.kind !== 'resistance') return false;
      if (matrixTab === 'flips' && !z.isFlip) return false;
      if (
        matrixTab === 'htf' &&
        !z.timeframes.some((tf) => tf === '1H' || tf === '4H' || tf === '1D')
      ) {
        return false;
      }
      if (q.length > 0) {
        const hay = `${z.label} ${z.status} ${z.tier} ${effectiveRole} ${z.freshness} ${z.lastReactionType} ${z.confluenceSources.join(' ')} ${z.timeframes.join(' ')}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [activeReport, matrixTab, zoneRoleFilter, searchQuery]);

  const selectedZone = useMemo(
    () => activeReport?.zones.find((z) => z.id === selectedZoneId) ?? null,
    [activeReport, selectedZoneId]
  );

  const flipCount = useMemo(
    () => activeReport?.zones.filter((z) => z.isFlip).length ?? 0,
    [activeReport]
  );

  const topTierCount = useMemo(
    () => activeReport?.zones.filter((z) => z.tier === 'S' || z.tier === 'A').length ?? 0,
    [activeReport]
  );

  const armedAlertIds = useMemo(
    () => new Set(zoneAlerts.filter((z) => z.triggeredAt === null).map((z) => z.zoneId)),
    [zoneAlerts]
  );

  const simpleTierWord = (tier: SRZoneTier | string) =>
    tier === 'S' ? 'Top Level' : tier === 'A' ? 'Strong' : tier === 'B' ? 'Moderate' : tier === 'TL' ? 'Trendline' : 'Light';

  const setupPassesQualityFilter = useCallback(
    (setup: SmartTradeSetupAlert) => {
      if (!aPlusOnly) return true;
      if (setup.levelTier === 'B' || setup.levelTier === 'C') return false;
      if (setup.stage === 'RETEST_CONFIRMED') {
        return isStrictAPlusSRSetup(setup);
      }
      return (
        setup.levelStrength === 'Strong' &&
        isMtfAlignedForSetup(setup.direction, setup.mtfTrend) &&
        !setup.obstructionWarning &&
        setup.riskRewardRatio >= 1.5 &&
        setup.confluenceScore >= 75
      );
    },
    [aPlusOnly]
  );

  const syncedSmartAlerts = useMemo(() => {
    const now = Date.now();
    return smartAlerts.map((alert) => {
      const symPrice = quotes[alert.symbol]?.price;
      if (
        symPrice &&
        Number.isFinite(symPrice) &&
        alert.status === 'TRIGGERED' &&
        alert.stage === 'RETEST_CONFIRMED' &&
        isSetupMissedByPriceMove(alert, symPrice, now)
      ) {
        return {
          ...alert,
          status: 'EXPIRED' as const,
          confirmationStatusLabel: 'Missed (Price Moved)',
          expiryReason: 'Missed (Price Moved): price moved too far from the entry zone.',
        };
      }
      return alert;
    });
  }, [smartAlerts, quotes]);

  const livePriceActionSummary = useMemo(() => {
    if (!activeReport) return null;
    const pFmt = (v: number | null | undefined) =>
      v === null || v === undefined || !Number.isFinite(v) ? '—' : v.toFixed(precision);

    const now = Date.now();
    const mergedByDedupe = new Map<string, SmartTradeSetupAlert>();
    for (const s of activeReport.smartSetups ?? []) {
      mergedByDedupe.set(s.dedupeKey, s);
    }
    for (const liveAlert of syncedSmartAlerts) {
      if (liveAlert.symbol === symbol && liveAlert.timeframe === timeframe) {
        mergedByDedupe.set(liveAlert.dedupeKey, liveAlert);
      }
    }

    const candidates = Array.from(mergedByDedupe.values()).map((s) => {
      if (
        s.status === 'TRIGGERED' &&
        s.stage === 'RETEST_CONFIRMED' &&
        Number.isFinite(livePrice) &&
        livePrice > 0 &&
        isSetupMissedByPriceMove(s, livePrice, now)
      ) {
        return {
          ...s,
          status: 'EXPIRED' as const,
          confirmationStatusLabel: 'Missed (Price Moved)',
          expiryReason: 'Missed (Price Moved): price moved too far from the entry zone.',
        };
      }
      return s;
    });

    const activeSetups = candidates.filter(
      (s) => s.status !== 'EXPIRED' && setupPassesQualityFilter(s)
    );
    const retestSetup = activeSetups.find((s) => s.stage === 'RETEST_CONFIRMED');
    const breakoutSetup = activeSetups.find((s) => s.stage === 'BREAKOUT_CONFIRMED');
    const approachSetup = activeSetups.find((s) => s.stage === 'APPROACH');

    if (retestSetup) {
      const isBuy = retestSetup.direction === 'BUY';
      const isBounce = isReversalOrRejectionKind(retestSetup.setupKind);
      const setupLabel = formatSRSetupKindLabel(retestSetup.setupKind);
      const netRrText =
        retestSetup.netRiskRewardRatio !== undefined
          ? ` · Net 1:${retestSetup.netRiskRewardRatio.toFixed(2)}`
          : '';
      return {
        badge: isBuy
          ? isSimple
            ? 'BUY · READY TO TRADE'
            : `BUY · ${setupLabel.toUpperCase()}`
          : isSimple
            ? 'SELL · READY TO TRADE'
            : `SELL · ${setupLabel.toUpperCase()}`,
        tone: isBuy ? ('bull' as const) : ('bear' as const),
        setup: retestSetup,
        headline: isBounce
          ? isBuy
            ? `${setupLabel}: Support held near ${pFmt(retestSetup.entryPrice)} — buyers confirmed upward reaction.`
            : `${setupLabel}: Resistance held near ${pFmt(retestSetup.entryPrice)} — sellers confirmed downward rejection.`
          : isBuy
            ? `${setupLabel}: Price confirmed support above ${pFmt(retestSetup.entryZone.upper)} with bullish displacement.`
            : `${setupLabel}: Price confirmed resistance below ${pFmt(retestSetup.entryZone.lower)} with bearish displacement.`,
        detail: `Entry ${pFmt(retestSetup.entryPrice)} · Stop Loss ${pFmt(retestSetup.stopLoss)} · Target 1 ${pFmt(retestSetup.tp1)} (Gross 1:${retestSetup.riskRewardRatio.toFixed(2)}${netRrText})`,
      };
    }

    if (breakoutSetup) {
      const isBuy = breakoutSetup.direction === 'BUY';
      return {
        badge: isBuy
          ? isSimple
            ? 'WAIT FOR PULLBACK · BUY WATCH'
            : 'BREAKOUT · WAIT RETEST'
          : isSimple
            ? 'WAIT FOR PULLBACK · SELL WATCH'
            : 'BREAKDOWN · WAIT RETEST',
        tone: 'warn' as const,
        setup: breakoutSetup,
        headline: isBuy
          ? `Price broke higher above ${pFmt(breakoutSetup.entryPrice)} — wait for a safe pullback instead of chasing.`
          : `Price broke lower below ${pFmt(breakoutSetup.entryPrice)} — wait for a safe bounce retest instead of chasing.`,
        detail: `Watch pullback zone ${pFmt(breakoutSetup.entryZone.lower)}–${pFmt(breakoutSetup.entryZone.upper)} before entering.`,
      };
    }

    if (approachSetup) {
      const isBuy = approachSetup.direction === 'BUY';
      return {
        badge: isBuy ? 'GETTING CLOSE · SUPPORT' : 'GETTING CLOSE · RESISTANCE',
        tone: 'info' as const,
        setup: approachSetup,
        headline: isBuy
          ? `Price is close to ${simpleTierWord(approachSetup.levelTier).toLowerCase()} Support around ${pFmt(approachSetup.entryPrice)}.`
          : `Price is close to ${simpleTierWord(approachSetup.levelTier).toLowerCase()} Resistance around ${pFmt(approachSetup.entryPrice)}.`,
        detail: isBuy
          ? 'Wait for a clean green bounce candle before buying.'
          : 'Wait for a clean red rejection candle before selling.',
      };
    }

    const recentMissed = candidates.find(
      (s) =>
        s.status === 'EXPIRED' &&
        s.stage === 'RETEST_CONFIRMED' &&
        (s.expiryReason?.includes('Missed') || s.confirmationStatusLabel.includes('Missed'))
    );

    const sup = activeReport.nearestSupport;
    const res = activeReport.nearestResistance;
    return {
      badge: isSimple ? 'WAIT — NO TRADE' : activeReport.marketPosition.toUpperCase(),
      tone: 'neutral' as const,
      setup: null as SmartTradeSetupAlert | null,
      headline: recentMissed
        ? `Previous ${recentMissed.direction} signal was missed (price already moved away from entry). Wait for the next setup.`
        : sup && res
          ? `Price is in the middle between Support (${pFmt(sup.proximal)}) and Resistance (${pFmt(res.proximal)}).`
          : sup
            ? `Nearest Support floor is at ${pFmt(sup.proximal)}.`
            : res
              ? `Nearest Resistance ceiling is at ${pFmt(res.proximal)}.`
              : 'Monitoring price for the next clear reaction at Support or Resistance.',
      detail: 'Wait until price reaches Support or Resistance — trading in the middle reduces accuracy.',
    };
  }, [activeReport, precision, isSimple, syncedSmartAlerts, symbol, timeframe, livePrice, setupPassesQualityFilter]);

  const scopedSmartAlerts = useMemo(
    () =>
      alertsScopeAll
        ? syncedSmartAlerts
        : syncedSmartAlerts.filter((a) => a.symbol === symbol && a.timeframe === timeframe),
    [alertsScopeAll, syncedSmartAlerts, symbol, timeframe]
  );

  const smartAlertCounts = useMemo(
    () => ({
      ACTIVE: scopedSmartAlerts.filter((a) => a.status === 'ACTIVE' && setupPassesQualityFilter(a)).length,
      TRIGGERED: scopedSmartAlerts.filter((a) => a.status === 'TRIGGERED' && setupPassesQualityFilter(a)).length,
      EXPIRED: scopedSmartAlerts.filter((a) => a.status === 'EXPIRED' && setupPassesQualityFilter(a)).length,
    }),
    [scopedSmartAlerts, setupPassesQualityFilter]
  );

  useEffect(() => {
    if (userPickedAlertTabRef.current) return;
    if (smartAlertCounts.TRIGGERED > 0) {
      setAlertTab('TRIGGERED');
    } else if (smartAlertCounts.ACTIVE > 0) {
      setAlertTab('ACTIVE');
    }
  }, [smartAlertCounts.TRIGGERED, smartAlertCounts.ACTIVE]);

  const effectiveAlertTab: SmartAlertStatus =
    isSimple && !showWatchesAndPast ? 'TRIGGERED' : alertTab;

  const visibleSmartAlerts = useMemo(
    () =>
      scopedSmartAlerts.filter(
        (a) => a.status === effectiveAlertTab && setupPassesQualityFilter(a)
      ),
    [scopedSmartAlerts, effectiveAlertTab, setupPassesQualityFilter]
  );

  const backtestHistoryRecords = useMemo(() => {
    const list = activeReport?.historicalSignals ?? [];
    return [...list].sort((a, b) => b.entryTime - a.entryTime);
  }, [activeReport]);

  const liveLedgerRecords = useMemo(() => {
    const scoped = historyAllMarkets
      ? srSignalHistory
      : srSignalHistory.filter((r) => r.symbol === symbol && r.timeframe === timeframe);
    return [...scoped].sort((a, b) => b.entryTime - a.entryTime);
  }, [historyAllMarkets, srSignalHistory, symbol, timeframe]);

  const rawHistoryList = useMemo(() => {
    return historySourceTab === 'chart_replay' ? backtestHistoryRecords : liveLedgerRecords;
  }, [historySourceTab, backtestHistoryRecords, liveLedgerRecords]);

  const filteredHistoryRecords = useMemo(() => {
    return rawHistoryList.filter((rec) => {
      if (aPlusOnly && !isStrictAPlusSRRecord(rec)) return false;
      if (historyOutcomeFilter === 'WIN') {
        return rec.outcome === 'TP1_HIT' || rec.outcome === 'TP2_HIT' || rec.outcome === 'BE_AFTER_TP1';
      }
      if (historyOutcomeFilter === 'TP2') return rec.outcome === 'TP2_HIT';
      if (historyOutcomeFilter === 'LOSS') return rec.outcome === 'SL_HIT';
      if (historyOutcomeFilter === 'EXPIRED') return rec.outcome === 'EXPIRED';
      if (historyOutcomeFilter === 'OPEN') return rec.outcome === 'OPEN';
      return true;
    });
  }, [rawHistoryList, aPlusOnly, historyOutcomeFilter]);

  const activeAccuracyStats: SRAccuracyStats = useMemo(() => {
    const scope = aPlusOnly
      ? rawHistoryList.filter((r) => isStrictAPlusSRRecord(r))
      : rawHistoryList;
    if (historySourceTab === 'chart_replay' && !aPlusOnly && activeReport?.historicalAccuracy) {
      return activeReport.historicalAccuracy;
    }
    return computeSRAccuracyStats(scope);
  }, [rawHistoryList, aPlusOnly, historySourceTab, activeReport]);

  const priceCorridorPos = useMemo(() => {
    const sup = activeReport?.nearestSupport;
    const res = activeReport?.nearestResistance;
    if (!sup || !res || !Number.isFinite(livePrice) || res.proximal <= sup.proximal) {
      return null;
    }
    const span = res.proximal - sup.proximal;
    const pct = ((livePrice - sup.proximal) / span) * 100;
    return {
      pct: Math.max(2, Math.min(98, pct)),
      inMiddleWaitZone: pct >= 28 && pct <= 72,
      nearSupport: pct < 28,
      nearResistance: pct > 72,
    };
  }, [activeReport, livePrice]);

  const handleScanSmartAlerts = async () => {
    setScanningAlerts(true);
    try {
      await evaluateSmartAlerts(symbol, timeframe);
      await fetchReport(symbol, timeframe, true, true);
    } finally {
      setScanningAlerts(false);
    }
  };

  const handleUpdateSmartConfig = (partial: Partial<SmartAlertConfig>) => {
    void updateSmartAlertConfig(partial);
  };

  const fmtAlertMs = (ms: number | null | undefined) => {
    if (!ms) return '—';
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(new Date(ms));
    } catch {
      return '—';
    }
  };

  const statusColor = (status: AdvancedSRZone['status']) => {
    switch (status) {
      case 'Swept & Reclaimed':
        return 'text-[#38BDF8]';
      case 'Flip Confirmed':
      case 'Retesting':
        return 'text-[#F59E0B]';
      case 'Rejected':
        return 'text-[#0ECB81]';
      case 'Broken':
        return 'text-[#F6465D]';
      case 'Near':
      case 'Touched':
        return 'text-[#38BDF8]';
      default:
        return 'text-[#C9D1D9]';
    }
  };

  const tierColor = (tier: SRZoneTier) => {
    switch (tier) {
      case 'S':
        return 'text-[#F59E0B] border-[#F59E0B]/60 bg-[#F59E0B]/10';
      case 'A':
        return 'text-[#38BDF8] border-[#38BDF8]/60 bg-[#38BDF8]/10';
      case 'B':
        return 'text-[#0ECB81] border-[#0ECB81]/50 bg-[#0ECB81]/10';
      default:
        return 'text-[#8B949E] border-[#222938] bg-[#0B0E14]';
    }
  };

  const freshnessColor = (freshness: SRZoneFreshness) => {
    switch (freshness) {
      case 'Fresh':
        return 'text-[#0ECB81]';
      case '1st Retest':
        return 'text-[#38BDF8]';
      case 'Exhausted':
        return 'text-[#F6465D]';
      default:
        return 'text-[#C9D1D9]';
    }
  };

  return (
    <div className="flex-1 overflow-y-auto bg-[#0B0E14] px-4 py-4 sm:px-6">
      <div className="mx-auto max-w-[1440px] space-y-4">
        {/* Top Controls Bar */}
        <section className="flex flex-wrap items-center justify-between gap-3 border border-[#222938] bg-[#12161F] px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            {/* Instrument Switcher */}
            <div className="flex items-center gap-1 rounded border border-[#222938] bg-[#0B0E14] p-0.5">
              {INSTRUMENTS.map((inst) => (
                <button
                  key={inst.symbol}
                  type="button"
                  onClick={() => selectSymbol(inst.symbol)}
                  className={`rounded px-2.5 py-1 font-mono text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    symbol === inst.symbol
                      ? 'bg-[#1C2638] text-[#38BDF8]'
                      : 'text-[#8B949E] hover:text-[#E6EDF3]'
                  }`}
                >
                  {inst.symbol}
                </button>
              ))}
            </div>

            {/* Timeframe Switcher */}
            <div className="flex items-center gap-1 rounded border border-[#222938] bg-[#0B0E14] p-0.5">
              {SR_TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  onClick={() => selectTimeframe(tf)}
                  className={`rounded px-2 py-1 font-mono text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    timeframe === tf
                      ? 'bg-[#1C2638] text-[#0ECB81]'
                      : 'text-[#8B949E] hover:text-[#E6EDF3]'
                  }`}
                >
                  {tf}
                </button>
              ))}
            </div>

            {activeReport && (
              <div className="flex items-center gap-2 font-mono text-xs text-[#8B949E] tabular-nums">
                <span className="font-semibold text-[#E6EDF3]">
                  {fmtPrice(livePrice)}
                </span>
                {!isSimple && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span
                      title="Average True Range (14 candles): typical price movement per candle"
                      className="inline-flex items-center gap-1"
                    >
                      ATR(14) {fmtPrice(activeReport.atr)}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {activeReport.majorZonesCount ?? topTierCount} Major /{' '}
                      {activeReport.minorZonesCount ?? Math.max(0, activeReport.zones.length - topTierCount)} Minor
                    </span>
                    {activeReport.zoneReactionRate !== undefined && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#0ECB81]">
                          Hold {activeReport.zoneReactionRate}%
                        </span>
                      </>
                    )}
                    {activeReport.volumeProfile.nakedPocs.length > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-[#FBBF24]">
                          {activeReport.volumeProfile.nakedPocs.length} nPOC
                        </span>
                      </>
                    )}
                  </>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <div
              className="flex items-center border border-[#222938] bg-[#0B0E14] p-0.5 text-xs"
              title="Switch between Simple Easy Mode and Pro institutional view"
            >
              <button
                type="button"
                onClick={() => {
                  setViewMode('simple');
                  setShowWatchesAndPast(false);
                  if (
                    matrixTab === 'htf' ||
                    matrixTab === 'dynamic_vp' ||
                    matrixTab === 'fib_sessions' ||
                    matrixTab === 'pivots_round'
                  ) {
                    setMatrixTab('all');
                  }
                }}
                className={`px-2.5 py-1 font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  isSimple ? 'bg-[#1C2638] text-[#0ECB81]' : 'text-[#8B949E] hover:text-white'
                }`}
              >
                Simple View
              </button>
              <button
                type="button"
                onClick={() => setViewMode('pro')}
                className={`px-2.5 py-1 font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  !isSimple ? 'bg-[#1C2638] text-[#38BDF8]' : 'text-[#8B949E] hover:text-white'
                }`}
              >
                Pro View
              </button>
            </div>

            <button
              type="button"
              onClick={() => void fetchReport(symbol, timeframe, true, true)}
              disabled={refreshing || loading}
              className="flex items-center gap-1.5 border border-[#222938] bg-[#0B0E14] px-3 py-1.5 text-xs font-medium text-[#C9D1D9] hover:border-[#38BDF8] hover:text-white whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              <span>{refreshing ? 'Refreshing...' : 'Refresh S&R'}</span>
            </button>
            {!isSimple && (
              <button
                type="button"
                onClick={() => onSwitchToChart(symbol, timeframe)}
                className="flex items-center gap-1.5 border border-[#38BDF8]/60 bg-[#162032] px-3 py-1.5 text-xs font-semibold text-[#38BDF8] hover:bg-[#1E2C45] whitespace-nowrap shrink-0 cursor-pointer"
              >
                <CandlestickChart className="h-3.5 w-3.5" />
                <span>Open Pro Chart</span>
              </button>
            )}
          </div>
        </section>

        {errorMsg && (
          <div className="border border-[#F6465D]/60 bg-[#F6465D]/10 px-4 py-2.5 text-xs text-[#F6465D]">
            {errorMsg}
          </div>
        )}

        {/* 4-Column Key Price Map (Pro View) */}
        {!isSimple && (
          <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="border border-[#222938] bg-[#12161F] px-4 py-3">
            <div className="flex items-center justify-between text-xs text-[#8B949E]">
              <span
                className="inline-flex items-center gap-1"
                title="Price floor below market where buyers historically stepped in"
              >
                {isSimple ? 'Support (Price Floor)' : 'Nearest Support'}
                <HelpCircle className="h-3 w-3 text-[#6E7681]" />
              </span>
              <ArrowDownRight className="h-3.5 w-3.5 text-[#0ECB81]" />
            </div>
            <div className="mt-1 flex items-baseline gap-2 font-mono text-base font-semibold text-[#0ECB81] tabular-nums">
              <span>
                {activeReport?.nearestSupport ? fmtPrice(activeReport.nearestSupport.proximal) : '—'}
              </span>
              {activeReport?.nearestSupport && (
                <span className="text-[11px] font-medium text-[#38BDF8]">
                  {isSimple
                    ? simpleTierWord(activeReport.nearestSupport.tier)
                    : `[${activeReport.nearestSupport.tier}] ${activeReport.nearestSupport.freshness}`}
                </span>
              )}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#8B949E] tabular-nums truncate">
              {activeReport?.nearestSupport
                ? isSimple
                  ? `${liveRoom.supportPct?.toFixed(2) ?? '0.00'}% below · Held ${activeReport.nearestSupport.holdRatePercent}% of tests`
                  : `-${liveRoom.supportPct?.toFixed(2) ?? '0.00'}% · Hold ${activeReport.nearestSupport.holdRatePercent}% · Inv ${fmtPrice(activeReport.nearestSupport.invalidationPrice)}`
                : activeReport
                  ? 'No active support below price'
                  : 'Analyzing support...'}
            </div>
          </div>

          <div className="border border-[#222938] bg-[#12161F] px-4 py-3">
            <div className="flex items-center justify-between text-xs text-[#8B949E]">
              <span
                className="inline-flex items-center gap-1"
                title="Price ceiling above market where sellers historically stepped in"
              >
                {isSimple ? 'Resistance (Price Ceiling)' : 'Nearest Resistance'}
                <HelpCircle className="h-3 w-3 text-[#6E7681]" />
              </span>
              <ArrowUpRight className="h-3.5 w-3.5 text-[#F6465D]" />
            </div>
            <div className="mt-1 flex items-baseline gap-2 font-mono text-base font-semibold text-[#F6465D] tabular-nums">
              <span>
                {activeReport?.nearestResistance
                  ? fmtPrice(activeReport.nearestResistance.proximal)
                  : '—'}
              </span>
              {activeReport?.nearestResistance && (
                <span className="text-[11px] font-medium text-[#38BDF8]">
                  {isSimple
                    ? simpleTierWord(activeReport.nearestResistance.tier)
                    : `[${activeReport.nearestResistance.tier}] ${activeReport.nearestResistance.freshness}`}
                </span>
              )}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#8B949E] tabular-nums truncate">
              {activeReport?.nearestResistance
                ? isSimple
                  ? `${liveRoom.resistancePct?.toFixed(2) ?? '0.00'}% above · Held ${activeReport.nearestResistance.holdRatePercent}% of tests`
                  : `+${liveRoom.resistancePct?.toFixed(2) ?? '0.00'}% · Hold ${activeReport.nearestResistance.holdRatePercent}% · Inv ${fmtPrice(activeReport.nearestResistance.invalidationPrice)}`
                : activeReport
                  ? 'No active resistance above price'
                  : 'Analyzing resistance...'}
            </div>
          </div>

          <div className="border border-[#222938] bg-[#12161F] px-4 py-3">
            <div
              className="flex items-center gap-1 text-xs text-[#8B949E]"
              title="Distance ratio from current price to Support vs Resistance; above 1:1.5 favors upside room"
            >
              <span>{isSimple ? 'Where Price Is Now' : 'Structure Position & S&R Corridor'}</span>
              <HelpCircle className="h-3 w-3 text-[#6E7681]" />
            </div>
            <div className="mt-1 text-sm font-semibold text-[#E6EDF3]">
              {activeReport ? activeReport.marketPosition : 'Loading...'}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#8B949E] tabular-nums truncate">
              {liveRoom.rrRoom !== null && liveRoom.rrRoom !== undefined
                ? isSimple
                  ? `Upside room ${liveRoom.rrRoom.toFixed(1)}x vs floor risk · ${flipCount} flipped levels`
                  : `Room 1:${liveRoom.rrRoom.toFixed(2)} · ${flipCount} Flips · ${activeReport?.dealingRange ? activeReport.dealingRange.currentPosition.toUpperCase() : 'Range'}`
                : `${flipCount} Role-Reversal Flips detected`}
            </div>
          </div>

          <div className="border border-[#222938] bg-[#12161F] px-4 py-3">
            <div className="flex items-center justify-between text-xs text-[#8B949E]">
              <span
                className="inline-flex items-center gap-1"
                title="POC (Point of Control) is the price where the heaviest trading volume took place"
              >
                {isSimple ? 'Busiest Price Level' : 'Volume Profile (POC · pPOC · nPOC)'}
                <HelpCircle className="h-3 w-3 text-[#6E7681]" />
              </span>
              {!isSimple && activeReport?.volumeProfile.volumeSource && (
                <span className="font-mono text-[10px] text-[#8B949E]">
                  {activeReport.volumeProfile.volumeQuality === 'synthetic_range'
                    ? 'Synthetic Vol'
                    : activeReport.volumeProfile.volumeSource === 'exchange'
                      ? 'Exchange Vol'
                      : 'Est. Vol'}
                </span>
              )}
            </div>
            <div className="mt-1 font-mono text-base font-semibold text-[#F59E0B] tabular-nums">
              {activeReport?.volumeProfile.poc
                ? isSimple
                  ? fmtPrice(activeReport.volumeProfile.poc)
                  : `POC ${fmtPrice(activeReport.volumeProfile.poc)}`
                : '—'}
            </div>
            <div className="mt-1 font-mono text-[11px] text-[#8B949E] tabular-nums truncate">
              {activeReport?.volumeProfile.val && activeReport?.volumeProfile.vah
                ? isSimple
                  ? `Fair zone ${fmtPrice(activeReport.volumeProfile.val)}–${fmtPrice(activeReport.volumeProfile.vah)}`
                  : `VA ${fmtPrice(activeReport.volumeProfile.val)}–${fmtPrice(activeReport.volumeProfile.vah)}${activeReport.volumeProfile.priorDayPoc ? ` · pPOC ${fmtPrice(activeReport.volumeProfile.priorDayPoc)}` : ''}`
                : 'Calculating volume distribution'}
            </div>
          </div>
        </section>
        )}

        {/* Action Card ("Your Trade Decision Right Now") + Visual Price Corridor Gauge */}
        {livePriceActionSummary && (
          <section
            className={`border px-4 py-3 text-xs space-y-2.5 ${
              livePriceActionSummary.tone === 'bull'
                ? 'border-[#0ECB81]/50 bg-[#0ECB81]/8'
                : livePriceActionSummary.tone === 'bear'
                  ? 'border-[#F6465D]/50 bg-[#F6465D]/8'
                  : livePriceActionSummary.tone === 'warn'
                    ? 'border-[#F59E0B]/50 bg-[#F59E0B]/8'
                    : livePriceActionSummary.tone === 'info'
                      ? 'border-[#38BDF8]/50 bg-[#38BDF8]/8'
                      : 'border-[#222938] bg-[#12161F]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <span
                  className={`border px-2 py-0.5 font-mono text-[10px] font-bold whitespace-nowrap ${
                    livePriceActionSummary.tone === 'bull'
                      ? 'border-[#0ECB81]/60 bg-[#0ECB81]/15 text-[#0ECB81]'
                      : livePriceActionSummary.tone === 'bear'
                        ? 'border-[#F6465D]/60 bg-[#F6465D]/15 text-[#F6465D]'
                        : livePriceActionSummary.tone === 'warn'
                          ? 'border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#FBBF24]'
                          : livePriceActionSummary.tone === 'info'
                            ? 'border-[#38BDF8]/60 bg-[#38BDF8]/15 text-[#38BDF8]'
                            : 'border-[#2B3548] bg-[#0B0E14] text-[#C9D1D9]'
                  }`}
                >
                  {livePriceActionSummary.badge}
                </span>
                <span className="font-semibold text-[#E6EDF3]">
                  {livePriceActionSummary.headline}
                </span>
              </div>
              {(!isSimple || !livePriceActionSummary.setup) && (
                <div className="font-mono text-[11px] text-[#C9D1D9] tabular-nums">
                  {livePriceActionSummary.detail}
                </div>
              )}
            </div>

            {/* Block 1 Trade Plan Strip when an active or ready setup exists */}
            {isSimple && livePriceActionSummary.setup && (() => {
              const s = livePriceActionSummary.setup!;
              const sizing = computeSetupSizing(s);
              const tp1Usd = Number((sizing.riskUsd * s.riskRewardRatio).toFixed(2));
              const tp2Usd = Number((sizing.riskUsd * s.tp2RiskReward).toFixed(2));
              return (
                <div className="space-y-2.5 border-t border-[#222938]/80 pt-2.5">
                  <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 font-mono tabular-nums">
                    <div>
                      <div className="font-sans text-[10px] text-[#8B949E]">Entry Price</div>
                      <div className="text-sm font-semibold text-[#E6EDF3]">{fmtPrice(s.entryPrice)}</div>
                      <div className="text-[10px] text-[#8B949E]">
                        Zone {fmtPrice(s.entryZone.lower)}–{fmtPrice(s.entryZone.upper)}
                      </div>
                    </div>
                    <div>
                      <div className="font-sans text-[10px] text-[#8B949E]">Stop Loss</div>
                      <div className="text-sm font-semibold text-[#F6465D]">{fmtPrice(s.stopLoss)}</div>
                      <div className="text-[10px] text-[#F6465D]">
                        Risk -${sizing.riskUsd} ({sizing.lots} {sizing.unitLabel})
                      </div>
                    </div>
                    <div>
                      <div className="font-sans text-[10px] text-[#8B949E]">Target 1</div>
                      <div className="text-sm font-semibold text-[#0ECB81]">{fmtPrice(s.tp1)}</div>
                      <div className="text-[10px] text-[#0ECB81]">
                        +${tp1Usd} (1:{s.riskRewardRatio.toFixed(2)} R:R)
                      </div>
                    </div>
                    <div>
                      <div className="font-sans text-[10px] text-[#8B949E]">Target 2</div>
                      <div className="text-sm font-semibold text-[#38BDF8]">{fmtPrice(s.tp2)}</div>
                      <div className="text-[10px] text-[#38BDF8]">
                        +${tp2Usd} (1:{s.tp2RiskReward.toFixed(2)} R:R)
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-sans text-[11px] text-[#8B949E]">
                      {simpleTierWord(s.levelTier)} level · {s.mtfTrend === 'consolidation' ? 'Range' : `${s.mtfTrend} HTF trend`}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleFocusSmartSetup(s)}
                        className="border border-[#222938] bg-[#0B0E14] px-3 py-1 text-[11px] font-sans text-[#C9D1D9] hover:border-[#38BDF8] hover:text-white cursor-pointer"
                      >
                        {focusedSetup?.id === s.id ? 'Hide on Chart' : 'Show on Chart'}
                      </button>
                      {s.stage === 'RETEST_CONFIRMED' && s.status === 'TRIGGERED' && (
                        <button
                          type="button"
                          disabled={executingSetupId === s.id}
                          onClick={() => void handleExecutePaperSetup(s)}
                          className="border border-[#0ECB81]/60 bg-[#0ECB81]/15 px-3 py-1 text-[11px] font-sans font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/25 cursor-pointer disabled:opacity-50"
                        >
                          {executingSetupId === s.id ? 'Sending...' : 'Send to Paper Trade'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })()}

            {priceCorridorPos && activeReport?.nearestSupport && activeReport?.nearestResistance && (
              <div className="border-t border-[#222938]/70 pt-2">
                <div className="mb-1 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px] tabular-nums">
                  <button
                    type="button"
                    onClick={() => handleFocusZone(activeReport.nearestSupport!)}
                    className="text-[#0ECB81] hover:underline cursor-pointer"
                  >
                    {isSimple
                      ? `SUPPORT FLOOR @ ${fmtPrice(activeReport.nearestSupport.proximal)} (-${liveRoom.supportPct?.toFixed(2) ?? '0.00'}%)`
                      : `BUY ZONE · ${activeReport.nearestSupport.tier}-Tier Support @ ${fmtPrice(activeReport.nearestSupport.proximal)} (-${liveRoom.supportPct?.toFixed(2) ?? '0.00'}%)`}
                  </button>
                  <span className="text-[#8B949E]">
                    {priceCorridorPos.inMiddleWaitZone
                      ? isSimple
                        ? 'Middle Zone — Wait Here, Best Trades Start at Top or Bottom'
                        : 'No-Trade Middle Zone — Wait for Price to Reach Support or Resistance'
                      : priceCorridorPos.nearSupport
                        ? 'Inside / Near Support Buy Zone'
                        : 'Inside / Near Resistance Sell Zone'}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleFocusZone(activeReport.nearestResistance!)}
                    className="text-[#F6465D] hover:underline cursor-pointer"
                  >
                    {isSimple
                      ? `RESISTANCE CEILING @ ${fmtPrice(activeReport.nearestResistance.proximal)} (+${liveRoom.resistancePct?.toFixed(2) ?? '0.00'}%)`
                      : `SELL ZONE · ${activeReport.nearestResistance.tier}-Tier Resistance @ ${fmtPrice(activeReport.nearestResistance.proximal)} (+${liveRoom.resistancePct?.toFixed(2) ?? '0.00'}%)`}
                  </button>
                </div>
                <div className="relative h-2 w-full bg-[#0B0E14] border border-[#222938]">
                  <div className="absolute inset-y-0 left-0 w-[26%] bg-[#0ECB81]/25" />
                  <div className="absolute inset-y-0 right-0 w-[26%] bg-[#F6465D]/25" />
                  <div
                    className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 border border-[#0B0E14] bg-[#38BDF8]"
                    style={{ left: `${priceCorridorPos.pct}%` }}
                    title={`Current Price ${fmtPrice(livePrice)}`}
                  />
                </div>
              </div>
            )}
          </section>
        )}

        {/* Block 2: Dominant Focal Anchor: Clean S&R Chart */}
        <div ref={chartSectionRef}>
          <AdvancedSRChart
            symbol={symbol}
            timeframe={timeframe}
            report={activeReport}
            liveCandles={liveChartCandles}
            liveQuote={liveQuote}
            loading={loading}
            timezone={timezone}
            layers={layers}
            onToggleLayer={handleToggleLayer}
            onSetLayer={handleSetLayer}
            onSetAllLayers={handleSetAllLayers}
            onApplyPreset={handleApplyPreset}
            selectedZoneId={selectedZoneId}
            onSelectZone={(id) => {
              setSelectedZoneId(id);
            }}
            focusedGuide={focusedGuide}
            onClearFocusedGuide={() => setFocusedGuide(null)}
            focusedSetup={focusedSetup}
            onClearFocusedSetup={() => setFocusedSetup(null)}
            focusNonce={focusNonce}
            focusSetupNonce={focusSetupNonce}
            simpleMode={isSimple}
          />
        </div>

        {/* Selected Zone Inspector Bar (Pro View) */}
        {!isSimple && selectedZone && (
          <section className="flex flex-wrap items-center justify-between gap-3 border border-[#38BDF8]/50 bg-[#12161F] px-4 py-3 text-xs">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 font-mono tabular-nums">
                {selectedZone.zoneRole && (
                  <span
                    className={`border px-1.5 py-0.5 text-[10px] font-bold ${
                      selectedZone.zoneRole === 'major'
                        ? 'border-[#F59E0B]/60 bg-[#F59E0B]/10 text-[#F59E0B]'
                        : 'border-[#6E7681]/60 bg-[#0B0E14] text-[#8B949E]'
                    }`}
                  >
                    {selectedZone.zoneRole.toUpperCase()}
                  </span>
                )}
                <span className={`border px-1.5 py-0.5 text-[10px] font-bold ${tierColor(selectedZone.tier)}`}>
                  TIER {selectedZone.tier}
                </span>
                <span
                  className={`font-semibold ${
                    selectedZone.kind === 'support' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                  }`}
                >
                  {selectedZone.kind === 'support' ? 'SUPPORT' : 'RESISTANCE'}
                </span>
                <span className="font-sans font-semibold text-[#E6EDF3]">
                  {selectedZone.label}
                </span>
                <span className="text-[#8B949E]">·</span>
                <span className="text-[#38BDF8]">
                  {isSimple ? 'Entry Edge' : 'Prox'} {fmtPrice(selectedZone.proximal)} /{' '}
                  {isSimple ? 'Outer Edge' : 'Dist'} {fmtPrice(selectedZone.distal)}
                </span>
                <span className="text-[#8B949E]">·</span>
                <span className="text-[#F6465D]">
                  {isSimple ? 'Fail Level' : 'Inv'} {fmtPrice(selectedZone.invalidationPrice)}
                </span>
                <span className="text-[#8B949E]">·</span>
                <span className={freshnessColor(selectedZone.freshness)}>
                  {selectedZone.freshness}
                </span>
                <span className="text-[#8B949E]">·</span>
                <span className={statusColor(selectedZone.status)}>{selectedZone.status}</span>
                {selectedZone.isFlip && (
                  <>
                    <span className="text-[#8B949E]">·</span>
                    <span className="text-[#F59E0B]">
                      Flipped {fmtTime(selectedZone.flippedAtTime)}
                    </span>
                  </>
                )}
              </div>
              <div className="font-mono text-[11px] text-[#8B949E] tabular-nums">
                Score {selectedZone.strengthScore}/100 · Hold Rate {selectedZone.holdRatePercent}% · Avg Bounce +{selectedZone.avgReactionAtr} ATR · Last: {selectedZone.lastReactionType} · {selectedZone.touches}T / {selectedZone.rejections}R / {selectedZone.sweeps} Sweeps
                {selectedZone.relativeVolumeRatio ? ` · ${selectedZone.relativeVolumeRatio.toFixed(1)}x Vol` : ''}
                {selectedZone.touchMethodSummary
                  ? ` · ${selectedZone.touchMethodSummary.wickTouches}W/${selectedZone.touchMethodSummary.bodyTouches}B/${selectedZone.touchMethodSummary.absorptionCount}Abs`
                  : ''}
                {' '}· Confluence: {selectedZone.confluenceSources.join(' + ')} ({selectedZone.timeframes.join(', ')})
              </div>
              {selectedZone.scoreComponents && (
                <div className="flex flex-wrap items-center gap-2 font-mono text-[10px] text-[#C9D1D9] tabular-nums">
                  <span className="text-[#8B949E]">Score Breakdown:</span>
                  <span>Origin {selectedZone.scoreComponents.originAuthority}</span>
                  <span>· HTF {selectedZone.scoreComponents.htfConfluence}</span>
                  <span>· Reaction {selectedZone.scoreComponents.reactionQuality}</span>
                  <span>· Fresh {selectedZone.scoreComponents.freshnessWeight}</span>
                  <span>· Vol/Liq {selectedZone.scoreComponents.volumeLiquidity}</span>
                  {selectedZone.scoreComponents.penalty > 0 && (
                    <span className="text-[#F6465D]">· Penalty -{selectedZone.scoreComponents.penalty}</span>
                  )}
                </div>
              )}
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => void handleToggleZoneAlert(selectedZone)}
                disabled={togglingAlertId === selectedZone.id}
                className={`flex items-center gap-1.5 border px-3 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  armedAlertIds.has(selectedZone.id)
                    ? 'border-[#0ECB81]/60 bg-[#0ECB81]/15 text-[#0ECB81]'
                    : 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8] hover:bg-[#1E2C45]'
                }`}
              >
                {armedAlertIds.has(selectedZone.id) ? (
                  <BellRing className="h-3.5 w-3.5" />
                ) : (
                  <Bell className="h-3.5 w-3.5" />
                )}
                <span>{armedAlertIds.has(selectedZone.id) ? 'Zone Alert Armed' : 'Alert on Zone'}</span>
              </button>
              <button
                type="button"
                onClick={() => setSelectedZoneId(null)}
                className="border border-[#222938] bg-[#0B0E14] px-3 py-1 text-xs text-[#8B949E] hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
              >
                Clear
              </button>
            </div>
          </section>
        )}

        {/* Three-Stage Breakout, Retest & Trendline Alert Management Panel */}
        <section className="border border-[#222938] bg-[#12161F] p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#222938] pb-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-[#38BDF8]" />
                <h2 className="text-sm font-semibold text-[#E6EDF3]">
                  {isSimple
                    ? showWatchesAndPast
                      ? 'Ready Signals, Watching & Past'
                      : `Live Ready Signals (${smartAlertCounts.TRIGGERED})`
                    : '3-Stage Breakout, Retest & Trendline Alerts'}
                </h2>
              </div>

              {(!isSimple || showWatchesAndPast) && (
                <div className="flex items-center gap-1 rounded border border-[#222938] bg-[#0B0E14] p-0.5">
                  {(
                    [
                      [
                        'TRIGGERED',
                        isSimple
                          ? `Ready to Trade (${smartAlertCounts.TRIGGERED})`
                          : `Entry Ready · Retest Confirmed (${smartAlertCounts.TRIGGERED})`,
                      ],
                      [
                        'ACTIVE',
                        isSimple
                          ? `Watching (${smartAlertCounts.ACTIVE})`
                          : `Watching · Approach & Breakout (${smartAlertCounts.ACTIVE})`,
                      ],
                      [
                        'EXPIRED',
                        isSimple
                          ? `Missed / Expired (${smartAlertCounts.EXPIRED})`
                          : `Completed / Expired (${smartAlertCounts.EXPIRED})`,
                      ],
                    ] as const
                  ).map(([st, label]) => (
                    <button
                      key={st}
                      type="button"
                      onClick={() => {
                        userPickedAlertTabRef.current = true;
                        setAlertTab(st);
                      }}
                      className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                        effectiveAlertTab === st
                          ? st === 'TRIGGERED'
                            ? 'bg-[#0ECB81]/15 text-[#0ECB81]'
                            : st === 'EXPIRED'
                              ? 'bg-[#F6465D]/15 text-[#F6465D]'
                              : 'bg-[#1C2638] text-[#38BDF8]'
                          : 'text-[#8B949E] hover:text-[#E6EDF3]'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isSimple && (
                <button
                  type="button"
                  onClick={() => {
                    setShowWatchesAndPast((prev) => {
                      const next = !prev;
                      if (!next) setAlertTab('TRIGGERED');
                      return next;
                    });
                  }}
                  className={`border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                    showWatchesAndPast
                      ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                      : 'border-[#222938] bg-[#0B0E14] text-[#C9D1D9] hover:border-[#38BDF8]'
                  }`}
                >
                  {showWatchesAndPast
                    ? 'Show Ready Only'
                    : `Watching & Missed (${smartAlertCounts.ACTIVE + smartAlertCounts.EXPIRED})`}
                </button>
              )}

              <button
                type="button"
                onClick={() => setAPlusOnly((v) => !v)}
                title="A+ Accuracy Mode: Strong S/A level + MTF trend aligned + Candle confirmation + >= 1.5:1 R:R + Open Room"
                className={`flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  aPlusOnly
                    ? 'border-[#0ECB81]/60 bg-[#0ECB81]/15 text-[#0ECB81]'
                    : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                }`}
              >
                <Filter className="h-3.5 w-3.5" />
                <span>{aPlusOnly ? 'A+ Accuracy On' : 'All Setups'}</span>
              </button>

              <button
                type="button"
                onClick={() => setAlertsScopeAll((v) => !v)}
                className={`border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  alertsScopeAll
                    ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                    : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                }`}
              >
                {alertsScopeAll ? 'All Markets' : `${symbol} · ${timeframe}`}
              </button>

              <button
                type="button"
                onClick={() => setSoundEnabled(!soundEnabled)}
                className={`flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                  soundEnabled
                    ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                    : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                }`}
              >
                <Volume2 className="h-3.5 w-3.5" />
                <span>Sound {soundEnabled ? 'On' : 'Off'}</span>
              </button>

              {!isSimple && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleToggleBrowserAlerts()}
                    className={`flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                      browserAlertsEnabled
                        ? 'border-[#0ECB81]/60 bg-[#0ECB81]/10 text-[#0ECB81]'
                        : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                    }`}
                  >
                    <BellRing className="h-3.5 w-3.5" />
                    <span>Push {browserAlertsEnabled ? 'On' : 'Off'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShowAlertConfig((v) => !v)}
                    className={`flex items-center gap-1.5 border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                      showAlertConfig
                        ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                        : 'border-[#222938] bg-[#0B0E14] text-[#C9D1D9] hover:border-[#38BDF8]'
                    }`}
                  >
                    <SlidersHorizontal className="h-3.5 w-3.5" />
                    <span>Sensitivity &amp; Rules</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void handleScanSmartAlerts()}
                    disabled={scanningAlerts}
                    className="flex items-center gap-1.5 border border-[#38BDF8]/50 bg-[#162032] px-2.5 py-1 text-xs font-medium text-[#38BDF8] hover:bg-[#1E2C45] whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${scanningAlerts ? 'animate-spin' : ''}`} />
                    <span>{scanningAlerts ? 'Scanning...' : 'Evaluate Now'}</span>
                  </button>
                </>
              )}

              {(!isSimple || showWatchesAndPast) && smartAlertCounts.EXPIRED > 0 && (
                <button
                  type="button"
                  onClick={() => void clearSmartAlerts('expired')}
                  className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2.5 py-1 text-xs text-[#8B949E] hover:border-[#F6465D] hover:text-[#F6465D] whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>Clear Expired</span>
                </button>
              )}
            </div>
          </div>

          {alertUiNotice && (
            <div className="flex items-center justify-between border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-3 py-1.5 text-xs text-[#FBBF24]">
              <span>{alertUiNotice}</span>
              <button
                type="button"
                onClick={() => setAlertUiNotice(null)}
                className="text-[#FBBF24] hover:text-white cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {/* Armed & Triggered Watchlist Zone Alerts (Pro View) */}
          {!isSimple && zoneAlerts.length > 0 && (
            <div className="border border-[#222938] bg-[#0B0E14] px-3.5 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] font-semibold text-[#E6EDF3]">
                  Watchlist Price Alerts ({zoneAlerts.filter((z) => z.triggeredAt === null).length} armed ·{' '}
                  {zoneAlerts.filter((z) => z.triggeredAt !== null).length} triggered)
                </span>
                <span className="text-[11px] text-[#8B949E]">
                  Fires automatically when live market quotes touch the highlighted zone
                </span>
              </div>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {zoneAlerts.slice(0, 8).map((za) => {
                  const p = getInstrumentMeta(za.symbol).pricePrecision;
                  const triggered = za.triggeredAt !== null;
                  return (
                    <div
                      key={za.id}
                      className={`inline-flex items-center gap-2 border px-2 py-1 font-mono text-[11px] ${
                        triggered
                          ? 'border-[#0ECB81]/50 bg-[#0ECB81]/10 text-[#0ECB81]'
                          : 'border-[#38BDF8]/40 bg-[#12161F] text-[#E6EDF3]'
                      }`}
                    >
                      <span>
                        {za.symbol} {za.timeframe} · {za.kind === 'support' ? 'SUP' : 'RES'} {za.lower.toFixed(p)}–{za.upper.toFixed(p)}
                      </span>
                      <span className="text-[10px] opacity-80">
                        {triggered ? 'TOUCHED' : 'ARMED'}
                      </span>
                      <button
                        type="button"
                        onClick={() => void removeZoneAlert(za.id)}
                        title="Remove watchlist alert"
                        className="text-[#8B949E] hover:text-[#F6465D] cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Configurable Sensitivity & Confirmation Rules Drawer (Pro View) */}
          {!isSimple && showAlertConfig && (
            <div className="border border-[#2B3548] bg-[#0B0E14] p-3.5 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-[#E6EDF3]">
                  Detection Sensitivity &amp; Confirmation Rules (Runs Independently of Chart Overlays)
                </div>
                <button
                  type="button"
                  onClick={() => void resetSmartAlertConfig()}
                  className="flex items-center gap-1 border border-[#222938] bg-[#12161F] px-2.5 py-1 text-[11px] text-[#8B949E] hover:border-[#38BDF8] hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <RotateCcw className="h-3 w-3" />
                  <span>Reset Defaults</span>
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Approach Dist (ATR)</span>
                  <input
                    type="number"
                    step={0.1}
                    min={0.2}
                    max={3}
                    value={smartAlertConfig.approachDistanceAtr}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 0.2 && v <= 3) {
                        handleUpdateSmartConfig({ approachDistanceAtr: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Breakout Buffer (ATR)</span>
                  <input
                    type="number"
                    step={0.02}
                    min={0.05}
                    max={1}
                    value={smartAlertConfig.breakoutCloseBufferAtr}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 0.05 && v <= 1) {
                        handleUpdateSmartConfig({ breakoutCloseBufferAtr: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Min Breakout Body</span>
                  <input
                    type="number"
                    step={0.05}
                    min={0.2}
                    max={0.9}
                    value={smartAlertConfig.breakoutMinBodyRatio}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 0.2 && v <= 0.9) {
                        handleUpdateSmartConfig({ breakoutMinBodyRatio: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Breakout Vol Mult</span>
                  <input
                    type="number"
                    step={0.05}
                    min={0.8}
                    max={3}
                    value={smartAlertConfig.breakoutVolumeMultiplier}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 0.8 && v <= 3) {
                        handleUpdateSmartConfig({ breakoutVolumeMultiplier: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Retest Tol (ATR)</span>
                  <input
                    type="number"
                    step={0.05}
                    min={0.1}
                    max={1.2}
                    value={smartAlertConfig.retestToleranceAtr}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 0.1 && v <= 1.2) {
                        handleUpdateSmartConfig({ retestToleranceAtr: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Retest Window (Bars)</span>
                  <input
                    type="number"
                    step={1}
                    min={4}
                    max={40}
                    value={smartAlertConfig.retestMaxBars}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 4 && v <= 40) {
                        handleUpdateSmartConfig({ retestMaxBars: Math.round(v) });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Min Gross R:R</span>
                  <input
                    type="number"
                    step={0.1}
                    min={1}
                    max={5}
                    value={smartAlertConfig.minRiskReward}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 1 && v <= 5) {
                        handleUpdateSmartConfig({ minRiskReward: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Min Net R:R (After Cost)</span>
                  <input
                    type="number"
                    step={0.05}
                    min={1}
                    max={4}
                    value={smartAlertConfig.minNetRiskReward ?? DEFAULT_SMART_ALERT_CONFIG.minNetRiskReward ?? 1.1}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 1 && v <= 4) {
                        handleUpdateSmartConfig({ minNetRiskReward: v });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>

                <label className="space-y-1">
                  <span className="block text-[11px] text-[#8B949E]">Setup Expiry (Min)</span>
                  <input
                    type="number"
                    step={15}
                    min={30}
                    max={1440}
                    value={smartAlertConfig.setupExpiryMinutes}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      if (Number.isFinite(v) && v >= 30 && v <= 1440) {
                        handleUpdateSmartConfig({ setupExpiryMinutes: Math.round(v) });
                      }
                    }}
                    className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                  />
                </label>
              </div>

              <div className="border-t border-[#1D2432] pt-2.5 space-y-2">
                <div className="text-[11px] font-semibold text-[#C9D1D9]">
                  Multi-Timeframe Hierarchy (Closed HTF Candles Only — Zero Look-Ahead)
                </div>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                  {(
                    [
                      ['htfMajor', 'HTF Major', '4H'],
                      ['htfBias', 'HTF Bias', '1H'],
                      ['setupTf', 'Setup TF', '15m'],
                      ['confirmTf', 'Confirm TF', '5m'],
                      ['refineTf', 'Refine TF', '1m'],
                    ] as const
                  ).map(([key, label, defVal]) => (
                    <label key={key} className="space-y-1">
                      <span className="block text-[10px] text-[#8B949E]">{label}</span>
                      <select
                        value={smartAlertConfig.timeframes?.[key] ?? defVal}
                        onChange={(e) =>
                          handleUpdateSmartConfig({
                            timeframes: {
                              ...(smartAlertConfig.timeframes ?? DEFAULT_SMART_ALERT_CONFIG.timeframes),
                              [key]: e.target.value as Timeframe,
                            },
                          })
                        }
                        className="w-full border border-[#222938] bg-[#12161F] px-2 py-1 font-mono text-xs text-[#E6EDF3]"
                      >
                        {SR_TIMEFRAMES.map((tfOption) => (
                          <option key={tfOption} value={tfOption}>
                            {tfOption}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-4 border-t border-[#1D2432] pt-2.5">
                <label className="flex items-center gap-2 text-[#E6EDF3] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={smartAlertConfig.enabled}
                    onChange={(e) => handleUpdateSmartConfig({ enabled: e.target.checked })}
                    className="accent-[#38BDF8]"
                  />
                  <span>Smart Engine Active</span>
                </label>

                <label className="flex items-center gap-2 text-[#C9D1D9] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={smartAlertConfig.includeWeakLevels}
                    onChange={(e) => handleUpdateSmartConfig({ includeWeakLevels: e.target.checked })}
                    className="accent-[#38BDF8]"
                  />
                  <span>Include Weak Levels (Tier B/C)</span>
                </label>

                <label className="flex items-center gap-2 text-[#C9D1D9] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={smartAlertConfig.requireMtfAlignment}
                    onChange={(e) =>
                      handleUpdateSmartConfig({ requireMtfAlignment: e.target.checked })
                    }
                    className="accent-[#38BDF8]"
                  />
                  <span>Require MTF Trend Alignment</span>
                </label>

                <label className="flex items-center gap-2 text-[#C9D1D9] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={smartAlertConfig.requirePaConfirmationOnRetest}
                    onChange={(e) =>
                      handleUpdateSmartConfig({
                        requirePaConfirmationOnRetest: e.target.checked,
                      })
                    }
                    className="accent-[#38BDF8]"
                  />
                  <span>Require PA Pattern on Retest</span>
                </label>

                <div className="flex flex-wrap items-center gap-3 border-l border-[#222938] pl-3">
                  <span className="text-[11px] text-[#8B949E]">Stages:</span>
                  {(['APPROACH', 'BREAKOUT_CONFIRMED', 'RETEST_CONFIRMED'] as const).map((stg) => (
                    <label key={stg} className="flex items-center gap-1.5 text-[#E6EDF3] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={smartAlertConfig.notifyStages[stg]}
                        onChange={(e) =>
                          handleUpdateSmartConfig({
                            notifyStages: {
                              ...smartAlertConfig.notifyStages,
                              [stg]: e.target.checked,
                            },
                          })
                        }
                        className="accent-[#0ECB81]"
                      />
                      <span className="font-mono text-[11px]">{stg}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* Trendline + S/R Confluence & Recent Breakout/Sweep Feed (Pro View) */}
          {!isSimple && activeReport &&
            (activeReport.trendlineConfluences.length > 0 ||
              activeReport.breakoutRetestMarkers.length > 0) && (
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {activeReport.trendlineConfluences.length > 0 && (
                  <div className="border border-[#222938] bg-[#0B0E14] px-3.5 py-2.5">
                    <div className="text-[11px] font-semibold text-[#C084FC]">
                      Trendline + Horizontal S/R Confluence ({activeReport.trendlineConfluences.length})
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {activeReport.trendlineConfluences.slice(0, 6).map((c) => (
                        <span
                          key={c.id}
                          className="border border-[#C084FC]/40 bg-[#C084FC]/10 px-2 py-0.5 font-mono text-[11px] text-[#E6EDF3]"
                        >
                          {c.trendlineKind === 'bullish_support' ||
                          c.trendlineKind === 'ascending_channel'
                            ? 'Asc/Bull TL'
                            : c.trendlineKind === 'parallel_channel'
                              ? 'Channel'
                              : 'Desc/Bear TL'}{' '}
                          × {c.srLabel} @ {fmtPrice(c.projectedPrice)} ({c.distanceAtr} ATR)
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {activeReport.breakoutRetestMarkers.length > 0 && (
                  <div className="border border-[#222938] bg-[#0B0E14] px-3.5 py-2.5">
                    <div className="text-[11px] font-semibold text-[#38BDF8]">
                      Latest Breakout, Retest &amp; Sweep Detections
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {activeReport.breakoutRetestMarkers.slice(-6).reverse().map((m) => {
                        const kindLabel =
                          m.kind === 'bounce_confirmed'
                            ? `${m.direction} BOUNCE CONFIRMED`
                            : m.kind === 'retest_confirmed'
                              ? `${m.direction} RETEST CONFIRMED`
                              : m.kind === 'tl_retest_confirmed'
                                ? `${m.direction} TRENDLINE RETEST ✓`
                                : m.kind === 'breakout_confirmed'
                                  ? `${m.direction === 'BUY' ? 'BULLISH BREAKOUT' : 'BEARISH BREAKDOWN'} (Wait Retest)`
                                  : m.kind === 'tl_breakout'
                                    ? `TRENDLINE BREAK (Wait Retest)`
                                    : m.kind === 'false_breakout_sweep'
                                      ? 'FAKEOUT SWEEP FILTERED'
                                      : m.kind === 'approach'
                                        ? m.direction === 'BUY'
                                          ? 'APPROACHING SUPPORT'
                                          : 'APPROACHING RESISTANCE'
                                        : 'RETEST FAILED';
                        return (
                          <span
                            key={m.id}
                            className={`border px-2 py-0.5 font-mono text-[10px] ${
                              m.kind === 'false_breakout_sweep' ||
                              m.kind === 'retest_failed' ||
                              m.kind === 'tl_retest_failed'
                                ? 'border-[#F59E0B]/50 bg-[#F59E0B]/10 text-[#FBBF24]'
                                : m.direction === 'BUY'
                                  ? 'border-[#0ECB81]/50 bg-[#0ECB81]/10 text-[#0ECB81]'
                                  : 'border-[#F6465D]/50 bg-[#F6465D]/10 text-[#F6465D]'
                            }`}
                          >
                            {kindLabel} · {m.sourceLabel} ({fmtTime(m.time)})
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

          {/* Position Sizing Risk % Control (Pro View) */}
          {!isSimple && (
            <div className="flex flex-wrap items-center justify-between gap-2 border border-[#222938] bg-[#0B0E14] px-3.5 py-2 text-xs">
              <div className="flex items-center gap-2 text-[#C9D1D9]">
                <ShieldCheck className="h-3.5 w-3.5 text-[#0ECB81]" />
                <span>Position Size Calculator</span>
                <span className="font-mono text-[11px] text-[#8B949E]">
                  (Paper Equity ${(riskSnapshot?.currentEquity ?? 10000).toLocaleString()})
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[#8B949E]">Risk / Trade:</span>
                {[0.25, 0.5, 1].map((pct) => (
                  <button
                    key={pct}
                    type="button"
                    onClick={() => setRiskPercentChoice(pct)}
                    className={`border px-2 py-0.5 font-mono text-[11px] whitespace-nowrap shrink-0 cursor-pointer ${
                      riskPercentChoice === pct
                        ? 'border-[#38BDF8] bg-[#162032] text-[#38BDF8]'
                        : 'border-[#222938] bg-[#12161F] text-[#8B949E] hover:text-white'
                    }`}
                  >
                    {pct}%
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Alert List for Selected Status Tab */}
          {visibleSmartAlerts.length === 0 ? (
            <div className="border border-[#222938] bg-[#0B0E14] px-4 py-8 text-center text-xs text-[#8B949E]">
              {effectiveAlertTab === 'ACTIVE'
                ? 'No active watches right now. When price approaches a strong Support/Resistance zone or breaks out and waits for a pullback, it will appear here.'
                : effectiveAlertTab === 'TRIGGERED'
                  ? 'No A+ Ready-to-Trade signals right now. Waiting for price to touch Support/Resistance with a clean confirmation candle.'
                  : 'No missed or expired setups recorded.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {visibleSmartAlerts.map((alert) => {
                const symPrecision = getInstrumentMeta(alert.symbol).pricePrecision;
                const pFmt = (v: number) =>
                  Number.isFinite(v) ? v.toFixed(symPrecision) : '—';
                const sizing = computeSetupSizing(alert);
                const tp1ProfitUsd = Number((sizing.riskUsd * alert.riskRewardRatio).toFixed(2));
                const tp2ProfitUsd = Number((sizing.riskUsd * alert.tp2RiskReward).toFixed(2));
                const stageBadge =
                  alert.stage === 'RETEST_CONFIRMED'
                    ? 'border-[#0ECB81]/60 bg-[#0ECB81]/15 text-[#0ECB81]'
                    : alert.stage === 'BREAKOUT_CONFIRMED'
                      ? 'border-[#38BDF8]/60 bg-[#38BDF8]/15 text-[#38BDF8]'
                      : 'border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#FBBF24]';

                return (
                  <div
                    key={alert.id}
                    className="border border-[#222938] bg-[#0B0E14] p-3.5 space-y-2.5 text-xs"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5 font-mono">
                          <span
                            className={`px-1.5 py-0.5 text-[11px] font-bold ${
                              alert.direction === 'BUY'
                                ? 'bg-[#0ECB81]/20 text-[#0ECB81]'
                                : 'bg-[#F6465D]/20 text-[#F6465D]'
                            }`}
                          >
                            {alert.direction}
                          </span>
                          <span className={`border px-1.5 py-0.5 text-[10px] font-semibold ${stageBadge}`}>
                            {isSimple
                              ? alert.status === 'EXPIRED'
                                ? alert.expiryReason?.includes('Missed') ||
                                  alert.confirmationStatusLabel.includes('Missed')
                                  ? 'MISSED (PRICE MOVED)'
                                  : 'EXPIRED'
                                : alert.stage === 'RETEST_CONFIRMED'
                                  ? 'READY TO TRADE'
                                  : alert.stage === 'BREAKOUT_CONFIRMED'
                                    ? 'WAIT FOR PULLBACK'
                                    : 'WATCHING NEAR LEVEL'
                              : alert.stage === 'RETEST_CONFIRMED'
                                ? isReversalOrRejectionKind(alert.setupKind)
                                  ? 'STAGE 3 · ENTRY READY (Confirmed Reaction)'
                                  : 'STAGE 3 · ENTRY READY (Confirmed Hold)'
                                : alert.stage === 'BREAKOUT_CONFIRMED'
                                  ? 'STAGE 2 · BREAKOUT (Wait Retest)'
                                  : 'STAGE 1 · APPROACHING LEVEL'}
                          </span>
                          {isSimple && isStrictAPlusSRSetup(alert) && (
                            <span className="border border-[#0ECB81]/50 bg-[#0ECB81]/10 px-1.5 py-0.5 text-[10px] font-bold text-[#0ECB81]">
                              A+
                            </span>
                          )}
                          {!isSimple && alert.setupKind && (
                            <span className="border border-[#2B3548] bg-[#12161F] px-1.5 py-0.5 text-[10px] text-[#C9D1D9]">
                              {formatSRSetupKindLabel(alert.setupKind)}
                            </span>
                          )}
                          {!isSimple && alert.zoneRole && (
                            <span
                              className={`border px-1 py-0.5 text-[10px] font-bold ${
                                alert.zoneRole === 'major'
                                  ? 'border-[#F59E0B]/50 text-[#F59E0B]'
                                  : 'border-[#6E7681]/50 text-[#8B949E]'
                              }`}
                            >
                              {alert.zoneRole.toUpperCase()}
                            </span>
                          )}
                          <span className="text-[11px] text-[#8B949E]">
                            · {isSimple ? simpleTierWord(alert.levelTier) : `${alert.levelStrength} [${alert.levelTier}]`}
                          </span>
                          {alert.hasTrendlineConfluence && (
                            <span className="text-[11px] text-[#C084FC]">
                              · +Trendline
                            </span>
                          )}
                        </div>
                        <div className="font-semibold text-[#E6EDF3]">
                          {alert.symbol} · {alert.timeframe} — {alert.sourceLabel}
                        </div>
                      </div>

                      <div className="text-right font-mono text-[11px] tabular-nums shrink-0">
                        <div className="text-[#38BDF8]">Score {alert.confluenceScore}/100</div>
                        <div className="text-[#8B949E]">
                          {fmtAlertMs(alert.triggeredAt ?? alert.updatedAt)}
                        </div>
                      </div>
                    </div>

                    {/* Trade Plan Levels & Calculated Position Sizing */}
                    <div className="border border-[#1D2432] bg-[#12161F] px-2.5 py-2 font-mono text-[11px] tabular-nums space-y-1.5">
                      <div className="grid grid-cols-5 gap-2">
                        <div>
                          <div className="text-[10px] text-[#8B949E]">
                            {alert.stage === 'APPROACH' ? 'Level Price' : 'Entry Zone'}
                          </div>
                          <div className="text-[#E6EDF3]">
                            {pFmt(alert.entryZone.lower)}–{pFmt(alert.entryZone.upper)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[10px] text-[#8B949E]">Stop Loss</div>
                          <div className="text-[#F6465D]">{pFmt(alert.stopLoss)}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-[#8B949E]">Target 1</div>
                          <div className="text-[#0ECB81]">{pFmt(alert.tp1)}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-[#8B949E]">Target 2</div>
                          <div className="text-[#0ECB81]">{pFmt(alert.tp2)}</div>
                        </div>
                        <div className="text-right">
                          <div className="text-[10px] text-[#8B949E]">Gross / Net R:R</div>
                          <div className="text-[#38BDF8]">
                            1:{alert.riskRewardRatio.toFixed(2)}
                            {alert.netRiskRewardRatio !== undefined
                              ? ` (${alert.netRiskRewardRatio.toFixed(2)} net)`
                              : ` / ${alert.tp2RiskReward.toFixed(2)}`}
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#1D2432] pt-1 text-[10px] text-[#8B949E]">
                        <span>
                          Risk <strong className="text-[#F6465D]">-${sizing.riskUsd}</strong> → TP1{' '}
                          <strong className="text-[#0ECB81]">+${tp1ProfitUsd}</strong> · TP2{' '}
                          <strong className="text-[#0ECB81]">+${tp2ProfitUsd}</strong> ({sizing.lots} {sizing.unitLabel})
                          {!isSimple && alert.estimatedCostR !== undefined
                            ? ` · Est Cost ${alert.estimatedCostR.toFixed(2)}R`
                            : ''}
                        </span>
                        <span>Entry {pFmt(alert.entryPrice)}</span>
                      </div>
                    </div>

                    {/* Orthogonal Score Breakdown (Pro View) */}
                    {!isSimple && alert.scoreBreakdown && (
                      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 border border-[#1D2432] bg-[#12161F]/70 px-2.5 py-1.5 font-mono text-[10px] text-[#8B949E] tabular-nums">
                        <span className="text-[#C9D1D9] font-semibold">Orthogonal Score:</span>
                        <span>Zone {alert.scoreBreakdown.zoneQuality}</span>
                        <span>HTF {alert.scoreBreakdown.htfConfluence}</span>
                        <span>Struct {alert.scoreBreakdown.structureAlignment}</span>
                        <span>PA {alert.scoreBreakdown.reactionDisplacement}</span>
                        <span>Vol/Liq {alert.scoreBreakdown.volumeLiquidity}</span>
                        <span>Regime {alert.scoreBreakdown.regimeContext}</span>
                        {alert.scoreBreakdown.costPenalty > 0 && (
                          <span className="text-[#F6465D]">Cost -{alert.scoreBreakdown.costPenalty}</span>
                        )}
                        <span className="ml-auto text-[#38BDF8] font-semibold">
                          Net {alert.scoreBreakdown.netTotal}/100
                        </span>
                      </div>
                    )}

                    {/* Visual 1 → 2 → 3 Progress Stepper (Pro View) */}
                    {!isSimple && (() => {
                      const isBounce = isReversalOrRejectionKind(alert.setupKind);
                      const stepIdx =
                        alert.stage === 'RETEST_CONFIRMED'
                          ? 3
                          : alert.stage === 'BREAKOUT_CONFIRMED'
                            ? 2
                            : 1;
                      const steps = isBounce
                        ? ['1. Near Zone', '2. Sweep / Test', '3. Reaction Confirmed']
                        : ['1. Near Level', '2. Breakout', '3. Retest / Hold'];
                      const isMtfAligned =
                        (alert.direction === 'BUY' && alert.mtfTrend === 'bullish') ||
                        (alert.direction === 'SELL' && alert.mtfTrend === 'bearish');
                      const guardrails: string[] = [];
                      if (!isMtfAligned && alert.mtfTrend !== 'consolidation') {
                        guardrails.push(`Caution: Counter-trend setup against ${alert.mtfTrend.toUpperCase()} higher timeframes.`);
                      }
                      if (alert.levelStrength === 'Weak') {
                        guardrails.push(`Moderate ${alert.levelTier}-Tier level — smaller size advised.`);
                      }
                      if ((alert.netRiskRewardRatio ?? alert.riskRewardRatio) < 1.3) {
                        guardrails.push(`Net R:R after costs is tight (1:${(alert.netRiskRewardRatio ?? alert.riskRewardRatio).toFixed(2)}) — manage risk conservatively.`);
                      }

                      return (
                        <>
                          <div className="grid grid-cols-3 gap-1">
                            {steps.map((label, idx) => {
                              const stepNum = idx + 1;
                              const completed = stepNum < stepIdx || (stepNum === 3 && stepIdx === 3);
                              const active = stepNum === stepIdx && stepIdx < 3;
                              return (
                                <div
                                  key={label}
                                  className={`flex items-center gap-1 border px-2 py-1 font-mono text-[10px] ${
                                    completed
                                      ? 'border-[#0ECB81]/50 bg-[#0ECB81]/10 text-[#0ECB81]'
                                      : active
                                        ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                                        : 'border-[#1D2432] bg-[#12161F] text-[#6E7681]'
                                  }`}
                                >
                                  <span>{completed ? '✓' : active ? '●' : '○'}</span>
                                  <span className="truncate">{label}</span>
                                </div>
                              );
                            })}
                          </div>

                          {guardrails.length > 0 && (
                            <div className="border border-[#F59E0B]/40 bg-[#F59E0B]/8 px-2.5 py-1.5 text-[11px] text-[#FBBF24]">
                              {guardrails.join(' ')}
                            </div>
                          )}
                        </>
                      );
                    })()}

                    {/* Obstruction Warning if opposing zone blocks TP1 */}
                    {alert.obstructionWarning && (
                      <div className="flex items-start gap-2 border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1.5 text-[11px] text-[#FBBF24]">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>{alert.obstructionWarning}</span>
                      </div>
                    )}

                    {/* 4-Point Setup Quality Checklist (Pro View) */}
                    {!isSimple && alert.checklist && alert.checklist.length > 0 && (
                      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                        {alert.checklist.map((item) => (
                          <div
                            key={item.label}
                            title={item.detail}
                            className={`flex items-center gap-1.5 border px-2 py-1 text-[10px] ${
                              item.passed
                                ? 'border-[#0ECB81]/40 bg-[#0ECB81]/10 text-[#0ECB81]'
                                : 'border-[#222938] bg-[#12161F] text-[#8B949E]'
                            }`}
                          >
                            {item.passed ? (
                              <CheckCircle2 className="h-3 w-3 shrink-0" />
                            ) : (
                              <Clock className="h-3 w-3 shrink-0 opacity-70" />
                            )}
                            <span className="truncate">{item.label}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {/* Confirmation Status & Context */}
                    {(!isSimple || alert.expiryReason) && (
                      <div className="space-y-1 text-[11px] text-[#8B949E]">
                        {!isSimple && (
                          <div className="flex flex-wrap items-center gap-2 text-[#C9D1D9]">
                            {alert.status === 'TRIGGERED' ? (
                              <CheckCircle2 className="h-3.5 w-3.5 text-[#0ECB81] shrink-0" />
                            ) : alert.status === 'EXPIRED' ? (
                              <XCircle className="h-3.5 w-3.5 text-[#F6465D] shrink-0" />
                            ) : (
                              <Clock className="h-3.5 w-3.5 text-[#F59E0B] shrink-0" />
                            )}
                            <span className="font-medium">{alert.confirmationStatusLabel}</span>
                            <span className="text-[#6E7681]">·</span>
                            <span>{alert.marketStructureContext}</span>
                            <span className="text-[#6E7681]">·</span>
                            <span>MTF {alert.mtfTrend}</span>
                          </div>
                        )}
                        <div className={alert.expiryReason ? 'text-[#FBBF24]' : 'text-[#8B949E]'}>
                          {!isSimple ? alert.confirmationDetails.slice(0, 3).join(' · ') : ''}
                          {alert.expiryReason ? `${!isSimple ? ' · ' : ''}${alert.expiryReason}` : ''}
                        </div>
                      </div>
                    )}

                    {setupFeedback && setupFeedback.id === alert.id && (
                      <div
                        className={`border px-2.5 py-1 text-[11px] ${
                          setupFeedback.ok
                            ? 'border-[#0ECB81]/50 bg-[#0ECB81]/10 text-[#0ECB81]'
                            : 'border-[#F6465D]/50 bg-[#F6465D]/10 text-[#F6465D]'
                        }`}
                      >
                        {setupFeedback.message}
                      </div>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#1D2432] pt-2">
                      <div className="font-mono text-[10px] text-[#6E7681] tabular-nums">
                        {isSimple ? (
                          <>Updated {fmtAlertMs(alert.updatedAt)}</>
                        ) : (
                          <>
                            Detected {fmtAlertMs(alert.detectedAt)}
                            {alert.breakoutTime ? ` · Breakout ${fmtAlertMs(alert.breakoutTime)}` : ''}
                            {alert.retestTime ? ` · Retest ${fmtAlertMs(alert.retestTime)}` : ''}
                          </>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleFocusSmartSetup(alert)}
                          className={`inline-flex items-center gap-1 border px-2 py-0.5 text-[11px] whitespace-nowrap shrink-0 cursor-pointer ${
                            focusedSetup?.id === alert.id
                              ? 'border-[#38BDF8] bg-[#162032] text-[#38BDF8]'
                              : 'border-[#222938] bg-[#12161F] text-[#C9D1D9] hover:border-[#38BDF8] hover:text-white'
                          }`}
                        >
                          <Eye className="h-3 w-3" />
                          <span>{focusedSetup?.id === alert.id ? 'Hide Box' : 'Show Box'}</span>
                        </button>
                        {alert.stage === 'RETEST_CONFIRMED' && alert.status === 'TRIGGERED' && (
                          <button
                            type="button"
                            disabled={executingSetupId === alert.id}
                            onClick={() => void handleExecutePaperSetup(alert)}
                            className="inline-flex items-center gap-1 border border-[#0ECB81]/60 bg-[#0ECB81]/15 px-2.5 py-0.5 text-[11px] font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/25 whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
                          >
                            <Play className="h-3 w-3" />
                            <span>
                              {executingSetupId === alert.id ? 'Sending...' : 'Send to Paper Trade'}
                            </span>
                          </button>
                        )}
                        {(alert.symbol !== symbol || alert.timeframe !== timeframe) && (
                          <button
                            type="button"
                            onClick={() => {
                              selectSymbol(alert.symbol);
                              selectTimeframe(alert.timeframe);
                            }}
                            className="border border-[#222938] bg-[#12161F] px-2 py-0.5 text-[11px] text-[#38BDF8] hover:border-[#38BDF8] whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            Switch Chart
                          </button>
                        )}
                        {alert.status !== 'EXPIRED' && (
                          <button
                            type="button"
                            onClick={() => void expireSmartAlert(alert.id)}
                            className="border border-[#222938] bg-[#12161F] px-2 py-0.5 text-[11px] text-[#8B949E] hover:border-[#F6465D] hover:text-[#F6465D] whitespace-nowrap shrink-0 cursor-pointer"
                          >
                            Expire
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Rejected / Filtered / Arbitrated Setups Log (Pro View Transparency) */}
          {!isSimple && activeReport?.rejectedSetups && activeReport.rejectedSetups.length > 0 && (
            <div className="border border-[#222938] bg-[#0B0E14] px-3.5 py-2.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <Filter className="h-3.5 w-3.5 text-[#F59E0B]" />
                  <span className="font-semibold text-[#E6EDF3]">
                    Filtered / Rejected Candidate Setups ({activeReport.rejectedSetups.length})
                  </span>
                  <span className="text-[11px] text-[#8B949E]">
                    Blocked by Net R:R, execution costs, MTF conflict, regime, or signal arbitration
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowRejectedSetups((v) => !v)}
                  className="border border-[#222938] bg-[#12161F] px-2.5 py-1 text-[11px] text-[#8B949E] hover:border-[#38BDF8] hover:text-white cursor-pointer"
                >
                  {showRejectedSetups ? 'Hide Rejected Log' : 'Inspect Rejection Reasons'}
                </button>
              </div>
              {showRejectedSetups && (
                <div className="max-h-56 overflow-y-auto border-t border-[#1D2432] pt-2 divide-y divide-[#1D2432] font-mono text-[11px] tabular-nums">
                  {activeReport.rejectedSetups.slice(0, 40).map((rej) => (
                    <div key={rej.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-1.5 py-0.5 text-[10px] uppercase text-[#FBBF24]">
                          {rej.category.replace(/_/g, ' ')}
                        </span>
                        <span className={rej.direction === 'BUY' ? 'text-[#0ECB81] font-bold' : 'text-[#F6465D] font-bold'}>
                          {rej.direction}
                        </span>
                        <span className="font-sans text-[#E6EDF3]">
                          {formatSRSetupKindLabel(rej.setupKind)} · {rej.sourceLabel}
                        </span>
                        <span className="text-[#8B949E]">Score {rej.score}</span>
                      </div>
                      <div className="flex items-center gap-3">
                        <span className="font-sans text-[#C9D1D9]">{rej.reason}</span>
                        <span className="text-[#6E7681] shrink-0">{fmtTime(rej.time)}</span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        {/* 24/7 Google Sheet Webhook Sync */}
        <GoogleSheetSyncPanel
          liveStatus={srSheetStatus}
          timezone={timezone}
          isSimple={isSimple}
        />

        {/* Block 4: Cleanly Separated S&R Causal Backtest & Live Forward Ledger */}
        <section className="border border-[#222938] bg-[#12161F] p-4 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#222938] pb-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <Target className="h-4 w-4 text-[#0ECB81]" />
                <div>
                  <h2 className="text-sm font-semibold text-[#E6EDF3]">
                    {historySourceTab === 'chart_replay'
                      ? isSimple
                        ? 'S&R Backtest (100% Causal · Zero Look-Ahead)'
                        : 'S&R-Only Walk-Forward Backtest (100% Causal)'
                      : isSimple
                        ? 'Saved Live Signals (Forward Tracker)'
                        : 'Saved Live Forward Ledger (Real-Time Triggers)'}
                  </h2>
                  <p className="text-[11px] text-[#8B949E]">
                    {historySourceTab === 'chart_replay'
                      ? 'Pure Support & Resistance walk-forward test: every bar only sees levels & trend known up to that candle (no trendlines, no future bias).'
                      : 'Real-time live Stage 3 BUY/SELL signals saved as candles close (completely separate from simulated backtest).'}
                  </p>
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setHistorySourceTab('chart_replay')}
                  className={`px-2.5 py-1 font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                    historySourceTab === 'chart_replay'
                      ? 'bg-[#1C2638] text-[#38BDF8]'
                      : 'text-[#8B949E] hover:text-white'
                  }`}
                >
                  {isSimple
                    ? `S&R Backtest (${backtestHistoryRecords.length})`
                    : `S&R Backtest · Causal (${backtestHistoryRecords.length})`}
                </button>
                <button
                  type="button"
                  onClick={() => setHistorySourceTab('live_ledger')}
                  className={`px-2.5 py-1 font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                    historySourceTab === 'live_ledger'
                      ? 'bg-[#1C2638] text-[#0ECB81]'
                      : 'text-[#8B949E] hover:text-white'
                  }`}
                >
                  {isSimple
                    ? `Live Signals (${srSignalHistory.length})`
                    : `Live Forward Ledger (${srSignalHistory.length})`}
                </button>
              </div>

              {historySourceTab === 'live_ledger' && (
                <>
                  <button
                    type="button"
                    onClick={() => setHistoryAllMarkets((v) => !v)}
                    className={`border px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer ${
                      historyAllMarkets
                        ? 'border-[#38BDF8]/60 bg-[#162032] text-[#38BDF8]'
                        : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                    }`}
                  >
                    {historyAllMarkets ? 'All Markets' : `${symbol} · ${timeframe}`}
                  </button>
                  {!isSimple && srSignalHistory.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void clearSRSignalHistory('all')}
                      className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2.5 py-1 text-xs text-[#8B949E] hover:border-[#F6465D] hover:text-[#F6465D] whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Clear Ledger</span>
                    </button>
                  )}
                </>
              )}
            </div>
          </div>

          {isSimple && activeAccuracyStats.totalSignals > 0 && (
            <div className="border border-[#222938] bg-[#0B0E14] px-3.5 py-2.5 text-xs text-[#C9D1D9]">
              <span className="mr-2 inline-block border border-[#222938] px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-[#38BDF8]">
                {historySourceTab === 'chart_replay' ? 'Causal S&R Backtest' : 'Live Forward'}
              </span>
              {activeAccuracyStats.closedSignals > 0 ? (() => {
                const netAvg = activeAccuracyStats.netAvgRealizedR ?? activeAccuracyStats.avgRealizedR;
                return (
                  <span>
                    Out of <strong className="text-[#E6EDF3]">{activeAccuracyStats.closedSignals}</strong> finished signals,{' '}
                    <strong className="text-[#0ECB81]">{activeAccuracyStats.tp1Wins}</strong> hit Target 1 (
                    <strong className="text-[#0ECB81]">{activeAccuracyStats.winRate.toFixed(1)}% win rate</strong>) · Net avg after costs{' '}
                    <strong className={netAvg >= 0 ? 'text-[#0ECB81]' : 'text-[#F6465D]'}>
                      {netAvg >= 0 ? '+' : ''}
                      {netAvg.toFixed(2)}x risk
                    </strong>
                    {activeAccuracyStats.expiredCount > 0
                      ? ` (includes ${activeAccuracyStats.expiredCount} timed-out exits)`
                      : ''}.
                  </span>
                );
              })() : (
                <span>
                  Tracking {activeAccuracyStats.openSignals} open confirmed signal(s) right now — results update automatically as candles close.
                </span>
              )}
            </div>
          )}

          {/* Small-Sample Provisional Banner */}
          {activeAccuracyStats.provisionalStats && (
            <div className="flex flex-wrap items-center justify-between gap-2 border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-3.5 py-2 text-xs text-[#FBBF24]">
              <span>
                <strong>Provisional Sample (n = {activeAccuracyStats.resolvedSignals ?? activeAccuracyStats.closedSignals} &lt; 30):</strong>{' '}
                Win rate, profit factor, and tier calibration carry wide statistical uncertainty until at least 30 closed trades resolve.
              </span>
              {activeAccuracyStats.winRateCI95 && (
                <span className="font-mono text-[11px] tabular-nums">
                  95% Wilson CI: {activeAccuracyStats.winRateCI95.lower.toFixed(1)}% – {activeAccuracyStats.winRateCI95.upper.toFixed(1)}%
                </span>
              )}
            </div>
          )}

          {/* Accuracy Scorecard KPI Strip */}
          <div className={`grid grid-cols-2 gap-3 font-mono tabular-nums ${isSimple ? 'sm:grid-cols-4' : 'sm:grid-cols-3 lg:grid-cols-5'}`}>
            <div className="border border-[#222938] bg-[#0B0E14] px-3 py-2.5">
              <div className="font-sans text-[11px] text-[#8B949E]">
                {isSimple ? 'Closed Win Rate' : 'Closed Win Rate (TP1+)'}
              </div>
              <div
                className={`mt-1 text-lg font-semibold ${
                  activeAccuracyStats.winRate >= 55
                    ? 'text-[#0ECB81]'
                    : activeAccuracyStats.winRate >= 45
                      ? 'text-[#38BDF8]'
                      : 'text-[#E6EDF3]'
                }`}
              >
                {activeAccuracyStats.closedSignals > 0
                  ? `${activeAccuracyStats.winRate.toFixed(1)}%`
                  : '—'}
              </div>
              <div className="text-[10px] text-[#8B949E]">
                {activeAccuracyStats.tp1Wins} Won TP1 · {activeAccuracyStats.losses} SL
                {!isSimple && activeAccuracyStats.winRateCI95
                  ? ` · CI ${activeAccuracyStats.winRateCI95.lower.toFixed(0)}–${activeAccuracyStats.winRateCI95.upper.toFixed(0)}%`
                  : ''}
                {!isSimple && activeAccuracyStats.tp1ReachRate !== undefined
                  ? ` · TP1 Reach ${activeAccuracyStats.tp1ReachRate.toFixed(1)}% (${activeAccuracyStats.openAfterTp1Count ?? 0} open TP1)`
                  : ''}
              </div>
            </div>

            <div className="border border-[#222938] bg-[#0B0E14] px-3 py-2.5">
              <div className="font-sans text-[11px] text-[#8B949E]">
                {isSimple ? 'Full Target 2 Rate' : 'Full Target Rate (TP2)'}
              </div>
              <div className="mt-1 text-lg font-semibold text-[#38BDF8]">
                {activeAccuracyStats.closedSignals > 0
                  ? `${activeAccuracyStats.tp2HitRate.toFixed(1)}%`
                  : '—'}
              </div>
              <div className="text-[10px] text-[#8B949E]">
                {activeAccuracyStats.tp2Wins} Hit TP2 · {activeAccuracyStats.beAfterTp1Wins}{' '}
                {isSimple ? 'Protected Break-Even' : 'Safe BE'}
              </div>
            </div>

            {(() => {
              const netAvg = activeAccuracyStats.netAvgRealizedR ?? activeAccuracyStats.avgRealizedR;
              const netTotal = activeAccuracyStats.netTotalR ?? 0;
              const avgCost = activeAccuracyStats.avgEstimatedCostR ?? 0;
              const expCi = activeAccuracyStats.netExpectancyCI95;
              return (
                <div className="border border-[#222938] bg-[#0B0E14] px-3 py-2.5">
                  <div className="font-sans text-[11px] text-[#8B949E]">
                    {isSimple ? 'Net Gain per Trade' : 'Net Expectancy (After Cost)'}
                  </div>
                  <div
                    className={`mt-1 text-lg font-semibold ${
                      netAvg > 0
                        ? 'text-[#0ECB81]'
                        : netAvg < 0
                          ? 'text-[#F6465D]'
                          : 'text-[#E6EDF3]'
                    }`}
                  >
                    {activeAccuracyStats.closedSignals > 0
                      ? `${netAvg >= 0 ? '+' : ''}${netAvg.toFixed(2)}${isSimple ? 'x' : 'R'}`
                      : '—'}
                  </div>
                  <div className="text-[10px] text-[#8B949E]">
                    {isSimple
                      ? `Best +${activeAccuracyStats.avgMfeR.toFixed(1)}x · Dip -${activeAccuracyStats.avgMaeR.toFixed(1)}x`
                      : `Net ${netTotal >= 0 ? '+' : ''}${netTotal.toFixed(1)}R · Cost ~${avgCost.toFixed(2)}R${
                          expCi ? ` · 95% CI [${expCi.lower >= 0 ? '+' : ''}${expCi.lower.toFixed(2)}, ${expCi.upper >= 0 ? '+' : ''}${expCi.upper.toFixed(2)}]R` : ''
                        }`}
                  </div>
                </div>
              );
            })()}

            {!isSimple && (() => {
              const netPf = activeAccuracyStats.netProfitFactor ?? activeAccuracyStats.profitFactor;
              return (
                <div className="border border-[#222938] bg-[#0B0E14] px-3 py-2.5">
                  <div className="font-sans text-[11px] text-[#8B949E]">Net PF &amp; Max DD</div>
                  <div className="mt-1 text-lg font-semibold text-[#E6EDF3]">
                    {netPf !== null ? netPf.toFixed(2) : '—'}
                    {activeAccuracyStats.maxDrawdownR !== undefined && (
                      <span className="ml-2 text-xs text-[#F6465D]">
                        -{activeAccuracyStats.maxDrawdownR.toFixed(1)}R DD
                      </span>
                    )}
                  </div>
                  <div className="text-[10px] text-[#8B949E]">
                    {activeAccuracyStats.profitFactor !== null
                      ? `Gross PF ${activeAccuracyStats.profitFactor.toFixed(2)}`
                      : 'Waiting for trades'}
                    {activeAccuracyStats.falseBreakoutRate !== undefined
                      ? ` · Fakeout ${activeAccuracyStats.falseBreakoutRate.toFixed(0)}%`
                      : ''}
                    {activeAccuracyStats.avgBarsToOutcome !== null
                      ? ` · ${activeAccuracyStats.avgBarsToOutcome}b avg`
                      : ''}
                  </div>
                </div>
              );
            })()}

            <div className="border border-[#222938] bg-[#0B0E14] px-3 py-2.5">
              <div className="font-sans text-[11px] text-[#8B949E]">
                {isSimple ? 'Total Signals Checked' : 'Resolved & Open Signals'}
              </div>
              <div className="mt-1 text-lg font-semibold text-[#E6EDF3]">
                {activeAccuracyStats.totalSignals}
                {activeAccuracyStats.provisionalStats && (
                  <span className="ml-1.5 border border-[#F59E0B]/50 px-1 py-0.5 text-[10px] text-[#FBBF24] align-middle">
                    PROVISIONAL
                  </span>
                )}
              </div>
              <div className="text-[10px] text-[#8B949E]">
                {activeAccuracyStats.closedSignals} Closed · {activeAccuracyStats.openSignals} Open
                {!isSimple && activeAccuracyStats.openAfterTp1Count
                  ? ` (${activeAccuracyStats.openAfterTp1Count} @ TP1+)`
                  : ''}
              </div>
            </div>
          </div>

          {/* Empirical Breakdown Tabs & BH-FDR Diagnostics (Pro View) */}
          {!isSimple && activeAccuracyStats.totalSignals > 0 && (() => {
            const renderBreakdownCard = (title: string, rows: SRAccuracyBreakdownRow[], showFdr = false) => (
              <div key={title} className="border border-[#222938] bg-[#0B0E14] p-3 space-y-2">
                <div className="flex items-center justify-between gap-2 text-[11px] font-semibold text-[#C9D1D9]">
                  <span>{title}</span>
                  {showFdr && <span className="font-mono text-[10px] font-normal text-[#8B949E]">Net R · p / BH-FDR q</span>}
                </div>
                {rows.length === 0 ? (
                  <div className="text-[11px] text-[#6E7681]">No closed records yet</div>
                ) : (
                  <div className="space-y-1.5 font-mono text-[11px] tabular-nums">
                    {rows.map((row) => {
                      const netR = row.netAvgR ?? row.avgR;
                      const closedCount = row.resolved ?? (row.wins + row.losses);
                      return (
                        <div key={row.key} className="flex items-center justify-between gap-2">
                          <span className="font-sans text-[#C9D1D9] truncate">{row.label}</span>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-[#8B949E]">
                              {row.wins}W/{row.losses}L
                            </span>
                            <span
                              className={
                                row.winRate >= 55
                                  ? 'text-[#0ECB81]'
                                  : row.losses > row.wins
                                    ? 'text-[#F6465D]'
                                    : 'text-[#38BDF8]'
                              }
                            >
                              {closedCount > 0 ? `${row.winRate.toFixed(0)}%` : 'OPEN'}
                            </span>
                            <span
                              className={`w-14 text-right ${
                                netR > 0 ? 'text-[#0ECB81]' : netR < 0 ? 'text-[#F6465D]' : 'text-[#8B949E]'
                              }`}
                            >
                              {netR >= 0 ? '+' : ''}
                              {netR.toFixed(2)}R
                            </span>
                            {showFdr && row.fdrQValue !== undefined && row.fdrQValue !== null && (
                              <span
                                title={`p=${row.pValue?.toFixed(4) ?? '—'} · BH-FDR q=${row.fdrQValue.toFixed(4)}`}
                                className={`text-[10px] w-14 text-right ${
                                  row.fdrQValue < 0.1 ? 'text-[#0ECB81]' : 'text-[#6E7681]'
                                }`}
                              >
                                q={row.fdrQValue.toFixed(2)}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );

            return (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-[#C9D1D9]">
                    Empirical Accuracy Breakdowns (Cost-Adjusted + Statistical Significance)
                  </div>
                  <div className="flex flex-wrap items-center gap-1 border border-[#222938] bg-[#0B0E14] p-0.5 text-[11px]">
                    {(
                      [
                        ['overview', 'Type · Tier · MTF'],
                        ['regime', 'Market Regimes'],
                        ['session', 'Sessions'],
                        ['freshness', 'Zone Freshness'],
                        ['markets', 'Symbol & Timeframe'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setAccuracyBreakdownTab(id)}
                        className={`px-2 py-0.5 whitespace-nowrap cursor-pointer ${
                          accuracyBreakdownTab === id
                            ? 'bg-[#1C2638] text-[#38BDF8]'
                            : 'text-[#8B949E] hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {accuracyBreakdownTab === 'overview' && (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
                    {renderBreakdownCard('By Signal Setup Type', activeAccuracyStats.bySetupKind, true)}
                    {renderBreakdownCard('By Zone Quality Tier', activeAccuracyStats.byTier, true)}
                    {renderBreakdownCard('By HTF Alignment', activeAccuracyStats.byMtfAlignment)}
                  </div>
                )}

                {accuracyBreakdownTab === 'regime' && (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {renderBreakdownCard('By Market Regime', activeAccuracyStats.byMarketRegime ?? [])}
                    {renderBreakdownCard('By Signal Setup Type', activeAccuracyStats.bySetupKind, true)}
                  </div>
                )}

                {accuracyBreakdownTab === 'session' && (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {renderBreakdownCard('By Trading Session (UTC)', activeAccuracyStats.bySession ?? [])}
                    {renderBreakdownCard('By HTF Alignment', activeAccuracyStats.byMtfAlignment)}
                  </div>
                )}

                {accuracyBreakdownTab === 'freshness' && (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {renderBreakdownCard('By Zone Freshness', activeAccuracyStats.byFreshness ?? [])}
                    {renderBreakdownCard('By Zone Quality Tier', activeAccuracyStats.byTier, true)}
                  </div>
                )}

                {accuracyBreakdownTab === 'markets' && (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {renderBreakdownCard('By Instrument', activeAccuracyStats.bySymbol)}
                    {renderBreakdownCard('By Timeframe', activeAccuracyStats.byTimeframe)}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Purged Walk-Forward Validation & Pre-Holdout Calibration (Pro View) */}
          {!isSimple && historySourceTab === 'chart_replay' && activeReport?.validationSummary && (
            <div className="border border-[#222938] bg-[#0B0E14] p-3.5 space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1D2432] pb-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ShieldCheck className="h-4 w-4 text-[#38BDF8]" />
                  <span className="font-semibold text-[#E6EDF3]">
                    Purged Chronological Validation &amp; Isolated Holdout
                  </span>
                  <span className="border border-[#0ECB81]/40 bg-[#0ECB81]/10 px-1.5 py-0.5 font-mono text-[10px] text-[#0ECB81]">
                    Purge Gap {activeReport.validationSummary.purgeGapBars}b · Holdout Never Tuned
                  </span>
                </div>
                <span className="font-mono text-[11px] text-[#8B949E] tabular-nums">
                  BH-FDR Families Sig: {activeReport.validationSummary.fdrSignificantFamilies}/
                  {activeReport.validationSummary.totalFamiliesTested} · Min OOS {activeReport.validationSummary.minOosTradesRequired} trades
                </span>
              </div>

              {activeReport.validationSummary.overfitWarning && (
                <div className="border border-[#F59E0B]/40 bg-[#F59E0B]/10 px-2.5 py-1.5 text-[11px] text-[#FBBF24]">
                  {activeReport.validationSummary.overfitWarning}
                </div>
              )}

              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4 font-mono tabular-nums">
                {[
                  { label: 'In-Sample (Pre-Purge)', split: activeReport.validationSummary.inSample },
                  { label: 'Out-of-Sample (OOS)', split: activeReport.validationSummary.outOfSample },
                  {
                    label: `Walk-Forward (${activeReport.validationSummary.walkForwardFolds.length} Folds)`,
                    split: activeReport.validationSummary.walkForwardFolds[activeReport.validationSummary.walkForwardFolds.length - 1] ?? activeReport.validationSummary.outOfSample,
                  },
                  { label: 'Final Holdout (Isolated)', split: activeReport.validationSummary.holdout },
                ].map(({ label, split }) => (
                  <div key={label} className="border border-[#1D2432] bg-[#12161F] px-2.5 py-2 space-y-1">
                    <div className="font-sans text-[11px] font-semibold text-[#C9D1D9] flex items-center justify-between gap-1">
                      <span>{label}</span>
                      {!split.passesMinSample && (
                        <span className="font-mono text-[9px] text-[#FBBF24]">n&lt;30</span>
                      )}
                    </div>
                    <div className="flex items-baseline justify-between text-xs">
                      <span className={split.winRate >= 50 ? 'text-[#0ECB81]' : 'text-[#E6EDF3]'}>
                        {split.resolvedSignals > 0 ? `${split.winRate.toFixed(1)}% WR` : '—'}
                      </span>
                      <span className={split.netAvgR >= 0 ? 'text-[#0ECB81]' : 'text-[#F6465D]'}>
                        {split.netAvgR >= 0 ? '+' : ''}{split.netAvgR.toFixed(2)}R net
                      </span>
                    </div>
                    <div className="text-[10px] text-[#8B949E]">
                      {split.resolvedSignals} resolved · PF {split.netProfitFactor !== null ? split.netProfitFactor.toFixed(2) : '—'} · DD -{split.maxDrawdownR.toFixed(1)}R
                      {split.fdrQValue !== null ? ` · q=${split.fdrQValue.toFixed(2)}` : ''}
                    </div>
                  </div>
                ))}
              </div>

              {activeReport.calibration && (
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#1D2432] pt-2 font-mono text-[11px] text-[#8B949E] tabular-nums">
                  <span>
                    Pre-Holdout Tier Calibration ({activeReport.calibration.provisional ? 'Provisional' : 'Calibrated'} · n={activeReport.calibration.resolvedSampleSize}/{activeReport.calibration.minRequiredSampleSize}):
                  </span>
                  <div className="flex flex-wrap items-center gap-3">
                    {activeReport.calibration.tierCalibration.map((tc) => (
                      <span key={tc.tier} className="text-[#C9D1D9]">
                        [{tc.tier}] {tc.resolvedCount > 0 ? `${tc.winRate.toFixed(0)}% (${tc.netAvgR >= 0 ? '+' : ''}${tc.netAvgR.toFixed(2)}R, n=${tc.resolvedCount})` : 'n=0'}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Filter Strip + Clickable Signal Ledger Table */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1 border border-[#222938] bg-[#0B0E14] p-0.5 text-[11px]">
              {(
                [
                  ['ALL', isSimple ? 'All' : 'All Signals'],
                  ['WIN', isSimple ? 'Winners' : 'Winners (TP1+)'],
                  ['TP2', isSimple ? 'Target 2' : 'Full TP2'],
                  ['LOSS', isSimple ? 'Stopped Out' : 'Stopped (SL)'],
                  ['EXPIRED', isSimple ? 'Timed Out' : 'Expired'],
                  ['OPEN', isSimple ? 'Running' : 'Open'],
                ] as const
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  onClick={() => setHistoryOutcomeFilter(code)}
                  className={`px-2 py-0.5 whitespace-nowrap shrink-0 cursor-pointer ${
                    historyOutcomeFilter === code
                      ? 'bg-[#1C2638] text-[#38BDF8]'
                      : 'text-[#8B949E] hover:text-white'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="text-[11px] text-[#8B949E]">
              Click any row to view its Entry, Stop &amp; Targets on the chart
            </span>
          </div>

          {filteredHistoryRecords.length === 0 ? (
            <div className="border border-[#222938] bg-[#0B0E14] px-4 py-6 text-center text-xs text-[#8B949E]">
              No past confirmed signals match the selected filters yet. Every confirmed BUY/SELL signal and its outcome appears here automatically.
            </div>
          ) : (
            <div className="overflow-x-auto border border-[#222938] bg-[#0B0E14]">
              <table className={`w-full border-collapse text-left text-xs ${isSimple ? 'min-w-[640px]' : 'min-w-[820px]'}`}>
                <thead>
                  <tr className="border-b border-[#222938] bg-[#12161F] text-[10px] font-semibold uppercase tracking-wider text-[#8B949E]">
                    <th className="px-3 py-2">{isSimple ? 'Time' : 'Entry Time'}</th>
                    <th className="px-3 py-2">{isSimple ? 'Market & Side' : 'Market · Level'}</th>
                    {!isSimple && <th className="px-3 py-2">Signal Type</th>}
                    <th className="px-3 py-2">{isSimple ? 'Entry · Stop Loss · Targets' : 'Entry / SL / TP1 / TP2'}</th>
                    <th className="px-3 py-2">{isSimple ? 'Result' : 'Outcome & Return'}</th>
                    {!isSimple && <th className="px-3 py-2">Peak Excur. (MFE / MAE)</th>}
                    <th className="px-3 py-2 text-right">{isSimple ? 'Chart' : 'Chart Box'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1D2432] font-mono text-[11px] tabular-nums">
                  {filteredHistoryRecords.slice(0, 30).map((rec) => {
                    const p = getInstrumentMeta(rec.symbol).pricePrecision;
                    const pFmt = (v: number) => (Number.isFinite(v) ? v.toFixed(p) : '—');
                    const isWin =
                      rec.outcome === 'TP1_HIT' ||
                      rec.outcome === 'TP2_HIT' ||
                      rec.outcome === 'BE_AFTER_TP1';
                    const isLoss = rec.outcome === 'SL_HIT';
                    const isFocused = focusedSetup?.id === rec.id;
                    const outcomeText = isSimple
                      ? rec.outcome === 'TP2_HIT'
                        ? '✓ Hit Target 2'
                        : rec.outcome === 'BE_AFTER_TP1'
                          ? '✓ Target 1 + Break-Even'
                          : rec.outcome === 'TP1_HIT'
                            ? '✓ Target 1 · Running'
                            : rec.outcome === 'SL_HIT'
                              ? '× Stop Loss Hit'
                              : rec.outcome === 'EXPIRED'
                                ? '○ Timed Out'
                                : '● Open'
                      : rec.outcome === 'TP2_HIT'
                        ? '✓ TP2 HIT'
                        : rec.outcome === 'BE_AFTER_TP1'
                          ? '✓ TP1 + BE'
                          : rec.outcome === 'TP1_HIT'
                            ? '✓ TP1 · RUNNING'
                            : rec.outcome === 'SL_HIT'
                              ? '× SL HIT'
                              : rec.outcome === 'EXPIRED'
                                ? 'EXPIRED'
                                : '● OPEN';

                    return (
                      <tr
                        key={rec.id}
                        onClick={() => handleFocusHistoryRecord(rec)}
                        className={`cursor-pointer transition-colors ${
                          isFocused ? 'bg-[#162032]' : 'hover:bg-[#12161F]'
                        }`}
                      >
                        <td className="px-3 py-2 text-[#8B949E] whitespace-nowrap">
                          {fmtAlertMs(rec.entryTime)}
                        </td>
                        <td className="px-3 py-2 font-sans text-[#E6EDF3]">
                          <div className="flex items-center gap-1.5 font-medium">
                            {isSimple && (
                              <span
                                className={`font-mono font-bold ${
                                  rec.direction === 'BUY' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                                }`}
                              >
                                {rec.direction}
                              </span>
                            )}
                            <span>
                              {rec.symbol} {rec.timeframe} · {rec.sourceLabel}
                            </span>
                          </div>
                          <div className="font-mono text-[10px] text-[#8B949E]">
                            {isSimple
                              ? `${simpleTierWord(rec.levelTier)}${isStrictAPlusSRRecord(rec) ? ' · A+' : ''}`
                              : `${rec.levelStrength} [${rec.levelTier}] · ${rec.mtfAligned ? 'With Trend' : 'Counter MTF'}${rec.isAPlus ? ' · A+ GRADE' : ''}`}
                          </div>
                        </td>
                        {!isSimple && (
                          <td className="px-3 py-2">
                            <span
                              className={`font-bold ${
                                rec.direction === 'BUY' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                              }`}
                            >
                              {rec.direction}
                            </span>{' '}
                            <span className="font-sans text-[#C9D1D9]">
                              {formatSRSetupKindLabel(rec.setupKind)}
                            </span>
                          </td>
                        )}
                        <td className="px-3 py-2 text-[#C9D1D9] whitespace-nowrap">
                          <span>{pFmt(rec.entryPrice)}</span>
                          <span className="text-[#6E7681]"> / </span>
                          <span className="text-[#F6465D]">{pFmt(rec.stopLoss)}</span>
                          <span className="text-[#6E7681]"> / </span>
                          <span className="text-[#0ECB81]">{pFmt(rec.tp1)}</span>
                          <span className="text-[#6E7681]">–</span>
                          <span className="text-[#38BDF8]">{pFmt(rec.tp2)}</span>
                        </td>
                        <td className="px-3 py-2 whitespace-nowrap">
                          <span
                            className={`font-semibold ${
                              isWin
                                ? 'text-[#0ECB81]'
                                : isLoss
                                  ? 'text-[#F6465D]'
                                  : 'text-[#38BDF8]'
                            }`}
                          >
                            {outcomeText}
                          </span>
                          {(() => {
                            const displayR = rec.netRealizedR ?? rec.realizedR;
                            if (displayR === null) return null;
                            return (
                              <span
                                className={`ml-1.5 ${
                                  displayR >= 0 ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                                }`}
                                title={
                                  rec.realizedR !== null && rec.netRealizedR !== undefined && rec.netRealizedR !== null
                                    ? `Gross ${rec.realizedR >= 0 ? '+' : ''}${rec.realizedR.toFixed(2)}R · Est. Cost ${(rec.estimatedCostR ?? 0).toFixed(2)}R`
                                    : undefined
                                }
                              >
                                ({displayR >= 0 ? '+' : ''}
                                {displayR.toFixed(2)}
                                {isSimple ? 'x' : 'R'})
                              </span>
                            );
                          })()}
                        </td>
                        {!isSimple && (
                          <td className="px-3 py-2 text-[#8B949E] whitespace-nowrap">
                            <span className="text-[#0ECB81]">+{rec.maxFavorableR.toFixed(2)}R</span>
                            <span> / </span>
                            <span className="text-[#F6465D]">-{rec.maxAdverseR.toFixed(2)}R</span>
                            {rec.barsToOutcome ? ` · ${rec.barsToOutcome}b` : ''}
                          </td>
                        )}
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleFocusHistoryRecord(rec);
                            }}
                            className={`border px-2 py-0.5 text-[10px] whitespace-nowrap shrink-0 cursor-pointer ${
                              isFocused
                                ? 'border-[#38BDF8] bg-[#162032] text-[#38BDF8]'
                                : 'border-[#222938] bg-[#12161F] text-[#C9D1D9] hover:border-[#38BDF8]'
                            }`}
                          >
                            {isFocused ? 'Active' : isSimple ? 'Show Box' : 'Plot Box'}
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {isSimple && (
          <div className="flex flex-wrap items-center justify-between gap-2 border border-[#222938] bg-[#12161F] px-4 py-2.5 text-xs text-[#8B949E]">
            <span>
              Easy Mode active — showing Decision Card, Clean Chart, Live Ready Signals + Google Sheet, and Results.
            </span>
            <button
              type="button"
              onClick={() => setViewMode('pro')}
              className="border border-[#222938] bg-[#0B0E14] px-2.5 py-1 text-[#38BDF8] hover:border-[#38BDF8] cursor-pointer"
            >
              Switch to Pro View (Full Matrix, MTF &amp; Rules)
            </button>
          </div>
        )}

        {/* Multi-Timeframe S&R Alignment Strip (Pro View) */}
        {!isSimple && activeReport && (
          <section className="border border-[#222938] bg-[#12161F] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[#E6EDF3]">
                Multi-Timeframe S&amp;R Alignment
              </h2>
              <span className="text-xs text-[#8B949E]">
                Nearest Support &amp; Resistance across intraday and swing timeframes
              </span>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              {activeReport.mtfLanes.map((lane) => (
                <button
                  key={lane.timeframe}
                  type="button"
                  onClick={() => selectTimeframe(lane.timeframe)}
                  className={`border px-3.5 py-2.5 text-left transition-colors cursor-pointer ${
                    timeframe === lane.timeframe
                      ? 'border-[#38BDF8]/60 bg-[#162032]'
                      : 'border-[#222938] bg-[#0B0E14] hover:border-[#38BDF8]/40'
                  }`}
                >
                  <div className="flex items-center justify-between font-mono text-xs">
                    <span className="font-semibold text-[#E6EDF3]">{lane.timeframe}</span>
                    <span
                      className={
                        lane.trend === 'bullish'
                          ? 'text-[#0ECB81]'
                          : lane.trend === 'bearish'
                            ? 'text-[#F6465D]'
                            : 'text-[#F59E0B]'
                      }
                    >
                      {lane.trend === 'bullish'
                        ? 'Bullish'
                        : lane.trend === 'bearish'
                          ? 'Bearish'
                          : 'Ranging'}
                    </span>
                  </div>
                  <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[11px] tabular-nums">
                    <div>
                      <div className="text-[#8B949E]">Support</div>
                      <div className="text-[#0ECB81] font-semibold">
                        {fmtPrice(lane.nearestSupport)}
                      </div>
                    </div>
                    <div className="text-right">
                      <div className="text-[#8B949E]">Resistance</div>
                      <div className="text-[#F6465D] font-semibold">
                        {fmtPrice(lane.nearestResistance)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-1.5 font-mono text-[10px] text-[#8B949E] tabular-nums">
                    {lane.gapPercent !== null ? `Channel Width ${lane.gapPercent}%` : 'Loading lane'}
                  </div>
                </button>
              ))}
            </div>
          </section>
        )}

        {/* Confluence Level Matrix & Institutional Breakdown (Pro View) */}
        {!isSimple && activeReport && (
          <section className="border border-[#222938] bg-[#12161F] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#222938] pb-3">
              <div className="flex flex-wrap items-center gap-1 rounded border border-[#222938] bg-[#0B0E14] p-0.5">
                {(isSimple
                  ? ([
                      ['all', `All Levels (${activeReport.zones.length})`],
                      ['top_tier', `Best Levels (${topTierCount})`],
                      ['support', 'Support (Floors)'],
                      ['resistance', 'Resistance (Ceilings)'],
                      ['flips', `Flipped Levels (${flipCount})`],
                    ] as const)
                  : ([
                      ['all', `All Levels (${activeReport.zones.length})`],
                      ['top_tier', `S/A Tier (${topTierCount})`],
                      ['support', 'Support'],
                      ['resistance', 'Resistance'],
                      ['flips', `S&R Flips (${flipCount})`],
                      ['htf', 'HTF Confluence'],
                      ['dynamic_vp', 'Volume Profile & AVWAP'],
                      ['fib_sessions', 'Fib GP & Sessions'],
                      ['pivots_round', 'Pivots & Round Numbers'],
                    ] as const)
                ).map(([tabId, label]) => (
                  <button
                    key={tabId}
                    type="button"
                    onClick={() => setMatrixTab(tabId)}
                    className={`rounded px-2.5 py-1 text-xs font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                      matrixTab === tabId
                        ? 'bg-[#1C2638] text-[#38BDF8]'
                        : 'text-[#8B949E] hover:text-[#E6EDF3]'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {isSimple && (
                  <button
                    type="button"
                    onClick={() => {
                      setViewMode('pro');
                      setMatrixTab('dynamic_vp');
                    }}
                    className="border border-[#222938] bg-[#0B0E14] px-2.5 py-1.5 text-xs text-[#8B949E] hover:border-[#38BDF8] hover:text-[#38BDF8] whitespace-nowrap cursor-pointer"
                  >
                    Pro Tools (Volume Profile · Fib · Pivots)
                  </button>
                )}

                {!isSimple &&
                  matrixTab !== 'dynamic_vp' &&
                  matrixTab !== 'pivots_round' &&
                  matrixTab !== 'fib_sessions' && (
                    <div className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] p-0.5 text-[11px]">
                      {(
                        [
                          ['all', 'All Roles'],
                          ['major', 'Major'],
                          ['minor', 'Minor'],
                        ] as const
                      ).map(([roleKey, roleLabel]) => (
                        <button
                          key={roleKey}
                          type="button"
                          onClick={() => setZoneRoleFilter(roleKey)}
                          className={`px-2 py-1 font-medium whitespace-nowrap cursor-pointer ${
                            zoneRoleFilter === roleKey
                              ? 'bg-[#1C2638] text-[#F59E0B]'
                              : 'text-[#8B949E] hover:text-white'
                          }`}
                        >
                          {roleLabel}
                        </button>
                      ))}
                    </div>
                  )}

                {matrixTab !== 'dynamic_vp' &&
                  matrixTab !== 'pivots_round' &&
                  matrixTab !== 'fib_sessions' && (
                    <div className="relative w-full sm:w-64">
                      <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8B949E]" />
                      <input
                        type="text"
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        placeholder={isSimple ? 'Search level or price...' : 'Filter confluence, tier, reaction...'}
                        className="w-full border border-[#222938] bg-[#0B0E14] pl-8 pr-3 py-1.5 text-xs text-[#E6EDF3] placeholder-[#6E7681] outline-none focus:border-[#38BDF8]"
                      />
                    </div>
                  )}
              </div>
            </div>

            {matrixTab === 'dynamic_vp' ? (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Dynamic VWAP, Anchored VWAPs & Moving Averages */}
                <div className="border border-[#222938] bg-[#0B0E14]">
                  <div className="flex items-center justify-between border-b border-[#222938] px-3.5 py-2.5 text-xs font-semibold text-[#E6EDF3]">
                    <span>Dynamic Support &amp; Resistance (VWAP · Swing AVWAPs · EMAs)</span>
                    <span className="font-normal text-[10px] text-[#8B949E]">Click row to project on chart</span>
                  </div>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#222938] text-[11px] text-[#8B949E]">
                        <tr>
                          <th className="px-3.5 py-2">Indicator</th>
                          <th className="px-3.5 py-2 text-right">Current Level</th>
                          <th className="px-3.5 py-2">Live Role</th>
                          <th className="px-3.5 py-2 text-right">Distance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D2432] font-mono tabular-nums">
                        {activeReport.dynamicSummaries.map((item) => {
                          const guideColor =
                            item.role === 'support'
                              ? '#0ECB81'
                              : item.role === 'resistance'
                                ? '#F6465D'
                                : '#38BDF8';
                          const activeGuide = focusedGuide?.label === item.label;
                          return (
                            <tr
                              key={item.id}
                              onClick={() => handleFocusGuide(item.value, item.label, guideColor)}
                              className={`cursor-pointer ${
                                activeGuide ? 'bg-[#162032]' : 'hover:bg-[#161B26]'
                              }`}
                            >
                              <td className="px-3.5 py-2.5 font-sans font-medium text-[#E6EDF3]">
                                {item.label}
                              </td>
                              <td className="px-3.5 py-2.5 text-right text-[#E6EDF3]">
                                {fmtPrice(item.value)}
                              </td>
                              <td
                                className={`px-3.5 py-2.5 font-sans font-medium ${
                                  item.role === 'support'
                                    ? 'text-[#0ECB81]'
                                    : item.role === 'resistance'
                                      ? 'text-[#F6465D]'
                                      : 'text-[#F59E0B]'
                                }`}
                              >
                                {item.role === 'support'
                                  ? 'Dynamic Support'
                                  : item.role === 'resistance'
                                    ? 'Dynamic Resistance'
                                    : 'Testing Equilibrium'}
                              </td>
                              <td className="px-3.5 py-2.5 text-right text-[#8B949E]">
                                {item.distancePercent.toFixed(2)}% ({item.distanceAtr} ATR)
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Volume Profile Key Nodes & Naked POCs */}
                <div className="border border-[#222938] bg-[#0B0E14]">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222938] px-3.5 py-2.5 text-xs font-semibold text-[#E6EDF3]">
                    <span>
                      Volume Profile Nodes (POC ·{' '}
                      {timeframe === '1D' ? 'Prior Week VA' : 'Prior Day VA'} · Naked POCs)
                    </span>
                    <span className="font-mono text-[10px] font-normal text-[#8B949E]">
                      Source:{' '}
                      <strong className="text-[#38BDF8]">
                        {activeReport.volumeProfile.volumeQuality === 'synthetic_range'
                          ? 'Synthetic Range Proxy (No Real Vol)'
                          : activeReport.volumeProfile.volumeSource === 'exchange'
                            ? 'Real Exchange Vol'
                            : 'Est. Tick/Range Vol'}
                      </strong>
                    </span>
                  </div>
                  <div className="p-3.5 space-y-3 text-xs">
                    <div className="grid grid-cols-3 gap-3 font-mono tabular-nums">
                      <button
                        type="button"
                        onClick={() =>
                          handleFocusGuide(activeReport.volumeProfile.vah, 'VP VAH', '#38BDF8')
                        }
                        className={`border px-2.5 py-1.5 text-left cursor-pointer ${
                          focusedGuide?.label === 'VP VAH'
                            ? 'border-[#38BDF8] bg-[#162032]'
                            : 'border-[#222938] hover:border-[#38BDF8]/50'
                        }`}
                      >
                        <div className="text-[11px] text-[#8B949E]">Value Area High</div>
                        <div className="mt-0.5 text-sm font-semibold text-[#38BDF8]">
                          {fmtPrice(activeReport.volumeProfile.vah)}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleFocusGuide(activeReport.volumeProfile.poc, 'VP POC', '#F59E0B')
                        }
                        className={`border px-2.5 py-1.5 text-left cursor-pointer ${
                          focusedGuide?.label === 'VP POC'
                            ? 'border-[#F59E0B] bg-[#162032]'
                            : 'border-[#222938] hover:border-[#F59E0B]/50'
                        }`}
                      >
                        <div className="text-[11px] text-[#8B949E]">Point of Control</div>
                        <div className="mt-0.5 text-sm font-semibold text-[#F59E0B]">
                          {fmtPrice(activeReport.volumeProfile.poc)}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          handleFocusGuide(activeReport.volumeProfile.val, 'VP VAL', '#38BDF8')
                        }
                        className={`border px-2.5 py-1.5 text-left cursor-pointer ${
                          focusedGuide?.label === 'VP VAL'
                            ? 'border-[#38BDF8] bg-[#162032]'
                            : 'border-[#222938] hover:border-[#38BDF8]/50'
                        }`}
                      >
                        <div className="text-[11px] text-[#8B949E]">Value Area Low</div>
                        <div className="mt-0.5 text-sm font-semibold text-[#38BDF8]">
                          {fmtPrice(activeReport.volumeProfile.val)}
                        </div>
                      </button>
                    </div>

                    <div className="border-t border-[#1D2432] pt-2.5">
                      <div className="text-[11px] text-[#8B949E]">
                        {timeframe === '1D'
                          ? 'Prior Week Value Area (pW-POC / pW-VAH / pW-VAL)'
                          : 'Prior Day Value Area (pPOC / pVAH / pVAL)'}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-xs text-[#C084FC] tabular-nums">
                        {activeReport.volumeProfile.priorDayPoc ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                handleFocusGuide(
                                  activeReport.volumeProfile.priorDayPoc,
                                  timeframe === '1D' ? 'Prior Week POC' : 'Prior Day POC',
                                  '#C084FC'
                                )
                              }
                              className="border border-[#C084FC]/40 px-2 py-0.5 hover:bg-[#C084FC]/10 cursor-pointer"
                            >
                              {timeframe === '1D' ? 'pW-POC' : 'pPOC'}{' '}
                              {fmtPrice(activeReport.volumeProfile.priorDayPoc)}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleFocusGuide(
                                  activeReport.volumeProfile.priorDayVah,
                                  timeframe === '1D' ? 'Prior Week VAH' : 'Prior Day VAH',
                                  '#C084FC'
                                )
                              }
                              className="border border-[#C084FC]/30 px-2 py-0.5 hover:bg-[#C084FC]/10 cursor-pointer"
                            >
                              {timeframe === '1D' ? 'pW-VAH' : 'pVAH'}{' '}
                              {fmtPrice(activeReport.volumeProfile.priorDayVah)}
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                handleFocusGuide(
                                  activeReport.volumeProfile.priorDayVal,
                                  timeframe === '1D' ? 'Prior Week VAL' : 'Prior Day VAL',
                                  '#C084FC'
                                )
                              }
                              className="border border-[#C084FC]/30 px-2 py-0.5 hover:bg-[#C084FC]/10 cursor-pointer"
                            >
                              {timeframe === '1D' ? 'pW-VAL' : 'pVAL'}{' '}
                              {fmtPrice(activeReport.volumeProfile.priorDayVal)}
                            </button>
                          </>
                        ) : (
                          <span className="text-[#8B949E]">
                            Needs 2+ completed sessions or weeks of candle history
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="border-t border-[#1D2432] pt-2.5">
                      <div className="text-[11px] text-[#8B949E]">
                        Naked POCs (Untested Institutional Magnets · click to plot)
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-xs text-[#FBBF24] tabular-nums">
                        {activeReport.volumeProfile.nakedPocs.length > 0 ? (
                          activeReport.volumeProfile.nakedPocs.map((v, i) => (
                            <button
                              key={`${v}-${i}`}
                              type="button"
                              onClick={() =>
                                handleFocusGuide(v, `nPOC ${fmtPrice(v)}`, '#FBBF24')
                              }
                              className="border border-[#FBBF24]/40 px-2 py-0.5 hover:bg-[#FBBF24]/10 cursor-pointer"
                            >
                              {fmtPrice(v)}
                            </button>
                          ))
                        ) : (
                          <span className="text-[#8B949E]">
                            {timeframe === '1D'
                              ? 'All recent weekly POCs have been mitigated'
                              : 'All recent daily POCs have been mitigated'}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="border-t border-[#1D2432] pt-2.5 grid grid-cols-2 gap-3">
                      <div>
                        <div className="text-[11px] text-[#8B949E]">High-Volume Nodes (HVN)</div>
                        <div className="mt-1 font-mono text-xs text-[#0ECB81] tabular-nums">
                          {activeReport.volumeProfile.hvnLevels.length > 0
                            ? activeReport.volumeProfile.hvnLevels.map((v) => fmtPrice(v)).join(' · ')
                            : 'None beyond POC'}
                        </div>
                      </div>
                      <div>
                        <div className="text-[11px] text-[#8B949E]">Low-Volume Nodes (LVN)</div>
                        <div className="mt-1 font-mono text-xs text-[#F6465D] tabular-nums">
                          {activeReport.volumeProfile.lvnLevels.length > 0
                            ? activeReport.volumeProfile.lvnLevels.map((v) => fmtPrice(v)).join(' · ')
                            : 'Uniform profile'}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            ) : matrixTab === 'fib_sessions' ? (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Dealing Range & Fibonacci Golden Pocket */}
                <div className="border border-[#222938] bg-[#0B0E14]">
                  <div className="border-b border-[#222938] px-3.5 py-2.5 text-xs font-semibold text-[#E6EDF3]">
                    Dealing Range, Golden Pocket (0.618–0.65) &amp; OTE Confluence
                  </div>
                  <div className="max-h-[360px] overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 border-b border-[#222938] bg-[#0B0E14] text-[11px] text-[#8B949E]">
                        <tr>
                          <th className="px-3.5 py-2">Fib Level</th>
                          <th className="px-3.5 py-2">Role</th>
                          <th className="px-3.5 py-2 text-right">Price</th>
                          <th className="px-3.5 py-2 text-right">Distance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D2432] font-mono tabular-nums">
                        {activeReport.fibLevels.map((fib) => {
                          const label = `Fib ${fib.label}`;
                          const color =
                            fib.isGoldenPocket
                              ? '#F59E0B'
                              : fib.role === 'support'
                                ? '#0ECB81'
                                : fib.role === 'resistance'
                                  ? '#F6465D'
                                  : '#38BDF8';
                          return (
                            <tr
                              key={fib.ratio}
                              onClick={() => handleFocusGuide(fib.price, label, color)}
                              className={`cursor-pointer ${
                                focusedGuide?.label === label ? 'bg-[#162032]' : 'hover:bg-[#161B26]'
                              }`}
                            >
                              <td className="px-3.5 py-2 font-sans font-medium text-[#E6EDF3]">
                                {fib.label}
                                {fib.isGoldenPocket && (
                                  <span className="ml-1.5 text-[10px] text-[#F59E0B]">GP</span>
                                )}
                                {fib.isOte && (
                                  <span className="ml-1.5 text-[10px] text-[#38BDF8]">OTE</span>
                                )}
                              </td>
                              <td
                                className={`px-3.5 py-2 font-sans ${
                                  fib.role === 'support'
                                    ? 'text-[#0ECB81]'
                                    : fib.role === 'resistance'
                                      ? 'text-[#F6465D]'
                                      : 'text-[#F59E0B]'
                                }`}
                              >
                                {fib.role === 'support'
                                  ? 'Support'
                                  : fib.role === 'resistance'
                                    ? 'Resistance'
                                    : 'Equilibrium'}
                              </td>
                              <td className="px-3.5 py-2 text-right text-[#E6EDF3]">
                                {fmtPrice(fib.price)}
                              </td>
                              <td className="px-3.5 py-2 text-right text-[#8B949E]">
                                {fib.distancePercent.toFixed(2)}%
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Asian / London / NY Session Highs & Lows */}
                <div className="border border-[#222938] bg-[#0B0E14]">
                  <div className="border-b border-[#222938] px-3.5 py-2.5 text-xs font-semibold text-[#E6EDF3]">
                    Killzone &amp; Session Liquidity Highs / Lows
                  </div>
                  <div className="max-h-[360px] overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 border-b border-[#222938] bg-[#0B0E14] text-[11px] text-[#8B949E]">
                        <tr>
                          <th className="px-3.5 py-2">Session Level</th>
                          <th className="px-3.5 py-2">Role</th>
                          <th className="px-3.5 py-2">Liquidity</th>
                          <th className="px-3.5 py-2 text-right">Price</th>
                          <th className="px-3.5 py-2 text-right">Distance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D2432] font-mono tabular-nums">
                        {activeReport.sessionLevels.length === 0 ? (
                          <tr>
                            <td colSpan={5} className="px-3.5 py-4 text-center font-sans text-[#8B949E]">
                              Session ranges available on intraday timeframes
                            </td>
                          </tr>
                        ) : (
                          activeReport.sessionLevels.map((sl) => (
                            <tr
                              key={sl.id}
                              onClick={() =>
                                handleFocusGuide(
                                  sl.price,
                                  sl.label,
                                  sl.kind === 'support' ? '#0ECB81' : '#F6465D'
                                )
                              }
                              className={`cursor-pointer ${
                                focusedGuide?.label === sl.label ? 'bg-[#162032]' : 'hover:bg-[#161B26]'
                              }`}
                            >
                              <td className="px-3.5 py-2 font-sans font-medium text-[#E6EDF3]">
                                {sl.label}
                              </td>
                              <td
                                className={`px-3.5 py-2 font-sans ${
                                  sl.kind === 'support' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                                }`}
                              >
                                {sl.kind === 'support' ? 'Support' : 'Resistance'}
                              </td>
                              <td className="px-3.5 py-2 font-sans text-[#8B949E]">
                                {sl.swept ? 'Swept' : 'Resting'}
                              </td>
                              <td className="px-3.5 py-2 text-right text-[#E6EDF3]">
                                {fmtPrice(sl.price)}
                              </td>
                              <td className="px-3.5 py-2 text-right text-[#8B949E]">
                                {sl.distancePercent.toFixed(2)}%
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            ) : matrixTab === 'pivots_round' ? (
              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                {/* Institutional Pivots & Session Anchors */}
                <div className="border border-[#222938] bg-[#0B0E14]">
                  <div className="border-b border-[#222938] px-3.5 py-2.5 text-xs font-semibold text-[#E6EDF3]">
                    Classic, Camarilla &amp; Institutional Anchors
                  </div>
                  <div className="max-h-[360px] overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 border-b border-[#222938] bg-[#0B0E14] text-[11px] text-[#8B949E]">
                        <tr>
                          <th className="px-3.5 py-2">Level</th>
                          <th className="px-3.5 py-2">Model</th>
                          <th className="px-3.5 py-2 text-right">Price</th>
                          <th className="px-3.5 py-2 text-right">Distance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D2432] font-mono tabular-nums">
                        {activeReport.pivots.map((piv) => (
                          <tr
                            key={piv.id}
                            onClick={() =>
                              handleFocusGuide(
                                piv.price,
                                `${piv.label} (${piv.family})`,
                                piv.role === 'support'
                                  ? '#0ECB81'
                                  : piv.role === 'resistance'
                                    ? '#F6465D'
                                    : '#F59E0B'
                              )
                            }
                            className={`cursor-pointer ${
                              focusedGuide?.label === `${piv.label} (${piv.family})`
                                ? 'bg-[#162032]'
                                : 'hover:bg-[#161B26]'
                            }`}
                          >
                            <td
                              className={`px-3.5 py-2 font-sans font-medium ${
                                piv.role === 'support'
                                  ? 'text-[#0ECB81]'
                                  : piv.role === 'resistance'
                                    ? 'text-[#F6465D]'
                                    : 'text-[#F59E0B]'
                              }`}
                            >
                              {piv.label}
                            </td>
                            <td className="px-3.5 py-2 font-sans text-[#8B949E]">{piv.family}</td>
                            <td className="px-3.5 py-2 text-right text-[#E6EDF3]">
                              {fmtPrice(piv.price)}
                            </td>
                            <td className="px-3.5 py-2 text-right text-[#8B949E]">
                              {piv.distancePercent.toFixed(2)}%
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Psychological Round Numbers */}
                <div className="border border-[#222938] bg-[#0B0E14]">
                  <div className="border-b border-[#222938] px-3.5 py-2.5 text-xs font-semibold text-[#E6EDF3]">
                    Psychological Round Numbers
                  </div>
                  <div className="max-h-[360px] overflow-y-auto">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 border-b border-[#222938] bg-[#0B0E14] text-[11px] text-[#8B949E]">
                        <tr>
                          <th className="px-3.5 py-2">Round Level</th>
                          <th className="px-3.5 py-2">Role</th>
                          <th className="px-3.5 py-2 text-right">Historical Tests</th>
                          <th className="px-3.5 py-2 text-right">Distance</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#1D2432] font-mono tabular-nums">
                        {activeReport.roundNumbers.map((rn) => (
                          <tr
                            key={rn.price}
                            onClick={() =>
                              handleFocusGuide(
                                rn.price,
                                `Round ${rn.label}`,
                                rn.kind === 'support' ? '#0ECB81' : '#F6465D'
                              )
                            }
                            className={`cursor-pointer ${
                              focusedGuide?.label === `Round ${rn.label}`
                                ? 'bg-[#162032]'
                                : 'hover:bg-[#161B26]'
                            }`}
                          >
                            <td className="px-3.5 py-2 font-semibold text-[#E6EDF3]">{rn.label}</td>
                            <td
                              className={`px-3.5 py-2 font-sans ${
                                rn.kind === 'support' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                              }`}
                            >
                              {rn.kind === 'support' ? 'Support' : 'Resistance'}
                            </td>
                            <td className="px-3.5 py-2 text-right text-[#C9D1D9]">{rn.touches}</td>
                            <td className="px-3.5 py-2 text-right text-[#8B949E]">
                              {rn.distancePercent.toFixed(2)}%
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            ) : filteredZones.length === 0 ? (
              <div className="border border-[#222938] bg-[#0B0E14] p-6 text-center text-xs text-[#8B949E]">
                No Support &amp; Resistance zones match the current filter.
              </div>
            ) : (
              <div className="max-h-[430px] overflow-auto border border-[#222938] bg-[#0B0E14]">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 z-10 border-b border-[#222938] bg-[#0B0E14] text-[11px] text-[#8B949E]">
                    <tr>
                      <th className="px-3 py-2.5">{isSimple ? 'Strength & Side' : 'Tier / Type'}</th>
                      <th className="px-3 py-2.5">
                        {isSimple ? 'Price Zone & Fail' : 'Proximal – Distal / Inv'}
                      </th>
                      <th className="px-3 py-2.5">
                        {isSimple ? 'Why This Level Matters' : 'Confluence & Freshness'}
                      </th>
                      <th className="px-3 py-2.5 text-right">
                        {isSimple ? 'Hold Rate' : 'Hold% / Avg Bounce'}
                      </th>
                      <th className="px-3 py-2.5 text-right">
                        {isSimple ? 'Tests / Bounces' : 'Tests / Rej / Swp'}
                      </th>
                      <th className="px-3 py-2.5 text-right">Distance</th>
                      <th className="px-3 py-2.5">
                        {isSimple ? 'Current Status' : 'Status & Last Reaction'}
                      </th>
                      <th className="px-3 py-2.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1D2432] font-mono text-[11px] tabular-nums">
                    {filteredZones.map((zone) => {
                      const selected = zone.id === selectedZoneId;
                      const armed = armedAlertIds.has(zone.id);
                      return (
                        <tr
                          key={zone.id}
                          onClick={() => handleFocusZone(zone)}
                          className={`cursor-pointer transition-colors ${
                            selected ? 'bg-[#162032]' : 'hover:bg-[#161B26]'
                          }`}
                        >
                          <td className="px-3 py-2 whitespace-nowrap font-sans font-semibold">
                            <span className={`mr-1.5 inline-block border px-1 py-0.5 font-mono text-[10px] ${tierColor(zone.tier)}`}>
                              {isSimple ? simpleTierWord(zone.tier) : zone.tier}
                            </span>
                            {!isSimple && zone.zoneRole && (
                              <span
                                className={`mr-1.5 inline-block border px-1 py-0.5 font-mono text-[9px] font-bold ${
                                  zone.zoneRole === 'major'
                                    ? 'border-[#F59E0B]/50 text-[#F59E0B]'
                                    : 'border-[#6E7681]/50 text-[#8B949E]'
                                }`}
                              >
                                {zone.zoneRole.toUpperCase()}
                              </span>
                            )}
                            <span
                              className={
                                zone.kind === 'support' ? 'text-[#0ECB81]' : 'text-[#F6465D]'
                              }
                            >
                              {zone.kind === 'support' ? 'Support' : 'Resistance'}
                            </span>
                            {zone.isFlip && (
                              <span className="ml-1.5 text-[10px] text-[#F59E0B]">
                                · {isSimple
                                  ? zone.flipDirection === 'R_TO_S'
                                    ? 'Ceiling→Floor'
                                    : 'Floor→Ceiling'
                                  : zone.flipDirection === 'R_TO_S'
                                    ? 'R→S'
                                    : 'S→R'}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 whitespace-nowrap">
                            <div className="font-semibold text-[#E6EDF3]">
                              {fmtPrice(zone.proximal)} – {fmtPrice(zone.distal)}
                            </div>
                            <div className="text-[10px] text-[#8B949E]">
                              {isSimple ? 'Fail' : 'Inv'} {fmtPrice(zone.invalidationPrice)}
                            </div>
                          </td>
                          <td className="px-3 py-2 font-sans">
                            <div className="flex items-center gap-1.5 text-xs font-medium text-[#E6EDF3]">
                              <span>{zone.label}</span>
                              <span className={`font-mono text-[10px] ${freshnessColor(zone.freshness)}`}>
                                · {zone.freshness}
                              </span>
                            </div>
                            <div className="mt-0.5 text-[11px] text-[#8B949E]">
                              {zone.confluenceSources.join(' · ')} ({zone.timeframes.join(', ')})
                              {!isSimple && zone.relativeVolumeRatio
                                ? ` · ${zone.relativeVolumeRatio.toFixed(1)}x vol`
                                : ''}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <div className="font-semibold text-[#38BDF8]">
                              {isSimple ? `${zone.holdRatePercent}%` : `${zone.holdRatePercent}% (${zone.strengthScore})`}
                            </div>
                            <div className="text-[10px] text-[#8B949E]">
                              {isSimple
                                ? `+${zone.avgReactionAtr}x avg move`
                                : `+${zone.avgReactionAtr} ATR avg`}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right text-[#C9D1D9] whitespace-nowrap">
                            {isSimple ? (
                              <>
                                {zone.touches} / <span className="text-[#0ECB81]">{zone.rejections}</span>
                              </>
                            ) : (
                              <>
                                {zone.touches} / <span className="text-[#0ECB81]">{zone.rejections}</span> /{' '}
                                <span className="text-[#38BDF8]">{zone.sweeps}</span>
                                {zone.touchMethodSummary && (
                                  <div className="text-[10px] text-[#8B949E]">
                                    {zone.touchMethodSummary.wickTouches}W/{zone.touchMethodSummary.bodyTouches}B
                                  </div>
                                )}
                              </>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right text-[#8B949E] whitespace-nowrap">
                            {isSimple
                              ? `${zone.distancePercent.toFixed(2)}% away`
                              : `${zone.distancePercent.toFixed(2)}% (${zone.distanceAtr} ATR)`}
                          </td>
                          <td className="px-3 py-2 font-sans whitespace-nowrap">
                            <div className={`font-medium ${statusColor(zone.status)}`}>
                              {zone.status}
                            </div>
                            <div className="text-[10px] text-[#8B949E]">
                              {zone.lastReactionType}
                            </div>
                          </td>
                          <td className="px-3 py-2 text-right">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleToggleZoneAlert(zone);
                                }}
                                title={armed ? 'Remove zone alert' : 'Alert when price reaches zone'}
                                className={`inline-flex items-center gap-1 border px-2 py-1 text-[10px] whitespace-nowrap shrink-0 cursor-pointer ${
                                  armed
                                    ? 'border-[#0ECB81]/60 bg-[#0ECB81]/15 text-[#0ECB81]'
                                    : 'border-[#222938] bg-[#12161F] text-[#8B949E] hover:border-[#38BDF8] hover:text-[#38BDF8]'
                                }`}
                              >
                                {armed ? <BellRing className="h-3 w-3" /> : <Bell className="h-3 w-3" />}
                                <span>{armed ? 'Armed' : 'Alert'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleFocusZone(zone);
                                }}
                                className="inline-flex items-center gap-1 border border-[#222938] bg-[#12161F] px-2 py-1 text-[10px] text-[#38BDF8] hover:border-[#38BDF8] whitespace-nowrap shrink-0 cursor-pointer"
                              >
                                <Crosshair className="h-3 w-3" />
                                <span>Focus</span>
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
