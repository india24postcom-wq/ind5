import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  PrimitiveHoveredItem,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';
import { TIMEFRAME_SECONDS } from '../../../shared/constants/index.ts';
import type { Candle, Timeframe } from '../../../shared/types/index.ts';
import {
  DEFAULT_FIB_LEVELS,
  type ChartDrawing,
  type DrawingHitResult,
  type DrawingPoint,
} from './types.ts';

interface DrawingOverlayState {
  candles: Candle[];
  timeframe: Timeframe;
  precision: number;
  drawings: ChartDrawing[];
  draftDrawing: ChartDrawing | null;
  selectedId: string | null;
  hoveredId: string | null;
  showDrawings: boolean;
}

interface ComputedHitTarget {
  drawingId: string;
  handleIndex: number | 'body';
  kind: 'point' | 'segment' | 'rect';
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  polyline?: Array<{ x: number; y: number }>;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return `rgba(56, 189, 248, ${alpha})`;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function pointToSegmentDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function extendRayToBounds(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number,
  height: number,
  bothDirections: boolean
): { sx: number; sy: number; ex: number; ey: number } {
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (Math.abs(dx) < 1e-5 && Math.abs(dy) < 1e-5) {
    return { sx: x1, sy: y1, ex: x2, ey: y2 };
  }
  const scale = Math.max(width, height, 2000) * 2 / Math.max(1e-5, Math.hypot(dx, dy));
  return {
    sx: bothDirections ? x1 - dx * scale : x1,
    sy: bothDirections ? y1 - dy * scale : y1,
    ex: x1 + dx * scale,
    ey: y1 + dy * scale,
  };
}

function formatDuration(sec: number): string {
  const abs = Math.abs(Math.round(sec));
  if (abs < 3600) return `${Math.round(abs / 60)}m`;
  if (abs < 86400) {
    const h = Math.floor(abs / 3600);
    const m = Math.round((abs % 3600) / 60);
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(abs / 86400);
  const h = Math.round((abs % 86400) / 3600);
  return h > 0 ? `${d}d ${h}h` : `${d}d`;
}

class ManualDrawingsRenderer implements IPrimitivePaneRenderer {
  private readonly chart: IChartApi;
  private readonly series: ISeriesApi<SeriesType>;
  private readonly getState: () => DrawingOverlayState;
  private readonly onTargetsUpdated: (targets: ComputedHitTarget[]) => void;

  constructor(
    chart: IChartApi,
    series: ISeriesApi<SeriesType>,
    getState: () => DrawingOverlayState,
    onTargetsUpdated: (targets: ComputedHitTarget[]) => void
  ) {
    this.chart = chart;
    this.series = series;
    this.getState = getState;
    this.onTargetsUpdated = onTargetsUpdated;
  }

  public draw(target: {
    useMediaCoordinateSpace: (
      cb: (scope: {
        context: CanvasRenderingContext2D;
        mediaSize: { width: number; height: number };
      }) => void
    ) => void;
  }): void {
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const state = this.getState();
      const { candles, timeframe, precision, drawings, draftDrawing, selectedId, hoveredId, showDrawings } = state;
      if (candles.length === 0) {
        this.onTargetsUpdated([]);
        return;
      }

      const timeScale = this.chart.timeScale();
      const width = mediaSize.width;
      const height = mediaSize.height;
      const intervalSec = TIMEFRAME_SECONDS[timeframe] || 900;
      const firstTime = candles[0].time;
      const lastTime = candles[candles.length - 1].time;
      const lastIdx = candles.length - 1;

      const timeToLogical = (t: number): number => {
        if (t < firstTime) return (t - firstTime) / intervalSec;
        if (t > lastTime) return lastIdx + (t - lastTime) / intervalSec;
        let lo = 0;
        let hi = lastIdx;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (candles[mid].time < t) lo = mid + 1;
          else hi = mid;
        }
        if (lo > 0 && candles[lo].time !== t) {
          const prev = candles[lo - 1].time;
          const next = candles[lo].time;
          if (next > prev) {
            return lo - 1 + (t - prev) / (next - prev);
          }
        }
        return lo;
      };

      const timeToX = (t: number): number | null => {
        if (t >= firstTime && t <= lastTime) {
          const direct = timeScale.timeToCoordinate(t as Time);
          if (direct !== null) return direct;
        }
        const logical = timeToLogical(t);
        return timeScale.logicalToCoordinate(logical as Logical);
      };

      const priceToY = (p: number): number | null => this.series.priceToCoordinate(p);

      const applyLineDash = (style: ChartDrawing['lineStyle']) => {
        if (style === 'dashed') ctx.setLineDash([6, 4]);
        else if (style === 'dotted') ctx.setLineDash([2, 3]);
        else ctx.setLineDash([]);
      };

      const targets: ComputedHitTarget[] = [];
      const itemsToRender: ChartDrawing[] = [];
      if (showDrawings) {
        for (const d of drawings) {
          if (d.visible) itemsToRender.push(d);
        }
      }
      if (draftDrawing) {
        itemsToRender.push(draftDrawing);
      }

      ctx.save();

      for (const d of itemsToRender) {
        const isDraft = draftDrawing?.id === d.id;
        const isSelected = !isDraft && selectedId === d.id;
        const isHovered = !isDraft && hoveredId === d.id;
        const strokeWidth = isSelected || isHovered ? Math.min(4, d.lineWidth + 1) : d.lineWidth;

        const mapped = d.points.map((pt) => ({
          pt,
          x: timeToX(pt.time),
          y: priceToY(pt.price),
        }));

        const registerHandle = (idx: number, hx: number, hy: number) => {
          if (!isDraft) {
            targets.push({
              drawingId: d.id,
              handleIndex: idx,
              kind: 'point',
              x1: hx,
              y1: hy,
              x2: hx,
              y2: hy,
            });
          }
          if (isSelected) {
            ctx.save();
            ctx.setLineDash([]);
            ctx.fillStyle = '#0B0E14';
            ctx.strokeStyle = d.locked ? '#F59E0B' : '#38BDF8';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(hx, hy, 5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        };

        if (d.type === 'hline' && mapped[0]?.y !== null && mapped[0]?.y !== undefined) {
          const y = mapped[0].y;
          ctx.save();
          ctx.strokeStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.setLineDash([]);

          const tag = d.text ? `${d.text} · ${d.points[0].price.toFixed(precision)}` : d.points[0].price.toFixed(precision);
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = ctx.measureText(tag).width + 10;
          ctx.fillStyle = d.color;
          ctx.fillRect(Math.max(4, width - tw - 4), y - 9, tw, 17);
          ctx.fillStyle = '#0B0E14';
          ctx.fillText(tag, Math.max(9, width - tw + 1), y + 3);
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: 0, y1: y, x2: width, y2: y });
          }
          const hx = mapped[0].x ?? width * 0.5;
          registerHandle(0, Math.max(18, Math.min(width - 18, hx)), y);
          continue;
        }

        if (d.type === 'hray' && mapped[0]?.x !== null && mapped[0]?.y !== null && mapped[0]?.x !== undefined && mapped[0]?.y !== undefined) {
          const { x, y } = mapped[0];
          ctx.save();
          ctx.strokeStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.beginPath();
          ctx.moveTo(x, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.setLineDash([]);
          const tag = d.points[0].price.toFixed(precision);
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = ctx.measureText(tag).width + 8;
          ctx.fillStyle = hexToRgba(d.color, 0.2);
          ctx.fillRect(Math.max(x + 4, width - tw - 4), y - 15, tw, 13);
          ctx.fillStyle = d.color;
          ctx.fillText(tag, Math.max(x + 8, width - tw), y - 5);
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: x, y1: y, x2: width, y2: y });
          }
          registerHandle(0, x, y);
          continue;
        }

        if (d.type === 'vline' && mapped[0]?.x !== null && mapped[0]?.x !== undefined) {
          const x = mapped[0].x;
          ctx.save();
          ctx.strokeStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.beginPath();
          ctx.moveTo(x, 0);
          ctx.lineTo(x, height);
          ctx.stroke();
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: x, y1: 0, x2: x, y2: height });
          }
          const hy = mapped[0].y ?? height * 0.5;
          registerHandle(0, x, Math.max(18, Math.min(height - 18, hy)));
          continue;
        }

        if (d.type === 'text' && mapped[0]?.x !== null && mapped[0]?.y !== null && mapped[0]?.x !== undefined && mapped[0]?.y !== undefined) {
          const { x, y } = mapped[0];
          const label = d.text?.trim() || 'Note';
          ctx.save();
          ctx.font = '500 11px "Plus Jakarta Sans", sans-serif';
          const lines = label.split('\n');
          const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width), 36);
          const boxW = maxW + 14;
          const boxH = lines.length * 15 + 10;
          ctx.fillStyle = 'rgba(18, 22, 31, 0.92)';
          ctx.strokeStyle = isSelected ? '#38BDF8' : d.color;
          ctx.lineWidth = isSelected ? 1.5 : 1;
          ctx.fillRect(x, y - boxH, boxW, boxH);
          ctx.strokeRect(x, y - boxH, boxW, boxH);
          ctx.fillStyle = d.color;
          lines.forEach((line, idx) => {
            ctx.fillText(line, x + 7, y - boxH + 15 + idx * 15);
          });
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'rect', x1: x, y1: y - boxH, x2: x + boxW, y2: y });
          }
          registerHandle(0, x, y);
          continue;
        }

        if (d.type === 'brush') {
          const pts = mapped.filter((m): m is { pt: DrawingPoint; x: number; y: number } => m.x !== null && m.y !== null);
          if (pts.length >= 2) {
            ctx.save();
            ctx.strokeStyle = d.color;
            ctx.lineWidth = strokeWidth;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
            applyLineDash(d.lineStyle);
            ctx.beginPath();
            ctx.moveTo(pts[0].x, pts[0].y);
            for (let i = 1; i < pts.length; i++) {
              ctx.lineTo(pts[i].x, pts[i].y);
            }
            ctx.stroke();
            ctx.restore();

            if (!isDraft) {
              targets.push({
                drawingId: d.id,
                handleIndex: 'body',
                kind: 'segment',
                x1: pts[0].x,
                y1: pts[0].y,
                x2: pts[pts.length - 1].x,
                y2: pts[pts.length - 1].y,
                polyline: pts.map((p) => ({ x: p.x, y: p.y })),
              });
            }
            if (isSelected) {
              registerHandle(0, pts[0].x, pts[0].y);
              registerHandle(pts.length - 1, pts[pts.length - 1].x, pts[pts.length - 1].y);
            }
          }
          continue;
        }

        if (mapped.length < 2) continue;
        const m0 = mapped[0];
        const m1 = mapped[1];
        if (m0.x === null || m0.y === null || m1.x === null || m1.y === null) continue;
        const x1 = m0.x;
        const y1 = m0.y;
        const x2 = m1.x;
        const y2 = m1.y;

        if (d.type === 'trendline' || d.type === 'ray' || d.type === 'extended') {
          const shouldExtendRight = d.type === 'ray' || d.type === 'extended' || d.extendRight;
          const both = d.type === 'extended';
          const ray = shouldExtendRight
            ? extendRayToBounds(x1, y1, x2, y2, width, height, both)
            : { sx: x1, sy: y1, ex: x2, ey: y2 };

          ctx.save();
          ctx.strokeStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.beginPath();
          ctx.moveTo(ray.sx, ray.sy);
          ctx.lineTo(ray.ex, ray.ey);
          ctx.stroke();
          ctx.setLineDash([]);

          if (isDraft || isSelected) {
            const dp = d.points[1].price - d.points[0].price;
            const pct = (dp / Math.max(1e-8, d.points[0].price)) * 100;
            const label = `${dp >= 0 ? '+' : ''}${dp.toFixed(precision)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
            ctx.font = '500 10px "JetBrains Mono", monospace';
            const tw = ctx.measureText(label).width + 10;
            const lx = Math.max(6, Math.min(width - tw - 6, (x1 + x2) / 2 - tw / 2));
            const ly = Math.max(18, Math.min(height - 10, (y1 + y2) / 2 - 10));
            ctx.fillStyle = 'rgba(11, 14, 20, 0.9)';
            ctx.fillRect(lx, ly - 13, tw, 16);
            ctx.fillStyle = d.color;
            ctx.fillText(label, lx + 5, ly - 1);
          }
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: ray.sx, y1: ray.sy, x2: ray.ex, y2: ray.ey });
          }
          registerHandle(0, x1, y1);
          registerHandle(1, x2, y2);
          continue;
        }

        if (d.type === 'arrow') {
          ctx.save();
          ctx.strokeStyle = d.color;
          ctx.fillStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.setLineDash([]);

          const angle = Math.atan2(y2 - y1, x2 - x1);
          const headLen = 11;
          ctx.beginPath();
          ctx.moveTo(x2, y2);
          ctx.lineTo(x2 - headLen * Math.cos(angle - Math.PI / 6), y2 - headLen * Math.sin(angle - Math.PI / 6));
          ctx.lineTo(x2 - headLen * Math.cos(angle + Math.PI / 6), y2 - headLen * Math.sin(angle + Math.PI / 6));
          ctx.closePath();
          ctx.fill();
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1, y1, x2, y2 });
          }
          registerHandle(0, x1, y1);
          registerHandle(1, x2, y2);
          continue;
        }

        if (d.type === 'rect') {
          const left = Math.min(x1, x2);
          const right = Math.max(x1, x2);
          const top = Math.min(y1, y2);
          const bottom = Math.max(y1, y2);
          ctx.save();
          ctx.fillStyle = hexToRgba(d.color, d.fillOpacity);
          ctx.fillRect(left, top, Math.max(2, right - left), Math.max(2, bottom - top));
          ctx.strokeStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.strokeRect(left, top, Math.max(2, right - left), Math.max(2, bottom - top));
          // Midline
          const midY = (top + bottom) / 2;
          ctx.setLineDash([4, 4]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(left, midY);
          ctx.lineTo(right, midY);
          ctx.stroke();
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'rect', x1: left, y1: top, x2: right, y2: bottom });
          }
          registerHandle(0, x1, y1);
          registerHandle(1, x2, y2);
          continue;
        }

        if (d.type === 'channel') {
          const m2 = mapped[2];
          const offsetPx = m2 && m2.x !== null && m2.y !== null
            ? (() => {
                const dx = x2 - x1;
                const baseAtX2 = Math.abs(dx) < 1e-4 ? y1 : y1 + ((y2 - y1) * (m2.x - x1)) / dx;
                return m2.y - baseAtX2;
              })()
            : -48;

          const p1OffY = y1 + offsetPx;
          const p2OffY = y2 + offsetPx;
          const endX1 = d.extendRight ? extendRayToBounds(x1, y1, x2, y2, width, height, false) : { sx: x1, sy: y1, ex: x2, ey: y2 };
          const endX2 = d.extendRight
            ? extendRayToBounds(x1, p1OffY, x2, p2OffY, width, height, false)
            : { sx: x1, sy: p1OffY, ex: x2, ey: p2OffY };

          ctx.save();
          ctx.fillStyle = hexToRgba(d.color, Math.min(0.22, d.fillOpacity));
          ctx.beginPath();
          ctx.moveTo(endX1.sx, endX1.sy);
          ctx.lineTo(endX1.ex, endX1.ey);
          ctx.lineTo(endX2.ex, endX2.ey);
          ctx.lineTo(endX2.sx, endX2.sy);
          ctx.closePath();
          ctx.fill();

          ctx.strokeStyle = d.color;
          ctx.lineWidth = strokeWidth;
          applyLineDash(d.lineStyle);
          ctx.beginPath();
          ctx.moveTo(endX1.sx, endX1.sy);
          ctx.lineTo(endX1.ex, endX1.ey);
          ctx.moveTo(endX2.sx, endX2.sy);
          ctx.lineTo(endX2.ex, endX2.ey);
          ctx.stroke();

          ctx.setLineDash([4, 4]);
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(endX1.sx, (endX1.sy + endX2.sy) / 2);
          ctx.lineTo(endX1.ex, (endX1.ey + endX2.ey) / 2);
          ctx.stroke();
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: endX1.sx, y1: endX1.sy, x2: endX1.ex, y2: endX1.ey });
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: endX2.sx, y1: endX2.sy, x2: endX2.ex, y2: endX2.ey });
          }
          registerHandle(0, x1, y1);
          registerHandle(1, x2, y2);
          if (m2 && m2.x !== null && m2.y !== null) {
            registerHandle(2, m2.x, m2.y);
          }
          continue;
        }

        if (d.type === 'fib') {
          const left = Math.min(x1, x2);
          const right = d.extendRight ? width - 4 : Math.max(x1 + 32, x2);
          const p0 = d.points[0].price;
          const p1 = d.points[1].price;
          const span = p1 - p0;

          ctx.save();
          // Golden Pocket highlight 0.618 - 0.65
          const gpTopY = priceToY(p1 - span * 0.618);
          const gpBotY = priceToY(p1 - span * 0.65);
          if (gpTopY !== null && gpBotY !== null) {
            const gy1 = Math.min(gpTopY, gpBotY);
            const gy2 = Math.max(gpTopY, gpBotY);
            ctx.fillStyle = 'rgba(245, 158, 11, 0.16)';
            ctx.fillRect(left, gy1, Math.max(20, right - left), Math.max(2, gy2 - gy1));
          }

          // Diagonal anchor guide
          ctx.strokeStyle = hexToRgba(d.color, 0.55);
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.font = '500 10px "JetBrains Mono", monospace';
          for (const lvl of DEFAULT_FIB_LEVELS) {
            const lvlPrice = p1 - span * lvl.ratio;
            const ly = priceToY(lvlPrice);
            if (ly === null || ly < -12 || ly > height + 12) continue;

            ctx.strokeStyle = lvl.highlight ? '#F59E0B' : lvl.color;
            ctx.lineWidth = lvl.highlight || lvl.ratio === 0.5 ? Math.max(1.5, strokeWidth * 0.85) : 1;
            ctx.beginPath();
            ctx.moveTo(left, ly);
            ctx.lineTo(right, ly);
            ctx.stroke();

            const text = `${lvl.label} (${lvlPrice.toFixed(precision)})`;
            const tw = ctx.measureText(text).width + 8;
            ctx.fillStyle = 'rgba(11, 14, 20, 0.85)';
            ctx.fillRect(left + 4, ly - 13, tw, 12);
            ctx.fillStyle = lvl.highlight ? '#F59E0B' : lvl.color;
            ctx.fillText(text, left + 8, ly - 3);

            if (!isDraft) {
              targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'segment', x1: left, y1: ly, x2: right, y2: ly });
            }
          }
          ctx.restore();

          registerHandle(0, x1, y1);
          registerHandle(1, x2, y2);
          continue;
        }

        if (d.type === 'measure') {
          const left = Math.min(x1, x2);
          const right = Math.max(x1, x2);
          const top = Math.min(y1, y2);
          const bottom = Math.max(y1, y2);
          const isUp = d.points[1].price >= d.points[0].price;
          const accent = isUp ? '#0ECB81' : '#F6465D';
          const dp = d.points[1].price - d.points[0].price;
          const pct = (dp / Math.max(1e-8, d.points[0].price)) * 100;
          const bars = Math.abs(Math.round(timeToLogical(d.points[1].time) - timeToLogical(d.points[0].time)));
          const dur = formatDuration(d.points[1].time - d.points[0].time);

          ctx.save();
          ctx.fillStyle = hexToRgba(accent, 0.14);
          ctx.fillRect(left, top, Math.max(2, right - left), Math.max(2, bottom - top));
          ctx.strokeStyle = accent;
          ctx.lineWidth = 1.25;
          ctx.setLineDash([4, 3]);
          ctx.strokeRect(left, top, Math.max(2, right - left), Math.max(2, bottom - top));
          ctx.setLineDash([]);

          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(x2, y2);
          ctx.stroke();

          const label = `${dp >= 0 ? '+' : ''}${dp.toFixed(precision)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%) · ${bars} bars · ${dur}`;
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = ctx.measureText(label).width + 14;
          const lx = Math.max(6, Math.min(width - tw - 6, (left + right) / 2 - tw / 2));
          const ly = isUp ? Math.max(24, top - 6) : Math.min(height - 8, bottom + 22);
          ctx.fillStyle = 'rgba(11, 14, 20, 0.94)';
          ctx.strokeStyle = accent;
          ctx.fillRect(lx, ly - 16, tw, 18);
          ctx.strokeRect(lx, ly - 16, tw, 18);
          ctx.fillStyle = accent;
          ctx.fillText(label, lx + 7, ly - 4);
          ctx.restore();

          if (!isDraft) {
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'rect', x1: left, y1: top, x2: right, y2: bottom });
          }
          registerHandle(0, x1, y1);
          registerHandle(1, x2, y2);
          continue;
        }

        if (d.type === 'long' || d.type === 'short') {
          const isLong = d.type === 'long';
          const entryPrice = d.points[0].price;
          const tpPrice = d.points[1].price;
          const slPt = d.points[2] ?? {
            time: d.points[1].time,
            price: isLong
              ? entryPrice - Math.abs(tpPrice - entryPrice) * 0.5
              : entryPrice + Math.abs(tpPrice - entryPrice) * 0.5,
          };
          const slY = priceToY(slPt.price);
          if (slY === null) continue;

          const left = Math.min(x1, x2);
          const right = Math.max(x1 + 60, x2);
          const tpTop = Math.min(y1, y2);
          const tpHeight = Math.abs(y2 - y1);
          const slTop = Math.min(y1, slY);
          const slHeight = Math.abs(slY - y1);

          const reward = Math.abs(tpPrice - entryPrice);
          const risk = Math.max(1e-8, Math.abs(entryPrice - slPt.price));
          const rr = reward / risk;
          const tpPct = (reward / Math.max(1e-8, entryPrice)) * 100;
          const slPct = (risk / Math.max(1e-8, entryPrice)) * 100;

          ctx.save();
          // Reward box
          ctx.fillStyle = 'rgba(14, 203, 129, 0.16)';
          ctx.fillRect(left, tpTop, right - left, Math.max(2, tpHeight));
          ctx.strokeStyle = 'rgba(14, 203, 129, 0.75)';
          ctx.lineWidth = 1;
          ctx.strokeRect(left, tpTop, right - left, Math.max(2, tpHeight));

          // Risk box
          ctx.fillStyle = 'rgba(246, 70, 93, 0.16)';
          ctx.fillRect(left, slTop, right - left, Math.max(2, slHeight));
          ctx.strokeStyle = 'rgba(246, 70, 93, 0.75)';
          ctx.strokeRect(left, slTop, right - left, Math.max(2, slHeight));

          // Entry divider
          ctx.strokeStyle = '#E6EDF3';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(left, y1);
          ctx.lineTo(right, y1);
          ctx.stroke();

          const summary = `${isLong ? 'LONG' : 'SHORT'} · R:R 1:${rr.toFixed(2)} · TP +${tpPct.toFixed(2)}% · SL -${slPct.toFixed(2)}%`;
          ctx.font = '600 10px "JetBrains Mono", monospace';
          const tw = ctx.measureText(summary).width + 12;
          const labelY = isLong ? tpTop - 4 : tpTop + tpHeight + 13;
          ctx.fillStyle = 'rgba(11, 14, 20, 0.92)';
          ctx.fillRect(left, labelY - 12, tw, 15);
          ctx.fillStyle = isLong ? '#0ECB81' : '#F6465D';
          ctx.fillText(summary, left + 6, labelY - 1);
          ctx.restore();

          if (!isDraft) {
            const boxTop = Math.min(tpTop, slTop);
            const boxBot = Math.max(tpTop + tpHeight, slTop + slHeight);
            targets.push({ drawingId: d.id, handleIndex: 'body', kind: 'rect', x1: left, y1: boxTop, x2: right, y2: boxBot });
          }
          registerHandle(0, x1, y1);
          registerHandle(1, right, y2);
          registerHandle(2, right, slY);
        }
      }

      ctx.restore();
      this.onTargetsUpdated(targets);
    });
  }
}

class ManualDrawingsPaneView implements IPrimitivePaneView {
  private readonly paneRenderer: ManualDrawingsRenderer;

  constructor(renderer: ManualDrawingsRenderer) {
    this.paneRenderer = renderer;
  }

  public zOrder(): 'top' {
    return 'top';
  }

  public renderer(): IPrimitivePaneRenderer {
    return this.paneRenderer;
  }
}

export class ManualDrawingsPrimitive implements ISeriesPrimitive<Time> {
  private state: DrawingOverlayState;
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType> | null = null;
  private requestUpdate: (() => void) | null = null;
  private paneView: ManualDrawingsPaneView | null = null;
  private targets: ComputedHitTarget[] = [];

  constructor(initialState: DrawingOverlayState) {
    this.state = initialState;
  }

  public attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdate = param.requestUpdate;
    const renderer = new ManualDrawingsRenderer(
      this.chart,
      this.series,
      () => this.state,
      (targets) => {
        this.targets = targets;
      }
    );
    this.paneView = new ManualDrawingsPaneView(renderer);
    this.requestUpdate();
  }

  public detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdate = null;
    this.paneView = null;
    this.targets = [];
  }

  public updateState(next: Partial<DrawingOverlayState>): void {
    this.state = { ...this.state, ...next };
    this.requestUpdate?.();
  }

  public paneViews(): readonly IPrimitivePaneView[] {
    if (!this.paneView) return [];
    return [this.paneView];
  }

  public hitTestDrawing(x: number, y: number): DrawingHitResult | null {
    // 1. Prioritize point handles so selected anchor handles are always easy to grab
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const t = this.targets[i];
      if (t.kind === 'point' && Math.hypot(x - t.x1, y - t.y1) <= 9) {
        return { drawingId: t.drawingId, handleIndex: t.handleIndex };
      }
    }

    // 2. Check segments and polylines
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const t = this.targets[i];
      if (t.kind === 'segment') {
        if (t.polyline && t.polyline.length >= 2) {
          for (let k = 1; k < t.polyline.length; k++) {
            const dist = pointToSegmentDist(
              x,
              y,
              t.polyline[k - 1].x,
              t.polyline[k - 1].y,
              t.polyline[k].x,
              t.polyline[k].y
            );
            if (dist <= 7) {
              return { drawingId: t.drawingId, handleIndex: 'body' };
            }
          }
        } else if (pointToSegmentDist(x, y, t.x1, t.y1, t.x2, t.y2) <= 7) {
          return { drawingId: t.drawingId, handleIndex: 'body' };
        }
      }
    }

    // 3. Check rectangles
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const t = this.targets[i];
      if (t.kind === 'rect') {
        if (x >= t.x1 - 4 && x <= t.x2 + 4 && y >= t.y1 - 4 && y <= t.y2 + 4) {
          return { drawingId: t.drawingId, handleIndex: 'body' };
        }
      }
    }

    return null;
  }

  public hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    const hit = this.hitTestDrawing(x, y);
    if (!hit) return null;
    return {
      cursorStyle: hit.handleIndex === 'body' ? 'grab' : 'pointer',
      externalId: hit.drawingId,
      zOrder: 'top',
    };
  }
}
