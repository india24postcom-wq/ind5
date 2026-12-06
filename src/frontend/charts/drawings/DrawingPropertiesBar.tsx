import { Lock, Pencil, Trash2, Unlock, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import {
  DRAWING_COLOR_PRESETS,
  type ChartDrawing,
  type DrawingLineStyle,
  type DrawingToolType,
} from './types.ts';
import type { TextNoteEditorState } from './useChartDrawingController.ts';

const TOOL_LABELS: Record<Exclude<DrawingToolType, 'select'>, string> = {
  trendline: 'Trend Line',
  ray: 'Trend Ray',
  extended: 'Extended Line',
  hline: 'Horizontal Line',
  hray: 'Horizontal Ray',
  vline: 'Vertical Line',
  channel: 'Parallel Channel',
  fib: 'Fib Retracement',
  rect: 'Zone Box',
  long: 'Long Position',
  short: 'Short Position',
  measure: 'Ruler',
  arrow: 'Arrow',
  brush: 'Brush',
  text: 'Text Note',
};

export function DrawingPropertiesBar({
  activeTool,
  hasDraft,
  selectedDrawing,
  onUpdateDrawing,
  onDeleteDrawing,
  onEditText,
  onCancelTool,
}: {
  activeTool: DrawingToolType;
  hasDraft: boolean;
  selectedDrawing: ChartDrawing | null;
  onUpdateDrawing: (id: string, patch: Partial<ChartDrawing>) => void;
  onDeleteDrawing: (id: string) => void;
  onEditText: () => void;
  onCancelTool: () => void;
}) {
  if (!selectedDrawing && activeTool === 'select') return null;

  if (!selectedDrawing && activeTool !== 'select') {
    const label = TOOL_LABELS[activeTool];
    const hint =
      activeTool === 'hline' || activeTool === 'hray' || activeTool === 'vline' || activeTool === 'text'
        ? 'Click chart to place'
        : activeTool === 'brush'
          ? 'Click and drag to draw'
          : activeTool === 'channel'
            ? hasDraft
              ? 'Click to finish channel width'
              : 'Click start, end, then width'
            : hasDraft
              ? 'Click second point to finish'
              : 'Click first point on chart';

    return (
      <div className="absolute right-3 top-2 z-20 flex items-center gap-2 border border-[#2B3548] bg-[#12161F]/95 px-2.5 py-1 text-[11px] shadow-lg">
        <span className="font-medium text-[#38BDF8]">{label}</span>
        <span className="text-[#8B949E]">{hint}</span>
        <button
          type="button"
          onClick={onCancelTool}
          title="Cancel (Esc)"
          className="text-[#8B949E] hover:text-[#E6EDF3] cursor-pointer"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  if (!selectedDrawing) return null;

  const canExtend =
    selectedDrawing.type === 'trendline' ||
    selectedDrawing.type === 'fib' ||
    selectedDrawing.type === 'channel';

  return (
    <div className="absolute right-3 top-2 z-20 flex flex-wrap items-center gap-1.5 border border-[#2B3548] bg-[#12161F]/95 px-2 py-1 text-[11px] shadow-lg">
      <span className="mr-1 font-medium text-[#E6EDF3] whitespace-nowrap">
        {TOOL_LABELS[selectedDrawing.type]}
      </span>

      <div className="flex items-center gap-1 border-l border-[#222938] pl-1.5">
        {DRAWING_COLOR_PRESETS.map((c) => (
          <button
            key={c.value}
            type="button"
            onClick={() => onUpdateDrawing(selectedDrawing.id, { color: c.value })}
            title={c.label}
            aria-label={`Color ${c.label}`}
            className={`h-3.5 w-3.5 rounded-sm cursor-pointer transition-transform ${
              selectedDrawing.color === c.value ? 'ring-1 ring-white scale-110' : 'opacity-80 hover:opacity-100'
            }`}
            style={{ backgroundColor: c.value }}
          />
        ))}
      </div>

      <div className="flex items-center gap-0.5 border-l border-[#222938] pl-1.5 font-mono text-[10px]">
        {([1, 2, 3] as const).map((w) => (
          <button
            key={w}
            type="button"
            onClick={() => onUpdateDrawing(selectedDrawing.id, { lineWidth: w })}
            className={`px-1.5 py-0.5 rounded cursor-pointer ${
              selectedDrawing.lineWidth === w
                ? 'bg-[#1C2638] text-[#38BDF8]'
                : 'text-[#8B949E] hover:text-[#E6EDF3]'
            }`}
          >
            {w}px
          </button>
        ))}
      </div>

      <div className="flex items-center gap-0.5 border-l border-[#222938] pl-1.5 text-[10px]">
        {(
          [
            ['solid', 'Solid'],
            ['dashed', 'Dash'],
            ['dotted', 'Dot'],
          ] as Array<[DrawingLineStyle, string]>
        ).map(([style, label]) => (
          <button
            key={style}
            type="button"
            onClick={() => onUpdateDrawing(selectedDrawing.id, { lineStyle: style })}
            className={`px-1.5 py-0.5 rounded cursor-pointer ${
              selectedDrawing.lineStyle === style
                ? 'bg-[#1C2638] text-[#38BDF8]'
                : 'text-[#8B949E] hover:text-[#E6EDF3]'
            }`}
          >
            {label}
          </button>
        ))}
      </div>

      {canExtend && (
        <button
          type="button"
          onClick={() =>
            onUpdateDrawing(selectedDrawing.id, { extendRight: !selectedDrawing.extendRight })
          }
          className={`border-l border-[#222938] pl-1.5 text-[10px] cursor-pointer whitespace-nowrap ${
            selectedDrawing.extendRight ? 'text-[#38BDF8]' : 'text-[#8B949E] hover:text-[#E6EDF3]'
          }`}
        >
          Extend
        </button>
      )}

      {selectedDrawing.type === 'text' && (
        <button
          type="button"
          onClick={onEditText}
          title="Edit Note Text"
          className="flex items-center gap-1 border-l border-[#222938] pl-1.5 text-[10px] text-[#38BDF8] hover:underline cursor-pointer"
        >
          <Pencil className="h-3 w-3" />
          <span>Edit</span>
        </button>
      )}

      <button
        type="button"
        onClick={() => onUpdateDrawing(selectedDrawing.id, { locked: !selectedDrawing.locked })}
        title={selectedDrawing.locked ? 'Unlock Drawing' : 'Lock Drawing'}
        aria-label={selectedDrawing.locked ? 'Unlock Drawing' : 'Lock Drawing'}
        className={`border-l border-[#222938] pl-1.5 cursor-pointer ${
          selectedDrawing.locked ? 'text-[#F59E0B]' : 'text-[#8B949E] hover:text-[#E6EDF3]'
        }`}
      >
        {selectedDrawing.locked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
      </button>

      <button
        type="button"
        onClick={() => onDeleteDrawing(selectedDrawing.id)}
        title="Delete Drawing (Del)"
        aria-label="Delete Drawing"
        className="border-l border-[#222938] pl-1.5 text-[#F6465D] hover:text-[#FF6B81] cursor-pointer"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function ChartTextNoteModal({
  editor,
  onCommit,
  onCancel,
}: {
  editor: TextNoteEditorState | null;
  onCommit: (text: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState('');
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (editor) {
      setVal(editor.value);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [editor]);

  if (!editor) return null;

  return (
    <div
      className="absolute z-30 border border-[#38BDF8]/60 bg-[#12161F] p-2 shadow-xl"
      style={{
        left: Math.max(12, Math.min(editor.x, 420)),
        top: Math.max(40, Math.min(editor.y, 340)),
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          onCommit(val);
        }}
        className="flex items-center gap-1.5"
      >
        <input
          ref={inputRef}
          type="text"
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              onCancel();
            }
          }}
          placeholder="Chart note..."
          className="w-48 border border-[#2B3548] bg-[#0B0E14] px-2 py-1 text-xs text-[#E6EDF3] outline-none focus:border-[#38BDF8]"
        />
        <button
          type="submit"
          className="bg-[#38BDF8] px-2.5 py-1 text-[11px] font-semibold text-[#0B0E14] hover:bg-[#7DD3FC] cursor-pointer whitespace-nowrap"
        >
          Save
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="border border-[#2B3548] px-2 py-1 text-[11px] text-[#8B949E] hover:text-[#E6EDF3] cursor-pointer whitespace-nowrap"
        >
          Cancel
        </button>
      </form>
    </div>
  );
}
