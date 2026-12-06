import {
  Check,
  Pause,
  Play,
  Plus,
  Search,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  DEFAULT_SIGNAL_SETTINGS,
  INSTRUMENTS,
} from '../../shared/constants/index.ts';
import { deriveProductionAudit } from '../../shared/production-audit.ts';
import type {
  BacktestStrategyCategory,
  BacktestStrategyDefinition,
  BacktestStrategyId,
  DiscoveryRunSummary,
  DiscoveryScanRun,
  InstrumentSymbol,
  LiveStrategyBasketSlot,
  MarketRegimeType,
  ProductionReadinessStatus,
  StrategyDiscoveryCombination,
  Timeframe,
} from '../../shared/types/index.ts';
import { apiFetch } from '../state/api-client.ts';
import { useTerminal } from '../state/terminal-context.tsx';

type StrategyBrowserSource = 'discovery' | 'catalog';
type BuilderReadinessFilter = 'ALL' | 'HIDE_OVERFIT' | ProductionReadinessStatus;

const BUILDER_TIMEFRAMES: readonly Timeframe[] = ['5m', '15m', '30m', '1H', '4H', '1D'];
const BUILDER_CATEGORIES: Array<'ALL' | BacktestStrategyCategory> = [
  'ALL',
  'SMC',
  'Price Action',
  'Chart Patterns',
  'Support & Resistance',
  'Hybrid SMC/PA',
];
const BUILDER_REGIMES: Array<'ALL' | MarketRegimeType> = [
  'ALL',
  'Trending',
  'Ranging',
  'High Volatility',
  'Low Volatility',
  'Transitional',
];

function resolveHtfForTf(tf: Timeframe): Timeframe {
  if (tf === '1m' || tf === '5m' || tf === '15m' || tf === '30m') return '1H';
  if (tf === '1H') return '4H';
  return '1D';
}

function readinessColorClass(readiness: ProductionReadinessStatus): string {
  switch (readiness) {
    case 'Production Ready':
      return 'text-[#0ECB81]';
    case 'Verify Paper':
      return 'text-[#F59E0B]';
    case 'Overfit / Decayed':
      return 'text-[#F6465D]';
    default:
      return 'text-[#8B949E]';
  }
}

export function StrategyFilterPickPanel({
  onSwitchToMatrix,
  onOpenMainSignals,
}: {
  onSwitchToMatrix?: () => void;
  onOpenMainSignals?: () => void;
}) {
  const {
    symbol,
    timeframe,
    signals,
    signalSettings,
    updateSignalSettings,
    liveStrategyBasket,
    updateLiveStrategyBasket,
    removeBasketItem,
    armBestStrategies,
    clearLiveStrategyBasket,
    discoveryProgress,
  } = useTerminal();

  const [armingBest, setArmingBest] = useState(false);
  const [basketFeedback, setBasketFeedback] = useState<string | null>(null);
  const [browserSource, setBrowserSource] = useState<StrategyBrowserSource>('discovery');
  const [discoveryRuns, setDiscoveryRuns] = useState<DiscoveryRunSummary[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [activeDiscoveryRun, setActiveDiscoveryRun] = useState<DiscoveryScanRun | null>(null);
  const [loadingDiscoveryData, setLoadingDiscoveryData] = useState(false);
  const [catalogStrategies, setCatalogStrategies] = useState<BacktestStrategyDefinition[]>([]);
  const [loadingCatalog, setLoadingCatalog] = useState(false);

  const [stratFilterSymbol, setStratFilterSymbol] = useState<'ALL' | InstrumentSymbol>('ALL');
  const [stratFilterTf, setStratFilterTf] = useState<'ALL' | Timeframe>('ALL');
  const [stratFilterCategory, setStratFilterCategory] = useState<'ALL' | BacktestStrategyCategory>(
    'ALL'
  );
  const [stratFilterRegime, setStratFilterRegime] = useState<'ALL' | MarketRegimeType>('ALL');
  const [stratFilterReadiness, setStratFilterReadiness] =
    useState<BuilderReadinessFilter>('HIDE_OVERFIT');
  const [stratMinWinRate, setStratMinWinRate] = useState<number>(0);
  const [stratMinPf, setStratMinPf] = useState<number>(0);
  const [stratMinOosScore, setStratMinOosScore] = useState<number>(0);
  const [stratSearch, setStratSearch] = useState<string>('');
  const [selectedComboKeys, setSelectedComboKeys] = useState<string[]>([]);
  const [selectedCatalogIds, setSelectedCatalogIds] = useState<BacktestStrategyId[]>([]);
  const [catalogTargetSymbols, setCatalogTargetSymbols] = useState<InstrumentSymbol[]>([symbol]);
  const [catalogTargetTfs, setCatalogTargetTfs] = useState<Timeframe[]>([
    BUILDER_TIMEFRAMES.includes(timeframe) ? timeframe : '15m',
  ]);
  const [visibleBuilderLimit, setVisibleBuilderLimit] = useState<number>(50);
  const [savingBasketAction, setSavingBasketAction] = useState<string | null>(null);
  const [togglingGate, setTogglingGate] = useState<string | null>(null);

  const openSignalsCount = useMemo(
    () =>
      signals.filter(
        (s) => !['TP3_HIT', 'STOPPED', 'INVALIDATED', 'EXPIRED', 'CANCELLED'].includes(s.state)
      ).length,
    [signals]
  );

  const loadDiscoveryRuns = useCallback(async (preferredRunId?: string) => {
    setLoadingDiscoveryData(true);
    try {
      const res = await apiFetch('/api/discovery/runs');
      if (!res.ok) return;
      const data = (await res.json()) as { runs?: DiscoveryRunSummary[] };
      const runs = Array.isArray(data.runs) ? data.runs : [];
      setDiscoveryRuns(runs);
      const targetId =
        preferredRunId && runs.some((r) => r.id === preferredRunId)
          ? preferredRunId
          : runs[0]?.id ?? null;
      setSelectedRunId(targetId);
      if (targetId) {
        const detailRes = await apiFetch(`/api/discovery/runs/${encodeURIComponent(targetId)}`);
        if (detailRes.ok) {
          const runData = (await detailRes.json()) as DiscoveryScanRun;
          setActiveDiscoveryRun(runData);
        }
      } else {
        setActiveDiscoveryRun(null);
      }
    } finally {
      setLoadingDiscoveryData(false);
    }
  }, []);

  const loadCatalogStrategies = useCallback(async () => {
    if (catalogStrategies.length > 0) return;
    setLoadingCatalog(true);
    try {
      const res = await apiFetch('/api/backtest/strategies');
      if (res.ok) {
        const data = (await res.json()) as { strategies?: BacktestStrategyDefinition[] };
        if (Array.isArray(data.strategies)) {
          setCatalogStrategies(data.strategies);
        }
      }
    } finally {
      setLoadingCatalog(false);
    }
  }, [catalogStrategies.length]);

  useEffect(() => {
    void loadDiscoveryRuns(selectedRunId ?? undefined);
    void loadCatalogStrategies();
  }, [loadDiscoveryRuns, loadCatalogStrategies, selectedRunId]);

  useEffect(() => {
    if (discoveryProgress.status === 'completed' && discoveryProgress.runId) {
      void loadDiscoveryRuns(discoveryProgress.runId);
    }
  }, [discoveryProgress.status, discoveryProgress.runId, loadDiscoveryRuns]);

  const handleSelectDiscoveryRun = async (runId: string) => {
    setSelectedRunId(runId);
    setSelectedComboKeys([]);
    setLoadingDiscoveryData(true);
    try {
      const res = await apiFetch(`/api/discovery/runs/${encodeURIComponent(runId)}`);
      if (res.ok) {
        const runData = (await res.json()) as DiscoveryScanRun;
        setActiveDiscoveryRun(runData);
      }
    } finally {
      setLoadingDiscoveryData(false);
    }
  };

  const armedSlots = useMemo<LiveStrategyBasketSlot[]>(() => {
    if (!liveStrategyBasket) return [];
    if (Array.isArray(liveStrategyBasket.assignments) && liveStrategyBasket.assignments.length > 0) {
      return liveStrategyBasket.assignments;
    }
    if (liveStrategyBasket.strategies.length > 0) {
      return [
        {
          symbol: liveStrategyBasket.symbol,
          timeframe: liveStrategyBasket.timeframe,
          htfTimeframe: liveStrategyBasket.htfTimeframe,
          strategies: liveStrategyBasket.strategies,
          sourceRunId: liveStrategyBasket.sourceRunId,
        },
      ];
    }
    return [];
  }, [liveStrategyBasket]);

  const isStrategyArmed = useCallback(
    (sym: InstrumentSymbol, tf: Timeframe, strategyId: BacktestStrategyId): boolean => {
      return armedSlots.some(
        (slot) =>
          slot.symbol === sym &&
          slot.timeframe === tf &&
          slot.strategies.some((s) => s.id === strategyId)
      );
    },
    [armedSlots]
  );

  const filteredDiscoveryItems = useMemo(() => {
    if (!activeDiscoveryRun) return [];
    const q = stratSearch.trim().toLowerCase();
    return activeDiscoveryRun.combinations
      .map((combo) => ({
        combo,
        audit: deriveProductionAudit(combo),
      }))
      .filter(({ combo, audit }) => {
        if (stratFilterSymbol !== 'ALL' && combo.symbol !== stratFilterSymbol) return false;
        if (stratFilterTf !== 'ALL' && combo.timeframe !== stratFilterTf) return false;
        if (stratFilterCategory !== 'ALL' && combo.strategy.category !== stratFilterCategory)
          return false;
        if (stratFilterRegime !== 'ALL' && combo.regime !== stratFilterRegime) return false;
        if (stratFilterReadiness === 'HIDE_OVERFIT') {
          if (audit.readiness === 'Overfit / Decayed' || audit.readiness === 'Not Ready') {
            return false;
          }
        } else if (stratFilterReadiness !== 'ALL' && audit.readiness !== stratFilterReadiness) {
          return false;
        }
        if (combo.oosMetrics.winRate < stratMinWinRate) return false;
        if (stratMinPf > 0 && (combo.oosMetrics.profitFactor ?? 0) < stratMinPf) return false;
        if (combo.oosScore < stratMinOosScore) return false;
        if (q.length > 0) {
          const hay =
            `${combo.strategy.name} ${combo.strategy.id} ${combo.strategy.category} ${combo.symbol} ${combo.timeframe} ${combo.regime}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        const readinessRank = (r: ProductionReadinessStatus) =>
          r === 'Production Ready' ? 3 : r === 'Verify Paper' ? 2 : r === 'Not Ready' ? 1 : 0;
        const diff = readinessRank(b.audit.readiness) - readinessRank(a.audit.readiness);
        if (diff !== 0) return diff;
        if (b.combo.oosScore !== a.combo.oosScore) return b.combo.oosScore - a.combo.oosScore;
        return b.combo.oosMetrics.expectancyR - a.combo.oosMetrics.expectancyR;
      });
  }, [
    activeDiscoveryRun,
    stratSearch,
    stratFilterSymbol,
    stratFilterTf,
    stratFilterCategory,
    stratFilterRegime,
    stratFilterReadiness,
    stratMinWinRate,
    stratMinPf,
    stratMinOosScore,
  ]);

  const filteredCatalogItems = useMemo(() => {
    const q = stratSearch.trim().toLowerCase();
    return catalogStrategies.filter((s) => {
      if (stratFilterCategory !== 'ALL' && s.category !== stratFilterCategory) return false;
      if (q.length > 0) {
        const hay = `${s.name} ${s.id} ${s.category} ${s.summary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [catalogStrategies, stratFilterCategory, stratSearch]);

  const addDiscoveryCombosToSignals = async (
    combos: StrategyDiscoveryCombination[],
    mode: 'merge' | 'replace',
    actionKey: string
  ) => {
    if (combos.length === 0) {
      setBasketFeedback('No matching strategies selected to add.');
      return;
    }
    setSavingBasketAction(actionKey);
    setBasketFeedback(null);
    try {
      const slotMap = new Map<string, LiveStrategyBasketSlot>();
      for (const c of combos) {
        const key = `${c.symbol}__${c.timeframe}`;
        const existing = slotMap.get(key);
        const ref = { id: c.strategy.id, name: c.strategy.name, category: c.strategy.category };
        if (!existing) {
          slotMap.set(key, {
            symbol: c.symbol,
            timeframe: c.timeframe,
            htfTimeframe: c.htfTimeframe,
            strategies: [ref],
            sourceRunId: activeDiscoveryRun?.id,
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
          existing.strategies.length < 10
        ) {
          existing.strategies.push(ref);
        }
      }
      const assignments = Array.from(slotMap.values()).slice(0, 12);
      const strategyIds = Array.from(
        new Set(assignments.flatMap((slot) => slot.strategies.map((s) => s.id)))
      );
      const lead = assignments[0];
      const basket = await updateLiveStrategyBasket({
        enabled: true,
        symbol: lead.symbol,
        timeframe: lead.timeframe,
        htfTimeframe: lead.htfTimeframe,
        strategyIds,
        assignments,
        selectionLabel:
          assignments.length > 1
            ? `${assignments.length} Filtered Slots · ${strategyIds.length} Strategies`
            : `${lead.symbol} ${lead.timeframe} · ${strategyIds.length} Strateg${strategyIds.length === 1 ? 'y' : 'ies'}`,
        maxConcurrentPositions: Math.min(8, Math.max(2, assignments.length)),
        minRiskReward: activeDiscoveryRun?.config.minRiskReward ?? signalSettings.minTp1RiskReward,
        sourceRunId: activeDiscoveryRun?.id,
        mode,
      });
      setSelectedComboKeys([]);
      setBasketFeedback(
        `${mode === 'merge' ? 'Added to' : 'Replaced'} Armed Strategies: ${basket?.strategies.length ?? strategyIds.length} strategies active across ${basket?.assignments?.length ?? assignments.length} Asset/TF slot(s).`
      );
    } catch (err) {
      setBasketFeedback(err instanceof Error ? err.message : 'Unable to update strategy basket');
    } finally {
      setSavingBasketAction(null);
    }
  };

  const addCatalogToSignals = async (
    strategiesToAdd: BacktestStrategyDefinition[],
    mode: 'merge' | 'replace',
    actionKey: string
  ) => {
    if (strategiesToAdd.length === 0) {
      setBasketFeedback('Select at least one strategy to add.');
      return;
    }
    if (catalogTargetSymbols.length === 0 || catalogTargetTfs.length === 0) {
      setBasketFeedback('Pick at least one target Asset and Timeframe.');
      return;
    }
    setSavingBasketAction(actionKey);
    setBasketFeedback(null);
    try {
      const refs = strategiesToAdd.slice(0, 10).map((s) => ({
        id: s.id,
        name: s.name,
        category: s.category,
      }));
      const assignments: LiveStrategyBasketSlot[] = [];
      for (const sym of catalogTargetSymbols) {
        for (const tf of catalogTargetTfs) {
          if (assignments.length >= 12) break;
          assignments.push({
            symbol: sym,
            timeframe: tf,
            htfTimeframe: resolveHtfForTf(tf),
            strategies: refs,
          });
        }
      }
      const lead = assignments[0];
      const strategyIds = refs.map((r) => r.id);
      const basket = await updateLiveStrategyBasket({
        enabled: true,
        symbol: lead.symbol,
        timeframe: lead.timeframe,
        htfTimeframe: lead.htfTimeframe,
        strategyIds,
        assignments,
        selectionLabel: `${assignments.length} Slot(s) · ${refs.length} Catalog Strateg${refs.length === 1 ? 'y' : 'ies'}`,
        maxConcurrentPositions: Math.min(8, Math.max(2, assignments.length)),
        minRiskReward: signalSettings.minTp1RiskReward,
        mode,
      });
      setSelectedCatalogIds([]);
      setBasketFeedback(
        `${mode === 'merge' ? 'Added to' : 'Replaced'} Armed Strategies: ${basket?.strategies.length ?? refs.length} strategies armed across ${basket?.assignments?.length ?? assignments.length} slot(s).`
      );
    } catch (err) {
      setBasketFeedback(err instanceof Error ? err.message : 'Unable to add catalog strategies');
    } finally {
      setSavingBasketAction(null);
    }
  };

  const handleLaunchQuickDiscovery = async () => {
    setSavingBasketAction('quick_scan');
    setBasketFeedback(null);
    try {
      const res = await apiFetch('/api/discovery/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          symbols: ['XAUUSD', 'XAGUSD', 'BTCUSDT', 'ETHUSDT'],
          timeframes: ['15m', '1H', '4H'],
          barsPerTimeframe: 600,
          strategyScope: 'core',
          minOosTradesForValidation: 3,
          minTotalSampleForValidation: 8,
        }),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        setBasketFeedback(err.error || 'Unable to start Discovery scan');
      } else {
        setBasketFeedback(
          'Discovery scan started — results will load automatically as soon as it finishes.'
        );
      }
    } finally {
      setSavingBasketAction(null);
    }
  };

  const handleQuickSettingToggle = async (
    key:
      | 'allowDefaultSignals'
      | 'requireRegimeCompatibility'
      | 'requireHtfAlignmentForStrategy'
      | 'requireOrderBlock'
      | 'requireFairValueGap'
      | 'requireLiquiditySweep'
  ) => {
    setTogglingGate(key);
    try {
      if (key === 'allowDefaultSignals') {
        await updateSignalSettings({ allowDefaultSignals: !signalSettings.allowDefaultSignals });
      } else if (key === 'requireRegimeCompatibility') {
        await updateSignalSettings({
          requireRegimeCompatibility: !signalSettings.requireRegimeCompatibility,
        });
      } else if (key === 'requireHtfAlignmentForStrategy') {
        await updateSignalSettings({
          requireHtfAlignmentForStrategy: !signalSettings.requireHtfAlignmentForStrategy,
        });
      } else {
        const current = signalSettings.smcCriteria ?? DEFAULT_SIGNAL_SETTINGS.smcCriteria;
        await updateSignalSettings({
          smcCriteria: {
            ...current,
            [key]: !current[key],
          },
        });
      }
    } catch (err) {
      setBasketFeedback(err instanceof Error ? err.message : 'Failed to update signal filter rule');
    } finally {
      setTogglingGate(null);
    }
  };

  return (
    <div className="space-y-4">
      {basketFeedback && (
        <div className="flex flex-wrap items-center justify-between gap-2 border border-[#38BDF8]/50 bg-[#12161F] px-3 py-2 text-xs text-[#C9D1D9]">
          <span>{basketFeedback}</span>
          <div className="flex items-center gap-3">
            {onSwitchToMatrix && (
              <button
                type="button"
                onClick={onSwitchToMatrix}
                className="font-semibold text-[#38BDF8] hover:underline cursor-pointer"
              >
                Inspect in Armed Matrix →
              </button>
            )}
            {onOpenMainSignals && (
              <button
                type="button"
                onClick={onOpenMainSignals}
                className="font-semibold text-[#0ECB81] hover:underline cursor-pointer"
              >
                View Main Signals ({openSignalsCount}) →
              </button>
            )}
            <button
              type="button"
              onClick={() => setBasketFeedback(null)}
              className="text-[11px] underline text-[#8B949E] hover:text-white cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* 1. Currently Armed Slots & Live Signal Rules */}
      <div className="border border-[#222938] bg-[#12161F] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1D2432] pb-2.5">
          <div>
            <div className="flex items-center gap-2 text-xs font-semibold text-[#E6EDF3]">
              <ShieldCheck className="h-3.5 w-3.5 text-[#0ECB81]" />
              <span>
                Armed Strategy Basket (
                {armedSlots.length === 0
                  ? 'Empty'
                  : liveStrategyBasket?.enabled
                    ? 'ACTIVE'
                    : 'PAUSED'}
                )
              </span>
              {armedSlots.length > 0 && (
                <span className="font-mono text-[11px] text-[#38BDF8] tabular-nums">
                  · {armedSlots.length} Slot{armedSlots.length === 1 ? '' : 's'} ·{' '}
                  {liveStrategyBasket?.strategies.length ?? 0} Unique Strategies
                </span>
              )}
            </div>
            <p className="mt-0.5 text-[11px] text-[#8B949E]">
              Filter winning strategies from one or multiple assets/timeframes below. Added strategies merge cleanly without erasing existing slots.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={armingBest}
              onClick={async () => {
                setArmingBest(true);
                try {
                  const res = await armBestStrategies({
                    readinessMode: 'INCLUDE_VERIFY_PAPER',
                    avoidPoorRegimes: true,
                    requireHtfAlignment: true,
                    autoScanIfEmpty: true,
                  });
                  setBasketFeedback(res.message);
                } finally {
                  setArmingBest(false);
                }
              }}
              className="flex items-center gap-1 border border-[#0ECB81]/60 bg-[#0ECB81]/15 px-2.5 py-1 text-[11px] font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/25 cursor-pointer disabled:opacity-50"
            >
              <ShieldCheck className="h-3 w-3" />
              <span>{armingBest ? 'Loading Best...' : 'Auto-Arm Best'}</span>
            </button>
            {liveStrategyBasket && (
              <>
                <button
                  type="button"
                  onClick={() =>
                    void updateLiveStrategyBasket({
                      enabled: !liveStrategyBasket.enabled,
                      symbol: liveStrategyBasket.symbol,
                      timeframe: liveStrategyBasket.timeframe,
                      htfTimeframe: liveStrategyBasket.htfTimeframe,
                      strategyIds: liveStrategyBasket.strategies.map((s) => s.id),
                      assignments: liveStrategyBasket.assignments,
                      filters: liveStrategyBasket.filters,
                      selectionLabel: liveStrategyBasket.selectionLabel,
                      maxConcurrentPositions: liveStrategyBasket.maxConcurrentPositions,
                      minRiskReward: liveStrategyBasket.minRiskReward,
                      sourceRunId: liveStrategyBasket.sourceRunId,
                    })
                  }
                  className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2.5 py-1 text-[11px] text-[#E6EDF3] hover:border-[#38BDF8] cursor-pointer"
                >
                  {liveStrategyBasket.enabled ? (
                    <>
                      <Pause className="h-3 w-3 text-[#F59E0B]" />
                      <span>Pause</span>
                    </>
                  ) : (
                    <>
                      <Play className="h-3 w-3 text-[#0ECB81]" />
                      <span>Resume</span>
                    </>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => void clearLiveStrategyBasket()}
                  className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2.5 py-1 text-[11px] text-[#8B949E] hover:border-[#F6465D] hover:text-[#F6465D] cursor-pointer"
                >
                  <Trash2 className="h-3 w-3" />
                  <span>Clear All</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* Quick Signal Source & SMC Gate Toggles */}
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span className="text-[#8B949E] mr-1">Signal Gates:</span>
          <button
            type="button"
            disabled={togglingGate === 'allowDefaultSignals'}
            onClick={() => void handleQuickSettingToggle('allowDefaultSignals')}
            className={`border px-2.5 py-1 font-mono cursor-pointer ${
              signalSettings.allowDefaultSignals
                ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]'
                : 'border-[#0ECB81]/60 bg-[#0ECB81]/10 text-[#0ECB81]'
            }`}
          >
            {signalSettings.allowDefaultSignals
              ? 'Source: Strategies + Core SMC Scanner'
              : 'Source: Armed Strategies Only'}
          </button>
          <button
            type="button"
            disabled={togglingGate === 'requireRegimeCompatibility'}
            onClick={() => void handleQuickSettingToggle('requireRegimeCompatibility')}
            className={`border px-2 py-1 font-mono cursor-pointer ${
              signalSettings.requireRegimeCompatibility
                ? 'border-[#0ECB81]/60 bg-[#0ECB81]/10 text-[#0ECB81]'
                : 'border-[#222938] bg-[#0B0E14] text-[#8B949E]'
            }`}
          >
            Regime Match {signalSettings.requireRegimeCompatibility ? 'ON' : 'OFF'}
          </button>
          <button
            type="button"
            disabled={togglingGate === 'requireHtfAlignmentForStrategy'}
            onClick={() => void handleQuickSettingToggle('requireHtfAlignmentForStrategy')}
            className={`border px-2 py-1 font-mono cursor-pointer ${
              signalSettings.requireHtfAlignmentForStrategy
                ? 'border-[#0ECB81]/60 bg-[#0ECB81]/10 text-[#0ECB81]'
                : 'border-[#222938] bg-[#0B0E14] text-[#8B949E]'
            }`}
          >
            HTF Align {signalSettings.requireHtfAlignmentForStrategy ? 'ON' : 'OFF'}
          </button>
          <button
            type="button"
            disabled={togglingGate === 'requireOrderBlock'}
            onClick={() => void handleQuickSettingToggle('requireOrderBlock')}
            className={`border px-2 py-1 font-mono cursor-pointer ${
              signalSettings.smcCriteria?.requireOrderBlock
                ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]'
                : 'border-[#222938] bg-[#0B0E14] text-[#8B949E]'
            }`}
          >
            OB Gate {signalSettings.smcCriteria?.requireOrderBlock ? 'REQ' : 'OPT'}
          </button>
          <button
            type="button"
            disabled={togglingGate === 'requireFairValueGap'}
            onClick={() => void handleQuickSettingToggle('requireFairValueGap')}
            className={`border px-2 py-1 font-mono cursor-pointer ${
              signalSettings.smcCriteria?.requireFairValueGap
                ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]'
                : 'border-[#222938] bg-[#0B0E14] text-[#8B949E]'
            }`}
          >
            FVG Gate {signalSettings.smcCriteria?.requireFairValueGap ? 'REQ' : 'OPT'}
          </button>
          <button
            type="button"
            disabled={togglingGate === 'requireLiquiditySweep'}
            onClick={() => void handleQuickSettingToggle('requireLiquiditySweep')}
            className={`border px-2 py-1 font-mono cursor-pointer ${
              signalSettings.smcCriteria?.requireLiquiditySweep
                ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]'
                : 'border-[#222938] bg-[#0B0E14] text-[#8B949E]'
            }`}
          >
            Sweep Gate {signalSettings.smcCriteria?.requireLiquiditySweep ? 'REQ' : 'OPT'}
          </button>
        </div>

        {/* Armed Slots Grid */}
        {armedSlots.length === 0 ? (
          <div className="border border-dashed border-[#2B3548] bg-[#0B0E14] px-4 py-4 text-center text-xs text-[#8B949E]">
            No strategies are currently armed. Use the filters below to select and add strategies.
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
            {armedSlots.map((slot) => (
              <div
                key={`${slot.symbol}_${slot.timeframe}`}
                className="border border-[#222938] bg-[#0B0E14] p-2.5 space-y-2"
              >
                <div className="flex items-center justify-between gap-2 border-b border-[#1D2432] pb-1.5">
                  <div className="font-mono text-xs font-semibold text-[#E6EDF3] tabular-nums">
                    {slot.symbol} <span className="text-[#38BDF8]">{slot.timeframe}</span>
                    <span className="ml-2 text-[10px] font-normal text-[#8B949E]">
                      HTF {slot.htfTimeframe}
                      {slot.oosWinRate !== undefined ? ` · ${slot.oosWinRate.toFixed(0)}% Win` : ''}
                      {slot.oosScore !== undefined ? ` · Score ${slot.oosScore.toFixed(0)}` : ''}
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void removeBasketItem(slot.symbol, slot.timeframe)}
                    className="text-[10px] text-[#8B949E] hover:text-[#F6465D] cursor-pointer"
                  >
                    Remove Slot
                  </button>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {slot.strategies.map((strat) => (
                    <div
                      key={strat.id}
                      className="inline-flex items-center gap-1.5 border border-[#2B3548] bg-[#12161F] px-2 py-1 text-[11px] text-[#C9D1D9]"
                    >
                      <span className="truncate max-w-[200px]">{strat.name}</span>
                      <button
                        type="button"
                        aria-label={`Remove ${strat.name}`}
                        onClick={() =>
                          void removeBasketItem(slot.symbol, slot.timeframe, strat.id)
                        }
                        className="text-[#8B949E] hover:text-[#F6465D] cursor-pointer"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* 2. Strategy Filter & Add Builder */}
      <div className="border border-[#222938] bg-[#12161F] p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1D2432] pb-2.5">
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-[#E6EDF3]">
              Filter &amp; Pick Strategies
            </span>
            <div className="flex items-center border border-[#222938] bg-[#0B0E14]">
              <button
                type="button"
                onClick={() => setBrowserSource('discovery')}
                className={`px-2.5 py-1 text-[11px] cursor-pointer ${
                  browserSource === 'discovery'
                    ? 'bg-[#1C2331] font-semibold text-[#38BDF8]'
                    : 'text-[#8B949E] hover:text-white'
                }`}
              >
                Validated Discovery ({activeDiscoveryRun?.combinations.length ?? 0})
              </button>
              <button
                type="button"
                onClick={() => setBrowserSource('catalog')}
                className={`px-2.5 py-1 text-[11px] cursor-pointer ${
                  browserSource === 'catalog'
                    ? 'bg-[#1C2331] font-semibold text-[#38BDF8]'
                    : 'text-[#8B949E] hover:text-white'
                }`}
              >
                Full Catalog ({catalogStrategies.length})
              </button>
            </div>
          </div>

          {browserSource === 'discovery' && discoveryRuns.length > 0 && (
            <div className="flex items-center gap-2 text-[11px]">
              <span className="text-[#8B949E]">Discovery Run:</span>
              <select
                value={selectedRunId ?? ''}
                onChange={(e) => void handleSelectDiscoveryRun(e.target.value)}
                className="border border-[#222938] bg-[#0B0E14] px-2 py-1 font-mono text-[11px] text-[#E6EDF3] outline-none"
              >
                {discoveryRuns.map((r) => (
                  <option key={r.id} value={r.id}>
                    {new Date(r.createdAt).toLocaleDateString()} · {r.validatedCount} Valid ·{' '}
                    {r.topComboLabel ?? `${r.totalCombinations} combos`}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {discoveryProgress.status === 'running' && (
          <div className="border border-[#38BDF8]/40 bg-[#0B0E14] px-3 py-2 text-xs">
            <div className="flex items-center justify-between text-[#38BDF8]">
              <span>{discoveryProgress.message}</span>
              <span className="font-mono tabular-nums">
                {discoveryProgress.completedSteps}/{discoveryProgress.totalSteps}
              </span>
            </div>
          </div>
        )}

        {/* Filter Controls Bar */}
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[#8B949E]" />
            <input
              type="text"
              value={stratSearch}
              onChange={(e) => setStratSearch(e.target.value)}
              placeholder="Search strategy name..."
              className="w-44 border border-[#222938] bg-[#0B0E14] pl-7 pr-2 py-1 text-xs text-[#E6EDF3] outline-none focus:border-[#38BDF8]"
            />
          </div>

          <select
            aria-label="Filter strategy category"
            value={stratFilterCategory}
            onChange={(e) =>
              setStratFilterCategory(e.target.value as 'ALL' | BacktestStrategyCategory)
            }
            className="border border-[#222938] bg-[#0B0E14] px-2 py-1 text-xs text-[#E6EDF3] outline-none"
          >
            {BUILDER_CATEGORIES.map((c) => (
              <option key={c} value={c}>
                {c === 'ALL' ? 'All Categories' : c}
              </option>
            ))}
          </select>

          {browserSource === 'discovery' && (
            <>
              <select
                aria-label="Filter strategy asset"
                value={stratFilterSymbol}
                onChange={(e) =>
                  setStratFilterSymbol(e.target.value as 'ALL' | InstrumentSymbol)
                }
                className="border border-[#222938] bg-[#0B0E14] px-2 py-1 text-xs text-[#E6EDF3] outline-none"
              >
                <option value="ALL">All Assets</option>
                {INSTRUMENTS.map((i) => (
                  <option key={i.symbol} value={i.symbol}>
                    {i.symbol}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter strategy timeframe"
                value={stratFilterTf}
                onChange={(e) => setStratFilterTf(e.target.value as 'ALL' | Timeframe)}
                className="border border-[#222938] bg-[#0B0E14] px-2 py-1 text-xs text-[#E6EDF3] outline-none"
              >
                <option value="ALL">All Timeframes</option>
                {BUILDER_TIMEFRAMES.map((tf) => (
                  <option key={tf} value={tf}>
                    {tf}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter market condition"
                value={stratFilterRegime}
                onChange={(e) =>
                  setStratFilterRegime(e.target.value as 'ALL' | MarketRegimeType)
                }
                className="border border-[#222938] bg-[#0B0E14] px-2 py-1 text-xs text-[#E6EDF3] outline-none"
              >
                {BUILDER_REGIMES.map((r) => (
                  <option key={r} value={r}>
                    {r === 'ALL' ? 'All Conditions' : r}
                  </option>
                ))}
              </select>

              <select
                aria-label="Filter readiness"
                value={stratFilterReadiness}
                onChange={(e) =>
                  setStratFilterReadiness(e.target.value as BuilderReadinessFilter)
                }
                className="border border-[#222938] bg-[#0B0E14] px-2 py-1 text-xs text-[#E6EDF3] outline-none"
              >
                <option value="HIDE_OVERFIT">Verified &amp; Paper Only</option>
                <option value="Production Ready">Production Ready Only</option>
                <option value="Verify Paper">Verify Paper</option>
                <option value="ALL">All Readiness</option>
              </select>

              <label className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2 py-1 text-[11px] text-[#8B949E]">
                <span>Win ≥</span>
                <input
                  type="number"
                  min={0}
                  max={95}
                  value={stratMinWinRate}
                  onChange={(e) => setStratMinWinRate(Number(e.target.value) || 0)}
                  className="w-11 bg-transparent text-right font-mono text-[#E6EDF3] outline-none"
                />
                <span>%</span>
              </label>

              <label className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2 py-1 text-[11px] text-[#8B949E]">
                <span>PF ≥</span>
                <input
                  type="number"
                  min={0}
                  max={10}
                  step={0.1}
                  value={stratMinPf}
                  onChange={(e) => setStratMinPf(Number(e.target.value) || 0)}
                  className="w-11 bg-transparent text-right font-mono text-[#E6EDF3] outline-none"
                />
              </label>

              <label className="flex items-center gap-1 border border-[#222938] bg-[#0B0E14] px-2 py-1 text-[11px] text-[#8B949E]">
                <span>Score ≥</span>
                <input
                  type="number"
                  min={0}
                  max={95}
                  value={stratMinOosScore}
                  onChange={(e) => setStratMinOosScore(Number(e.target.value) || 0)}
                  className="w-11 bg-transparent text-right font-mono text-[#E6EDF3] outline-none"
                />
              </label>

              <button
                type="button"
                onClick={() => {
                  setStratFilterSymbol('ALL');
                  setStratFilterTf('ALL');
                  setStratFilterCategory('ALL');
                  setStratFilterRegime('ALL');
                  setStratFilterReadiness('HIDE_OVERFIT');
                  setStratMinWinRate(0);
                  setStratMinPf(0);
                  setStratMinOosScore(0);
                  setStratSearch('');
                }}
                className="border border-[#222938] bg-[#0B0E14] px-2 py-1 text-[11px] text-[#8B949E] hover:text-white cursor-pointer"
              >
                Reset
              </button>
            </>
          )}
        </div>

        {browserSource === 'discovery' ? (
          loadingDiscoveryData ? (
            <div className="py-8 text-center text-xs text-[#8B949E]">
              Loading validated Discovery strategies...
            </div>
          ) : !activeDiscoveryRun ? (
            <div className="border border-[#222938] bg-[#0B0E14] p-5 text-center space-y-2.5">
              <div className="text-xs font-semibold text-[#E6EDF3]">
                No Discovery Scan Saved Yet
              </div>
              <p className="text-[11px] text-[#8B949E] max-w-lg mx-auto">
                Run a quick historical scan across all 4 instruments to filter tested strategies by Win %, Profit Factor, and Market Condition—or switch to Full Catalog to pick any strategy directly.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  disabled={
                    savingBasketAction === 'quick_scan' ||
                    discoveryProgress.status === 'running'
                  }
                  onClick={() => void handleLaunchQuickDiscovery()}
                  className="border border-[#0ECB81]/60 bg-[#0ECB81]/15 px-3 py-1.5 text-xs font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/25 cursor-pointer disabled:opacity-50"
                >
                  {discoveryProgress.status === 'running'
                    ? 'Scanning Historical Data...'
                    : 'Run Quick Discovery Scan'}
                </button>
                <button
                  type="button"
                  onClick={() => setBrowserSource('catalog')}
                  className="border border-[#2B3548] bg-[#12161F] px-3 py-1.5 text-xs text-[#38BDF8] hover:border-[#38BDF8] cursor-pointer"
                >
                  Browse Full Catalog ({catalogStrategies.length})
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border border-[#1D2432] bg-[#0B0E14] px-3 py-2 text-xs">
                <div className="font-mono text-[11px] text-[#C9D1D9] tabular-nums">
                  {filteredDiscoveryItems.length} matching strategies
                  {selectedComboKeys.length > 0 && (
                    <span className="ml-2 text-[#38BDF8]">
                      · {selectedComboKeys.length} selected
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {selectedComboKeys.length > 0 && (
                    <button
                      type="button"
                      disabled={savingBasketAction !== null}
                      onClick={() =>
                        void addDiscoveryCombosToSignals(
                          filteredDiscoveryItems
                            .filter((x) => selectedComboKeys.includes(x.combo.comboKey))
                            .map((x) => x.combo),
                          'merge',
                          'add_selected_discovery'
                        )
                      }
                      className="flex items-center gap-1 border border-[#0ECB81] bg-[#0ECB81]/15 px-2.5 py-1 text-[11px] font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/25 cursor-pointer disabled:opacity-50"
                    >
                      <Plus className="h-3 w-3" />
                      <span>Add Selected ({selectedComboKeys.length})</span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={
                      filteredDiscoveryItems.length === 0 || savingBasketAction !== null
                    }
                    onClick={() =>
                      void addDiscoveryCombosToSignals(
                        filteredDiscoveryItems.map((x) => x.combo),
                        'merge',
                        'add_filtered_discovery'
                      )
                    }
                    className="flex items-center gap-1 border border-[#38BDF8] bg-[#38BDF8]/15 px-2.5 py-1 text-[11px] font-semibold text-[#38BDF8] hover:bg-[#38BDF8]/25 cursor-pointer disabled:opacity-40"
                  >
                    <Plus className="h-3 w-3" />
                    <span>
                      {savingBasketAction === 'add_filtered_discovery'
                        ? 'Adding...'
                        : 'Arm All Filtered'}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={
                      filteredDiscoveryItems.length === 0 || savingBasketAction !== null
                    }
                    onClick={() =>
                      void addDiscoveryCombosToSignals(
                        selectedComboKeys.length > 0
                          ? filteredDiscoveryItems
                              .filter((x) => selectedComboKeys.includes(x.combo.comboKey))
                              .map((x) => x.combo)
                          : filteredDiscoveryItems.map((x) => x.combo),
                        'replace',
                        'replace_discovery'
                      )
                    }
                    className="border border-[#2B3548] bg-[#12161F] px-2.5 py-1 text-[11px] text-[#C9D1D9] hover:border-[#F59E0B] hover:text-[#F59E0B] cursor-pointer disabled:opacity-40"
                  >
                    Replace Armed Basket
                  </button>
                </div>
              </div>

              <div className="max-h-[420px] overflow-y-auto border border-[#222938]">
                <table className="w-full text-left font-mono text-xs tabular-nums">
                  <thead className="sticky top-0 bg-[#161B26] text-[10px] uppercase text-[#8B949E]">
                    <tr>
                      <th className="w-8 px-2.5 py-2">
                        <input
                          type="checkbox"
                          aria-label="Select visible strategies"
                          checked={
                            filteredDiscoveryItems.length > 0 &&
                            filteredDiscoveryItems
                              .slice(0, visibleBuilderLimit)
                              .every((x) => selectedComboKeys.includes(x.combo.comboKey))
                          }
                          onChange={(e) => {
                            const visKeys = filteredDiscoveryItems
                              .slice(0, visibleBuilderLimit)
                              .map((x) => x.combo.comboKey);
                            setSelectedComboKeys(e.target.checked ? visKeys : []);
                          }}
                          className="accent-[#38BDF8] cursor-pointer"
                        />
                      </th>
                      <th className="px-2.5 py-2 font-medium">Strategy</th>
                      <th className="px-2.5 py-2 font-medium">Asset / TF</th>
                      <th className="px-2.5 py-2 font-medium">Condition</th>
                      <th className="px-2.5 py-2 font-medium">Readiness</th>
                      <th className="px-2.5 py-2 font-medium text-right">Win %</th>
                      <th className="px-2.5 py-2 font-medium text-right">PF</th>
                      <th className="px-2.5 py-2 font-medium text-right">Score</th>
                      <th className="px-2.5 py-2 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1D2432] bg-[#0B0E14]">
                    {filteredDiscoveryItems.length === 0 ? (
                      <tr>
                        <td
                          colSpan={9}
                          className="px-4 py-6 text-center font-sans text-xs text-[#8B949E]"
                        >
                          No Discovery strategies match the current filters.
                        </td>
                      </tr>
                    ) : (
                      filteredDiscoveryItems
                        .slice(0, visibleBuilderLimit)
                        .map(({ combo, audit }) => {
                          const armed = isStrategyArmed(
                            combo.symbol,
                            combo.timeframe,
                            combo.strategy.id
                          );
                          const checked = selectedComboKeys.includes(combo.comboKey);
                          return (
                            <tr key={combo.comboKey} className="hover:bg-[#12161F]">
                              <td className="px-2.5 py-2">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedComboKeys((prev) =>
                                      prev.includes(combo.comboKey)
                                        ? prev.filter((k) => k !== combo.comboKey)
                                        : [...prev, combo.comboKey]
                                    )
                                  }
                                  className="accent-[#38BDF8] cursor-pointer"
                                />
                              </td>
                              <td className="max-w-[240px] px-2.5 py-2 font-sans">
                                <div className="truncate font-medium text-[#E6EDF3]">
                                  {combo.strategy.name}
                                </div>
                                <div className="text-[10px] text-[#8B949E]">
                                  {combo.strategy.category}
                                </div>
                              </td>
                              <td className="px-2.5 py-2 whitespace-nowrap">
                                <span className="font-semibold text-[#E6EDF3]">
                                  {combo.symbol}
                                </span>{' '}
                                <span className="text-[#38BDF8]">{combo.timeframe}</span>
                              </td>
                              <td className="px-2.5 py-2 font-sans text-[11px] text-[#C9D1D9]">
                                {combo.regime}
                              </td>
                              <td
                                className={`px-2.5 py-2 font-sans text-[11px] font-medium ${readinessColorClass(
                                  audit.readiness
                                )}`}
                              >
                                {audit.readiness}
                              </td>
                              <td className="px-2.5 py-2 text-right text-[#E6EDF3]">
                                {combo.oosMetrics.winRate.toFixed(0)}%
                              </td>
                              <td className="px-2.5 py-2 text-right text-[#C9D1D9]">
                                {combo.oosMetrics.profitFactor !== null
                                  ? combo.oosMetrics.profitFactor.toFixed(2)
                                  : '—'}
                              </td>
                              <td className="px-2.5 py-2 text-right text-[#38BDF8]">
                                {combo.oosScore.toFixed(0)}
                              </td>
                              <td className="px-2.5 py-2 text-right">
                                {armed ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void removeBasketItem(
                                        combo.symbol,
                                        combo.timeframe,
                                        combo.strategy.id
                                      )
                                    }
                                    className="inline-flex items-center gap-1 border border-[#0ECB81]/60 bg-[#0ECB81]/15 px-2 py-0.5 text-[10px] font-semibold text-[#0ECB81] hover:border-[#F6465D] hover:text-[#F6465D] cursor-pointer"
                                  >
                                    <Check className="h-3 w-3" />
                                    <span>Armed</span>
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={savingBasketAction !== null}
                                    onClick={() =>
                                      void addDiscoveryCombosToSignals(
                                        [combo],
                                        'merge',
                                        `row_${combo.comboKey}`
                                      )
                                    }
                                    className="inline-flex items-center gap-1 border border-[#2B3548] bg-[#12161F] px-2 py-0.5 text-[10px] font-semibold text-[#38BDF8] hover:border-[#38BDF8] cursor-pointer disabled:opacity-40"
                                  >
                                    <Plus className="h-3 w-3" />
                                    <span>Arm</span>
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })
                    )}
                  </tbody>
                </table>
              </div>

              {filteredDiscoveryItems.length > visibleBuilderLimit && (
                <div className="text-center">
                  <button
                    type="button"
                    onClick={() => setVisibleBuilderLimit((n) => n + 50)}
                    className="border border-[#222938] bg-[#0B0E14] px-3 py-1 text-[11px] text-[#38BDF8] hover:border-[#38BDF8] cursor-pointer"
                  >
                    Show More ({filteredDiscoveryItems.length - visibleBuilderLimit} remaining)
                  </button>
                </div>
              )}
            </>
          )
        ) : (
          /* Full Catalog Picker */
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-3 border border-[#1D2432] bg-[#0B0E14] px-3 py-2 text-[11px]">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-[#8B949E]">Assign to Assets:</span>
                {INSTRUMENTS.map((inst) => {
                  const active = catalogTargetSymbols.includes(inst.symbol);
                  return (
                    <button
                      key={inst.symbol}
                      type="button"
                      onClick={() =>
                        setCatalogTargetSymbols((prev) =>
                          prev.includes(inst.symbol)
                            ? prev.length > 1
                              ? prev.filter((s) => s !== inst.symbol)
                              : prev
                            : [...prev, inst.symbol]
                        )
                      }
                      className={`border px-2 py-0.5 font-mono cursor-pointer ${
                        active
                          ? 'border-[#38BDF8] bg-[#38BDF8]/15 text-[#38BDF8]'
                          : 'border-[#222938] bg-[#12161F] text-[#8B949E]'
                      }`}
                    >
                      {inst.symbol}
                    </button>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-semibold text-[#8B949E]">Timeframes:</span>
                {BUILDER_TIMEFRAMES.map((tf) => {
                  const active = catalogTargetTfs.includes(tf);
                  return (
                    <button
                      key={tf}
                      type="button"
                      onClick={() =>
                        setCatalogTargetTfs((prev) =>
                          prev.includes(tf)
                            ? prev.length > 1
                              ? prev.filter((t) => t !== tf)
                              : prev
                            : [...prev, tf]
                        )
                      }
                      className={`border px-2 py-0.5 font-mono cursor-pointer ${
                        active
                          ? 'border-[#0ECB81] bg-[#0ECB81]/15 text-[#0ECB81]'
                          : 'border-[#222938] bg-[#12161F] text-[#8B949E]'
                      }`}
                    >
                      {tf}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border border-[#1D2432] bg-[#0B0E14] px-3 py-2 text-xs">
              <span className="font-mono text-[11px] text-[#C9D1D9]">
                {filteredCatalogItems.length} strategies · {selectedCatalogIds.length} selected
                {' → '}
                {catalogTargetSymbols.join(', ')} ({catalogTargetTfs.join(', ')})
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={
                    selectedCatalogIds.length === 0 || savingBasketAction !== null
                  }
                  onClick={() =>
                    void addCatalogToSignals(
                      catalogStrategies.filter((s) => selectedCatalogIds.includes(s.id)),
                      'merge',
                      'add_selected_catalog'
                    )
                  }
                  className="flex items-center gap-1 border border-[#0ECB81] bg-[#0ECB81]/15 px-2.5 py-1 text-[11px] font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/25 cursor-pointer disabled:opacity-40"
                >
                  <Plus className="h-3 w-3" />
                  <span>Add Selected ({selectedCatalogIds.length})</span>
                </button>
                <button
                  type="button"
                  disabled={
                    selectedCatalogIds.length === 0 || savingBasketAction !== null
                  }
                  onClick={() =>
                    void addCatalogToSignals(
                      catalogStrategies.filter((s) => selectedCatalogIds.includes(s.id)),
                      'replace',
                      'replace_catalog'
                    )
                  }
                  className="border border-[#2B3548] bg-[#12161F] px-2.5 py-1 text-[11px] text-[#C9D1D9] hover:border-[#F59E0B] hover:text-[#F59E0B] cursor-pointer disabled:opacity-40"
                >
                  Replace Armed Basket
                </button>
              </div>
            </div>

            {loadingCatalog ? (
              <div className="py-6 text-center text-xs text-[#8B949E]">
                Loading strategy catalog...
              </div>
            ) : (
              <div className="max-h-[420px] overflow-y-auto border border-[#222938]">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-[#161B26] font-mono text-[10px] uppercase text-[#8B949E]">
                    <tr>
                      <th className="w-8 px-2.5 py-2" />
                      <th className="px-2.5 py-2 font-medium">Strategy</th>
                      <th className="px-2.5 py-2 font-medium">Category</th>
                      <th className="px-2.5 py-2 font-medium">Summary</th>
                      <th className="px-2.5 py-2 font-medium text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#1D2432] bg-[#0B0E14]">
                    {filteredCatalogItems.slice(0, 80).map((strat) => {
                      const checked = selectedCatalogIds.includes(strat.id);
                      return (
                        <tr key={strat.id} className="hover:bg-[#12161F]">
                          <td className="px-2.5 py-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() =>
                                setSelectedCatalogIds((prev) =>
                                  prev.includes(strat.id)
                                    ? prev.filter((id) => id !== strat.id)
                                    : [...prev, strat.id]
                                )
                              }
                              className="accent-[#38BDF8] cursor-pointer"
                            />
                          </td>
                          <td className="px-2.5 py-2 font-medium text-[#E6EDF3]">
                            {strat.name}
                          </td>
                          <td className="px-2.5 py-2 font-mono text-[11px] text-[#38BDF8] whitespace-nowrap">
                            {strat.category}
                          </td>
                          <td className="max-w-[280px] truncate px-2.5 py-2 text-[11px] text-[#8B949E]">
                            {strat.summary}
                          </td>
                          <td className="px-2.5 py-2 text-right">
                            <button
                              type="button"
                              disabled={savingBasketAction !== null}
                              onClick={() =>
                                void addCatalogToSignals(
                                  [strat],
                                  'merge',
                                  `cat_${strat.id}`
                                )
                              }
                              className="inline-flex items-center gap-1 border border-[#2B3548] bg-[#12161F] px-2 py-0.5 font-mono text-[10px] font-semibold text-[#38BDF8] hover:border-[#38BDF8] cursor-pointer disabled:opacity-40"
                            >
                              <Plus className="h-3 w-3" />
                              <span>Arm</span>
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
