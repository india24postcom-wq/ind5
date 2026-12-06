import { PanelLeft, PanelRight } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { BacktestModal } from '../backtest/BacktestModal.tsx';
import { TerminalChart } from '../charts/TerminalChart.tsx';
import { AlertsModal } from '../components/AlertsModal.tsx';
import { ObjectInspectorDrawer } from '../components/ObjectInspectorDrawer.tsx';
import { TerminalHeader } from '../components/TerminalHeader.tsx';
import {
  TerminalSidebar,
  type ActiveModalKind,
  type WorkspaceMode,
} from '../components/TerminalSidebar.tsx';
import { StrategyDiscoveryPage } from '../discovery/StrategyDiscoveryPage.tsx';
import { MT5ExecutionModal } from '../execution/MT5ExecutionModal.tsx';
import { PaperRiskControlModal } from '../execution/PaperRiskControlModal.tsx';
import { SimpleAutopilotView } from '../execution/SimpleAutopilotView.tsx';
import { TradeJournalModal } from '../journal/TradeJournalModal.tsx';
import { LiveMarketStrategyPage } from '../live-strategy/LiveMarketStrategyPage.tsx';
import { BottomEventsPanel } from '../panels/BottomEventsPanel.tsx';
import { MarketWatchPanel } from '../panels/MarketWatchPanel.tsx';
import { MtfMatrixModal } from '../panels/MtfMatrixModal.tsx';
import { RightAnalysisSidebar } from '../panels/RightAnalysisSidebar.tsx';
import { SettingsModal } from '../settings/SettingsModal.tsx';
import { SignalCenterModal, type SignalCenterTab } from '../signals/SignalCenterModal.tsx';
import { StrategiesPage, type StrategiesPageView } from '../signals/StrategiesPage.tsx';
import { TradeSimulatorPage } from '../simulator/TradeSimulatorPage.tsx';
import { SupportResistancePage } from '../sr/SupportResistancePage.tsx';
import { useTerminal } from '../state/terminal-context.tsx';

const WORKSPACE_STORAGE_KEY = 'gbt_workspace_mode';
const SIDEBAR_COLLAPSED_KEY = 'gbt_sidebar_collapsed';

function loadInitialWorkspaceMode(): WorkspaceMode {
  try {
    const saved = localStorage.getItem(WORKSPACE_STORAGE_KEY);
    if (saved === 'strategy-manager') {
      return 'strategies';
    }
    if (
      saved === 'simple' ||
      saved === 'strategies' ||
      saved === 'terminal' ||
      saved === 'support-resistance' ||
      saved === 'discovery' ||
      saved === 'live-strategy' ||
      saved === 'simulator'
    ) {
      return saved;
    }
  } catch {
    // ignore storage errors
  }
  return 'simple';
}

function loadInitialSidebarCollapsed(): boolean {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

export function TerminalLayout() {
  const { alerts, alertsEnabled, signalNotifications, selectSymbol } = useTerminal();
  const rootRef = useRef<HTMLDivElement | null>(null);

  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>(loadInitialWorkspaceMode);
  const [strategiesView, setStrategiesView] = useState<StrategiesPageView>('matrix');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(loadInitialSidebarCollapsed);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState<boolean>(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [alertsOpen, setAlertsOpen] = useState(false);
  const [signalsOpen, setSignalsOpen] = useState(false);
  const [signalCenterTab, setSignalCenterTab] = useState<SignalCenterTab>('active');
  const [backtestOpen, setBacktestOpen] = useState(false);
  const [journalOpen, setJournalOpen] = useState(false);
  const [paperRiskOpen, setPaperRiskOpen] = useState(false);
  const [paperRiskTab, setPaperRiskTab] = useState<'paper' | 'mt5'>('paper');
  const [mt5ExecutionOpen, setMt5ExecutionOpen] = useState(false);
  const [mt5ExecutionTab, setMt5ExecutionTab] = useState<'desk' | 'trades' | 'settings' | 'guide'>(
    'desk'
  );
  const [mtfOpen, setMtfOpen] = useState(false);
  const [chartFullscreen, setChartFullscreen] = useState(false);
  const [appFullscreen, setAppFullscreen] = useState(false);
  const [showMarketWatch, setShowMarketWatch] = useState(true);
  const [showAnalysisPanel, setShowAnalysisPanel] = useState(true);
  const [dismissedToastId, setDismissedToastId] = useState<string | null>(null);
  const [dismissedSignalToastId, setDismissedSignalToastId] = useState<string | null>(null);

  const closeAllModals = () => {
    setSettingsOpen(false);
    setAlertsOpen(false);
    setSignalsOpen(false);
    setBacktestOpen(false);
    setJournalOpen(false);
    setPaperRiskOpen(false);
    setMt5ExecutionOpen(false);
    setMtfOpen(false);
  };

  const openSignalCenter = (tab: SignalCenterTab = 'active') => {
    closeAllModals();
    setSignalCenterTab(tab);
    setSignalsOpen(true);
  };

  const openStrategiesPage = (view: StrategiesPageView = 'matrix') => {
    closeAllModals();
    setStrategiesView(view);
    setWorkspaceMode('strategies');
  };

  const handleSelectWorkspace = (mode: WorkspaceMode) => {
    closeAllModals();
    if (mode === 'strategies') {
      setStrategiesView('matrix');
    }
    setWorkspaceMode(mode);
  };

  const handleOpenSidebarModal = (modal: Exclude<ActiveModalKind, null>) => {
    closeAllModals();
    switch (modal) {
      case 'signals-active':
        setSignalCenterTab('active');
        setSignalsOpen(true);
        break;
      case 'backtest':
        setBacktestOpen(true);
        break;
      case 'alerts':
        setAlertsOpen(true);
        break;
      case 'mt5':
        setMt5ExecutionTab('desk');
        setMt5ExecutionOpen(true);
        break;
      case 'paper':
        setPaperRiskTab('paper');
        setPaperRiskOpen(true);
        break;
      case 'journal':
        setJournalOpen(true);
        break;
      case 'settings':
        setSettingsOpen(true);
        break;
    }
  };

  const activeModal: ActiveModalKind = settingsOpen
    ? 'settings'
    : alertsOpen
      ? 'alerts'
      : signalsOpen
        ? 'signals-active'
        : backtestOpen
          ? 'backtest'
          : journalOpen
            ? 'journal'
            : paperRiskOpen
              ? 'paper'
              : mt5ExecutionOpen
                ? 'mt5'
                : null;

  useEffect(() => {
    try {
      localStorage.setItem(WORKSPACE_STORAGE_KEY, workspaceMode);
    } catch {
      // ignore storage errors
    }
  }, [workspaceMode]);

  useEffect(() => {
    try {
      localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(sidebarCollapsed));
    } catch {
      // ignore storage errors
    }
  }, [sidebarCollapsed]);

  const toggleAppFullscreen = () => {
    if (!document.fullscreenElement) {
      void rootRef.current?.requestFullscreen?.().then(() => setAppFullscreen(true)).catch(() => {});
    } else {
      void document.exitFullscreen?.().then(() => setAppFullscreen(false)).catch(() => {});
    }
  };

  const latestAlert = alerts[0];
  const showToast =
    latestAlert &&
    (alertsEnabled || latestAlert.id.startsWith('alert:test:')) &&
    latestAlert.id !== dismissedToastId &&
    Date.now() - latestAlert.timestamp < 8000;

  const latestSignalNotif = signalNotifications[0];
  const showSignalToast =
    latestSignalNotif &&
    latestSignalNotif.id !== dismissedSignalToastId &&
    Date.now() - latestSignalNotif.timestamp < 10000;

  return (
    <div
      ref={rootRef}
      className="flex h-screen w-screen overflow-hidden bg-[#0B0E14] text-[#E6EDF3]"
    >
      {/* Flow-Wise Left Navigation Sidebar */}
      {!chartFullscreen && (
        <TerminalSidebar
          workspaceMode={workspaceMode}
          activeModal={activeModal}
          collapsed={sidebarCollapsed}
          mobileOpen={mobileSidebarOpen}
          onToggleCollapse={() => setSidebarCollapsed((c) => !c)}
          onCloseMobile={() => setMobileSidebarOpen(false)}
          onSelectWorkspace={handleSelectWorkspace}
          onOpenModal={handleOpenSidebarModal}
        />
      )}

      {/* Main Column: Clean Top Bar + Active Workspace */}
      <div className="flex flex-1 min-w-0 min-h-0 flex-col overflow-hidden">
        {!chartFullscreen && (
          <TerminalHeader
            workspaceMode={workspaceMode}
            onOpenMobileSidebar={() => setMobileSidebarOpen(true)}
            isFullscreen={appFullscreen}
            onToggleFullscreen={toggleAppFullscreen}
          />
        )}

        {workspaceMode === 'simple' ? (
          <SimpleAutopilotView
            onSwitchToProChart={(sym) => {
              if (sym) selectSymbol(sym);
              setWorkspaceMode('terminal');
            }}
            onOpenSignalCenter={() => openSignalCenter('active')}
            onOpenSignalFilters={() => openStrategiesPage('picker')}
            onOpenStrategyManager={() => openStrategiesPage('matrix')}
            onOpenDiscovery={() => setWorkspaceMode('discovery')}
            onOpenLiveStrategy={() => setWorkspaceMode('live-strategy')}
            onOpenMt5Modal={(t = 'desk') => {
              setMt5ExecutionTab(t);
              setMt5ExecutionOpen(true);
            }}
          />
        ) : workspaceMode === 'strategies' ? (
          <StrategiesPage
            initialView={strategiesView}
            onBackToDesk={() => setWorkspaceMode('simple')}
            onOpenMainSignals={() => openSignalCenter('active')}
            onOpenDiscovery={() => setWorkspaceMode('discovery')}
            onOpenLiveStrategy={() => setWorkspaceMode('live-strategy')}
            onSwitchToChart={(sym) => {
              selectSymbol(sym);
              setWorkspaceMode('terminal');
            }}
          />
        ) : workspaceMode === 'support-resistance' ? (
          <SupportResistancePage
            onSwitchToChart={(sym) => {
              selectSymbol(sym);
              setWorkspaceMode('terminal');
            }}
          />
        ) : workspaceMode === 'discovery' ? (
          <StrategyDiscoveryPage
            onBackToTerminal={() => setWorkspaceMode('terminal')}
            onOpenSignals={() => openSignalCenter('active')}
          />
        ) : workspaceMode === 'live-strategy' ? (
          <LiveMarketStrategyPage
            onBackToTerminal={() => setWorkspaceMode('terminal')}
            onOpenDiscovery={() => setWorkspaceMode('discovery')}
            onOpenSimulator={() => setWorkspaceMode('simulator')}
            onOpenBacktest={() => setBacktestOpen(true)}
          />
        ) : workspaceMode === 'simulator' ? (
          <TradeSimulatorPage
            onBackToTerminal={() => setWorkspaceMode('terminal')}
            onOpenDiscovery={() => setWorkspaceMode('discovery')}
          />
        ) : (
          <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
            {/* Compact Pro Chart Workspace Strip */}
            {!chartFullscreen && (
              <div className="flex items-center justify-between border-b border-[#222938] bg-[#0F131B] px-3 py-1 text-[11px] text-[#8B949E]">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowMarketWatch((v) => !v)}
                    className={`flex items-center gap-1.5 rounded border px-2 py-0.5 transition-colors cursor-pointer ${
                      showMarketWatch
                        ? 'border-[#38BDF8]/40 bg-[#162032] text-[#E6EDF3]'
                        : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                    }`}
                  >
                    <PanelLeft className="h-3 w-3" />
                    <span>Market Watch</span>
                  </button>
                  <span className="hidden sm:inline text-[#6E7681]">
                    Click any pattern, zone, or signal to zoom directly on the chart
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setShowAnalysisPanel((v) => !v)}
                  className={`flex items-center gap-1.5 rounded border px-2 py-0.5 transition-colors cursor-pointer ${
                    showAnalysisPanel
                      ? 'border-[#38BDF8]/40 bg-[#162032] text-[#E6EDF3]'
                      : 'border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white'
                  }`}
                >
                  <PanelRight className="h-3 w-3" />
                  <span>SMC Analyzer</span>
                </button>
              </div>
            )}

            {/* Core Institutional Terminal Grid */}
            <div className="flex flex-1 min-h-0 flex-col lg:flex-row overflow-hidden">
              {/* Left Market Watch */}
              {!chartFullscreen && showMarketWatch && (
                <div className="w-full shrink-0 lg:w-56 xl:w-64 max-h-56 lg:max-h-none overflow-y-auto">
                  <MarketWatchPanel
                    onOpenMtfModal={() => setMtfOpen(true)}
                    onOpenSignalCenter={() => openSignalCenter('active')}
                    onOpenBacktest={() => setBacktestOpen(true)}
                  />
                </div>
              )}

              {/* Center Chart + Bottom Events */}
              <div className="flex flex-1 min-w-0 min-h-0 flex-col">
                <div className="relative flex flex-1 min-h-[360px] flex-col">
                  <TerminalChart
                    onOpenSettings={() => setSettingsOpen(true)}
                    isFullscreen={chartFullscreen}
                    onToggleFullscreen={() => setChartFullscreen((f) => !f)}
                  />
                  <ObjectInspectorDrawer />

                  {showSignalToast && (
                    <div
                      className={`absolute right-4 top-12 z-30 flex max-w-sm items-start justify-between gap-3 border bg-[#12161F]/95 px-3 py-2 text-xs shadow-xl ${
                        latestSignalNotif.direction === 'BUY'
                          ? 'border-[#0ECB81]/60'
                          : 'border-[#F6465D]/60'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => openSignalCenter('active')}
                        className="text-left cursor-pointer"
                      >
                        <div
                          className={`font-semibold ${
                            latestSignalNotif.direction === 'BUY'
                              ? 'text-[#0ECB81]'
                              : 'text-[#F6465D]'
                          }`}
                        >
                          {latestSignalNotif.title}
                        </div>
                        <div className="mt-0.5 text-[#C9D1D9]">{latestSignalNotif.message}</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setDismissedSignalToastId(latestSignalNotif.id)}
                        className="text-[#8B949E] hover:text-white cursor-pointer"
                      >
                        ×
                      </button>
                    </div>
                  )}

                  {showToast && !showSignalToast && (
                    <div className="absolute right-4 top-12 z-30 flex max-w-sm items-start justify-between gap-3 border border-[#38BDF8]/50 bg-[#12161F]/95 px-3 py-2 text-xs shadow-xl">
                      <div>
                        <div className="font-semibold text-[#38BDF8]">{latestAlert.title}</div>
                        <div className="mt-0.5 text-[#C9D1D9]">{latestAlert.message}</div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setDismissedToastId(latestAlert.id)}
                        className="text-[#8B949E] hover:text-white cursor-pointer"
                      >
                        ×
                      </button>
                    </div>
                  )}
                </div>

                {!chartFullscreen && (
                  <div className="h-44 shrink-0 lg:h-52">
                    <BottomEventsPanel onOpenSignalCenter={() => openSignalCenter('active')} />
                  </div>
                )}
              </div>

              {/* Right Signal Config + 11-Section Analysis Sidebar */}
              {!chartFullscreen && showAnalysisPanel && (
                <div className="w-full shrink-0 lg:w-72 xl:w-[320px] max-h-72 lg:max-h-none overflow-hidden">
                  <RightAnalysisSidebar
                    onOpenMtfModal={() => setMtfOpen(true)}
                    onOpenSignalCenter={() => openSignalCenter('active')}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {alertsOpen && <AlertsModal onClose={() => setAlertsOpen(false)} />}
      {signalsOpen && (
        <SignalCenterModal
          initialTab={signalCenterTab}
          onClose={() => setSignalsOpen(false)}
          onOpenStrategiesPage={openStrategiesPage}
        />
      )}
      {backtestOpen && <BacktestModal onClose={() => setBacktestOpen(false)} />}
      {journalOpen && <TradeJournalModal onClose={() => setJournalOpen(false)} />}
      {paperRiskOpen && (
        <PaperRiskControlModal
          initialTab={paperRiskTab}
          onClose={() => setPaperRiskOpen(false)}
        />
      )}
      {mt5ExecutionOpen && (
        <MT5ExecutionModal
          initialTab={mt5ExecutionTab}
          onClose={() => setMt5ExecutionOpen(false)}
        />
      )}
      {mtfOpen && <MtfMatrixModal onClose={() => setMtfOpen(false)} />}
    </div>
  );
}
