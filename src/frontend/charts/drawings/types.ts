import type { InstrumentSymbol, Timeframe } from '../../../shared/types/index.ts';

export type DrawingToolType =
  | 'select'
  | 'trendline'
  | 'ray'
  | 'extended'
  | 'hline'
  | 'hray'
  | 'vline'
  | 'channel'
  | 'fib'
  | 'rect'
  | 'long'
  | 'short'
  | 'measure'
  | 'arrow'
  | 'brush'
  | 'text';

export type DrawingLineStyle = 'solid' | 'dashed' | 'dotted';

export interface DrawingPoint {
  time: number;
  price: number;
}

export interface ChartDrawing {
  id: string;
  symbol: InstrumentSymbol;
  timeframe: Timeframe;
  type: Exclude<DrawingToolType, 'select'>;
  points: DrawingPoint[];
  color: string;
  lineWidth: 1 | 2 | 3;
  lineStyle: DrawingLineStyle;
  fillOpacity: number;
  extendRight: boolean;
  locked: boolean;
  visible: boolean;
  text?: string;
  createdAt: number;
}

export interface DrawingHitResult {
  drawingId: string;
  handleIndex: number | 'body';
}

export const DRAWING_COLOR_PRESETS: Array<{ label: string; value: string }> = [
  { label: 'Sky Blue', value: '#38BDF8' },
  { label: 'Amber Gold', value: '#F59E0B' },
  { label: 'Emerald', value: '#0ECB81' },
  { label: 'Crimson', value: '#F6465D' },
  { label: 'Violet', value: '#A78BFA' },
  { label: 'Pearl White', value: '#E6EDF3' },
];

export const DEFAULT_FIB_LEVELS: Array<{
  ratio: number;
  label: string;
  color: string;
  highlight?: boolean;
}> = [
  { ratio: 0, label: '0', color: '#94A3B8' },
  { ratio: 0.236, label: '0.236', color: '#64748B' },
  { ratio: 0.382, label: '0.382', color: '#38BDF8' },
  { ratio: 0.5, label: '0.50', color: '#E6EDF3' },
  { ratio: 0.618, label: '0.618', color: '#F59E0B', highlight: true },
  { ratio: 0.65, label: '0.650', color: '#F59E0B', highlight: true },
  { ratio: 0.786, label: '0.786', color: '#A78BFA' },
  { ratio: 1, label: '1', color: '#94A3B8' },
  { ratio: 1.272, label: '1.272', color: '#0ECB81' },
  { ratio: 1.618, label: '1.618', color: '#0ECB81' },
];

export function defaultColorForTool(tool: Exclude<DrawingToolType, 'select'>): string {
  switch (tool) {
    case 'fib':
      return '#F59E0B';
    case 'long':
      return '#0ECB81';
    case 'short':
      return '#F6465D';
    case 'measure':
      return '#A78BFA';
    case 'hline':
    case 'hray':
      return '#38BDF8';
    case 'rect':
      return '#38BDF8';
    case 'text':
      return '#E6EDF3';
    default:
      return '#38BDF8';
  }
}

export function requiredPointsForTool(tool: Exclude<DrawingToolType, 'select'>): number {
  switch (tool) {
    case 'hline':
    case 'hray':
    case 'vline':
    case 'text':
      return 1;
    case 'channel':
      return 3;
    case 'brush':
      return 2;
    default:
      return 2;
  }
}
