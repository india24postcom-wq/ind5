import { Activity, Filter, ShieldCheck } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { InstrumentSymbol, Timeframe } from '../../shared/types/index.ts';
import { useTerminal } from '../state/terminal-context.tsx';
import { StrategyFilterPickPanel } from './StrategyFilterPickPanel.tsx';
import { StrategyManagerDashboard } from './StrategyManagerDashboard.tsx';

export type StrategiesPageView = 'matrix' | 'picker';

export function StrategiesPage({
  initialView = 'matrix',
  onBackToDesk,
  onOpenMainSignals,
  onOpenDiscovery,
  onOpenLiveStrategy,
  onSwitchToChart,
}: {
  initialView?: StrategiesPageView;
  onBackToDesk: () => void;
  onOpenMainSignals: () => void;
  onOpenDiscovery: () => void;
  onOpenLiveStrategy: () => void;
  onSwitchToChart: (sym: InstrumentSymbol, tf: Timeframe) => void;
}) {
  const { liveStrategyBasket, signals } = useTerminal();
  const [activeView, setActiveView] = useState<StrategiesPageView>(initialView);

  useEffect(() => {
    setActiveView(initialView);
  }, [initialView]);

  const armedCount = liveStrategyBasket?.enabled ? liveStrategyBasket.strategies.length : 0;
  const openSignalsCount = signals.filter(
    (s) => !['TP3_HIT', 'STOPPED', 'INVALIDATED', 'EXPIRED', 'CANCELLED'].includes(s.state)
  ).length;

  return (
    <div className="flex-1 overflow-y-auto bg-[#0B0E14] px-4 py-4 sm:px-6">
      <div className="mx-auto max-w-[1440px] space-y-4">
        {/* Unified Strategies Navigation Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 border border-[#222938] bg-[#12161F] px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-1 rounded-md border border-[#222938] bg-[#0B0E14] p-1">
              <button
                type="button"
                onClick={() => setActiveView('matrix')}
                className={`flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeView === 'matrix'
                    ? 'bg-[#1C2638] text-[#38BDF8]'
                    : 'text-[#8B949E] hover:text-[#E6EDF3]'
                }`}
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                <span>Armed Matrix ({armedCount})</span>
              </button>
              <button
                type="button"
                onClick={() => setActiveView('picker')}
                className={`flex items-center gap-1.5 rounded px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeView === 'picker'
                    ? 'bg-[#1C2638] text-[#0ECB81]'
                    : 'text-[#8B949E] hover:text-[#E6EDF3]'
                }`}
              >
                <Filter className="h-3.5 w-3.5" />
                <span>Filter &amp; Pick</span>
              </button>
            </div>

            <span className="hidden md:inline font-mono text-[11px] text-[#8B949E] tabular-nums">
              {liveStrategyBasket?.enabled
                ? `${armedCount} armed · ${liveStrategyBasket.assignments?.length || 1} slot(s)`
                : 'No strategies actively armed'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onBackToDesk}
              className="border border-[#222938] bg-[#0B0E14] px-3 py-1.5 text-xs text-[#C9D1D9] hover:border-[#38BDF8] hover:text-white whitespace-nowrap shrink-0 cursor-pointer"
            >
              Back to Desk
            </button>
            <button
              type="button"
              onClick={onOpenMainSignals}
              className="flex items-center gap-1.5 border border-[#0ECB81]/60 bg-[#0ECB81]/10 px-3 py-1.5 text-xs font-semibold text-[#0ECB81] hover:bg-[#0ECB81]/20 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Activity className="h-3.5 w-3.5" />
              <span>Main Signals ({openSignalsCount})</span>
            </button>
          </div>
        </div>

        {activeView === 'matrix' ? (
          <StrategyManagerDashboard
            variant="modal"
            onOpenFilterStrategies={() => setActiveView('picker')}
            onOpenDiscovery={onOpenDiscovery}
            onOpenLiveStrategy={onOpenLiveStrategy}
            onSwitchToChart={onSwitchToChart}
          />
        ) : (
          <StrategyFilterPickPanel
            onSwitchToMatrix={() => setActiveView('matrix')}
            onOpenMainSignals={onOpenMainSignals}
          />
        )}
      </div>
    </div>
  );
}
