import {
  LogOut,
  Maximize2,
  Menu,
  Minimize2,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import {
  COMMON_TIMEZONES,
  getInstrumentMeta,
  INSTRUMENTS,
} from '../../shared/constants/index.ts';
import { useAuth } from '../state/auth-context.tsx';
import { useTerminal } from '../state/terminal-context.tsx';
import { WORKSPACE_META, type WorkspaceMode } from './TerminalSidebar.tsx';

export function TerminalHeader({
  workspaceMode,
  onOpenMobileSidebar,
  isFullscreen,
  onToggleFullscreen,
}: {
  workspaceMode: WorkspaceMode;
  onOpenMobileSidebar: () => void;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
}) {
  const { user, logout } = useAuth();
  const {
    symbol,
    selectSymbol,
    quotes,
    providers,
    timezone,
    setTimezone,
    soundEnabled,
    setSoundEnabled,
    socketConnected,
  } = useTerminal();

  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);

  const meta = getInstrumentMeta(symbol);
  const quote = quotes[symbol];
  const provider = providers[symbol];
  const pageMeta = WORKSPACE_META[workspaceMode];

  const timeFormatted = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(now));

  const pct = quote?.changePercent24h ?? 0;
  const pctPositive = pct >= 0;
  const conn = quote?.connectionStatus ?? provider?.connectionStatus ?? 'CONNECTING';

  return (
    <header className="flex min-h-[48px] w-full shrink-0 flex-wrap items-center justify-between gap-x-4 gap-y-2 border-b border-[#222938] bg-[#12161F] px-3 sm:px-4 py-1.5">
      {/* Left: Mobile Sidebar Toggle + Current Step Context */}
      <div className="flex items-center gap-2.5 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileSidebar}
          aria-label="Open navigation menu"
          className="lg:hidden flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#222938] bg-[#0B0E14] text-[#C9D1D9] hover:border-[#38BDF8] hover:text-white cursor-pointer"
        >
          <Menu className="h-4 w-4" />
        </button>

        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs whitespace-nowrap">
            <span className="hidden sm:inline text-[#8B949E]">{pageMeta.step}</span>
            <span className="hidden sm:inline text-[#4B5563]" aria-hidden="true">
              /
            </span>
            <h1 className="font-semibold text-[#E6EDF3] truncate">{pageMeta.title}</h1>
          </div>
          <p className="hidden 2xl:block text-[11px] text-[#7D8590] truncate">
            {pageMeta.description}
          </p>
        </div>
      </div>

      {/* Center: Quick Market Switcher + Live Quote Telemetry */}
      <div className="flex flex-wrap items-center gap-3 min-w-0">
        <div
          role="group"
          aria-label="Select trading instrument"
          className="hidden md:flex items-center rounded-md border border-[#222938] bg-[#0B0E14] p-0.5"
        >
          {INSTRUMENTS.map((inst) => {
            const active = inst.symbol === symbol;
            return (
              <button
                key={inst.symbol}
                type="button"
                onClick={() => selectSymbol(inst.symbol)}
                className={`rounded px-2 py-1 font-mono text-[11px] transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  active
                    ? 'bg-[#1C2638] font-semibold text-[#38BDF8]'
                    : 'text-[#8B949E] hover:text-[#E6EDF3]'
                }`}
              >
                {inst.symbol}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2.5 whitespace-nowrap shrink-0">
          <span className="md:hidden font-mono text-xs font-semibold text-[#E6EDF3]">
            {symbol}
          </span>
          <div className="flex items-baseline gap-1.5 font-mono tabular-nums">
            <span className="text-sm font-semibold text-[#E6EDF3]">
              {quote && quote.price > 0 ? quote.price.toFixed(meta.pricePrecision) : '—'}
            </span>
            {quote && quote.price > 0 && (
              <span
                className={`text-xs font-medium ${pctPositive ? 'text-[#0ECB81]' : 'text-[#F6465D]'}`}
              >
                {pctPositive ? '+' : ''}
                {pct.toFixed(2)}%
              </span>
            )}
          </div>

          {quote?.bid !== undefined && quote?.ask !== undefined && (
            <div className="hidden xl:flex items-center gap-1.5 font-mono text-[11px] text-[#8B949E] tabular-nums">
              <span>
                B <span className="text-[#C9D1D9]">{quote.bid.toFixed(meta.pricePrecision)}</span>
              </span>
              <span aria-hidden="true">/</span>
              <span>
                A <span className="text-[#C9D1D9]">{quote.ask.toFixed(meta.pricePrecision)}</span>
              </span>
            </div>
          )}

          <div className="hidden sm:flex items-center gap-1.5 border-l border-[#222938] pl-2.5 text-[11px] text-[#8B949E]">
            <span className="hidden xl:inline text-[#C9D1D9]">
              {provider?.providerName ?? 'Connecting...'}
            </span>
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                conn === 'CONNECTED' && socketConnected
                  ? 'bg-[#0ECB81]'
                  : conn === 'CREDENTIALS_REQUIRED' || conn === 'DELAYED' || conn === 'RECONNECTING'
                    ? 'bg-[#F59E0B]'
                    : 'bg-[#F6465D]'
              }`}
            />
            <span
              className={`font-mono text-[11px] ${
                conn === 'CONNECTED'
                  ? 'text-[#0ECB81]'
                  : conn === 'CREDENTIALS_REQUIRED'
                    ? 'text-[#F59E0B]'
                    : 'text-[#C9D1D9]'
              }`}
            >
              {conn}
            </span>
          </div>
        </div>
      </div>

      {/* Right: Clock, Audio, Fullscreen & Account */}
      <div className="flex items-center gap-1.5 shrink-0">
        <div className="flex items-center rounded-md border border-[#222938] bg-[#0B0E14] px-2 py-1 font-mono text-[11px] text-[#C9D1D9] tabular-nums">
          <span>{timeFormatted}</span>
          <select
            aria-label="Timezone"
            value={timezone}
            onChange={(e) => setTimezone(e.target.value)}
            className="ml-1.5 bg-transparent text-[#38BDF8] outline-none cursor-pointer"
          >
            {COMMON_TIMEZONES.map((tz) => (
              <option key={tz.id} value={tz.id} className="bg-[#12161F] text-[#E6EDF3]">
                {tz.label}
              </option>
            ))}
          </select>
        </div>

        <button
          type="button"
          onClick={() => setSoundEnabled(!soundEnabled)}
          title={soundEnabled ? 'Mute Alert Sound' : 'Enable Alert Sound'}
          aria-label={soundEnabled ? 'Mute Alert Sound' : 'Enable Alert Sound'}
          className="flex h-7 w-7 items-center justify-center rounded-md border border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-[#E6EDF3] cursor-pointer"
        >
          {soundEnabled ? (
            <Volume2 className="h-3.5 w-3.5 text-[#38BDF8]" />
          ) : (
            <VolumeX className="h-3.5 w-3.5" />
          )}
        </button>

        <button
          type="button"
          onClick={onToggleFullscreen}
          title="Toggle Terminal Fullscreen"
          aria-label="Toggle Terminal Fullscreen"
          className="hidden sm:flex h-7 w-7 items-center justify-center rounded-md border border-[#222938] bg-[#0B0E14] text-[#8B949E] hover:text-[#E6EDF3] cursor-pointer"
        >
          {isFullscreen ? (
            <Minimize2 className="h-3.5 w-3.5" />
          ) : (
            <Maximize2 className="h-3.5 w-3.5" />
          )}
        </button>

        <div className="flex items-center gap-1.5 rounded-md border border-[#222938] bg-[#0B0E14] pl-2 pr-1 py-0.5">
          {user?.email && (
            <span
              className="hidden xl:inline max-w-[140px] truncate font-mono text-[11px] text-[#8B949E]"
              title={user.email}
            >
              {user.email}
            </span>
          )}
          <button
            type="button"
            onClick={() => void logout()}
            title={user?.email ? `Sign out (${user.email})` : 'Logout'}
            aria-label="Logout"
            className="flex items-center gap-1 rounded border border-[#F6465D]/40 bg-[#F6465D]/15 px-2 py-0.5 text-[11px] font-semibold text-[#F6465D] hover:border-[#F6465D] hover:bg-[#F6465D]/25 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <LogOut className="h-3 w-3" />
            <span>Logout</span>
          </button>
        </div>
      </div>
    </header>
  );
}
