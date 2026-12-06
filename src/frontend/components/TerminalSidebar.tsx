import {
  Activity,
  Bell,
  BookOpen,
  Bot,
  Calculator,
  CandlestickChart,
  Compass,
  FlaskConical,
  Layers,
  LayoutDashboard,
  PanelLeftClose,
  PanelLeftOpen,
  Radio,
  ShieldCheck,
  SlidersHorizontal,
  X,
  Zap,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { useTerminal } from '../state/terminal-context.tsx';

export type WorkspaceMode =
  | 'simple'
  | 'terminal'
  | 'support-resistance'
  | 'strategies'
  | 'discovery'
  | 'live-strategy'
  | 'simulator';

export type ActiveModalKind =
  | 'signals-active'
  | 'backtest'
  | 'alerts'
  | 'mt5'
  | 'paper'
  | 'journal'
  | 'settings'
  | null;

export interface WorkspaceMeta {
  step: string;
  title: string;
  description: string;
}

export const WORKSPACE_META: Record<WorkspaceMode, WorkspaceMeta> = {
  simple: {
    step: 'Step 1 · Watch & Analyze',
    title: 'Autopilot Desk',
    description: 'Guided overview, quick presets, and live MT5 execution',
  },
  terminal: {
    step: 'Step 1 · Watch & Analyze',
    title: 'Pro Chart Terminal',
    description: 'Multi-asset candlestick chart, Market Watch, and SMC analyzer',
  },
  'support-resistance': {
    step: 'Step 1 · Watch & Analyze',
    title: 'Support & Resistance',
    description: 'MTF S&R zones, role-reversal flips, Volume Profile POC, VWAP & pivots',
  },
  strategies: {
    step: 'Step 3 · Strategy Manager',
    title: 'Strategies',
    description: 'Filter winning strategies, arm slots, and monitor live performance',
  },
  discovery: {
    step: 'Step 4 · Research & Test',
    title: 'Discovery Scanner',
    description: 'Scan historical markets to find top-performing strategies',
  },
  'live-strategy': {
    step: 'Step 4 · Research & Test',
    title: 'Live Market Match',
    description: 'Match validated strategies to current market conditions',
  },
  simulator: {
    step: 'Step 4 · Research & Test',
    title: 'Trade Simulator',
    description: 'Simulate position sizing, risk per trade, and account growth',
  },
};

interface SidebarItem {
  id: string;
  label: string;
  hint: string;
  icon: ComponentType<{ className?: string }>;
  active: boolean;
  onClick: () => void;
  metric?: string;
  metricTone?: 'neutral' | 'positive' | 'info' | 'warning' | 'danger';
  accentColor?: 'blue' | 'green';
}

interface SidebarGroup {
  stepNumber: string;
  title: string;
  items: SidebarItem[];
}

export function TerminalSidebar({
  workspaceMode,
  activeModal,
  collapsed,
  mobileOpen,
  onToggleCollapse,
  onCloseMobile,
  onSelectWorkspace,
  onOpenModal,
}: {
  workspaceMode: WorkspaceMode;
  activeModal: ActiveModalKind;
  collapsed: boolean;
  mobileOpen: boolean;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
  onSelectWorkspace: (mode: WorkspaceMode) => void;
  onOpenModal: (modal: Exclude<ActiveModalKind, null>) => void;
}) {
  const {
    alerts,
    alertsEnabled,
    signals,
    liveStrategyBasket,
    mt5Status,
    mt5ExecutionSettings,
    mt5ManagedTrades,
    paperPositions,
  } = useTerminal();

  const openSignalCount = signals.filter(
    (s) => !['TP3_HIT', 'STOPPED', 'INVALIDATED', 'EXPIRED', 'CANCELLED'].includes(s.state)
  ).length;
  const armedStrategyCount = liveStrategyBasket?.enabled
    ? liveStrategyBasket.strategies.length
    : 0;
  const openPaperCount = paperPositions.filter(
    (p) => p.status === 'OPEN' || p.status === 'PARTIAL'
  ).length;
  const openMt5Count = mt5ManagedTrades.filter(
    (t) => t.status === 'QUEUED' || t.status === 'OPEN' || t.status === 'PARTIAL'
  ).length;

  const mt5State = mt5Status?.statusLabel ?? 'DISCONNECTED';
  const mt5ExecBadge =
    mt5ExecutionSettings?.enabled && mt5ExecutionSettings?.autoExecuteSignals
      ? 'AUTO'
      : mt5ExecutionSettings?.enabled
        ? 'ARMED'
        : 'OFF';

  const groups: SidebarGroup[] = [
    {
      stepNumber: '1',
      title: 'Watch & Analyze',
      items: [
        {
          id: 'simple',
          label: 'Autopilot Desk',
          hint: 'Easy trading overview',
          icon: LayoutDashboard,
          active: activeModal === null && workspaceMode === 'simple',
          onClick: () => onSelectWorkspace('simple'),
          accentColor: 'green',
        },
        {
          id: 'terminal',
          label: 'Pro Chart',
          hint: 'Candles & SMC zones',
          icon: CandlestickChart,
          active: activeModal === null && workspaceMode === 'terminal',
          onClick: () => onSelectWorkspace('terminal'),
          accentColor: 'blue',
        },
        {
          id: 'support-resistance',
          label: 'Support & Resistance',
          hint: 'MTF zones, VP & flips',
          icon: Layers,
          active: activeModal === null && workspaceMode === 'support-resistance',
          onClick: () => onSelectWorkspace('support-resistance'),
          accentColor: 'green',
        },
      ],
    },
    {
      stepNumber: '2',
      title: 'Signals & Alerts',
      items: [
        {
          id: 'signals-active',
          label: 'Main Signals',
          hint: 'Live BUY / SELL setups',
          icon: Activity,
          active: activeModal === 'signals-active',
          onClick: () => onOpenModal('signals-active'),
          metric: String(openSignalCount),
          metricTone: openSignalCount > 0 ? 'positive' : 'neutral',
          accentColor: 'green',
        },
        {
          id: 'alerts',
          label: 'Alerts & Rules',
          hint: 'Price & zone alerts',
          icon: Bell,
          active: activeModal === 'alerts',
          onClick: () => onOpenModal('alerts'),
          metric: alertsEnabled ? String(alerts.length) : 'OFF',
          metricTone: alertsEnabled ? 'info' : 'neutral',
          accentColor: 'blue',
        },
      ],
    },
    {
      stepNumber: '3',
      title: 'Strategy Manager',
      items: [
        {
          id: 'strategies',
          label: 'Strategies',
          hint: 'Filter, arm & monitor',
          icon: ShieldCheck,
          active: activeModal === null && workspaceMode === 'strategies',
          onClick: () => onSelectWorkspace('strategies'),
          metric: String(armedStrategyCount),
          metricTone: armedStrategyCount > 0 ? 'positive' : 'warning',
          accentColor: 'green',
        },
      ],
    },
    {
      stepNumber: '4',
      title: 'Research & Test',
      items: [
        {
          id: 'discovery',
          label: 'Discovery Scanner',
          hint: 'Find winning strategies',
          icon: Compass,
          active: activeModal === null && workspaceMode === 'discovery',
          onClick: () => onSelectWorkspace('discovery'),
          accentColor: 'blue',
        },
        {
          id: 'live-strategy',
          label: 'Live Market Match',
          hint: 'Best fit for today',
          icon: Radio,
          active: activeModal === null && workspaceMode === 'live-strategy',
          onClick: () => onSelectWorkspace('live-strategy'),
          accentColor: 'green',
        },
        {
          id: 'backtest',
          label: 'Backtest Engine',
          hint: 'Test custom runs',
          icon: FlaskConical,
          active: activeModal === 'backtest',
          onClick: () => onOpenModal('backtest'),
          accentColor: 'blue',
        },
        {
          id: 'simulator',
          label: 'Trade Simulator',
          hint: 'Risk & profit planner',
          icon: Calculator,
          active: activeModal === null && workspaceMode === 'simulator',
          onClick: () => onSelectWorkspace('simulator'),
          accentColor: 'green',
        },
      ],
    },
    {
      stepNumber: '5',
      title: 'Execute & Review',
      items: [
        {
          id: 'mt5',
          label: 'MT5 Auto-Trade',
          hint: mt5State === 'CONNECTED' ? 'Broker live · manage orders' : 'Connect MT5 bridge',
          icon: Bot,
          active: activeModal === 'mt5',
          onClick: () => onOpenModal('mt5'),
          metric:
            openMt5Count > 0
              ? `${mt5ExecBadge}·${openMt5Count}`
              : mt5State === 'CONNECTED'
                ? mt5ExecBadge
                : 'OFF',
          metricTone:
            mt5ExecBadge === 'AUTO'
              ? 'positive'
              : mt5State === 'CONNECTED'
                ? 'info'
                : 'neutral',
          accentColor: 'blue',
        },
        {
          id: 'paper',
          label: 'Paper & Risk',
          hint: 'Practice & limits',
          icon: Zap,
          active: activeModal === 'paper',
          onClick: () => onOpenModal('paper'),
          metric: openPaperCount > 0 ? String(openPaperCount) : undefined,
          metricTone: openPaperCount > 0 ? 'positive' : 'neutral',
          accentColor: 'green',
        },
        {
          id: 'journal',
          label: 'Trade Journal',
          hint: 'Closed trades & P&L',
          icon: BookOpen,
          active: activeModal === 'journal',
          onClick: () => onOpenModal('journal'),
          accentColor: 'blue',
        },
      ],
    },
  ];

  const metricColor = (tone?: SidebarItem['metricTone']) => {
    switch (tone) {
      case 'positive':
        return 'text-[#0ECB81]';
      case 'info':
        return 'text-[#38BDF8]';
      case 'warning':
        return 'text-[#F59E0B]';
      case 'danger':
        return 'text-[#F6465D]';
      default:
        return 'text-[#8B949E]';
    }
  };

  const renderSidebarBody = (isCompact: boolean) => (
    <div className="flex h-full flex-col bg-[#12161F] text-[#E6EDF3]">
      {/* Brand & Collapse Bar */}
      <div
        className={`flex h-12 shrink-0 items-center border-b border-[#222938] ${
          isCompact ? 'justify-center px-2' : 'justify-between px-3.5'
        }`}
      >
        {!isCompact && (
          <div className="min-w-0">
            <div className="text-sm font-bold tracking-tight text-[#E6EDF3] whitespace-nowrap">
              GOLD BTC TERMINAL
            </div>
            <div className="text-[11px] text-[#8B949E] whitespace-nowrap">
              Workflow Navigation
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={onToggleCollapse}
          title={isCompact ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={isCompact ? 'Expand sidebar' : 'Collapse sidebar'}
          className="hidden lg:flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:border-[#38BDF8]/60 hover:text-[#E6EDF3] transition-colors cursor-pointer"
        >
          {isCompact ? (
            <PanelLeftOpen className="h-4 w-4" />
          ) : (
            <PanelLeftClose className="h-4 w-4" />
          )}
        </button>

        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation menu"
          className="lg:hidden flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-white cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Flow-Wise Navigation Steps */}
      <nav
        aria-label="Workflow steps"
        className="flex-1 overflow-y-auto px-2.5 py-3 space-y-4"
      >
        {groups.map((group, idx) => (
          <div
            key={group.stepNumber}
            className={idx > 0 ? 'border-t border-[#1D2432] pt-3' : ''}
          >
            {!isCompact ? (
              <div className="mb-1.5 flex items-center gap-2 px-2">
                <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-[#1C2331] font-mono text-[10px] font-semibold text-[#38BDF8] tabular-nums">
                  {group.stepNumber}
                </span>
                <span className="text-[11px] font-semibold tracking-wide text-[#8B949E] whitespace-nowrap">
                  {group.title}
                </span>
              </div>
            ) : (
              <div
                className="mb-1.5 text-center font-mono text-[10px] font-semibold text-[#6E7681]"
                title={`Step ${group.stepNumber}: ${group.title}`}
              >
                {group.stepNumber}
              </div>
            )}

            <div className="space-y-1">
              {group.items.map((item) => {
                const Icon = item.icon;
                const activeBorder =
                  item.accentColor === 'green'
                    ? 'border-[#0ECB81]/50 bg-[#0ECB81]/10 text-[#E6EDF3]'
                    : 'border-[#38BDF8]/50 bg-[#162032] text-[#E6EDF3]';
                const activeIcon =
                  item.accentColor === 'green' ? 'text-[#0ECB81]' : 'text-[#38BDF8]';

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      item.onClick();
                      onCloseMobile();
                    }}
                    title={isCompact ? `${group.stepNumber}. ${item.label} — ${item.hint}` : undefined}
                    className={`group flex w-full items-center rounded-md border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#38BDF8] ${
                      isCompact
                        ? 'justify-center px-1.5 py-2.5 relative'
                        : 'gap-2.5 px-2.5 py-2 text-left'
                    } ${
                      item.active
                        ? activeBorder
                        : 'border-transparent text-[#C9D1D9] hover:border-[#222938] hover:bg-[#161B26] hover:text-white'
                    }`}
                  >
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        item.active
                          ? activeIcon
                          : 'text-[#8B949E] group-hover:text-[#C9D1D9]'
                      }`}
                    />

                    {!isCompact && (
                      <>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium leading-tight">
                            {item.label}
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] leading-tight text-[#7D8590]">
                            {item.hint}
                          </span>
                        </span>

                        {item.metric !== undefined && (
                          <span
                            className={`shrink-0 font-mono text-[11px] font-semibold tabular-nums whitespace-nowrap ${metricColor(
                              item.metricTone
                            )}`}
                          >
                            {item.metric}
                          </span>
                        )}
                      </>
                    )}

                    {isCompact && item.metric !== undefined && item.metric !== '0' && item.metric !== 'OFF' && (
                      <span className="absolute right-1 top-1 font-mono text-[9px] font-bold text-[#38BDF8] tabular-nums">
                        {item.metric}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>

      {/* Bottom Utility: Terminal Settings */}
      <div className="shrink-0 border-t border-[#222938] p-2.5">
        <button
          type="button"
          onClick={() => {
            onOpenModal('settings');
            onCloseMobile();
          }}
          title={isCompact ? 'Terminal Settings — Indicators, SMC & Feeds' : undefined}
          className={`flex w-full items-center rounded-md border transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#38BDF8] ${
            isCompact ? 'justify-center px-1.5 py-2' : 'gap-2.5 px-2.5 py-2 text-left'
          } ${
            activeModal === 'settings'
              ? 'border-[#38BDF8]/50 bg-[#162032] text-[#E6EDF3]'
              : 'border-transparent text-[#C9D1D9] hover:border-[#222938] hover:bg-[#161B26] hover:text-white'
          }`}
        >
          <SlidersHorizontal
            className={`h-4 w-4 shrink-0 ${
              activeModal === 'settings' ? 'text-[#38BDF8]' : 'text-[#8B949E]'
            }`}
          />
          {!isCompact && (
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium leading-tight">
                Terminal Settings
              </span>
              <span className="mt-0.5 block truncate text-[11px] leading-tight text-[#7D8590]">
                SMC rules, chart &amp; feeds
              </span>
            </span>
          )}
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Fixed / Collapsible Sidebar */}
      <aside
        aria-label="Primary terminal sidebar"
        className={`hidden lg:flex shrink-0 flex-col border-r border-[#222938] bg-[#12161F] transition-[width] duration-150 ${
          collapsed ? 'w-[68px]' : 'w-[256px]'
        }`}
      >
        {renderSidebarBody(collapsed)}
      </aside>

      {/* Mobile / Tablet Drawer Overlay */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-black/65"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside
            aria-label="Mobile terminal navigation"
            className="relative z-10 flex h-full w-[272px] max-w-[85vw] flex-col border-r border-[#222938] bg-[#12161F] shadow-2xl"
          >
            {renderSidebarBody(false)}
          </aside>
        </div>
      )}
    </>
  );
}
