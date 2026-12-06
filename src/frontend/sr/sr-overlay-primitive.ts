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
import type {
  AdvancedSRReport,
  AdvancedSRZone,
  InstrumentSymbol,
  Timeframe,
} from '../../shared/types/index.ts';

export interface SRLayerVisibility {
  zones: boolean;
  keyLevelsOnly: boolean;
  flipsOnly: boolean;
  volumeProfile: boolean;
  dynamicSr: boolean;
  trendlines: boolean;
  fibSessions: boolean;
  pivots: boolean;
  roundNumbers: boolean;
  liquidity: boolean;
  marketStructure: boolean;
  breakoutRetestMarkers: boolean;
  setupLevels: boolean;
  manualDrawings: boolean;
}

export type SRHitKind = 'zone' | 'marker' | 'trendline';

export interface SRHitBox extends PrimitiveHoveredItem {
  hitKind: SRHitKind;
  objectId: string;
  zoneId: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface FocusedGuideLine {
  price: number;
  label: string;
  color?: string;
}

export interface FocusedSRSetup {
  id: string;
  symbol?: InstrumentSymbol;
  timeframe?: Timeframe;
  label: string;
  direction: 'BUY' | 'SELL';
  entryTimeSec: number;
  exitTimeSec?: number | null;
  entryPrice: number;
  entryZone?: { lower: number; upper: number };
  stopLoss: number;
  tp1: number;
  tp2: number;
  riskRewardRatio?: number;
  netRiskRewardRatio?: number;
  estimatedCostR?: number;
  setupKindLabel?: string;
  outcomeLabel?: string;
}

interface SROverlayState {
  report: AdvancedSRReport | null;
  layers: SRLayerVisibility;
  selectedZoneId: string | null;
  hoveredZoneId: string | null;
  selectedMarkerId?: string | null;
  selectedTrendlineId?: string | null;
  focusedGuide?: FocusedGuideLine | null;
  focusedSetup?: FocusedSRSetup | null;
  precision: number;
}

class AdvancedSRPanesRenderer implements IPrimitivePaneRenderer {
  private readonly chart: IChartApi;
  private readonly series: ISeriesApi<SeriesType>;
  private readonly getState: () => SROverlayState;
  private readonly onHitBoxesUpdated: (boxes: SRHitBox[]) => void;

  constructor(
    chart: IChartApi,
    series: ISeriesApi<SeriesType>,
    getState: () => SROverlayState,
    onHitBoxesUpdated: (boxes: SRHitBox[]) => void
  ) {
    this.chart = chart;
    this.series = series;
    this.getState = getState;
    this.onHitBoxesUpdated = onHitBoxesUpdated;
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
      const report = state.report;
      if (!report || report.candles.length === 0) {
        this.onHitBoxesUpdated([]);
        return;
      }

      const timeScale = this.chart.timeScale();
      const width = mediaSize.width;
      const height = mediaSize.height;
      const candles = report.candles;
      const firstTime = candles[0].time;
      const lastTime = candles[candles.length - 1].time;
      const hitBoxes: SRHitBox[] = [];
      const placedLabels: Array<{ x1: number; y1: number; x2: number; y2: number }> = [];

      const findIdxByTime = (t: number): number => {
        if (t <= firstTime) return 0;
        if (t >= lastTime) return candles.length - 1;
        let lo = 0;
        let hi = candles.length - 1;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (candles[mid].time < t) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };

      // Returns exact screen X even if bar is panned offscreen to the left/right
      const indexToX = (idx: number): number | null => {
        const c = timeScale.logicalToCoordinate(idx as Logical);
        if (c !== null) return c;
        if (idx >= 0 && idx < candles.length) {
          return timeScale.timeToCoordinate(candles[idx].time as Time);
        }
        return null;
      };

      const timeToX = (t: number): number => {
        const coord = timeScale.timeToCoordinate(t as Time);
        if (coord !== null) return coord;
        const idx = findIdxByTime(t);
        const logCoord = indexToX(idx);
        if (logCoord !== null) return logCoord;
        return t <= firstTime ? 0 : width;
      };

      const drawTag = (
        text: string,
        x: number,
        y: number,
        color: string,
        bgColor: string,
        align: 'left' | 'right' = 'right',
        force = false
      ) => {
        const minTopY = align === 'left' ? 48 : 12;
        if (y < minTopY || y > height - 12) return;
        ctx.font = '600 10px "JetBrains Mono", monospace';
        const metrics = ctx.measureText(text);
        const padX = 5;
        const boxW = metrics.width + padX * 2;
        const boxH = 15;
        const rx = align === 'right' ? x - boxW : x;
        const ry = y - boxH / 2;

        if (!force) {
          const overlaps = placedLabels.some(
            (r) => !(rx > r.x2 + 2 || rx + boxW < r.x1 - 2 || ry > r.y2 + 2 || ry + boxH < r.y1 - 2)
          );
          if (overlaps) return;
        }
        placedLabels.push({ x1: rx, y1: ry, x2: rx + boxW, y2: ry + boxH });

        ctx.save();
        ctx.fillStyle = bgColor;
        ctx.fillRect(rx, ry, boxW, boxH);
        ctx.strokeStyle = color;
        ctx.lineWidth = 0.75;
        ctx.strokeRect(rx, ry, boxW, boxH);
        ctx.fillStyle = color;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(text, rx + padX, y + 0.5);
        ctx.restore();
      };

      // 0. VWAP ±1σ Dynamic Band Envelope
      if (state.layers.dynamicSr && report.dynamicSeries.length > 2) {
        ctx.save();
        ctx.fillStyle = 'rgba(56, 189, 248, 0.055)';
        ctx.beginPath();
        let started = false;
        const lowerPts: Array<{ x: number; y: number }> = [];
        for (const d of report.dynamicSeries) {
          const x = timeToX(d.time);
          if (x < -40 || x > width + 40) continue;
          const yU = this.series.priceToCoordinate(d.vwapUpper1);
          const yL = this.series.priceToCoordinate(d.vwapLower1);
          if (yU === null || yL === null) continue;
          if (!started) {
            ctx.moveTo(x, yU);
            started = true;
          } else {
            ctx.lineTo(x, yU);
          }
          lowerPts.push({ x, y: yL });
        }
        for (let i = lowerPts.length - 1; i >= 0; i--) {
          ctx.lineTo(lowerPts[i].x, lowerPts[i].y);
        }
        if (started) {
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();
      }

      // 1. Volume Profile Histogram, POC/VAH/VAL, Prior Day POC & Naked POCs
      if (state.layers.volumeProfile && report.volumeProfile.bins.length > 0) {
        const vp = report.volumeProfile;
        const maxVol = Math.max(...vp.bins.map((b) => b.totalVolume), 1);
        const maxBarW = Math.min(115, width * 0.14);

        for (const bin of vp.bins) {
          const yTop = this.series.priceToCoordinate(bin.priceHigh);
          const yBot = this.series.priceToCoordinate(bin.priceLow);
          if (yTop === null || yBot === null) continue;
          const top = Math.min(yTop, yBot);
          const barH = Math.max(1.5, Math.abs(yBot - yTop) - 1);
          if (top + barH < 0 || top > height) continue;

          const totalW = (bin.totalVolume / maxVol) * maxBarW;
          const upRatio = bin.totalVolume > 0 ? bin.upVolume / bin.totalVolume : 0.5;
          const upW = totalW * upRatio;
          const downW = totalW - upW;

          ctx.save();
          if (bin.isPoc) {
            ctx.fillStyle = 'rgba(245, 158, 11, 0.44)';
            ctx.fillRect(width - totalW, top, totalW, barH);
          } else {
            const alpha = bin.isValueArea ? 0.28 : 0.12;
            ctx.fillStyle = `rgba(14, 203, 129, ${alpha})`;
            ctx.fillRect(width - totalW, top, upW, barH);
            ctx.fillStyle = `rgba(246, 70, 93, ${alpha})`;
            ctx.fillRect(width - downW, top, downW, barH);
          }
          ctx.restore();
        }

        const vpLines: Array<{ price: number; label: string; color: string; dashed: number[] }> = [
          { price: vp.poc, label: `POC ${vp.poc.toFixed(state.precision)}`, color: '#F59E0B', dashed: [] },
          { price: vp.vah, label: `VAH ${vp.vah.toFixed(state.precision)}`, color: '#38BDF8', dashed: [5, 4] },
          { price: vp.val, label: `VAL ${vp.val.toFixed(state.precision)}`, color: '#38BDF8', dashed: [5, 4] },
        ];
        if (vp.priorDayPoc) {
          vpLines.push({
            price: vp.priorDayPoc,
            label: `pPOC ${vp.priorDayPoc.toFixed(state.precision)}`,
            color: '#C084FC',
            dashed: [4, 4],
          });
        }
        for (const npoc of vp.nakedPocs) {
          vpLines.push({
            price: npoc,
            label: `nPOC ${npoc.toFixed(state.precision)}`,
            color: '#FBBF24',
            dashed: [2, 3],
          });
        }
        for (const line of vpLines) {
          const y = this.series.priceToCoordinate(line.price);
          if (y === null || y < 6 || y > height - 6) continue;
          ctx.save();
          ctx.strokeStyle = line.color;
          ctx.lineWidth = line.dashed.length === 0 ? 1.5 : 1;
          ctx.setLineDash(line.dashed);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.restore();
          drawTag(line.label, 10, y, line.color, 'rgba(11, 14, 20, 0.92)', 'left');
        }
      }

      // 2. Fibonacci Golden Pocket & Session Highs/Lows
      if (state.layers.fibSessions) {
        const gp618 = report.fibLevels.find((f) => f.ratio === 0.618);
        const gp650 = report.fibLevels.find((f) => f.ratio === 0.65);
        if (gp618 && gp650) {
          const y1 = this.series.priceToCoordinate(gp618.price);
          const y2 = this.series.priceToCoordinate(gp650.price);
          if (y1 !== null && y2 !== null) {
            const top = Math.min(y1, y2);
            const h = Math.max(3, Math.abs(y2 - y1));
            ctx.save();
            ctx.fillStyle = 'rgba(245, 158, 11, 0.08)';
            ctx.fillRect(0, top, width, h);
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.5)';
            ctx.setLineDash([4, 4]);
            ctx.beginPath();
            ctx.moveTo(0, y1);
            ctx.lineTo(width, y1);
            ctx.moveTo(0, y2);
            ctx.lineTo(width, y2);
            ctx.stroke();
            ctx.restore();
            drawTag(
              `GP 0.618–0.65`,
              10,
              (y1 + y2) / 2,
              '#F59E0B',
              'rgba(11, 14, 20, 0.9)',
              'left'
            );
          }
        }
        const eq = report.fibLevels.find((f) => f.ratio === 0.5);
        if (eq) {
          const yEq = this.series.priceToCoordinate(eq.price);
          if (yEq !== null && yEq > 10 && yEq < height - 10) {
            ctx.save();
            ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
            ctx.setLineDash([6, 4]);
            ctx.beginPath();
            ctx.moveTo(0, yEq);
            ctx.lineTo(width, yEq);
            ctx.stroke();
            ctx.restore();
            drawTag(`EQ 50% ${eq.price.toFixed(state.precision)}`, 10, yEq, '#94A3B8', 'rgba(11, 14, 20, 0.9)', 'left');
          }
        }
        for (const sl of report.sessionLevels) {
          const y = this.series.priceToCoordinate(sl.price);
          if (y === null || y < 10 || y > height - 10) continue;
          const col = sl.swept ? '#6E7681' : sl.kind === 'support' ? '#10B981' : '#F43F5E';
          ctx.save();
          ctx.strokeStyle = sl.swept ? 'rgba(110, 118, 129, 0.35)' : 'rgba(56, 189, 248, 0.32)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 4]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.restore();
          drawTag(
            `${sl.label}${sl.swept ? ' [Swept]' : ''}`,
            10,
            y,
            col,
            'rgba(11, 14, 20, 0.88)',
            'left'
          );
        }
      }

      // 3. Psychological Round Numbers
      if (state.layers.roundNumbers) {
        for (const rn of report.roundNumbers) {
          const y = this.series.priceToCoordinate(rn.price);
          if (y === null || y < 10 || y > height - 10) continue;
          ctx.save();
          ctx.strokeStyle = 'rgba(139, 148, 158, 0.22)';
          ctx.lineWidth = 1;
          ctx.setLineDash([2, 6]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.restore();
          drawTag(`Psych ${rn.label}`, 10, y, '#8B949E', 'rgba(11, 14, 20, 0.84)', 'left');
        }
      }

      // 4. Classic/Camarilla Pivots & Institutional Anchors
      if (state.layers.pivots) {
        const keyPivots = report.pivots.filter(
          (p) =>
            p.family === 'Anchor' ||
            p.label === 'Pivot PP' ||
            p.label === 'Classic R1' ||
            p.label === 'Classic S1' ||
            p.label === 'Camarilla H3' ||
            p.label === 'Camarilla L3'
        );
        for (const piv of keyPivots) {
          const y = this.series.priceToCoordinate(piv.price);
          if (y === null || y < 10 || y > height - 10) continue;
          const color =
            piv.role === 'support' ? '#0ECB81' : piv.role === 'resistance' ? '#F6465D' : '#F59E0B';
          ctx.save();
          ctx.strokeStyle =
            piv.family === 'Anchor' ? 'rgba(56, 189, 248, 0.45)' : 'rgba(245, 158, 11, 0.35)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 4]);
          ctx.beginPath();
          ctx.moveTo(0, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.restore();
          drawTag(
            `${piv.label.split(' ')[0]} ${piv.price.toFixed(state.precision)}`,
            10,
            y,
            piv.family === 'Anchor' ? '#38BDF8' : color,
            'rgba(11, 14, 20, 0.88)',
            'left'
          );
        }
      }

      // 5. Liquidity Pools
      if (state.layers.liquidity) {
        for (const lp of report.liquidityPools) {
          const y = this.series.priceToCoordinate(lp.price);
          if (y === null || y < 8 || y > height - 8) continue;
          const x1 = Math.max(0, timeToX(lp.originTimes[0] ?? firstTime));
          const isBuySide =
            lp.kind === 'buy_side' ||
            lp.kind === 'equal_highs' ||
            lp.kind === 'pdh' ||
            lp.kind === 'pwh';
          const col = lp.swept ? '#8B949E' : isBuySide ? '#F6465D' : '#0ECB81';
          ctx.save();
          ctx.strokeStyle = col;
          ctx.lineWidth = 1;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(x1, y);
          ctx.lineTo(width, y);
          ctx.stroke();
          ctx.restore();
          drawTag(
            `${lp.label}${lp.swept ? ' [Swept]' : ''}`,
            width - 122,
            y,
            col,
            'rgba(11, 14, 20, 0.88)',
            'right'
          );
        }
      }

      // 6. Accurate Bar-Index Trendlines (Screen-space ray projection + touch dots + hitboxes)
      if (state.layers.trendlines) {
        for (const tl of report.trendlines) {
          const x1 =
            typeof tl.p1Index === 'number' ? indexToX(tl.p1Index) : timeToX(tl.p1Time);
          const x2 =
            typeof tl.p2Index === 'number' ? indexToX(tl.p2Index) : timeToX(tl.p2Time);
          const y1 = this.series.priceToCoordinate(tl.p1Price);
          const y2 = this.series.priceToCoordinate(tl.p2Price);
          if (x1 === null || x2 === null || y1 === null || y2 === null || x2 <= x1) continue;

          const slopePx = (y2 - y1) / Math.max(1, x2 - x1);
          const isBroken = tl.status === 'broken' || tl.status === 'invalidated';
          const isRetested = tl.status === 'retested';
          const isSelectedTl = state.selectedTrendlineId === tl.id;
          const col = isSelectedTl
            ? '#38BDF8'
            : isRetested || isBroken
              ? '#F59E0B'
              : tl.kind === 'bullish_support' || tl.kind === 'ascending_channel'
                ? '#0ECB81'
                : '#F6465D';

          const endX = width;
          const endY = y1 + slopePx * (endX - x1);

          ctx.save();
          ctx.strokeStyle = col;
          ctx.lineWidth = isSelectedTl ? 2.6 : isBroken ? 1.15 : 1.85;
          if (isBroken || tl.status === 'provisional') ctx.setLineDash([5, 4]);
          ctx.beginPath();
          ctx.moveTo(x1, y1);
          ctx.lineTo(endX, endY);
          ctx.stroke();

          // Render exact touch anchor markers along the ray
          ctx.setLineDash([]);
          for (const tt of tl.touchTimes) {
            const tx = timeToX(tt);
            if (tx < -4 || tx > width + 4) continue;
            const ty = y1 + slopePx * (tx - x1);
            ctx.fillStyle = col;
            ctx.beginPath();
            ctx.arc(tx, ty, isSelectedTl ? 4 : 3, 0, Math.PI * 2);
            ctx.fill();
          }
          ctx.restore();

          // Segment hitboxes along the visible trendline ray so clicking selects/inspects it
          const segStart = Math.max(0, x1);
          const segEnd = Math.max(segStart + 20, endX);
          const segCount = 6;
          const segStep = (segEnd - segStart) / segCount;
          for (let s = 0; s < segCount; s++) {
            const sx1 = segStart + s * segStep;
            const sx2 = sx1 + segStep;
            const sy1 = y1 + slopePx * (sx1 - x1);
            const sy2 = y1 + slopePx * (sx2 - x1);
            hitBoxes.push({
              externalId: tl.id,
              zOrder: 'top',
              cursorStyle: 'pointer',
              hitKind: 'trendline',
              objectId: tl.id,
              zoneId: tl.id,
              x1: sx1,
              y1: Math.min(sy1, sy2) - 7,
              x2: sx2,
              y2: Math.max(sy1, sy2) + 7,
            });
          }

          const labelX = Math.max(8, Math.min(width - 210, x2 + 8));
          const labelY = y1 + slopePx * (labelX - x1) - 10;
          const tlText = isBroken
            ? 'Trendline Broken'
            : tl.kind === 'bullish_support' || tl.kind === 'ascending_channel'
              ? `Up Trendline (Support · ${tl.touches} touches)`
              : `Down Trendline (Resistance · ${tl.touches} touches)`;
          drawTag(
            tlText,
            labelX,
            labelY,
            col,
            isSelectedTl ? '#162032' : 'rgba(11, 14, 20, 0.92)',
            'left',
            isSelectedTl
          );
        }
      }

      // 6b. Focused Price Guide (triggered by clicking Volume Profile / Fib / Pivot / Round Number row)
      if (state.focusedGuide && Number.isFinite(state.focusedGuide.price)) {
        const yGuide = this.series.priceToCoordinate(state.focusedGuide.price);
        if (yGuide !== null && yGuide >= 6 && yGuide <= height - 6) {
          const guideCol = state.focusedGuide.color ?? '#38BDF8';
          ctx.save();
          ctx.strokeStyle = guideCol;
          ctx.lineWidth = 1.6;
          ctx.setLineDash([6, 4]);
          ctx.beginPath();
          ctx.moveTo(0, yGuide);
          ctx.lineTo(width, yGuide);
          ctx.stroke();
          ctx.restore();
          drawTag(
            `${state.focusedGuide.label} · ${state.focusedGuide.price.toFixed(state.precision)}`,
            width - 10,
            yGuide,
            guideCol,
            '#162032',
            'right',
            true
          );
        }
      }

      // 7. MTF & Institutional Confluence Support / Resistance Zones (selected zone renders even if global zones toggle is OFF)
      if (state.layers.zones || state.selectedZoneId) {
        let zonesToDraw: AdvancedSRZone[] = report.zones.filter((z) => {
          if (!state.layers.zones) {
            return z.id === state.selectedZoneId;
          }
          if (state.layers.flipsOnly && !z.isFlip) return false;
          return z.status !== 'Invalidated';
        });

        if (state.layers.keyLevelsOnly) {
          // Focus on highest-tier levels closest to current price (Top 4 supports + Top 4 resistances + selected)
          const sups = zonesToDraw
            .filter((z) => z.kind === 'support')
            .sort((a, b) => a.distanceAtr - b.distanceAtr || b.strengthScore - a.strengthScore)
            .slice(0, 4);
          const ress = zonesToDraw
            .filter((z) => z.kind === 'resistance')
            .sort((a, b) => a.distanceAtr - b.distanceAtr || b.strengthScore - a.strengthScore)
            .slice(0, 4);
          const keepIds = new Set([...sups.map((s) => s.id), ...ress.map((r) => r.id)]);
          if (state.selectedZoneId) keepIds.add(state.selectedZoneId);
          zonesToDraw = zonesToDraw.filter((z) => keepIds.has(z.id));
        }

        const tagAnchorX = state.layers.volumeProfile ? width - 124 : width - 10;

        for (const zone of zonesToDraw) {
          const yTop = this.series.priceToCoordinate(zone.upper);
          const yBot = this.series.priceToCoordinate(zone.lower);
          const yMid = this.series.priceToCoordinate(zone.midpoint);
          const yProx = this.series.priceToCoordinate(zone.proximal);
          if (yTop === null || yBot === null || yMid === null) continue;

          const rectTop = Math.min(yTop, yBot);
          const rectH = Math.max(4, Math.abs(yBot - yTop));
          if (rectTop + rectH < 0 || rectTop > height) continue;

          const isSelected = state.selectedZoneId === zone.id;
          const isHovered = state.hoveredZoneId === zone.id;
          const isDistant = !isSelected && !isHovered && zone.distanceAtr > 5.0;
          const startX = Math.max(0, Math.min(width - 40, timeToX(zone.firstDetection)));
          const endX = width;

          const isMajor = zone.zoneRole === 'major' || (!zone.zoneRole && (zone.tier === 'S' || zone.tier === 'A'));
          const isMinor = zone.zoneRole === 'minor';
          const baseRgb = zone.kind === 'support' ? '14, 203, 129' : '246, 70, 93';
          const baseFillAlpha = isSelected
            ? 0.28
            : isHovered
              ? 0.22
              : Math.min(0.19, 0.06 + (zone.strengthScore / 100) * 0.11) * (isMinor ? 0.65 : 1);
          const fillAlpha = isDistant ? baseFillAlpha * 0.5 : baseFillAlpha;
          const strokeColor = isSelected
            ? '#38BDF8'
            : zone.isFlip
              ? '#F59E0B'
              : zone.kind === 'support'
                ? '#0ECB81'
                : '#F6465D';

          ctx.save();
          if (isDistant) ctx.globalAlpha = 0.55;
          ctx.fillStyle = `rgba(${baseRgb}, ${fillAlpha})`;
          ctx.fillRect(startX, rectTop, endX - startX, rectH);

          ctx.strokeStyle = strokeColor;
          ctx.lineWidth = isSelected ? 2 : zone.isFlip ? 1.45 : isMajor ? 1.55 : 0.85;
          if (zone.isFlip) {
            ctx.setLineDash([6, 3]);
          } else if (isMinor) {
            ctx.setLineDash([3, 3]);
          }
          ctx.strokeRect(startX, rectTop, endX - startX, rectH);

          // Highlight exact Proximal entry edge cleanly
          if (yProx !== null) {
            ctx.setLineDash([]);
            ctx.lineWidth = isSelected ? 2 : isMajor ? 1.7 : 1.0;
            ctx.beginPath();
            ctx.moveTo(startX, yProx);
            ctx.lineTo(endX, yProx);
            ctx.stroke();
          }

          // Midline
          ctx.beginPath();
          ctx.setLineDash([2, 3]);
          ctx.strokeStyle = `rgba(${baseRgb}, ${isMinor ? 0.35 : 0.5})`;
          ctx.moveTo(startX, yMid);
          ctx.lineTo(endX, yMid);
          ctx.stroke();
          ctx.restore();

          hitBoxes.push({
            externalId: zone.id,
            zOrder: 'top',
            cursorStyle: 'pointer',
            hitKind: 'zone',
            objectId: zone.id,
            zoneId: zone.id,
            x1: startX,
            y1: rectTop - 2,
            x2: endX,
            y2: rectTop + rectH + 2,
          });

          const strengthPrefix = zone.zoneRole === 'major'
            ? 'MAJOR '
            : zone.zoneRole === 'minor'
              ? 'MINOR '
              : zone.tier === 'S' || zone.tier === 'A'
                ? 'STRONG '
                : '';
          const roleWord = zone.isFlip
            ? zone.flipDirection === 'R_TO_S'
              ? 'SUPPORT (Flipped)'
              : 'RESISTANCE (Flipped)'
            : zone.kind === 'support'
              ? 'SUPPORT'
              : 'RESISTANCE';
          const tfTag = zone.timeframes.length > 1 ? ` [${zone.timeframes.slice(0, 2).join('+')}]` : '';
          const tagText = `${strengthPrefix}${roleWord} · ${zone.midpoint.toFixed(state.precision)}${tfTag}`;

          if (!isDistant || isSelected || isHovered) {
            drawTag(
              tagText,
              tagAnchorX,
              yMid,
              strokeColor,
              isSelected ? '#162032' : 'rgba(11, 14, 20, 0.92)',
              'right',
              isSelected || isHovered
            );
          }

          // Draw reaction markers + invalidation buffer for selected zone
          if (isSelected) {
            const yInv = this.series.priceToCoordinate(zone.invalidationPrice);
            if (yInv !== null && yInv > 8 && yInv < height - 8) {
              ctx.save();
              ctx.strokeStyle = '#F6465D';
              ctx.lineWidth = 1;
              ctx.setLineDash([2, 4]);
              ctx.beginPath();
              ctx.moveTo(startX, yInv);
              ctx.lineTo(endX, yInv);
              ctx.stroke();
              ctx.restore();
              drawTag(
                `INV ${zone.invalidationPrice.toFixed(state.precision)}`,
                tagAnchorX,
                yInv,
                '#F6465D',
                'rgba(11, 14, 20, 0.94)',
                'right',
                true
              );
            }

            const yDistal = this.series.priceToCoordinate(zone.distal) ?? yMid;
            for (const rt of zone.rejectionTimes) {
              const rx = timeToX(rt);
              if (rx < 0 || rx > width) continue;
              ctx.save();
              ctx.fillStyle = '#0ECB81';
              ctx.beginPath();
              ctx.arc(rx, yMid, 4, 0, Math.PI * 2);
              ctx.fill();
              ctx.strokeStyle = '#0B0E14';
              ctx.lineWidth = 1.2;
              ctx.stroke();
              ctx.restore();
            }
            for (const st of zone.sweepTimes) {
              const sx = timeToX(st);
              if (sx < 0 || sx > width) continue;
              ctx.save();
              ctx.fillStyle = '#38BDF8';
              ctx.beginPath();
              ctx.moveTo(sx, yDistal - 5);
              ctx.lineTo(sx + 5, yDistal);
              ctx.lineTo(sx, yDistal + 5);
              ctx.lineTo(sx - 5, yDistal);
              ctx.closePath();
              ctx.fill();
              ctx.strokeStyle = '#0B0E14';
              ctx.lineWidth = 1.1;
              ctx.stroke();
              ctx.restore();
            }
            for (const bt of zone.breakoutTimes) {
              const bx = timeToX(bt);
              if (bx < 0 || bx > width) continue;
              ctx.save();
              ctx.fillStyle = '#F59E0B';
              ctx.fillRect(bx - 4, yMid - 4, 8, 8);
              ctx.strokeStyle = '#0B0E14';
              ctx.lineWidth = 1.2;
              ctx.strokeRect(bx - 4, yMid - 4, 8, 8);
              ctx.restore();
            }
          }
        }
      }

      // 8. Market Structure Labels (HH / HL / LH / LL & recent BOS / CHoCH)
      if (state.layers.marketStructure && report.marketStructure) {
        const ms = report.marketStructure;
        for (const sw of ms.swings.filter((s) => s.scope === 'external' && s.confirmationStatus === 'confirmed').slice(-24)) {
          const sx = indexToX(sw.candleIndex) ?? timeToX(sw.candleTime);
          const sy = this.series.priceToCoordinate(sw.price);
          if (sy === null || sx < 0 || sx > width) continue;
          const isBull = sw.structureLabel === 'HH' || sw.structureLabel === 'HL';
          const col = isBull ? '#0ECB81' : '#F6465D';
          drawTag(
            sw.structureLabel,
            sx - 10,
            sw.kind === 'high' ? sy - 14 : sy + 14,
            col,
            'rgba(11, 14, 20, 0.9)',
            'left'
          );
        }
        for (const br of ms.breaks.filter((b) => b.confirmationStatus === 'confirmed').slice(-5)) {
          const x1 = Math.max(0, timeToX(br.originTime));
          const x2 = Math.min(width, timeToX(br.breakTime));
          const y = this.series.priceToCoordinate(br.levelPrice);
          if (y === null || y < 8 || y > height - 8) continue;
          const col = br.direction === 'bullish' ? '#0ECB81' : '#F6465D';
          ctx.save();
          ctx.strokeStyle = col;
          ctx.lineWidth = 1.1;
          ctx.setLineDash([4, 3]);
          ctx.beginPath();
          ctx.moveTo(x1, y);
          ctx.lineTo(x2, y);
          ctx.stroke();
          ctx.restore();
          const brLabel =
            br.type === 'BOS'
              ? br.direction === 'bullish'
                ? 'Bull BOS (Continuation)'
                : 'Bear BOS (Continuation)'
              : br.direction === 'bullish'
                ? 'Bull CHoCH (Trend Shift)'
                : 'Bear CHoCH (Trend Shift)';
          drawTag(
            brLabel,
            (x1 + x2) / 2,
            y - 8,
            col,
            'rgba(11, 14, 20, 0.9)',
            'left'
          );
        }
      }

      // 9. Breakout, Retest & Sweep Markers (+ Trendline-S/R Confluence diamonds)
      if (state.layers.breakoutRetestMarkers) {
        for (const conf of report.trendlineConfluences ?? []) {
          const cy = this.series.priceToCoordinate(conf.projectedPrice);
          const cx = width - 48;
          if (cy !== null && cy > 12 && cy < height - 12) {
            ctx.save();
            ctx.fillStyle = conf.hasBreakoutConfluence ? '#F59E0B' : '#38BDF8';
            ctx.beginPath();
            ctx.moveTo(cx, cy - 6);
            ctx.lineTo(cx + 6, cy);
            ctx.lineTo(cx, cy + 6);
            ctx.lineTo(cx - 6, cy);
            ctx.closePath();
            ctx.fill();
            ctx.restore();
          }
        }

        for (const mk of (report.breakoutRetestMarkers ?? []).slice(-32)) {
          const x = timeToX(mk.time);
          const y = this.series.priceToCoordinate(mk.price);
          if (y === null || x < 0 || x > width) continue;
          const isBuy = mk.direction === 'BUY';
          const isSelectedMk = state.selectedMarkerId === mk.id;
          const isNegative =
            mk.kind === 'false_breakout_sweep' ||
            mk.kind === 'retest_failed' ||
            mk.kind === 'tl_retest_failed';
          const isConfirmedRetest =
            mk.kind === 'retest_confirmed' ||
            mk.kind === 'tl_retest_confirmed' ||
            mk.kind === 'bounce_confirmed';
          const col = isNegative
            ? '#EF4444'
            : isConfirmedRetest
              ? '#0ECB81'
              : mk.stage === 'BREAKOUT_CONFIRMED'
                ? '#F59E0B'
                : '#38BDF8';

          ctx.save();
          if (isSelectedMk) {
            ctx.strokeStyle = '#FFFFFF';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(x, y, 7.5, 0, Math.PI * 2);
            ctx.stroke();
          }
          ctx.fillStyle = col;
          ctx.beginPath();
          ctx.arc(x, y, isSelectedMk ? 5.5 : 4.5, 0, Math.PI * 2);
          ctx.fill();
          ctx.strokeStyle = '#0B0E14';
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.restore();

          hitBoxes.push({
            externalId: mk.id,
            zOrder: 'top',
            cursorStyle: 'pointer',
            hitKind: 'marker',
            objectId: mk.id,
            zoneId: mk.sourceId,
            x1: x - 11,
            y1: y - 11,
            x2: x + 11,
            y2: y + 11,
          });

          const shortLabel =
            mk.kind === 'breakout_confirmed'
              ? isBuy
                ? 'BREAKOUT ↑ (Wait Retest)'
                : 'BREAKDOWN ↓ (Wait Retest)'
              : mk.kind === 'tl_breakout'
                ? isBuy
                  ? 'TL BREAK ↑ (Wait Retest)'
                  : 'TL BREAK ↓ (Wait Retest)'
                : mk.kind === 'retest_confirmed'
                  ? `${mk.direction} · RETEST ✓`
                  : mk.kind === 'bounce_confirmed'
                    ? `${mk.direction} · BOUNCE ✓`
                    : mk.kind === 'tl_retest_confirmed'
                      ? `${mk.direction} · TL RETEST ✓`
                      : mk.kind === 'false_breakout_sweep'
                        ? 'FAKEOUT SWEEP'
                        : mk.kind === 'approach'
                          ? isBuy
                            ? 'NEAR SUPPORT'
                            : 'NEAR RESISTANCE'
                          : 'RETEST FAILED';
          drawTag(
            shortLabel,
            x + 6,
            isBuy ? y + 14 : y - 14,
            col,
            isSelectedMk ? '#162032' : 'rgba(11, 14, 20, 0.94)',
            'left',
            isSelectedMk
          );
        }
      }

      // 10. Single Cleanest Active Trade Setup (No stacked Entry/SL/TP clutter)
      if (state.layers.setupLevels && Array.isArray(report.smartSetups)) {
        const stageWeight = (st: string) =>
          st === 'RETEST_CONFIRMED' ? 3 : st === 'BREAKOUT_CONFIRMED' ? 2 : 1;
        const bestSetup = [...report.smartSetups]
          .filter((s) => s.status !== 'EXPIRED')
          .sort(
            (a, b) =>
              stageWeight(b.stage) - stageWeight(a.stage) ||
              b.confluenceScore - a.confluenceScore ||
              b.updatedAt - a.updatedAt
          )[0];

        if (bestSetup) {
          const setup = bestSetup;
          const tagRightX = state.layers.volumeProfile ? width - 124 : width - 10;
          const p = state.precision;
          const isBuy = setup.direction === 'BUY';
          const isRetestConfirmed = setup.stage === 'RETEST_CONFIRMED';
          const isBreakoutWaiting = setup.stage === 'BREAKOUT_CONFIRMED';
          const anchorSec = Math.floor(
            (setup.retestTime ?? setup.breakoutTime ?? setup.detectedAt) / 1000
          );
          const xStart = Math.max(16, Math.min(width - 140, timeToX(anchorSec)));

          const ezTop = this.series.priceToCoordinate(setup.entryZone.upper);
          const ezBot = this.series.priceToCoordinate(setup.entryZone.lower);
          const entryY = this.series.priceToCoordinate(setup.entryPrice);

          if ((isRetestConfirmed || isBreakoutWaiting) && ezTop !== null && ezBot !== null) {
            const top = Math.min(ezTop, ezBot);
            const boxH = Math.max(4, Math.abs(ezBot - ezTop));
            ctx.save();
            ctx.fillStyle = isRetestConfirmed
              ? isBuy
                ? 'rgba(14, 203, 129, 0.14)'
                : 'rgba(246, 70, 93, 0.14)'
              : 'rgba(245, 158, 11, 0.10)';
            ctx.fillRect(xStart, top, width - xStart, boxH);
            ctx.strokeStyle = isRetestConfirmed ? (isBuy ? '#0ECB81' : '#F6465D') : '#F59E0B';
            ctx.lineWidth = isRetestConfirmed ? 1.5 : 1;
            if (!isRetestConfirmed) ctx.setLineDash([4, 3]);
            ctx.strokeRect(xStart, top, width - xStart, boxH);
            ctx.restore();
          }

          if (entryY !== null && entryY > 8 && entryY < height - 8) {
            const col = isRetestConfirmed
              ? isBuy
                ? '#0ECB81'
                : '#F6465D'
              : isBreakoutWaiting
                ? '#F59E0B'
                : '#38BDF8';
            ctx.save();
            ctx.strokeStyle = col;
            ctx.lineWidth = isRetestConfirmed ? 1.6 : 1.25;
            if (!isRetestConfirmed) ctx.setLineDash([5, 4]);
            ctx.beginPath();
            ctx.moveTo(xStart, entryY);
            ctx.lineTo(width, entryY);
            ctx.stroke();
            ctx.restore();

            const lineTag = isRetestConfirmed
              ? `${setup.direction} ENTRY · ${setup.entryPrice.toFixed(p)}`
              : isBreakoutWaiting
                ? `WAIT RETEST AT ${setup.entryPrice.toFixed(p)}`
                : `WATCH ${isBuy ? 'SUPPORT' : 'RESISTANCE'} · ${setup.entryPrice.toFixed(p)}`;
            drawTag(lineTag, tagRightX, entryY, col, 'rgba(11, 14, 20, 0.94)', 'right', true);
          }

          // Only show Stop Loss, Target 1 & Target 2 once Retest is actually confirmed
          if (isRetestConfirmed) {
            const slY = this.series.priceToCoordinate(setup.stopLoss);
            const tp1Y = this.series.priceToCoordinate(setup.tp1);
            const tp2Y = this.series.priceToCoordinate(setup.tp2);

            if (slY !== null && slY > 8 && slY < height - 8) {
              ctx.save();
              ctx.strokeStyle = '#EF4444';
              ctx.lineWidth = 1.2;
              ctx.setLineDash([5, 3]);
              ctx.beginPath();
              ctx.moveTo(xStart, slY);
              ctx.lineTo(width, slY);
              ctx.stroke();
              ctx.restore();
              drawTag(
                `STOP LOSS · ${setup.stopLoss.toFixed(p)}`,
                tagRightX,
                slY,
                '#FCA5A5',
                'rgba(11, 14, 20, 0.92)',
                'right'
              );
            }

            if (tp1Y !== null && tp1Y > 8 && tp1Y < height - 8) {
              ctx.save();
              ctx.strokeStyle = '#10B981';
              ctx.lineWidth = 1.2;
              ctx.setLineDash([5, 3]);
              ctx.beginPath();
              ctx.moveTo(xStart, tp1Y);
              ctx.lineTo(width, tp1Y);
              ctx.stroke();
              ctx.restore();
              drawTag(
                `TARGET 1 · ${setup.tp1.toFixed(p)} (1:${setup.riskRewardRatio})`,
                tagRightX,
                tp1Y,
                '#34D399',
                'rgba(11, 14, 20, 0.92)',
                'right'
              );
            }

            if (tp2Y !== null && tp2Y > 8 && tp2Y < height - 8) {
              ctx.save();
              ctx.strokeStyle = '#38BDF8';
              ctx.lineWidth = 1.1;
              ctx.setLineDash([3, 3]);
              ctx.beginPath();
              ctx.moveTo(xStart, tp2Y);
              ctx.lineTo(width, tp2Y);
              ctx.stroke();
              ctx.restore();
              drawTag(
                `TARGET 2 · ${setup.tp2.toFixed(p)} (1:${setup.tp2RiskReward})`,
                tagRightX,
                tp2Y,
                '#7DD3FC',
                'rgba(11, 14, 20, 0.92)',
                'right'
              );
            }
          }
        }
      }

      // 11. Explicitly Focused Signal / Historical Trade Box (drawn only when user clicks a setup/signal)
      if (state.focusedSetup) {
        const fs = state.focusedSetup;
        const p = state.precision;
        const xEntry = timeToX(fs.entryTimeSec);
        const xEndRaw = fs.exitTimeSec ? timeToX(fs.exitTimeSec) : width - 10;
        const xLeft = Math.max(8, Math.min(width - 40, xEntry));
        const xRight = Math.max(xLeft + 24, Math.min(width - 8, xEndRaw));
        const spanW = Math.max(24, xRight - xLeft);
        const tagRightX = Math.max(xLeft + 120, Math.min(width - 10, xRight));

        const entryY = this.series.priceToCoordinate(fs.entryPrice);
        const slY = this.series.priceToCoordinate(fs.stopLoss);
        const tp1Y = this.series.priceToCoordinate(fs.tp1);
        const tp2Y = this.series.priceToCoordinate(fs.tp2);

        if (entryY !== null && slY !== null) {
          const rTop = Math.min(entryY, slY);
          const rH = Math.max(2, Math.abs(slY - entryY));
          ctx.save();
          ctx.fillStyle = 'rgba(239, 68, 68, 0.11)';
          ctx.fillRect(xLeft, rTop, spanW, rH);
          ctx.restore();
        }
        const tpTargetY = tp2Y ?? tp1Y;
        if (entryY !== null && tpTargetY !== null) {
          const wTop = Math.min(entryY, tpTargetY);
          const wH = Math.max(2, Math.abs(tpTargetY - entryY));
          ctx.save();
          ctx.fillStyle = 'rgba(16, 185, 129, 0.10)';
          ctx.fillRect(xLeft, wTop, spanW, wH);
          ctx.restore();
        }

        const drawSetupLine = (
          yCoord: number | null,
          color: string,
          label: string,
          dashed = false,
          lineWidth = 1.4
        ) => {
          if (yCoord === null || yCoord < 8 || yCoord > height - 8) return;
          ctx.save();
          ctx.strokeStyle = color;
          ctx.lineWidth = lineWidth;
          if (dashed) ctx.setLineDash([5, 3]);
          ctx.beginPath();
          ctx.moveTo(xLeft, yCoord);
          ctx.lineTo(xRight, yCoord);
          ctx.stroke();
          ctx.restore();
          drawTag(label, tagRightX, yCoord, color, 'rgba(11, 14, 20, 0.96)', 'right', true);
        };

        drawSetupLine(
          entryY,
          fs.direction === 'BUY' ? '#38BDF8' : '#F59E0B',
          `${fs.direction} ENTRY ${fs.entryPrice.toFixed(p)}`,
          false,
          1.75
        );
        drawSetupLine(slY, '#FCA5A5', `STOP LOSS ${fs.stopLoss.toFixed(p)}`, true, 1.3);
        drawSetupLine(tp1Y, '#34D399', `TP1 ${fs.tp1.toFixed(p)}`, true, 1.3);
        drawSetupLine(tp2Y, '#7DD3FC', `TP2 ${fs.tp2.toFixed(p)}`, true, 1.2);

        if (entryY !== null && xEntry >= 4 && xEntry <= width - 4) {
          ctx.save();
          ctx.fillStyle = fs.direction === 'BUY' ? '#0ECB81' : '#F6465D';
          ctx.strokeStyle = '#0B0E14';
          ctx.lineWidth = 2;
          ctx.beginPath();
          ctx.arc(xEntry, entryY, 5, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
          ctx.restore();
        }

        if (fs.exitTimeSec && xEndRaw >= 4 && xEndRaw <= width - 4) {
          const exitY =
            fs.outcomeLabel?.includes('SL')
              ? slY
              : fs.outcomeLabel?.includes('TP2')
                ? tp2Y
                : fs.outcomeLabel?.includes('TP1')
                  ? tp1Y
                  : entryY;
          if (exitY !== null) {
            ctx.save();
            ctx.fillStyle = fs.outcomeLabel?.includes('SL') ? '#EF4444' : '#0ECB81';
            ctx.strokeStyle = '#0B0E14';
            ctx.lineWidth = 2;
            ctx.beginPath();
            ctx.arc(xEndRaw, exitY, 5, 0, Math.PI * 2);
            ctx.fill();
            ctx.stroke();
            ctx.restore();
          }
        }
      }

      this.onHitBoxesUpdated(hitBoxes);
    });
  }
}

class AdvancedSRPaneView implements IPrimitivePaneView {
  private readonly rendererImpl: AdvancedSRPanesRenderer;

  constructor(rendererImpl: AdvancedSRPanesRenderer) {
    this.rendererImpl = rendererImpl;
  }

  public zOrder(): 'top' {
    return 'top';
  }

  public renderer(): IPrimitivePaneRenderer {
    return this.rendererImpl;
  }
}

export class AdvancedSROverlayPrimitive implements ISeriesPrimitive<Time> {
  private state: SROverlayState;
  private paneView: AdvancedSRPaneView | null = null;
  private requestUpdate: (() => void) | null = null;
  private hitBoxes: SRHitBox[] = [];

  constructor(initialState: SROverlayState) {
    this.state = initialState;
  }

  public attached(param: SeriesAttachedParameter<Time>): void {
    this.requestUpdate = param.requestUpdate;
    const renderer = new AdvancedSRPanesRenderer(
      param.chart,
      param.series,
      () => this.state,
      (boxes) => {
        this.hitBoxes = boxes;
      }
    );
    this.paneView = new AdvancedSRPaneView(renderer);
    this.requestUpdate();
  }

  public detached(): void {
    this.requestUpdate = null;
    this.paneView = null;
    this.hitBoxes = [];
  }

  public updateState(next: SROverlayState): void {
    this.state = next;
    this.requestUpdate?.();
  }

  public paneViews(): readonly IPrimitivePaneView[] {
    return this.paneView ? [this.paneView] : [];
  }

  public hitTest(x: number, y: number): SRHitBox | null {
    let best: SRHitBox | null = null;
    let bestHeight = Infinity;
    for (let i = this.hitBoxes.length - 1; i >= 0; i--) {
      const b = this.hitBoxes[i];
      if (x >= b.x1 && x <= b.x2 && y >= b.y1 && y <= b.y2) {
        const h = b.y2 - b.y1;
        if (h < bestHeight) {
          best = b;
          bestHeight = h;
        }
      }
    }
    return best;
  }
}
