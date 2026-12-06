import {
  Eye,
  EyeOff,
  Lock,
  Magnet,
  MousePointer,
  Paintbrush,
  Ruler,
  Square,
  Trash2,
  Type,
  Undo2,
  Unlock,
} from 'lucide-react';
import type { ReactNode } from 'react';
import type { DrawingToolType } from './types.ts';

interface ToolButtonDef {
  id: DrawingToolType;
  label: string;
  shortcut?: string;
  icon: ReactNode;
}

function SvgIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 18 18"
      className="h-4 w-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const DRAWING_TOOLS: ToolButtonDef[] = [
  {
    id: 'select',
    label: 'Select / Pan',
    shortcut: 'Esc',
    icon: <MousePointer className="h-3.5 w-3.5" />,
  },
  {
    id: 'trendline',
    label: 'Trend Line',
    shortcut: 'Alt+T',
    icon: (
      <SvgIcon>
        <line x1="3" y1="14" x2="15" y2="4" />
        <circle cx="3" cy="14" r="1.3" fill="currentColor" />
        <circle cx="15" cy="4" r="1.3" fill="currentColor" />
      </SvgIcon>
    ),
  },
  {
    id: 'ray',
    label: 'Trend Ray',
    icon: (
      <SvgIcon>
        <line x1="3" y1="14" x2="16" y2="3" />
        <circle cx="4" cy="13" r="1.4" fill="currentColor" />
        <polyline points="12,3 16,3 16,7" />
      </SvgIcon>
    ),
  },
  {
    id: 'extended',
    label: 'Extended Line',
    icon: (
      <SvgIcon>
        <line x1="2" y1="15" x2="16" y2="3" />
        <circle cx="7" cy="10.7" r="1.3" fill="currentColor" />
        <circle cx="11.5" cy="6.8" r="1.3" fill="currentColor" />
      </SvgIcon>
    ),
  },
  {
    id: 'hline',
    label: 'Horizontal Line',
    shortcut: 'Alt+H',
    icon: (
      <SvgIcon>
        <line x1="2" y1="9" x2="16" y2="9" />
        <circle cx="9" cy="9" r="1.4" fill="currentColor" />
      </SvgIcon>
    ),
  },
  {
    id: 'hray',
    label: 'Horizontal Ray',
    icon: (
      <SvgIcon>
        <line x1="4" y1="9" x2="16" y2="9" />
        <circle cx="4" cy="9" r="1.5" fill="currentColor" />
      </SvgIcon>
    ),
  },
  {
    id: 'vline',
    label: 'Vertical Line',
    shortcut: 'Alt+V',
    icon: (
      <SvgIcon>
        <line x1="9" y1="2" x2="9" y2="16" />
        <circle cx="9" cy="9" r="1.4" fill="currentColor" />
      </SvgIcon>
    ),
  },
  {
    id: 'channel',
    label: 'Parallel Channel',
    shortcut: 'Alt+C',
    icon: (
      <SvgIcon>
        <line x1="2" y1="11" x2="15" y2="3" />
        <line x1="3" y1="15" x2="16" y2="7" />
        <line x1="2.5" y1="13" x2="15.5" y2="5" strokeDasharray="2 2" strokeWidth="1" />
      </SvgIcon>
    ),
  },
  {
    id: 'fib',
    label: 'Fib Retracement',
    shortcut: 'Alt+F',
    icon: (
      <SvgIcon>
        <line x1="2" y1="4" x2="16" y2="4" />
        <line x1="2" y1="7.5" x2="16" y2="7.5" strokeDasharray="2 1.5" />
        <line x1="2" y1="11" x2="16" y2="11" />
        <line x1="2" y1="14.5" x2="16" y2="14.5" />
      </SvgIcon>
    ),
  },
  {
    id: 'rect',
    label: 'Zone / Rectangle',
    shortcut: 'Alt+R',
    icon: <Square className="h-3.5 w-3.5" />,
  },
  {
    id: 'long',
    label: 'Long Position (R:R)',
    icon: (
      <SvgIcon>
        <rect x="3" y="3" width="12" height="5.5" fill="rgba(14,203,129,0.28)" stroke="#0ECB81" />
        <rect x="3" y="9.5" width="12" height="4.5" fill="rgba(246,70,93,0.28)" stroke="#F6465D" />
      </SvgIcon>
    ),
  },
  {
    id: 'short',
    label: 'Short Position (R:R)',
    icon: (
      <SvgIcon>
        <rect x="3" y="3" width="12" height="4.5" fill="rgba(246,70,93,0.28)" stroke="#F6465D" />
        <rect x="3" y="8.5" width="12" height="5.5" fill="rgba(14,203,129,0.28)" stroke="#0ECB81" />
      </SvgIcon>
    ),
  },
  {
    id: 'measure',
    label: 'Measure / Ruler',
    shortcut: 'Alt+M',
    icon: <Ruler className="h-3.5 w-3.5" />,
  },
  {
    id: 'arrow',
    label: 'Arrow',
    icon: (
      <SvgIcon>
        <line x1="3" y1="14" x2="14" y2="4" />
        <polyline points="9,4 14,4 14,9" />
      </SvgIcon>
    ),
  },
  {
    id: 'brush',
    label: 'Freehand Brush',
    icon: <Paintbrush className="h-3.5 w-3.5" />,
  },
  {
    id: 'text',
    label: 'Text Note',
    icon: <Type className="h-3.5 w-3.5" />,
  },
];

export function ChartDrawingToolbar({
  activeTool,
  onSelectTool,
  magnetEnabled,
  onToggleMagnet,
  keepDrawingMode,
  onToggleKeepDrawing,
  showDrawings,
  onToggleShowDrawings,
  drawingCount,
  canUndo,
  onUndo,
  onClearAll,
}: {
  activeTool: DrawingToolType;
  onSelectTool: (tool: DrawingToolType) => void;
  magnetEnabled: boolean;
  onToggleMagnet: () => void;
  keepDrawingMode: boolean;
  onToggleKeepDrawing: () => void;
  showDrawings: boolean;
  onToggleShowDrawings: () => void;
  drawingCount: number;
  canUndo: boolean;
  onUndo: () => void;
  onClearAll: () => void;
}) {
  return (
    <aside
      aria-label="Chart Drawing Tools"
      className="flex w-10 shrink-0 flex-col items-center justify-between border-r border-[#222938] bg-[#12161F] py-1.5 select-none overflow-y-auto"
    >
      <div className="flex flex-col items-center gap-0.5">
        {DRAWING_TOOLS.map((tool) => {
          const isActive = activeTool === tool.id;
          const title = tool.shortcut ? `${tool.label} (${tool.shortcut})` : tool.label;
          return (
            <button
              key={tool.id}
              type="button"
              onClick={() => onSelectTool(tool.id)}
              title={title}
              aria-label={title}
              aria-pressed={isActive}
              className={`flex h-7 w-7 items-center justify-center rounded transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#38BDF8] ${
                isActive
                  ? 'bg-[#1C2638] text-[#38BDF8] ring-1 ring-[#38BDF8]/50'
                  : 'text-[#8B949E] hover:bg-[#1A2130] hover:text-[#E6EDF3]'
              }`}
            >
              {tool.icon}
            </button>
          );
        })}
      </div>

      <div className="mt-2 flex flex-col items-center gap-0.5 border-t border-[#222938] pt-1.5">
        <button
          type="button"
          onClick={onToggleMagnet}
          title="OHLC Magnet Snap"
          aria-label="OHLC Magnet Snap"
          aria-pressed={magnetEnabled}
          className={`flex h-7 w-7 items-center justify-center rounded transition-colors cursor-pointer ${
            magnetEnabled
              ? 'bg-[#1C2638] text-[#38BDF8]'
              : 'text-[#8B949E] hover:bg-[#1A2130] hover:text-[#E6EDF3]'
          }`}
        >
          <Magnet className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onToggleKeepDrawing}
          title="Stay in Drawing Mode"
          aria-label="Stay in Drawing Mode"
          aria-pressed={keepDrawingMode}
          className={`flex h-7 w-7 items-center justify-center rounded transition-colors cursor-pointer ${
            keepDrawingMode
              ? 'bg-[#1C2638] text-[#F59E0B]'
              : 'text-[#8B949E] hover:bg-[#1A2130] hover:text-[#E6EDF3]'
          }`}
        >
          {keepDrawingMode ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
        </button>

        <button
          type="button"
          onClick={onToggleShowDrawings}
          title={showDrawings ? 'Hide Manual Drawings' : 'Show Manual Drawings'}
          aria-label={showDrawings ? 'Hide Manual Drawings' : 'Show Manual Drawings'}
          aria-pressed={!showDrawings}
          className={`flex h-7 w-7 items-center justify-center rounded transition-colors cursor-pointer ${
            !showDrawings
              ? 'bg-[#1C2638] text-[#F59E0B]'
              : 'text-[#8B949E] hover:bg-[#1A2130] hover:text-[#E6EDF3]'
          }`}
        >
          {showDrawings ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
        </button>

        <button
          type="button"
          onClick={onUndo}
          disabled={!canUndo}
          title="Undo Drawing Action (Ctrl+Z)"
          aria-label="Undo Drawing Action"
          className="flex h-7 w-7 items-center justify-center rounded text-[#8B949E] transition-colors hover:bg-[#1A2130] hover:text-[#E6EDF3] disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
        >
          <Undo2 className="h-3.5 w-3.5" />
        </button>

        <button
          type="button"
          onClick={onClearAll}
          disabled={drawingCount === 0}
          title={`Clear All Drawings (${drawingCount})`}
          aria-label="Clear All Drawings"
          className="flex h-7 w-7 items-center justify-center rounded text-[#8B949E] transition-colors hover:bg-[#F6465D]/15 hover:text-[#F6465D] disabled:opacity-35 disabled:pointer-events-none cursor-pointer"
        >
          <Trash2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </aside>
  );
}
